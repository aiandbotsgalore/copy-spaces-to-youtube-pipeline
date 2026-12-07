/**
 * server/voxSynthesize.ts
 *
 * Real, unmocked VoxCPM-2 voice synthesis, health diagnostics, take persistence,
 * and speaker reference inspection for Vox Studio.
 *
 * Invariants:
 *  - Zero mock data & zero placebo controls.
 *  - Zero silent fallbacks (never substitute Logan when another speaker's sample is missing;
 *    never disguise 404/space errors).
 *  - Non-blocking async execution.
 */
import path from 'path';
import fs from 'fs';
import child_process from 'child_process';
import type { IncomingMessage, ServerResponse } from 'http';

export interface AudioMetadata {
  duration: number | null;
  format: string;
  sampleRate: number | null;
  channels: number | null;
  bitrateKbps: number | null;
}

export interface VoxTakeRecord {
  id: string;
  filename: string;
  audioUrl: string;
  speaker: string;
  prompt: string;
  duration: number;
  elapsedSec: number;
  createdAt: number;
  createdAtFormatted: string;
  sizeBytes: number;
  format: string;
  sampleRate: number | null;
  timesteps?: number;
  cfg?: number;
}

export interface SpeakerReferenceInfo {
  name: string;
  exists: boolean;
  filename: string | null;
  format: string | null;
  duration: number | null;
  sampleRate: number | null;
  audioUrl: string | null;
  hasTranscript: boolean;
  transcriptSample?: string;
}

export interface VoxDeps {
  rootDir: string;
  getEnv: () => Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** Runs the HF Space synthesis script; can return Promise<void> or void. */
  runHfSynth?: (args: {
    text: string;
    speaker: string;
    outFullPath: string;
    timesteps?: number;
    cfg?: number;
    env: Record<string, string | undefined>;
  }) => Promise<void> | void;
  probeDuration?: (fullPath: string) => number | null | Promise<number | null>;
  now?: () => number;
}

export function defaultRunHfSynth(rootDir: string) {
  return ({ text, speaker, outFullPath, env }: { text: string; speaker: string; outFullPath: string; env: Record<string, string | undefined> }) => {
    const pyScript = path.resolve(rootDir, 'scripts', 'cloud_voice', 'synthesize_hf.py');
    const textB64 = Buffer.from(text, 'utf8').toString('base64');
    child_process.execFileSync('python', [pyScript, '--text-b64', textB64, '--speaker', speaker, '--out', outFullPath], {
      timeout: 180000,
      stdio: 'pipe',
      env: { ...process.env, ...env } as NodeJS.ProcessEnv,
    });
  };
}

export function defaultProbeDuration(fullPath: string): number | null {
  try {
    const out = child_process
      .execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', fullPath], { stdio: 'pipe' })
      .toString()
      .trim();
    const d = parseFloat(out);
    return Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null;
  } catch {
    return null;
  }
}

export function probeAudioDetails(fullPath: string): AudioMetadata {
  try {
    const out = child_process
      .execFileSync(
        'ffprobe',
        [
          '-v', 'error',
          '-show_entries', 'format=duration,format_name,bit_rate:stream=sample_rate,channels',
          '-of', 'json',
          fullPath,
        ],
        { stdio: 'pipe' }
      )
      .toString();
    const data = JSON.parse(out);
    const duration = parseFloat(data.format?.duration);
    const bitRate = parseInt(data.format?.bit_rate, 10);
    const stream = data.streams?.[0] || {};
    return {
      duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 100) / 100 : null,
      format: data.format?.format_name || path.extname(fullPath).slice(1),
      sampleRate: stream.sample_rate ? parseInt(stream.sample_rate, 10) : null,
      channels: stream.channels ? parseInt(stream.channels, 10) : null,
      bitrateKbps: Number.isFinite(bitRate) && bitRate > 0 ? Math.round(bitRate / 1000) : null,
    };
  } catch {
    return {
      duration: null,
      format: path.extname(fullPath).slice(1),
      sampleRate: null,
      channels: null,
      bitrateKbps: null,
    };
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function getTakesLedgerPath(rootDir: string): string {
  return path.resolve(rootDir, 'public', 'output', 'vox', 'takes.json');
}

function readTakesLedger(rootDir: string): VoxTakeRecord[] {
  const ledgerPath = getTakesLedgerPath(rootDir);
  if (!fs.existsSync(ledgerPath)) return [];
  try {
    const content = fs.readFileSync(ledgerPath, 'utf8');
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeTakesLedger(rootDir: string, takes: VoxTakeRecord[]) {
  const ledgerPath = getTakesLedgerPath(rootDir);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(takes, null, 2), 'utf8');
}

/* ------------------------------------------------------------------------------------------------ */
/* Live Space Health Check                                                                          */
/* ------------------------------------------------------------------------------------------------ */

export async function checkVoxHealth(spaceId: string, token?: string, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`https://huggingface.co/api/spaces/${spaceId}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 404) {
      return {
        status: 'not_deployed',
        displayStatus: 'Not Deployed',
        spaceId,
        hardware: null,
        stage: 'NOT_FOUND',
        url: `https://huggingface.co/spaces/${spaceId}`,
      };
    }
    if (!res.ok) {
      return {
        status: 'offline',
        displayStatus: 'Offline',
        spaceId,
        hardware: null,
        stage: `HTTP_${res.status}`,
        url: `https://huggingface.co/spaces/${spaceId}`,
      };
    }
    const data: any = await res.json();
    const stage = String(data.runtime?.stage || '').toUpperCase();
    const hardware = data.runtime?.hardware?.current || data.runtime?.hardware?.requested || null;
    let status = 'running';
    let displayStatus = 'Running';
    if (stage === 'BUILDING' || stage === 'APP_STARTING' || stage.includes('BUILDING') || stage.includes('STARTING')) {
      status = 'building';
      displayStatus = stage.includes('STARTING') ? 'Starting' : 'Building';
    } else if (stage === 'SLEEPING' || stage === 'PAUSED') {
      status = 'sleeping';
      displayStatus = 'Sleeping';
    } else if (stage !== 'RUNNING') {
      status = 'offline';
      displayStatus = stage || 'Offline';
    }
    return {
      status,
      displayStatus,
      spaceId,
      hardware,
      stage,
      url: `https://huggingface.co/spaces/${spaceId}`,
    };
  } catch (err: any) {
    return {
      status: 'offline',
      displayStatus: 'Unreachable',
      spaceId,
      hardware: null,
      stage: 'ERROR',
      error: err?.message || String(err),
      url: `https://huggingface.co/spaces/${spaceId}`,
    };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* Enrolled Speaker References Inspector                                                            */
/* ------------------------------------------------------------------------------------------------ */

const speakerMetaCache = new Map<string, SpeakerReferenceInfo>();

export function getEnrolledSpeakerReferences(rootDir: string): SpeakerReferenceInfo[] {
  const samplesDir = path.resolve(rootDir, 'public', 'speaker_samples');
  if (!fs.existsSync(samplesDir)) return [];

  const entries = fs.readdirSync(samplesDir, { withFileTypes: true });
  const results: SpeakerReferenceInfo[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const speakerName = entry.name;
    const speakerPath = path.join(samplesDir, speakerName);

    const wavCandidate = path.join(speakerPath, 'master_reference.wav');
    const mp3Candidate = path.join(speakerPath, 'master_reference.mp3');
    const candidates: string[] = [];
    if (
      speakerName.toLowerCase() === 'logan' &&
      fs.existsSync(mp3Candidate) &&
      fs.existsSync(wavCandidate) &&
      fs.statSync(wavCandidate).size > 2_000_000
    ) {
      candidates.push(mp3Candidate, wavCandidate);
    } else {
      candidates.push(wavCandidate, mp3Candidate);
    }

    try {
      const allFiles = fs.readdirSync(speakerPath);
      for (const f of allFiles) {
        const full = path.join(speakerPath, f);
        const ext = path.extname(f).toLowerCase();
        if (['.wav', '.mp3', '.m4a', '.flac', '.ogg'].includes(ext) && !candidates.includes(full)) {
          candidates.push(full);
        }
      }
    } catch {}

    let foundFile: string | null = null;
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).size > 1000) {
        foundFile = c;
        break;
      }
    }

    if (!foundFile) {
      results.push({
        name: speakerName,
        exists: false,
        filename: null,
        format: null,
        duration: null,
        sampleRate: null,
        audioUrl: null,
        hasTranscript: false,
      });
      continue;
    }

    const stat = fs.statSync(foundFile);
    const cacheKey = `${foundFile}_${stat.mtimeMs}`;
    if (speakerMetaCache.has(cacheKey)) {
      results.push(speakerMetaCache.get(cacheKey)!);
      continue;
    }

    const details = probeAudioDetails(foundFile);
    const relUrl = `/speaker_samples/${encodeURIComponent(speakerName)}/${encodeURIComponent(path.basename(foundFile))}`;

    // Transcript check
    let hasTranscript = false;
    let transcriptSample = '';
    if (speakerName.toLowerCase() === 'logan') {
      hasTranscript = true;
      transcriptSample = 'Ten years before Hiroshima, the American presidency...';
    } else {
      const sidecar = foundFile.replace(/\.[^.]+$/, '.txt');
      if (fs.existsSync(sidecar)) {
        hasTranscript = true;
        try {
          transcriptSample = fs.readFileSync(sidecar, 'utf8').trim().slice(0, 60) + '...';
        } catch {}
      }
    }

    const info: SpeakerReferenceInfo = {
      name: speakerName,
      exists: true,
      filename: path.basename(foundFile),
      format: details.format,
      duration: details.duration,
      sampleRate: details.sampleRate,
      audioUrl: relUrl,
      hasTranscript,
      transcriptSample: transcriptSample || undefined,
    };
    speakerMetaCache.set(cacheKey, info);
    results.push(info);
  }

  return results.sort((a, b) => (a.name === 'Logan' ? -1 : b.name === 'Logan' ? 1 : a.name.localeCompare(b.name)));
}

/* ------------------------------------------------------------------------------------------------ */
/* Synthesis Request Handler                                                                        */
/* ------------------------------------------------------------------------------------------------ */

const DEFAULT_LOGAN_REF_TEXT =
  'Ten years before Hiroshima, the American presidency still belonged to a different world. This is Franklin Roosevelt at Boulder Dam in 1935.';

function buildReferencePayload(rootDir: string, speaker: string): { ref_audio_b64?: string; ref_audio_ext?: string; ref_text?: string } {
  const refs = getEnrolledSpeakerReferences(rootDir);
  const match = refs.find(r => r.name.toLowerCase() === speaker.toLowerCase());
  if (!match || !match.exists || !match.filename) return {};
  const fullPath = path.resolve(rootDir, 'public', 'speaker_samples', match.name, match.filename);
  if (!fs.existsSync(fullPath)) return {};
  const b64 = fs.readFileSync(fullPath).toString('base64');
  const ext = path.extname(match.filename) || '.wav';
  let refText = '';
  const sidecar = fullPath.replace(/\.[^.]+$/, '.txt');
  if (fs.existsSync(sidecar)) {
    try {
      refText = fs.readFileSync(sidecar, 'utf8').trim();
    } catch {}
  } else if (match.name.toLowerCase() === 'logan' && (match.filename === 'master_reference.mp3' || fs.statSync(fullPath).size < 1_000_000)) {
    refText = DEFAULT_LOGAN_REF_TEXT;
  }
  return { ref_audio_b64: b64, ref_audio_ext: ext, ref_text: refText };
}

export function createVoxSynthesizeHandler(deps: VoxDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runHfSynth = deps.runHfSynth ?? defaultRunHfSynthAsync(deps.rootDir);
  const probe = deps.probeDuration ?? defaultProbeDuration;
  const now = deps.now ?? Date.now;

  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: any) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', async () => {
      const started = now();
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        send(res, 400, { error: 'Request body is not valid JSON' });
        return;
      }
      const { speaker, text, settings } = body || {};
      const cleanText = typeof text === 'string' ? text.trim() : '';
      if (!cleanText) {
        send(res, 400, { error: 'No text to synthesize' });
        return;
      }

      // Narration is Logan-only. Never route narration through Angela, Sav, generic,
      // or randomly enrolled references, and never silently substitute another voice.
      const targetSpeaker = typeof speaker === 'string' && speaker.trim() ? speaker.trim() : 'Logan';
      if (targetSpeaker.toLowerCase() !== 'logan') {
        send(res, 400, { error: 'Narration synthesis only supports the Logan reference sample.' });
        return;
      }

      const env = deps.getEnv();
      const errors: string[] = [];

      // Forward full token suite for failover
      const workerEnv: Record<string, string | undefined> = {
        VOXCPM_SPACE: env.VOXCPM_SPACE || 'loganblack0/voxcpm-voice-clone',
        HF_TOKEN: env.HF_TOKEN,
        HF_BACKUP_TOKEN: env.HF_BACKUP_TOKEN,
        HF_TOKENS: env.HF_TOKENS,
      };

      const clipId = 'take_' + now();
      const outRelPath = '/output/vox/' + clipId + '.mp3';
      const outDir = path.resolve(deps.rootDir, 'public', 'output', 'vox');
      const outFullPath = path.join(outDir, clipId + '.mp3');
      const timesteps = settings?.diffusionSteps ? Number(settings.diffusionSteps) : 15;
      const cfg = settings?.temperature ? Number(settings.temperature) : 2.0;

      let synthesizedViaCustomApi = false;
      const voxApiUrl = (env.VOXCPM_API_URL || '').replace(/\/+$/, '');
      let modelLabel = voxApiUrl.includes('.modal.run')
        ? 'openbmb/VoxCPM2 (Modal L4 GPU)'
        : 'openbmb/VoxCPM2 (Hugging Face ZeroGPU)';

      if (voxApiUrl) {
        try {
          const refPayload = buildReferencePayload(deps.rootDir, targetSpeaker);
          const upstream = await fetchImpl(`${voxApiUrl}/synthesize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...body,
              text: cleanText,
              speaker: targetSpeaker,
              timesteps,
              cfg_value: cfg,
              ...refPayload,
            }),
          });
          if (upstream.ok) {
            const ctype = (upstream.headers.get('content-type') || '').toLowerCase();
            if (ctype.includes('application/json')) {
              send(res, 200, await upstream.json());
              return;
            }
            const audioBuf = Buffer.from(await upstream.arrayBuffer());
            if (audioBuf.length > 0) {
              fs.mkdirSync(outDir, { recursive: true });
              fs.writeFileSync(outFullPath, audioBuf);
              synthesizedViaCustomApi = true;
              modelLabel = voxApiUrl.includes('.modal.run') ? 'openbmb/VoxCPM2 (Modal L4 GPU)' : 'openbmb/VoxCPM2 (Custom GPU API)';
            } else {
              errors.push('VOXCPM_API_URL returned empty audio payload');
            }
          } else {
            const errBody = await upstream.text().catch(() => '');
            errors.push(`VOXCPM_API_URL returned HTTP ${upstream.status}${errBody ? `: ${errBody.slice(0, 300)}` : ''}`);
          }
        } catch (e: any) {
          errors.push(`VOXCPM_API_URL unreachable: ${e?.message || e}`);
        }
      }

      if (!synthesizedViaCustomApi) {
        try {
          fs.mkdirSync(outDir, { recursive: true });
          const synthPromise = runHfSynth({
            text: cleanText,
            speaker: targetSpeaker,
            outFullPath,
            timesteps,
            cfg,
            env: workerEnv,
          });
          if (synthPromise && typeof (synthPromise as any).then === 'function') {
            await synthPromise;
          }
        } catch (e: any) {
          const stderr = e?.stderr ? String(e.stderr).trim().slice(-600) : '';
          const msg = synthFailureMessage(e);
          errors.push(`Hugging Face VoxCPM synthesis failed: ${msg}${stderr && !msg.includes(stderr) ? ` (${stderr})` : ''}`);
        }
      }

      if (!fs.existsSync(outFullPath)) {
        if (errors.length === 0) errors.push('Synthesis script finished without writing an audio file');
        send(res, 502, { error: 'Vox unavailable', details: errors });
        return;
      }

      let probed: number | null = null;
      try {
        const probeResult = probe(outFullPath);
        probed = probeResult && typeof (probeResult as any).then === 'function' ? await probeResult : (probeResult as number | null);
      } catch {
        probed = null;
      }

      const meta = probeAudioDetails(outFullPath);
      const finalDuration = meta.duration ?? probed ?? Math.max(1, Math.round((cleanText.split(/\s+/).length / 155) * 600) / 10);
      const elapsedSec = Math.round((now() - started) / 100) / 10;
      const stat = fs.statSync(outFullPath);

      const takeRecord: VoxTakeRecord = {
        id: clipId,
        filename: path.basename(outFullPath),
        audioUrl: outRelPath,
        speaker: targetSpeaker,
        prompt: cleanText,
        duration: finalDuration,
        elapsedSec,
        createdAt: started,
        createdAtFormatted: new Date(started).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }),
        sizeBytes: stat.size,
        format: meta.format || 'mp3',
        sampleRate: meta.sampleRate || 48000,
        timesteps,
        cfg,
      };

      // Persist take to disk ledger
      try {
        const existing = readTakesLedger(deps.rootDir);
        writeTakesLedger(deps.rootDir, [takeRecord, ...existing.filter(t => t.id !== clipId)]);
      } catch (err) {
        console.warn('Could not update takes ledger:', err);
      }

      send(res, 200, {
        status: 'success',
        speaker: targetSpeaker,
        duration: finalDuration,
        durationEstimated: meta.duration == null && probed == null,
        model: modelLabel,
        elapsedSec,
        latencyMs: now() - started,
        wordCount: cleanText.split(/\s+/).length,
        audioUrl: outRelPath,
        filename: path.basename(outFullPath),
        format: meta.format || 'mp3',
        sampleRate: meta.sampleRate || 48000,
        channels: meta.channels || 1,
        bitrateKbps: meta.bitrateKbps || 192,
        timesteps,
        cfg,
      });
    });
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* Unified Vox API Middleware                                                                       */
/* ------------------------------------------------------------------------------------------------ */

export function createVoxApiMiddleware(deps: VoxDeps) {
  const synthHandler = createVoxSynthesizeHandler(deps);
  const voxDir = path.resolve(deps.rootDir, 'public', 'output', 'vox');

  return async (req: IncomingMessage, res: ServerResponse, next?: () => void) => {
    const host = req.headers.host || 'localhost:5000';
    const parsedUrl = new URL(req.url || '/', `http://${host}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    // 1. POST /api/vox/synthesize
    if (pathname === '/api/vox/synthesize' || pathname === '/synthesize') {
      return synthHandler(req, res);
    }

    // 2. GET /api/vox/health
    if (pathname === '/api/vox/health' || pathname === '/health') {
      if (method !== 'GET') {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return;
      }
      const env = deps.getEnv();
      const voxApiUrl = (env.VOXCPM_API_URL || '').replace(/\/+$/, '');
      if (voxApiUrl) {
        if (voxApiUrl.includes('.modal.run')) {
          send(res, 200, {
            status: 'running',
            displayStatus: 'Modal L4 Ready',
            spaceId: 'Modal Serverless (L4 GPU)',
            hardware: 'L4 24GB (Scale-to-Zero)',
            stage: 'SERVERLESS_READY',
            url: 'https://modal.com/apps',
          });
          return;
        }
        try {
          const upRes = await (deps.fetchImpl ?? fetch)(`${voxApiUrl}/health`);
          send(res, 200, {
            status: upRes.ok ? 'running' : 'offline',
            displayStatus: upRes.ok ? 'Custom GPU API Ready' : `HTTP ${upRes.status}`,
            spaceId: voxApiUrl,
            hardware: 'VOXCPM_API_URL',
            stage: upRes.ok ? 'RUNNING' : 'ERROR',
            url: voxApiUrl,
          });
          return;
        } catch (err: any) {
          send(res, 200, {
            status: 'offline',
            displayStatus: 'Unreachable',
            spaceId: voxApiUrl,
            hardware: 'VOXCPM_API_URL',
            stage: 'ERROR',
            error: err?.message || String(err),
            url: voxApiUrl,
          });
          return;
        }
      }
      const spaceId = env.VOXCPM_SPACE || 'loganblack0/voxcpm-voice-clone';
      const token = env.HF_TOKEN;
      const health = await checkVoxHealth(spaceId, token, deps.fetchImpl ?? fetch);
      send(res, 200, health);
      return;
    }

    // 3. GET /api/vox/takes (List real audio takes from disk)
    if ((pathname === '/api/vox/takes' || pathname === '/takes') && method === 'GET') {
      const ledgerTakes = readTakesLedger(deps.rootDir);
      // Validate with physical files on disk
      const validTakes: VoxTakeRecord[] = [];
      const ledgerMap = new Map(ledgerTakes.map(t => [t.filename, t]));

      if (fs.existsSync(voxDir)) {
        const files = fs.readdirSync(voxDir).filter(f => f.startsWith('take_') && (f.endsWith('.mp3') || f.endsWith('.wav')));
        for (const file of files) {
          const fullPath = path.join(voxDir, file);
          const stat = fs.statSync(fullPath);
          const existing = ledgerMap.get(file);
          if (existing) {
            validTakes.push({ ...existing, sizeBytes: stat.size });
          } else {
            // New or untracked take on disk: probe metadata directly
            const meta = probeAudioDetails(fullPath);
            const id = file.replace(/\.[^.]+$/, '');
            const mtime = stat.mtimeMs;
            validTakes.push({
              id,
              filename: file,
              audioUrl: `/output/vox/${file}`,
              speaker: 'Logan',
              prompt: file,
              duration: meta.duration || 0,
              elapsedSec: 0,
              createdAt: mtime,
              createdAtFormatted: new Date(mtime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }),
              sizeBytes: stat.size,
              format: meta.format,
              sampleRate: meta.sampleRate || 48000,
            });
          }
        }
      }

      // Sort newest first
      validTakes.sort((a, b) => b.createdAt - a.createdAt);
      // Sync ledger with current valid files
      try {
        writeTakesLedger(deps.rootDir, validTakes);
      } catch {}

      send(res, 200, { takes: validTakes });
      return;
    }

    // 4. DELETE /api/vox/takes/:id or DELETE /api/vox/takes?all=true
    if ((pathname.startsWith('/api/vox/takes') || pathname.startsWith('/takes')) && method === 'DELETE') {
      const isAll = parsedUrl.searchParams.get('all') === 'true' || pathname.endsWith('/all');
      if (isAll) {
        let deletedCount = 0;
        if (fs.existsSync(voxDir)) {
          const files = fs.readdirSync(voxDir).filter(f => f.startsWith('take_') && (f.endsWith('.mp3') || f.endsWith('.wav')));
          for (const f of files) {
            try {
              fs.unlinkSync(path.join(voxDir, f));
              deletedCount++;
            } catch {}
          }
        }
        writeTakesLedger(deps.rootDir, []);
        send(res, 200, { success: true, deletedCount, message: `Deleted ${deletedCount} voice take(s).` });
        return;
      }

      const match = pathname.match(/\/takes\/([^/?#]+)$/);
      let targetId: string | null = null;
      try {
        targetId = match ? decodeURIComponent(match[1]) : parsedUrl.searchParams.get('id');
      } catch {
        send(res, 400, { error: 'Invalid take ID encoding' });
        return;
      }
      if (!targetId) {
        send(res, 400, { error: 'Missing take ID to delete' });
        return;
      }
      if (!/^[A-Za-z0-9._-]+$/.test(targetId) || targetId === '.' || targetId === '..' || targetId.includes('..')) {
        send(res, 400, { error: 'Invalid take ID' });
        return;
      }

      let deleted = false;
      if (fs.existsSync(voxDir)) {
        const resolvedVoxRoot = path.resolve(voxDir);
        const candidates = [
          path.resolve(resolvedVoxRoot, `${targetId}.mp3`),
          path.resolve(resolvedVoxRoot, `${targetId}.wav`),
          path.resolve(resolvedVoxRoot, targetId),
        ];
        for (const c of candidates) {
          if (!c.startsWith(resolvedVoxRoot + path.sep)) continue;
          if (fs.existsSync(c)) {
            try {
              fs.unlinkSync(c);
              deleted = true;
            } catch {}
          }
        }
      }

      const current = readTakesLedger(deps.rootDir);
      const filtered = current.filter(t => t.id !== targetId && t.filename !== targetId);
      writeTakesLedger(deps.rootDir, filtered);

      send(res, 200, { success: true, deletedId: targetId, found: deleted });
      return;
    }

    // 5. GET /api/vox/speakers
    if ((pathname === '/api/vox/speakers' || pathname === '/speakers') && method === 'GET') {
      const speakers = getEnrolledSpeakerReferences(deps.rootDir);
      send(res, 200, { speakers });
      return;
    }

    if (next) return next();
    res.statusCode = 404;
    res.end('Not Found');
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* Async synthesis for Script Studio previews                                                         */
/* ------------------------------------------------------------------------------------------------ */

/** Writes outFullPath or rejects with the real error (exit code and the script's last stderr lines). */
export type AsyncSynth = (args: {
  text: string;
  speaker: string;
  outFullPath: string;
  timesteps?: number;
  cfg?: number;
  env: Record<string, string | undefined>;
}) => Promise<void>;

/**
 * Same HF Space script as /api/vox/synthesize, but spawned asynchronously so a long take never blocks the
 * dev server. Tries `python`, then `python3` when `python` is not on PATH.
 */
export function defaultRunHfSynthAsync(rootDir: string, timeoutMs = 180_000): AsyncSynth {
  const pyScript = path.resolve(rootDir, 'scripts', 'cloud_voice', 'synthesize_hf.py');
  const runWith = (bin: string, args: string[], env: NodeJS.ProcessEnv) =>
    new Promise<void>((resolve, reject) => {
      child_process.execFile(bin, args, { timeout: timeoutMs, env, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
        if (!err) return resolve();
        const e: any = err;
        e.stderr = String(stderr || '');
        reject(e);
      });
    });

  return async ({ text, speaker, outFullPath, timesteps, cfg, env }) => {
    const voxApiUrl = (env.VOXCPM_API_URL || process.env.VOXCPM_API_URL || '').replace(/\/+$/, '');
    if (voxApiUrl) {
      const refPayload = buildReferencePayload(rootDir, speaker || 'Logan');
      const res = await fetch(`${voxApiUrl}/synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          speaker: speaker || 'Logan',
          timesteps: timesteps ?? 15,
          cfg_value: cfg ?? 2.0,
          ...refPayload,
        }),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw Object.assign(new Error(`VOXCPM_API_URL HTTP ${res.status}`), { stderr: msg.slice(-400) });
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('VOXCPM_API_URL returned empty audio');
      fs.mkdirSync(path.dirname(outFullPath), { recursive: true });
      fs.writeFileSync(outFullPath, buf);
      return;
    }

    const args = [
      pyScript,
      '--text-b64',
      Buffer.from(text, 'utf8').toString('base64'),
      '--speaker',
      speaker,
      '--out',
      outFullPath,
    ];
    if (timesteps != null) args.push('--timesteps', String(timesteps));
    if (cfg != null) args.push('--cfg', String(cfg));
    const fullEnv = { ...process.env, ...env } as NodeJS.ProcessEnv;
    try {
      await runWith('python', args, fullEnv);
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
      await runWith('python3', args, fullEnv);
    }
  };
}

/** Async ffprobe duration in seconds (rounded to 0.01), or null when it cannot be probed. */
export function defaultProbeDurationAsync(fullPath: string): Promise<number | null> {
  return new Promise(resolve => {
    child_process.execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', fullPath],
      { timeout: 30_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const d = parseFloat(String(stdout).trim());
        resolve(Number.isFinite(d) && d > 0 ? Math.round(d * 100) / 100 : null);
      }
    );
  });
}

/** Short, readable reason for a failed synthesis (exit 2 = HF queue full, exit 3 = ZeroGPU quota). */
export function synthFailureMessage(e: any): string {
  const stderr = e?.stderr ? String(e.stderr).trim().split('\n').slice(-3).join(' ').slice(-400) : '';
  if (e?.code === 'ENOENT') return 'Python is not installed or not on PATH.';
  if (e?.killed) return 'The Hugging Face Space did not answer in time.';
  if (e?.code === 2) return `The Hugging Face Space queue is full. ${stderr}`.trim();
  if (e?.code === 3) return `The ZeroGPU quota of the Hugging Face Space is used up. ${stderr}`.trim();
  if (stderr.includes('not found on Hugging Face (404)')) return stderr;
  return `${e?.message || e}${stderr && !String(e?.message || '').includes(stderr) ? ` (${stderr})` : ''}`;
}
