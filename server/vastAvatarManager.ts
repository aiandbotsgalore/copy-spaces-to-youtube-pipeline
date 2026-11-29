import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

export interface VastRenderTelemetry {
  active: boolean;
  stepIndex: 1 | 2 | 3;
  stepTotal: 3;
  stepLabel: string;
  startedAt: string;
  elapsedSec: number;
}

export interface VastAvatarSession {
  instanceId: number | null;
  status: 'offline' | 'provisioning' | 'bootstrapping' | 'ready' | 'paused' | 'error';
  gpuName?: string;
  vramGb?: number;
  pricePerHour?: number;
  storageCostPerHr?: number;
  endpointUrl?: string;
  apiKey?: string;
  sshHost?: string;
  sshPort?: number;
  createdAt?: string;
  pausedAt?: string;
  lastRenderAt?: string;
  idleSecondsRemaining?: number;
  lastError?: string;
  bootstrapLogTail?: string;
  // Structured 5-stage bootstrap telemetry & stall detection
  stageIndex: number;
  stageTotal: number;
  stageLabel: string;
  stageEnteredAt?: string;
  lastProgressAt?: string;
  elapsedSec: number;
  estimatedRemainingSec: number;
  lastHeartbeatAgoSec: number;
  isStalled: boolean;
  stallReason?: string;
  recentLogs: string[];
  activeRender?: VastRenderTelemetry | null;
}

const DEFAULT_STAGE_LABELS: Record<number, string> = {
  0: 'Vast.ai GPU Offline',
  1: 'Provisioning verified US Vast.ai GPU...',
  2: 'Installing JoyVASA & LivePortrait dependencies...',
  3: 'Loading JoyVASA, LivePortrait, HuBERT & InsightFace models...',
  4: 'Starting FastAPI worker & loading models into GPU VRAM...',
  5: 'Warm & Ready',
};

// Stage-aware nominal duration budget (~70s with R2 bundle / ~20s on paused resume)
const STAGE_BUDGET_SEC: Record<number, number> = {
  1: 25,
  2: 20,
  3: 25,
  4: 25,
  5: 0,
};

const STALL_THRESHOLD_SEC = 90;
const INSTANCE_DISK_GB = 15;
const PAUSE_MAX_HOURS = 4;
const AVATAR_BUNDLE_OBJECT_KEY = 'avatar-bundle/joyvasa-models-v1.tar.zst';

function shSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function readEnvVars(rootDir: string, extraEnv?: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const filename of ['.env', '.env.local']) {
    const filePath = path.join(rootDir, filename);
    if (!fs.existsSync(filePath)) continue;
    try {
      const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim();
        let v = line.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        merged[k] = v;
      }
    } catch {}
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') merged[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') merged[k] = v;
    }
  }
  return merged;
}

/** Creates an AWS SigV4 presigned PUT URL for Cloudflare R2 without requiring AWS SDK packages or sending R2 secrets to the GPU VM. */
export function buildR2PresignedPutUrl(params: {
  endpointUrl: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresSec?: number;
  now?: Date;
}): string {
  const endpoint = params.endpointUrl.replace(/\/+$/, '');
  const u = new URL(endpoint);
  const host = u.host;
  const expiresSec = params.expiresSec || 1800;
  const now = params.now || new Date();
  const isoBasic = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = isoBasic.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const cleanKey = params.key.replace(/^\/+/, '');
  const canonicalUri = `/${encodeURIComponent(params.bucket)}/${cleanKey.split('/').map(encodeURIComponent).join('/')}`;

  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', isoBasic],
    ['X-Amz-Expires', String(expiresSec)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  queryParams.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    isoBasic,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  return `${endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function cleanLogLines(rawText: string, limit = 12): string[] {
  const ansiRegex = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
  const lines = rawText
    .replace(/\r/g, '\n')
    .split('\n')
    .map(l => l.replace(ansiRegex, '').trim())
    .filter(l => l.length > 0 && !/^==> .+ <==$/.test(l));
  return lines.slice(-limit);
}

export function parseStageMarkerFromLogs(lines: string[]): { stageIndex: number; stageLabel: string } | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = lines[i].match(/\[STAGE\s+([1-5])\/5\]\s*(.+)$/i);
    if (match) {
      const idx = Number(match[1]);
      return {
        stageIndex: idx,
        stageLabel: match[2].trim() || DEFAULT_STAGE_LABELS[idx] || 'Bootstrapping...',
      };
    }
  }
  return null;
}

export function computeBootstrapTelemetry(
  session: VastAvatarSession,
  nowMs: number = Date.now()
): Pick<VastAvatarSession, 'elapsedSec' | 'estimatedRemainingSec' | 'lastHeartbeatAgoSec' | 'isStalled' | 'stallReason' | 'stageIndex' | 'stageTotal' | 'stageLabel'> {
  const stageTotal = 5;
  if (session.status === 'offline') {
    return {
      stageIndex: 0,
      stageTotal,
      stageLabel: DEFAULT_STAGE_LABELS[0],
      elapsedSec: 0,
      estimatedRemainingSec: 0,
      lastHeartbeatAgoSec: 0,
      isStalled: false,
      stallReason: undefined,
    };
  }

  if (session.status === 'paused') {
    return {
      stageIndex: 0,
      stageTotal,
      stageLabel: session.stageLabel || 'GPU Paused (Weights Cached on Disk)',
      elapsedSec: 0,
      estimatedRemainingSec: 0,
      lastHeartbeatAgoSec: 0,
      isStalled: false,
      stallReason: undefined,
    };
  }

  if (session.status === 'ready') {
    const createdMs = session.createdAt ? Date.parse(session.createdAt) : nowMs;
    const readyMs = session.stageEnteredAt ? Date.parse(session.stageEnteredAt) : nowMs;
    const elapsedSec = Number.isFinite(createdMs) ? Math.max(0, Math.round((nowMs - createdMs) / 1000)) : 0;
    const hbBaseMs = session.lastProgressAt ? Date.parse(session.lastProgressAt) : readyMs;
    const lastHeartbeatAgoSec = Number.isFinite(hbBaseMs) ? Math.max(0, Math.round((nowMs - hbBaseMs) / 1000)) : 0;
    return {
      stageIndex: 5,
      stageTotal,
      stageLabel: DEFAULT_STAGE_LABELS[5],
      elapsedSec,
      estimatedRemainingSec: 0,
      lastHeartbeatAgoSec,
      isStalled: false,
      stallReason: undefined,
    };
  }

  const stageIndex = session.stageIndex && session.stageIndex >= 1 ? Math.min(5, session.stageIndex) : 1;
  const stageLabel = session.stageLabel || DEFAULT_STAGE_LABELS[stageIndex] || 'Bootstrapping...';
  const createdMs = session.createdAt ? Date.parse(session.createdAt) : nowMs;
  const elapsedSec = Number.isFinite(createdMs) ? Math.max(0, Math.round((nowMs - createdMs) / 1000)) : 0;

  const progressMs = session.lastProgressAt ? Date.parse(session.lastProgressAt) : createdMs;
  const lastHeartbeatAgoSec = Number.isFinite(progressMs) ? Math.max(0, Math.round((nowMs - progressMs) / 1000)) : 0;

  if (session.status === 'error') {
    return {
      stageIndex,
      stageTotal,
      stageLabel,
      elapsedSec,
      estimatedRemainingSec: 0,
      lastHeartbeatAgoSec,
      isStalled: false,
      stallReason: undefined,
    };
  }

  const stageEnterMs = session.stageEnteredAt ? Date.parse(session.stageEnteredAt) : createdMs;
  const secInStage = Number.isFinite(stageEnterMs) ? Math.max(0, (nowMs - stageEnterMs) / 1000) : 0;
  const currentBudget = STAGE_BUDGET_SEC[stageIndex] ?? 25;
  const remCurrent = Math.max(6, currentBudget - secInStage);
  let futureStages = 0;
  for (let s = stageIndex + 1; s <= 4; s++) {
    futureStages += STAGE_BUDGET_SEC[s] ?? 0;
  }
  const estimatedRemainingSec = Math.round(remCurrent + futureStages);

  const isStalled = lastHeartbeatAgoSec >= STALL_THRESHOLD_SEC;
  const stallReason = isStalled
    ? `${stageLabel.replace(/\.+$/, '')} (Stage ${stageIndex}/5) has shown no log or container progress for ${lastHeartbeatAgoSec}s.`
    : undefined;

  return {
    stageIndex,
    stageTotal,
    stageLabel,
    elapsedSec,
    estimatedRemainingSec,
    lastHeartbeatAgoSec,
    isStalled,
    stallReason,
  };
}

export interface VastOffer {
  id: number;
  gpu_name: string;
  num_gpus: number;
  gpu_ram: number;
  cpu_ram: number;
  disk_space: number;
  dph_total: number;
  storage_cost?: number;
  direct_port_count?: number;
  inet_down: number;
  inet_up: number;
  reliability: number;
  geolocation: string;
}

export class VastAvatarManager {
  private rootDir: string;
  private getEnv: () => Record<string, string | undefined>;
  private sessionFilePath: string;
  private session: VastAvatarSession;
  private watchdogInterval: NodeJS.Timeout | null = null;
  private tunnelProcess: ChildProcess | null = null;
  private idleMinutes: number;

  constructor(options: { rootDir: string; idleMinutes?: number; getEnv?: () => Record<string, string | undefined> }) {
    this.rootDir = options.rootDir;
    this.getEnv = options.getEnv || (() => process.env as Record<string, string | undefined>);
    this.idleMinutes = options.idleMinutes || Number(process.env.VAST_AVATAR_IDLE_MINUTES) || 20;
    const sessionDir = path.resolve(this.rootDir, '.spacepipe-studio');
    fs.mkdirSync(sessionDir, { recursive: true });
    this.sessionFilePath = path.join(sessionDir, 'vast_avatar_session.json');
    this.session = this.loadSession();
    this.startWatchdog();

    if (!process.env.VITEST) {
      if (this.session.status === 'ready' && this.session.sshHost && this.session.sshPort) {
        this.openSshTunnel(this.session.sshHost, this.session.sshPort).catch(err => {
          console.warn('[VastAvatarManager] Could not restore SSH tunnel on startup:', err?.message || err);
        });
      } else if (
        this.session.status === 'bootstrapping' &&
        this.session.instanceId &&
        this.session.apiKey
      ) {
        const iid = this.session.instanceId;
        const key = this.session.apiKey;
        console.log(`[VastAvatarManager] Resuming background bootstrap monitor for instance ${iid}...`);
        this.runBackgroundBootstrap(iid, key).catch(async err => {
          console.error('[VastAvatarManager] Resumed bootstrap failed:', err);
          const errText = String(err?.message || err);
          try {
            await this.execVast(['destroy', 'instance', String(iid), '-y']);
          } catch {}
          if (this.session.instanceId === iid || this.session.instanceId === null) {
            this.session = {
              ...this.session,
              instanceId: null,
              status: 'error',
              lastError: errText,
              activeRender: null,
            };
            this.saveSession();
          }
        });
      }
    }
  }

  private getSshCommon(): string[] {
    const nullHosts = process.platform === 'win32' ? 'NUL' : '/dev/null';
    return [
      '-o', 'StrictHostKeyChecking=no',
      '-o', `UserKnownHostsFile=${nullHosts}`,
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
    ];
  }

  private killTunnel(): void {
    if (this.tunnelProcess) {
      try { this.tunnelProcess.kill(); } catch {}
      this.tunnelProcess = null;
    }
  }

  private async openSshTunnel(sshHost: string, sshPort: number | string): Promise<string> {
    this.killTunnel();
    const sshCommon = this.getSshCommon();
    const proc = spawn('ssh', [
      ...sshCommon,
      '-o', 'ExitOnForwardFailure=yes',
      '-N',
      '-L', '8188:127.0.0.1:8188',
      '-p', String(sshPort),
      `root@${sshHost}`,
    ], { stdio: 'ignore' });
    this.tunnelProcess = proc;
    proc.on('exit', () => {
      if (this.tunnelProcess === proc) {
        this.tunnelProcess = null;
      }
    });
    await new Promise(r => setTimeout(r, 400));
    const url = 'http://127.0.0.1:8188';
    this.session.endpointUrl = url;
    this.saveSession();
    return url;
  }

  private async getR2BundleUrls(): Promise<{ bundleUrl?: string; uploadUrl?: string }> {
    const env = readEnvVars(this.rootDir, this.getEnv());
    const cdnBase = (env.R2_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    const bundleUrl = env.AVATAR_BUNDLE_URL || (cdnBase ? `${cdnBase}/${AVATAR_BUNDLE_OBJECT_KEY}` : undefined);
    if (!bundleUrl) return {};

    let existsInR2 = false;
    try {
      const headRes = await fetch(bundleUrl, { method: 'HEAD', signal: AbortSignal.timeout(3500) });
      existsInR2 = headRes.ok;
    } catch {}

    let uploadUrl: string | undefined;
    if (!existsInR2 && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_NAME) {
      const endpointUrl =
        env.R2_ENDPOINT_URL ||
        (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '');
      if (endpointUrl) {
        try {
          uploadUrl = buildR2PresignedPutUrl({
            endpointUrl,
            bucket: env.R2_BUCKET_NAME,
            key: AVATAR_BUNDLE_OBJECT_KEY,
            accessKeyId: env.R2_ACCESS_KEY_ID,
            secretAccessKey: env.R2_SECRET_ACCESS_KEY,
            expiresSec: 1800,
          });
        } catch {}
      }
    }

    return { bundleUrl, uploadUrl };
  }

  private loadSession(): VastAvatarSession {
    try {
      if (fs.existsSync(this.sessionFilePath)) {
        const raw = fs.readFileSync(this.sessionFilePath, 'utf-8').trim();
        if (raw) {
          const parsed = JSON.parse(raw);
          return {
            stageIndex: parsed.status === 'ready' ? 5 : (parsed.stageIndex || 0),
            stageTotal: 5,
            stageLabel: parsed.stageLabel || DEFAULT_STAGE_LABELS[parsed.status === 'ready' ? 5 : 0],
            elapsedSec: 0,
            estimatedRemainingSec: 0,
            lastHeartbeatAgoSec: 0,
            isStalled: false,
            recentLogs: Array.isArray(parsed.recentLogs) ? parsed.recentLogs : [],
            activeRender: null,
            ...parsed,
          };
        }
      }
    } catch (e) {
      console.warn('[VastAvatarManager] Failed reading session file:', e);
    }
    return {
      instanceId: null,
      status: 'offline',
      stageIndex: 0,
      stageTotal: 5,
      stageLabel: DEFAULT_STAGE_LABELS[0],
      elapsedSec: 0,
      estimatedRemainingSec: 0,
      lastHeartbeatAgoSec: 0,
      isStalled: false,
      recentLogs: [],
      activeRender: null,
    };
  }

  private saveSession(): void {
    try {
      fs.writeFileSync(this.sessionFilePath, JSON.stringify(this.session, null, 2), 'utf-8');
    } catch (e) {
      console.error('[VastAvatarManager] Failed saving session file:', e);
    }
  }

  private findVastCli(): string {
    const isWindows = process.platform === 'win32';
    const exeName = isWindows ? 'vastai.exe' : 'vastai';
    const pyScript = 'vastai';
    const userProfile = process.env.USERPROFILE || 'C:\\Users\\Logan';
    const candidates = [
      exeName,
      pyScript,
      path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python', 'Python313', 'Scripts', exeName),
      path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'Scripts', exeName),
      path.join(userProfile, 'AppData', 'Roaming', 'Python', 'Python313', 'Scripts', exeName),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return exeName;
  }

  public async execVast(args: string[]): Promise<any> {
    const bin = this.findVastCli();
    try {
      const { stdout } = await execFileAsync(bin, args, { cwd: this.rootDir, maxBuffer: 10 * 1024 * 1024 });
      const raw = stdout.trim();
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    } catch (err: any) {
      const msg = err?.stderr || err?.message || 'Vast CLI call failed';
      throw new Error(`Vast CLI error: ${String(msg).trim()}`);
    }
  }

  public getSession(nowMs: number = Date.now()): VastAvatarSession {
    const telemetry = computeBootstrapTelemetry(this.session, nowMs);
    const session: VastAvatarSession = {
      ...this.session,
      ...telemetry,
      recentLogs: Array.isArray(this.session.recentLogs) ? [...this.session.recentLogs] : [],
      activeRender: this.session.activeRender
        ? {
            ...this.session.activeRender,
            elapsedSec: Math.max(
              0,
              Math.round((nowMs - Date.parse(this.session.activeRender.startedAt)) / 1000)
            ),
          }
        : null,
    };
    if (session.status === 'ready' && session.lastRenderAt) {
      const elapsedSec = (nowMs - new Date(session.lastRenderAt).getTime()) / 1000;
      const totalIdleAllowed = this.idleMinutes * 60;
      session.idleSecondsRemaining = Math.max(0, Math.round(totalIdleAllowed - elapsedSec));
    }
    return session;
  }

  public isReady(): boolean {
    return this.session.status === 'ready' && !!this.session.endpointUrl;
  }

  public markActivity(): void {
    this.session.lastRenderAt = new Date().toISOString();
    this.saveSession();
  }

  public setRenderStage(stepIndex: 1 | 2 | 3, stepLabel: string): void {
    const nowIso = new Date().toISOString();
    const startedAt = this.session.activeRender?.active ? this.session.activeRender.startedAt : nowIso;
    this.session.activeRender = {
      active: true,
      stepIndex,
      stepTotal: 3,
      stepLabel,
      startedAt,
      elapsedSec: Math.max(0, Math.round((Date.now() - Date.parse(startedAt)) / 1000)),
    };
    this.saveSession();
  }

  public clearRenderProgress(): void {
    if (this.session.activeRender) {
      this.session.activeRender = null;
      this.saveSession();
    }
  }

  private recordStage(stageIndex: number, stageLabel?: string, recentLogs?: string[]): void {
    const nowIso = new Date().toISOString();
    const prevStage = this.session.stageIndex;
    this.session.stageIndex = stageIndex;
    this.session.stageTotal = 5;
    this.session.stageLabel = stageLabel || DEFAULT_STAGE_LABELS[stageIndex] || 'Bootstrapping...';
    if (prevStage !== stageIndex || !this.session.stageEnteredAt) {
      this.session.stageEnteredAt = nowIso;
    }
    this.session.lastProgressAt = nowIso;
    if (recentLogs) {
      this.session.recentLogs = recentLogs;
      this.session.bootstrapLogTail = recentLogs.join('\n');
    }
    this.saveSession();
  }

  private startWatchdog(): void {
    if (this.watchdogInterval) clearInterval(this.watchdogInterval);
    this.watchdogInterval = setInterval(async () => {
      if (this.session.status === 'ready' && this.session.instanceId) {
        const lastActivity = this.session.lastRenderAt
          ? new Date(this.session.lastRenderAt).getTime()
          : new Date(this.session.createdAt || Date.now()).getTime();
        const idleMs = Date.now() - lastActivity;
        const maxIdleMs = this.idleMinutes * 60 * 1000;

        if (idleMs > maxIdleMs) {
          console.warn(
            `[VastAvatarManager] Auto-idle watchdog pausing Vast GPU instance ${this.session.instanceId} after ${this.idleMinutes}m inactivity to preserve cached weights (~$0.003/hr)...`
          );
          try {
            await this.pauseSession();
          } catch (e) {
            console.error('[VastAvatarManager] Error pausing idle instance:', e);
          }
        }
      } else if (this.session.status === 'paused' && this.session.instanceId && this.session.pausedAt) {
        const pausedMs = Date.now() - new Date(this.session.pausedAt).getTime();
        if (pausedMs > PAUSE_MAX_HOURS * 3600 * 1000) {
          console.warn(
            `[VastAvatarManager] Paused instance ${this.session.instanceId} exceeded ${PAUSE_MAX_HOURS}h cap. Destroying to stop storage billing...`
          );
          try {
            await this.stopSession();
          } catch {}
        }
      }
    }, 30000);
    if (this.watchdogInterval.unref) {
      this.watchdogInterval.unref();
    }
  }

  private mapRawOffers(rawOffers: any[]): VastOffer[] {
    return rawOffers.map((o: any) => ({
      id: Number(o.id),
      gpu_name: String(o.gpu_name || ''),
      num_gpus: Number(o.num_gpus || 1),
      gpu_ram: Number(o.gpu_ram || 0) / 1024,
      cpu_ram: Number(o.cpu_ram || 0) / 1024,
      disk_space: Number(o.disk_space || 0),
      dph_total: Number(o.dph_total || 0),
      storage_cost: o.storage_cost !== undefined ? Number(o.storage_cost) : undefined,
      direct_port_count: o.direct_port_count !== undefined ? Number(o.direct_port_count) : undefined,
      inet_down: Number(o.inet_down || 0),
      inet_up: Number(o.inet_up || 0),
      reliability: Number(o.reliability || 0),
      geolocation: String(o.geolocation || ''),
    }));
  }

  public async getAvailableOffers(maxDph = 0.35): Promise<VastOffer[]> {
    // Verified US/CA high-speed hosts first (Vast CLI requires unquoted [US,CA])
    const usQuery = `verified=True gpu_ram>=12 reliability>=0.98 inet_down>=1000 cuda_vers>=12.1 disk_space>=20 geolocation in [US,CA] dph_total<=${maxDph.toFixed(2)}`;
    const rawUs = await this.execVast(['search', 'offers', usQuery, '-o', 'dph_total', '--raw']);
    if (Array.isArray(rawUs) && rawUs.length > 0) {
      return this.mapRawOffers(rawUs);
    }

    // Fallback to verified global hosts with strong bandwidth if US/CA is temporarily sold out
    const fallbackQuery = `verified=True gpu_ram>=12 reliability>=0.98 inet_down>=800 cuda_vers>=12.1 disk_space>=20 dph_total<=${maxDph.toFixed(2)}`;
    const rawFallback = await this.execVast(['search', 'offers', fallbackQuery, '-o', 'dph_total', '--raw']);
    if (!Array.isArray(rawFallback)) return [];
    return this.mapRawOffers(rawFallback);
  }

  public async getUserBalance(): Promise<{ credit: number; username: string }> {
    const user = await this.execVast(['show', 'user', '--raw']);
    return {
      credit: Number(user?.credit || 0),
      username: String(user?.username || ''),
    };
  }

  public async startSession(options?: { offerId?: number; maxDph?: number; forceNew?: boolean }): Promise<VastAvatarSession> {
    if (
      this.session.status === 'ready' ||
      this.session.status === 'provisioning' ||
      this.session.status === 'bootstrapping'
    ) {
      return this.getSession();
    }

    // Automatically wake paused instance in ~15-25s unless caller asked for a brand-new machine
    if (this.session.status === 'paused' && this.session.instanceId && this.session.apiKey && !options?.forceNew) {
      return this.resumeSession();
    }

    if (this.session.status === 'paused' && this.session.instanceId && options?.forceNew) {
      await this.stopSession();
    }

    const maxDph = options?.maxDph || 0.45;
    let targetOfferId = options?.offerId;
    let selectedOffer: VastOffer | undefined;

    if (!targetOfferId) {
      const offers = await this.getAvailableOffers(maxDph);
      if (!offers.length) {
        throw new Error(`No verified Vast.ai GPU offers found with >= 12GB VRAM under $${maxDph.toFixed(2)}/hr.`);
      }
      const ranked = [...offers].sort((a, b) => {
        const scoreGpu = (name: string) => {
          if (name.includes('4090')) return 100;
          if (name.includes('4080')) return 90;
          if (name.includes('4070')) return 85;
          if (name.includes('L40')) return 80;
          if (name.includes('3090')) return 70;
          return 50;
        };
        const sA = scoreGpu(a.gpu_name);
        const sB = scoreGpu(b.gpu_name);
        if (sA !== sB) return sB - sA;
        if (Math.abs(a.dph_total - b.dph_total) > 0.03) return a.dph_total - b.dph_total;
        return b.inet_down - a.inet_down;
      });
      selectedOffer = ranked[0];
      targetOfferId = selectedOffer.id;
    }

    const apiKey = crypto.randomBytes(24).toString('hex');
    const imageTag = 'vastai/pytorch:@vastai-automatic-tag';
    const nowIso = new Date().toISOString();
    const storageCostPerHr =
      selectedOffer?.storage_cost !== undefined
        ? Math.round(((INSTANCE_DISK_GB * selectedOffer.storage_cost) / 730) * 10000) / 10000
        : undefined;

    this.session = {
      instanceId: null,
      status: 'provisioning',
      gpuName: selectedOffer?.gpu_name,
      pricePerHour: selectedOffer?.dph_total,
      storageCostPerHr,
      apiKey,
      createdAt: nowIso,
      lastRenderAt: nowIso,
      stageIndex: 1,
      stageTotal: 5,
      stageLabel: DEFAULT_STAGE_LABELS[1],
      stageEnteredAt: nowIso,
      lastProgressAt: nowIso,
      elapsedSec: 0,
      estimatedRemainingSec: 95,
      lastHeartbeatAgoSec: 0,
      isStalled: false,
      recentLogs: ['[STAGE 1/5] Reserving verified US Vast.ai GPU offer & provisioning container...'],
      activeRender: null,
    };
    this.saveSession();

    try {
      const prebootCmd =
        'apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg libgl1 libglib2.0-0 git curl zstd >/workspace/preboot.log 2>&1 || true';
      const createRes = await this.execVast([
        'create', 'instance', String(targetOfferId),
        '--image', imageTag,
        '--disk', String(INSTANCE_DISK_GB),
        '--env', '-p 8188:8188',
        '--ssh',
        '--direct',
        '--onstart-cmd', prebootCmd,
        '--raw',
      ]);

      const instanceId = Number(createRes?.new_contract);
      if (!instanceId || Number.isNaN(instanceId)) {
        throw new Error(`Vast.ai create instance failed: ${JSON.stringify(createRes)}`);
      }

      this.session.instanceId = instanceId;
      this.session.status = 'bootstrapping';
      this.recordStage(1, DEFAULT_STAGE_LABELS[1], [
        `[STAGE 1/5] Instance ${instanceId} assigned. Starting container + preboot packages...`,
      ]);

      this.runBackgroundBootstrap(instanceId, apiKey).catch(async err => {
        console.error('[VastAvatarManager] Background bootstrap failed:', err);
        const errText = String(err?.message || err);
        try {
          await this.execVast(['destroy', 'instance', String(instanceId), '-y']);
        } catch {}
        if (this.session.instanceId === instanceId || this.session.instanceId === null) {
          this.session = {
            ...this.session,
            instanceId: null,
            status: 'error',
            lastError: errText,
            activeRender: null,
          };
          this.saveSession();
        }
      });

      return this.getSession();
    } catch (err: any) {
      this.session.status = 'error';
      this.session.lastError = String(err?.message || err);
      this.saveSession();
      throw err;
    }
  }

  /** Pause (stop) Vast GPU instance to freeze $0/hr GPU compute while preserving all weights on disk for ~20s resume. */
  public async pauseSession(): Promise<VastAvatarSession> {
    const instanceId = this.session.instanceId;
    this.killTunnel();

    if (!instanceId) {
      return this.getSession();
    }

    await this.execVast(['stop', 'instance', String(instanceId)]);
    const nowIso = new Date().toISOString();
    this.session = {
      ...this.session,
      status: 'paused',
      pausedAt: nowIso,
      endpointUrl: undefined,
      activeRender: null,
      stageIndex: 0,
      stageTotal: 5,
      stageLabel: 'GPU Paused (Weights Cached on Disk)',
      isStalled: false,
      stallReason: undefined,
      lastHeartbeatAgoSec: 0,
      recentLogs: [
        ...(this.session.recentLogs || []).slice(-10),
        '[PAUSED] Vast GPU stopped ($0/hr compute). Installed packages & weights preserved for ~20s resume.',
      ],
    };
    this.saveSession();
    return this.getSession();
  }

  /** Wake a paused Vast GPU instance (~15-25s) or fall back to a fresh verified US GPU if host slots were filled. */
  public async resumeSession(): Promise<VastAvatarSession> {
    const instanceId = this.session.instanceId;
    const apiKey = this.session.apiKey;
    if (!instanceId || !apiKey) {
      return this.startSession({ forceNew: true });
    }

    const nowIso = new Date().toISOString();
    this.session = {
      ...this.session,
      status: 'bootstrapping',
      pausedAt: undefined,
      createdAt: nowIso,
      lastError: undefined,
      stageIndex: 1,
      stageTotal: 5,
      stageLabel: 'Waking paused Vast.ai GPU...',
      stageEnteredAt: nowIso,
      lastProgressAt: nowIso,
      estimatedRemainingSec: 25,
      isStalled: false,
      stallReason: undefined,
      recentLogs: [`[STAGE 1/5] Resuming paused instance ${instanceId}...`],
    };
    this.saveSession();

    this.runBackgroundResume(instanceId, apiKey).catch(async err => {
      console.warn(`[VastAvatarManager] Resume failed for instance ${instanceId}:`, err?.message || err);
      if (this.session.instanceId !== instanceId) return;
      try {
        await this.execVast(['destroy', 'instance', String(instanceId), '-y']);
      } catch {}
      try {
        this.session.instanceId = null;
        this.session.status = 'offline';
        await this.startSession({ forceNew: true });
      } catch (freshErr: any) {
        this.session = {
          ...this.session,
          instanceId: null,
          status: 'error',
          lastError: String(freshErr?.message || err?.message || 'Resume and fresh rent failed'),
          activeRender: null,
        };
        this.saveSession();
      }
    });

    return this.getSession();
  }

  private async pollUntilRunning(instanceId: number, maxWaitSec: number): Promise<any> {
    const stepMs = 3000;
    const maxIters = Math.max(1, Math.ceil((maxWaitSec * 1000) / stepMs));
    let lastVastStateSig = '';

    for (let i = 0; i < maxIters; i++) {
      if (this.session.instanceId !== instanceId) return null;
      await new Promise(r => setTimeout(r, stepMs));
      if (this.session.instanceId !== instanceId) return null;

      const res = await this.execVast(['show', 'instance', String(instanceId), '--raw']);
      const actualStatus = res?.actual_status || 'unknown';
      const statusMsg = String(res?.status_msg || '').trim();
      const sig = `${actualStatus}|${statusMsg}`;
      if (sig !== lastVastStateSig) {
        lastVastStateSig = sig;
        const msgLine = `[STAGE 1/5] Container state: ${actualStatus}${statusMsg ? ` (${statusMsg})` : ''}`;
        const prevLogs = (this.session.recentLogs || []).slice(-11);
        this.recordStage(1, this.session.stageLabel || DEFAULT_STAGE_LABELS[1], [...prevLogs, msgLine]);
      }
      if (res && actualStatus === 'running') {
        return res;
      }
    }
    throw new Error(`Instance ${instanceId} failed to enter 'running' state within ${maxWaitSec}s.`);
  }

  private async resolveAndWaitSsh(instanceId: number, instanceData: any): Promise<{ sshHost: string; sshPort: number }> {
    let sshHost = instanceData.ssh_host ? String(instanceData.ssh_host) : '';
    let sshPort = instanceData.ssh_port ? String(instanceData.ssh_port) : '';
    if (!sshHost || !sshPort) {
      const sshUrlRaw = String((await this.execVast(['ssh-url', String(instanceId)])) || '').trim();
      const match = sshUrlRaw.match(/ssh:\/\/[^@]+@([^:]+):(\d+)/);
      if (match) {
        sshHost = match[1];
        sshPort = match[2];
      }
    }
    if (!sshHost || !sshPort) {
      throw new Error(`Unable to determine SSH host/port for instance ${instanceId}`);
    }

    this.session.sshHost = sshHost;
    this.session.sshPort = Number(sshPort);
    this.saveSession();

    const sshCommon = this.getSshCommon();
    for (let k = 0; k < 18; k++) {
      if (this.session.instanceId !== instanceId) {
        throw new Error('Session canceled');
      }
      try {
        await execFileAsync(
          'ssh',
          [...sshCommon, '-p', sshPort, `root@${sshHost}`, 'mkdir -p /workspace && echo ok'],
          { cwd: this.rootDir, timeout: 15000 }
        );
        return { sshHost, sshPort: Number(sshPort) };
      } catch {
        await new Promise(r => setTimeout(r, 4000));
      }
    }
    throw new Error(`SSH did not become reachable on ${sshHost}:${sshPort} for instance ${instanceId}`);
  }

  private async deployAndMonitorWorker(
    instanceId: number,
    apiKey: string,
    sshHost: string,
    sshPort: number
  ): Promise<void> {
    const sshCommon = this.getSshCommon();
    const workerScript = path.resolve(this.rootDir, 'server', 'vast_liveportrait_worker.py');
    const bootstrapScript = path.resolve(this.rootDir, 'scripts', 'vast_avatar_bootstrap.sh');

    this.recordStage(2, DEFAULT_STAGE_LABELS[2], [
      ...(this.session.recentLogs || []).slice(-11),
      `Connected via SSH (${sshHost}:${sshPort}). Syncing worker scripts...`,
    ]);

    await execFileAsync(
      'scp',
      [...sshCommon, '-P', String(sshPort), workerScript, `root@${sshHost}:/workspace/vast_liveportrait_worker.py`],
      { cwd: this.rootDir }
    );
    await execFileAsync(
      'scp',
      [...sshCommon, '-P', String(sshPort), bootstrapScript, `root@${sshHost}:/workspace/vast_avatar_bootstrap.sh`],
      { cwd: this.rootDir }
    );

    const { bundleUrl, uploadUrl } = await this.getR2BundleUrls();
    const envExports = [
      `AVATAR_API_KEY=${shSingleQuote(apiKey)}`,
      bundleUrl ? `AVATAR_BUNDLE_URL=${shSingleQuote(bundleUrl)}` : '',
      uploadUrl ? `AVATAR_BUNDLE_UPLOAD_URL=${shSingleQuote(uploadUrl)}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    const remoteCmd = `sed -i 's/\\r$//' /workspace/vast_avatar_bootstrap.sh && chmod +x /workspace/vast_avatar_bootstrap.sh && ${envExports} nohup bash /workspace/vast_avatar_bootstrap.sh > /workspace/bootstrap_trigger.log 2>&1 < /dev/null &`;
    await execFileAsync(
      'ssh',
      [...sshCommon, '-p', String(sshPort), `root@${sshHost}`, remoteCmd],
      { cwd: this.rootDir }
    );

    // Always tunnel localhost:8188 over SSH with keepalives so blocked host NAT ports never break /health or /render
    const endpointUrl = await this.openSshTunnel(sshHost, sshPort);

    let isReady = false;
    let prevLogSig = '';

    for (let j = 0; j < 150; j++) {
      if (this.session.instanceId !== instanceId) return;
      await new Promise(r => setTimeout(r, 3000));
      if (this.session.instanceId !== instanceId) return;

      // Ensure SSH tunnel stayed alive
      if (!this.tunnelProcess || this.tunnelProcess.killed) {
        await this.openSshTunnel(sshHost, sshPort).catch(() => {});
      }

      try {
        const { stdout } = await execFileAsync(
          'ssh',
          [
            ...sshCommon,
            '-p',
            String(sshPort),
            `root@${sshHost}`,
            '(grep -E "\\[STAGE [1-5]/5\\]" /workspace/avatar_worker.log 2>/dev/null | tail -n 1; tail -n 16 /workspace/avatar_worker.log /workspace/uvicorn.log 2>/dev/null) || true',
          ],
          { cwd: this.rootDir, timeout: 5000 }
        );
        const lines = cleanLogLines(stdout, 25);
        const logSig = lines.join('\n');
        if (lines.length > 0 && logSig !== prevLogSig) {
          prevLogSig = logSig;
          const parsedStage = parseStageMarkerFromLogs(lines);
          const nextIdx = parsedStage ? Math.max(this.session.stageIndex || 2, parsedStage.stageIndex) : (this.session.stageIndex || 2);
          const nextLabel = parsedStage ? parsedStage.stageLabel : (this.session.stageLabel || DEFAULT_STAGE_LABELS[nextIdx]);
          const displayLines = lines.slice(-12);
          this.recordStage(nextIdx, nextLabel, displayLines);

          if (lines.some(l => l.includes('[BOOTSTRAP_FAILED]'))) {
            throw new Error(`Vast GPU bootstrap crashed: ${displayLines.slice(-3).join(' | ')}`);
          }
        }
      } catch (sshTailErr: any) {
        if (String(sshTailErr?.message || '').includes('Vast GPU bootstrap crashed')) {
          throw sshTailErr;
        }
      }

      let warmupErr: string | null = null;
      try {
        const res = await fetch(`${endpointUrl}/health`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const body: any = await res.json().catch(() => ({}));
          if (body.ready) {
            isReady = true;
            break;
          }
          if (body.warmupError) {
            warmupErr = String(body.warmupError);
          }
        }
      } catch {}

      if (warmupErr) {
        throw new Error(`JoyVASA worker startup warmup failed: ${warmupErr}`);
      }
    }

    if (!isReady) {
      let logTail = '';
      try {
        const { stdout } = await execFileAsync(
          'ssh',
          [...sshCommon, '-p', String(sshPort), `root@${sshHost}`, 'tail -n 35 /workspace/avatar_worker.log /workspace/uvicorn.log 2>/dev/null || true'],
          { cwd: this.rootDir, timeout: 15000 }
        );
        logTail = stdout.trim();
      } catch {}
      throw new Error(`JoyVASA worker failed to become ready over SSH tunnel (${endpointUrl}).${logTail ? ` Log tail:\n${logTail}` : ''}`);
    }

    this.session.status = 'ready';
    this.session.lastRenderAt = new Date().toISOString();
    this.recordStage(5, DEFAULT_STAGE_LABELS[5], [
      ...(this.session.recentLogs || []).slice(-11),
      `[STAGE 5/5] Warm & Ready via SSH tunnel (${endpointUrl})`,
    ]);
    console.log(`[VastAvatarManager] Vast.ai GPU session READY on ${endpointUrl}`);
  }

  private async runBackgroundResume(instanceId: number, apiKey: string): Promise<void> {
    await this.execVast(['start', 'instance', String(instanceId)]);
    const instanceData = await this.pollUntilRunning(instanceId, 45);
    if (!instanceData || this.session.instanceId !== instanceId) return;

    this.session.gpuName = instanceData.gpu_name || this.session.gpuName;
    this.session.pricePerHour = Number(instanceData.dph_total || this.session.pricePerHour || 0);
    const { sshHost, sshPort } = await this.resolveAndWaitSsh(instanceId, instanceData);
    await this.deployAndMonitorWorker(instanceId, apiKey, sshHost, sshPort);
  }

  private async runBackgroundBootstrap(instanceId: number, apiKey: string): Promise<void> {
    console.log(`[VastAvatarManager] Polling instance ${instanceId} until running...`);
    const instanceData = await this.pollUntilRunning(instanceId, 240);
    if (!instanceData || this.session.instanceId !== instanceId) return;

    this.session.gpuName = instanceData.gpu_name;
    this.session.pricePerHour = Number(instanceData.dph_total || 0);
    this.session.vramGb = Math.round(Number(instanceData.gpu_ram || 0) / 1024);
    this.recordStage(1, `Container running on ${instanceData.gpu_name || 'GPU'}. Connecting SSH...`, [
      ...(this.session.recentLogs || []).slice(-11),
      `[STAGE 1/5] Container running (${instanceData.gpu_name || 'GPU'}). Establishing SSH...`,
    ]);

    const { sshHost, sshPort } = await this.resolveAndWaitSsh(instanceId, instanceData);
    await this.deployAndMonitorWorker(instanceId, apiKey, sshHost, sshPort);
  }

  public async stopSession(): Promise<VastAvatarSession> {
    const instanceId = this.session.instanceId;
    this.killTunnel();

    if (instanceId) {
      try {
        console.log(`[VastAvatarManager] Destroying instance ${instanceId}...`);
        await this.execVast(['destroy', 'instance', String(instanceId), '-y']);
      } catch (e) {
        console.warn(`[VastAvatarManager] Warning destroying instance ${instanceId}:`, e);
      }
    }

    this.session = {
      instanceId: null,
      status: 'offline',
      pausedAt: undefined,
      lastRenderAt: undefined,
      endpointUrl: undefined,
      stageIndex: 0,
      stageTotal: 5,
      stageLabel: DEFAULT_STAGE_LABELS[0],
      stageEnteredAt: undefined,
      lastProgressAt: undefined,
      elapsedSec: 0,
      estimatedRemainingSec: 0,
      lastHeartbeatAgoSec: 0,
      isStalled: false,
      stallReason: undefined,
      recentLogs: [],
      activeRender: null,
    };
    this.saveSession();
    return this.getSession();
  }
}

let managerInstance: VastAvatarManager | null = null;

export function getVastAvatarManager(
  rootDir: string,
  getEnv?: () => Record<string, string | undefined>
): VastAvatarManager {
  if (!managerInstance) {
    managerInstance = new VastAvatarManager({ rootDir, getEnv });
  }
  return managerInstance;
}

export function createVastAvatarMiddleware(options: {
  rootDir: string;
  getEnv?: () => Record<string, string | undefined>;
}) {
  const manager = getVastAvatarManager(options.rootDir, options.getEnv);

  return async (req: any, res: any, next: () => void) => {
    const url = new URL(req.url || '', 'http://localhost:5000');
    const rawPathname = url.pathname;
    const pathname = rawPathname.replace(/^\/api\/avatar\/vast(?=\/|$)/, '') || '/';

    const sendJson = (status: number, data: any) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(data));
    };

    if (pathname === '/status' && req.method === 'GET') {
      return sendJson(200, manager.getSession());
    }

    if (pathname === '/offers' && req.method === 'GET') {
      try {
        const offers = await manager.getAvailableOffers();
        const user = await manager.getUserBalance();
        return sendJson(200, { ok: true, credit: user.credit, username: user.username, offers });
      } catch (err: any) {
        return sendJson(500, { ok: false, error: err?.message || 'Failed listing offers' });
      }
    }

    if (pathname === '/start' && req.method === 'POST') {
      try {
        const bodyRaw = await new Promise<string>((resolve) => {
          let buf = '';
          if (typeof req.on !== 'function') return resolve('');
          req.on('data', (chunk: any) => { buf += chunk; });
          req.on('end', () => resolve(buf));
        });
        let startOpts: { offerId?: number; maxDph?: number; forceNew?: boolean } | undefined;
        if (bodyRaw.trim()) {
          try {
            const parsed = JSON.parse(bodyRaw);
            startOpts = {
              offerId: Number.isFinite(Number(parsed?.offerId)) ? Number(parsed.offerId) : undefined,
              maxDph: Number.isFinite(Number(parsed?.maxDph)) ? Number(parsed.maxDph) : undefined,
              forceNew: Boolean(parsed?.forceNew),
            };
          } catch {}
        }
        const session = await manager.startSession(startOpts);
        return sendJson(200, { ok: true, session });
      } catch (err: any) {
        return sendJson(500, { ok: false, error: err?.message || 'Failed starting Vast session' });
      }
    }

    if (pathname === '/pause' && req.method === 'POST') {
      try {
        const session = await manager.pauseSession();
        return sendJson(200, { ok: true, session });
      } catch (err: any) {
        return sendJson(500, { ok: false, error: err?.message || 'Failed pausing Vast session' });
      }
    }

    if (pathname === '/resume' && req.method === 'POST') {
      try {
        const session = await manager.resumeSession();
        return sendJson(200, { ok: true, session });
      } catch (err: any) {
        return sendJson(500, { ok: false, error: err?.message || 'Failed resuming Vast session' });
      }
    }

    if (pathname === '/stop' && req.method === 'POST') {
      try {
        const session = await manager.stopSession();
        return sendJson(200, { ok: true, session });
      } catch (err: any) {
        return sendJson(500, { ok: false, error: err?.message || 'Failed stopping Vast session' });
      }
    }

    next();
  };
}
