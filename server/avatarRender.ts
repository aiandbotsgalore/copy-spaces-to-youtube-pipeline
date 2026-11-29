import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AvatarRenderRequestSchema,
  AvatarJobResponseSchema,
  AvatarAssetsResponseSchema,
  AvatarRenderHistoryResponseSchema,
  type AvatarRenderRequest,
  type AvatarJobResponse,
  type AvatarPortraitAsset,
  type AvatarAudioAsset,
  type AvatarRenderRecord,
} from '../utils/contracts/avatarRender';
import { getVastAvatarManager } from './vastAvatarManager';

export { type AvatarRenderRequest, type AvatarJobResponse };

const execFileAsync = promisify(execFile);

export class AvatarRenderInputError extends Error {
  statusCode: number;
  code?: string;
  constructor(message: string, statusCode = 400, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Normalize and validate UI state at the API boundary using strict Zod contract. */
export function normalizeAvatarRenderRequest(input: unknown): AvatarRenderRequest {
  try {
    return AvatarRenderRequestSchema.parse(input);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      const firstIssue = err.issues[0];
      const issuePath = firstIssue?.path?.join('.') || 'payload';
      throw new AvatarRenderInputError(`${issuePath}: ${firstIssue?.message || 'Invalid avatar render request'}`);
    }
    throw new AvatarRenderInputError(err?.message || 'Invalid avatar render request');
  }
}

function readJsonBody(req: any, maxBytes = 25 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) fail(new AvatarRenderInputError('Avatar render payload exceeds the 25MB limit.'));
      else chunks.push(buffer);
    });
    req.on('error', fail);
    req.on('end', () => {
      if (settled) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        const parsed = raw ? JSON.parse(raw) : {};
        settled = true;
        resolve(parsed);
      } catch {
        fail(new AvatarRenderInputError('Avatar render payload must be valid JSON.'));
      }
    });
  });
}

function sendJson(res: any, statusCode: number, body: Record<string, unknown>): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function findBinary(name: string): string {
  const isWindows = process.platform === 'win32';
  const binName = isWindows ? `${name}.exe` : name;
  const userProfile = process.env.USERPROFILE || 'C:\\Users\\Logan';
  const candidates = [
    name,
    path.join(userProfile, 'Downloads', 'ffmpeg-7.1.1-essentials_build', 'bin', binName),
    path.join(userProfile, 'Documents', 'twitterspacedownloader', 'bin', binName),
    path.join(userProfile, '.vscode', 'extensions', 'kilocode.kilo-code-7.5.6-win32-x64', 'bin', binName),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return name;
}

async function runFfmpeg(args: string[], cwd: string): Promise<void> {
  const binary = findBinary('ffmpeg');
  try {
    await execFileAsync(binary, args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  } catch (error: any) {
    const detail = String(error?.stderr || error?.message || 'FFmpeg failed').trim().slice(-1200);
    throw new Error(`FFmpeg processing failed: ${detail}`);
  }
}

async function probeDuration(file: string, cwd: string): Promise<number | null> {
  const binary = findBinary('ffprobe');
  try {
    const result = await execFileAsync(binary, [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', file,
    ], { cwd, maxBuffer: 64 * 1024 });
    const duration = Number(result.stdout.trim());
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  } catch {
    return null;
  }
}

async function probeVideoResolution(file: string, cwd: string): Promise<string | null> {
  const binary = findBinary('ffprobe');
  try {
    const result = await execFileAsync(binary, [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
      '-of', 'csv=s=x:p=0', file,
    ], { cwd, maxBuffer: 64 * 1024 });
    const val = result.stdout.trim();
    return /^\d+x\d+$/.test(val) ? val : null;
  } catch {
    return null;
  }
}

function resolutionFor(
  aspectRatio: AvatarRenderRequest['aspectRatio'],
  renderQuality: AvatarRenderRequest['renderQuality'] = 'standard'
): { width: number; height: number; label: string } {
  const isDraft = renderQuality === 'draft';
  if (aspectRatio === '9-16') return isDraft ? { width: 720, height: 1280, label: '720x1280' } : { width: 1080, height: 1920, label: '1080x1920' };
  if (aspectRatio === '1-1') return isDraft ? { width: 720, height: 720, label: '720x720' } : { width: 1080, height: 1080, label: '1080x1080' };
  return isDraft ? { width: 1280, height: 720, label: '1280x720' } : { width: 1920, height: 1080, label: '1920x1080' };
}

function resolvePublicFile(urlOrPath: string, rootDir: string): string | null {
  const raw = urlOrPath.trim();
  if (!raw) return null;
  let clean = raw;
  try {
    clean = decodeURIComponent(raw);
  } catch {}
  const rel = clean.replace(/^\/+/, '');
  const candidate1 = path.resolve(rootDir, rel);
  if (fs.existsSync(candidate1)) return candidate1;
  const candidate2 = path.resolve(rootDir, 'public', rel);
  if (fs.existsSync(candidate2)) return candidate2;
  return null;
}

function avatarAssetFor(personaId: string, rootDir: string): string {
  const avatarsDir = path.resolve(rootDir, 'public/avatars');
  if (fs.existsSync(avatarsDir)) {
    const directCandidates = [
      path.join(avatarsDir, `${personaId}.jpg`),
      path.join(avatarsDir, `${personaId}.jpeg`),
      path.join(avatarsDir, `${personaId}.png`),
      path.join(avatarsDir, `${personaId}.webp`),
    ];
    const direct = directCandidates.find(c => fs.existsSync(c));
    if (direct) return direct;
    const anyFile = fs.readdirSync(avatarsDir).find(f => /\.(jpg|jpeg|png|webp)$/i.test(f));
    if (anyFile) return path.join(avatarsDir, anyFile);
  }
  throw new Error('No avatar portrait is available under public/avatars.');
}

function formatAssetTitle(filename: string): string {
  return filename
    .replace(/\.[^/.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

function encodeUrlPath(segments: string[]): string {
  return '/' + segments.map(s => encodeURIComponent(s)).join('/');
}

/** Local FFmpeg compositor for zero-GPU rapid layout & framing draft preview (25 FPS, clean portrait). */
async function renderLocalFallback(request: AvatarRenderRequest, rootDir: string): Promise<AvatarJobResponse> {
  const jobId = `job_avatar_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const resolution = resolutionFor(request.aspectRatio, request.renderQuality);
  const outDir = path.resolve(rootDir, 'public/output/episodes');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${jobId}.mp4`);

  // Resolve Avatar Portrait Image
  let avatarPath = '';
  let tempImg: string | null = null;
  if (request.avatarBase64) {
    const rawImg = request.avatarBase64.replace(/^data:image\/[a-z0-9+]+;base64,/, '');
    tempImg = path.join(outDir, `${jobId}_custom_avatar.jpg`);
    fs.writeFileSync(tempImg, Buffer.from(rawImg, 'base64'));
    avatarPath = tempImg;
  } else if (request.avatarImagePath || request.avatarUrl) {
    avatarPath = resolvePublicFile(request.avatarImagePath || request.avatarUrl || '', rootDir) || '';
  }
  if (!avatarPath || !fs.existsSync(avatarPath)) {
    avatarPath = avatarAssetFor(request.personaId, rootDir);
  }

  // Resolve Driving Audio File
  let audioPath = '';
  let tempAudio: string | null = null;
  if (request.audioBase64) {
    const rawAudio = request.audioBase64.replace(/^data:audio\/[a-z0-9+]+;base64,/, '');
    tempAudio = path.join(outDir, `${jobId}_custom_audio.wav`);
    fs.writeFileSync(tempAudio, Buffer.from(rawAudio, 'base64'));
    audioPath = tempAudio;
  } else if (request.audioUrl || request.audioPath) {
    audioPath = resolvePublicFile(request.audioUrl || request.audioPath || '', rootDir) || '';
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    const preferred = [
      path.resolve(rootDir, 'public/speaker_samples/Logan/avatar_10_15s/logan_sample_01_intro.wav'),
      path.resolve(rootDir, 'public/speaker_samples/Logan/master_reference.wav'),
    ];
    for (const candidate of preferred) {
      if (fs.existsSync(candidate)) {
        audioPath = candidate;
        break;
      }
    }
    if (!audioPath) {
      const voxDir = path.resolve(rootDir, 'public/output/vox');
      if (fs.existsSync(voxDir)) {
        const anyAudio = fs.readdirSync(voxDir).find(f => /\.(mp3|wav)$/i.test(f));
        if (anyAudio) audioPath = path.join(voxDir, anyAudio);
      }
    }
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error('No driving audio track is available.');
  }

  const swayPixels = Math.round(request.headSwayAmplitude * 1.4);
  const zoom = request.cropFraming === 'close-up' ? 1.16 : request.cropFraming === 'wide' ? 1.01 : 1.06;
  const filter = [
    `[0:v]scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=increase,crop=${resolution.width}:${resolution.height},`,
    `zoompan=z='min(zoom+0.001,${zoom.toFixed(3)})':d=1:x='iw/2-(iw/zoom/2)+sin(on/20)*${swayPixels}':y='ih/2-(ih/zoom/2)+cos(on/24)*${Math.round(swayPixels * 0.4)}':s=${resolution.width}x${resolution.height}:fps=25[v]`,
  ].join('');

  const trimArgs = request.durationSec ? ['-t', String(request.durationSec)] : [];

  try {
    await runFfmpeg([
      '-y', '-loop', '1', '-i', avatarPath,
      ...trimArgs,
      '-i', audioPath,
      '-filter_complex', filter, '-map', '[v]', '-map', '1:a',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '20',
      '-r', '25', '-c:a', 'aac', '-b:a', '192k', '-shortest', outFile,
    ], rootDir);
  } finally {
    try { if (tempImg && fs.existsSync(tempImg)) fs.unlinkSync(tempImg); } catch {}
    try { if (tempAudio && fs.existsSync(tempAudio)) fs.unlinkSync(tempAudio); } catch {}
  }

  const durationSec = await probeDuration(outFile, rootDir);
  const createdAt = new Date().toISOString();
  const metadataFile = path.join(outDir, `${jobId}.json`);
  fs.writeFileSync(metadataFile, JSON.stringify({
    jobId,
    request,
    engine: 'Local FFmpeg Draft (Zero-GPU Preview)',
    resolution: resolution.label,
    fps: 25,
    durationSec,
    createdAt,
  }, null, 2));

  return AvatarJobResponseSchema.parse({
    ok: true,
    renderMode: 'Local FFmpeg Draft (Zero-GPU Preview)',
    warning: 'Neural avatar engine was bypassed; this preview used the local framing compositor.',
    jobId,
    resolution: resolution.label,
    fps: 25,
    durationSec,
    createdAt,
    videoUrl: `/output/episodes/${jobId}.mp4`,
    metadataUrl: `/output/episodes/${jobId}.json`,
    appliedParameters: request,
  });
}

/** Dispatches audio-to-motion to remote JoyVASA worker (Vast.ai or Modal), then muxes untouched local studio audio. */
async function renderRemoteLivePortrait(
  request: AvatarRenderRequest,
  rootDir: string,
  options: {
    endpointUrl: string;
    healthUrl?: string;
    authBearer?: string;
    renderModeLabel: string;
    onActivity?: () => void;
    onRenderStage?: (step: 1 | 2 | 3, label: string) => void;
  }
): Promise<AvatarJobResponse> {
  const jobId = `job_avatar_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const outDir = path.resolve(rootDir, 'public/output/episodes');
  fs.mkdirSync(outDir, { recursive: true });

  let tempCustomAvatar: string | null = null;
  let tempCustomAudio: string | null = null;
  let temp16kWav: string | null = null;
  let tempRawVideo: string | null = null;

  try {
    // 1. Resolve Avatar Portrait Image to base64
    let avatarBase64 = '';
    if (request.avatarBase64 && request.avatarBase64.length > 100) {
      avatarBase64 = request.avatarBase64;
    } else {
      let resolvedImgPath = '';
      if (request.avatarImagePath || request.avatarUrl) {
        resolvedImgPath = resolvePublicFile(request.avatarImagePath || request.avatarUrl || '', rootDir) || '';
      }
      if (!resolvedImgPath || !fs.existsSync(resolvedImgPath)) {
        resolvedImgPath = avatarAssetFor(request.personaId, rootDir);
      }
      const buf = fs.readFileSync(resolvedImgPath);
      avatarBase64 = `data:image/jpeg;base64,${buf.toString('base64')}`;
    }

    // 2. Resolve Driving Audio track on local disk
    let resolvedAudioPath = '';
    if (request.audioBase64 && request.audioBase64.length > 100) {
      const rawAudio = request.audioBase64.replace(/^data:audio\/[a-z0-9+]+;base64,/, '');
      tempCustomAudio = path.join(outDir, `${jobId}_input_audio.wav`);
      fs.writeFileSync(tempCustomAudio, Buffer.from(rawAudio, 'base64'));
      resolvedAudioPath = tempCustomAudio;
    } else if (request.audioUrl || request.audioPath) {
      resolvedAudioPath = resolvePublicFile(request.audioUrl || request.audioPath || '', rootDir) || '';
    }
    if (!resolvedAudioPath || !fs.existsSync(resolvedAudioPath)) {
      const preferred = [
        path.resolve(rootDir, 'public/speaker_samples/Logan/avatar_10_15s/logan_sample_01_intro.wav'),
        path.resolve(rootDir, 'public/speaker_samples/Logan/master_reference.wav'),
      ];
      for (const candidate of preferred) {
        if (fs.existsSync(candidate)) {
          resolvedAudioPath = candidate;
          break;
        }
      }
      if (!resolvedAudioPath) {
        const voxDir = path.resolve(rootDir, 'public/output/vox');
        if (fs.existsSync(voxDir)) {
          const anyAudio = fs.readdirSync(voxDir).find(f => /\.(mp3|wav)$/i.test(f));
          if (anyAudio) resolvedAudioPath = path.join(voxDir, anyAudio);
        }
      }
    }
    if (!resolvedAudioPath || !fs.existsSync(resolvedAudioPath)) {
      throw new Error('No driving audio track is available.');
    }

    // 3. Step 1: Pre-condition lightweight 16 kHz mono WAV strictly for JoyVASA motion extraction
    options.onRenderStage?.(1, '1. Prepping 16kHz Audio');
    temp16kWav = path.join(outDir, `${jobId}_16k_motion_drive.wav`);
    const trimArgs = request.durationSec ? ['-t', String(request.durationSec)] : [];
    await runFfmpeg([
      '-y',
      '-i', resolvedAudioPath,
      ...trimArgs,
      '-ar', '16000',
      '-ac', '1',
      '-c:a', 'pcm_s16le',
      temp16kWav,
    ], rootDir);

    const buf16k = fs.readFileSync(temp16kWav);
    const audio16kBase64 = `data:audio/wav;base64,${buf16k.toString('base64')}`;

    // 4. Step 2: Dispatch to Remote JoyVASA + LivePortrait GPU
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.authBearer) {
      headers['Authorization'] = `Bearer ${options.authBearer}`;
    }

    const payload = {
      avatarBase64,
      audioBase64: audio16kBase64,
      aspectRatio: request.aspectRatio,
      cropFraming: request.cropFraming,
      lipSyncTightness: request.lipSyncTightness,
      headSwayAmplitude: request.headSwayAmplitude,
      microExpressionScale: request.microExpressionScale,
      renderQuality: request.renderQuality,
    };

    options.onRenderStage?.(2, '2. JoyVASA + LivePortrait GPU');

    const response = await fetch(options.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300_000),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Avatar render worker returned HTTP ${response.status}: ${errText.slice(0, 500)}`);
    }

    if (options.onActivity) {
      options.onActivity();
    }

    // 5. Receive raw video stream and write to temporary un-muxed file
    tempRawVideo = path.join(outDir, `${jobId}.raw.mp4`);
    const finalOutFile = path.join(outDir, `${jobId}.mp4`);

    const arrayBuf = await response.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength < 1024) {
      throw new Error('Avatar render worker returned an empty or corrupt video buffer.');
    }
    fs.writeFileSync(tempRawVideo, Buffer.from(arrayBuf));

    // 6. Step 3: Local Audio Stream-Copy Muxing in Local FFmpeg
    options.onRenderStage?.(3, '3. Local 48kHz Audio Muxing');
    await runFfmpeg([
      '-y',
      '-i', tempRawVideo,
      ...trimArgs,
      '-i', resolvedAudioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-shortest',
      '-movflags', '+faststart',
      finalOutFile,
    ], rootDir);

    const probedDuration = await probeDuration(finalOutFile, rootDir);
    const durationSec = probedDuration ?? (parseFloat(response.headers.get('x-avatar-duration') || '') || null);
    const elapsedSec = parseFloat(response.headers.get('x-avatar-elapsed') || '') || undefined;
    const resolution = response.headers.get('x-avatar-resolution') || resolutionFor(request.aspectRatio, request.renderQuality).label;
    const renderMode = response.headers.get('x-avatar-render-mode') || options.renderModeLabel;
    const createdAt = new Date().toISOString();

    const metadataFile = path.join(outDir, `${jobId}.json`);
    fs.writeFileSync(metadataFile, JSON.stringify({
      jobId,
      request,
      engine: renderMode,
      resolution,
      fps: 25,
      durationSec,
      elapsedSec,
      createdAt,
    }, null, 2));

    return AvatarJobResponseSchema.parse({
      ok: true,
      jobId,
      videoUrl: `/output/episodes/${jobId}.mp4`,
      metadataUrl: `/output/episodes/${jobId}.json`,
      resolution,
      fps: 25,
      durationSec,
      elapsedSec,
      createdAt,
      renderMode,
      appliedParameters: request,
    });
  } finally {
    try { if (tempCustomAvatar && fs.existsSync(tempCustomAvatar)) fs.unlinkSync(tempCustomAvatar); } catch {}
    try { if (tempCustomAudio && fs.existsSync(tempCustomAudio)) fs.unlinkSync(tempCustomAudio); } catch {}
    try { if (temp16kWav && fs.existsSync(temp16kWav)) fs.unlinkSync(temp16kWav); } catch {}
    try { if (tempRawVideo && fs.existsSync(tempRawVideo)) fs.unlinkSync(tempRawVideo); } catch {}
  }
}

/** Scans real local portraits (`public/avatars/`) and real audio tracks (`public/speaker_samples/`, `public/output/vox/`). */
export function createAvatarAssetsMiddleware(options: { rootDir: string }) {
  return async (req: any, res: any, next?: () => void) => {
    const url = new URL(req.url || '', 'http://localhost:5000');
    const pathname = url.pathname.replace(/^\/api\/avatar\/assets(?=\/|$)/, '') || '/';
    if (req.method !== 'GET' || (pathname !== '/' && pathname !== '')) {
      if (next) return next();
      sendJson(res, 405, { ok: false, message: 'Method not allowed' });
      return;
    }

    try {
      const portraits: AvatarPortraitAsset[] = [];
      const avatarsDir = path.resolve(options.rootDir, 'public/avatars');
      if (fs.existsSync(avatarsDir)) {
        const files = fs.readdirSync(avatarsDir)
          .filter(f => /\.(jpg|jpeg|png|webp)$/i.test(f))
          .sort((a, b) => {
            if (a.toLowerCase().startsWith('logan')) return -1;
            if (b.toLowerCase().startsWith('logan')) return 1;
            return a.localeCompare(b);
          });
        for (const f of files) {
          const full = path.join(avatarsDir, f);
          const stat = fs.statSync(full);
          if (!stat.isFile() || stat.size <= 0) continue;
          const id = f.replace(/\.[^/.]+$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
          portraits.push({
            id,
            name: formatAssetTitle(f),
            avatarUrl: encodeUrlPath(['avatars', f]),
            fileSizeBytes: stat.size,
          });
        }
      }

      const audioCandidates: Array<{
        id: string;
        name: string;
        category: 'vox' | 'sample';
        speaker?: string;
        url: string;
        absPath: string;
        fileSizeBytes: number;
        sortKey: number;
      }> = [];

      // 1. Real Logan microphone samples (`public/speaker_samples/Logan/**`), filtered to 10-15s
      const loganSamplesRoot = path.resolve(options.rootDir, 'public/speaker_samples/Logan');
      if (fs.existsSync(loganSamplesRoot)) {
        const walkLoganSamples = (dir: string, segs: string[]) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walkLoganSamples(full, [...segs, entry.name]);
            } else if (entry.isFile() && /\.(wav|mp3)$/i.test(entry.name)) {
              const stat = fs.statSync(full);
              if (stat.size <= 0) continue;
              const isCuratedSample = segs.includes('avatar_10_15s');
              const cleanTitle = formatAssetTitle(entry.name).replace(/^Logan\s+/i, '');
              const orderMatch = entry.name.match(/(\d{2})/);
              const orderTiebreak = orderMatch ? (100 - parseInt(orderMatch[1], 10)) * 1_000_000 : stat.mtimeMs;
              audioCandidates.push({
                id: `sample_${['logan', ...segs, entry.name].join('_').replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase()}`,
                name: `Logan — ${cleanTitle}`,
                category: 'sample',
                speaker: 'Logan',
                url: encodeUrlPath(['speaker_samples', 'Logan', ...segs, entry.name]),
                absPath: full,
                fileSizeBytes: stat.size,
                sortKey: isCuratedSample ? 3_000_000_000_000 + orderTiebreak : 2_000_000_000_000 + stat.mtimeMs,
              });
            }
          }
        };
        walkLoganSamples(loganSamplesRoot, []);
      }

      // 2. Clean 10-15s Logan Vox takes (`public/output/vox/*`)
      const voxDir = path.resolve(options.rootDir, 'public/output/vox');
      if (fs.existsSync(voxDir)) {
        const takeMetaMap = new Map<string, { speaker?: string; prompt?: string; duration?: number }>();
        const takesJsonPath = path.join(voxDir, 'takes.json');
        if (fs.existsSync(takesJsonPath)) {
          try {
            const rawTakes = JSON.parse(fs.readFileSync(takesJsonPath, 'utf-8'));
            if (Array.isArray(rawTakes)) {
              for (const t of rawTakes) {
                if (t && typeof t.filename === 'string') {
                  takeMetaMap.set(t.filename, {
                    speaker: typeof t.speaker === 'string' ? t.speaker : undefined,
                    prompt: typeof t.prompt === 'string' ? t.prompt : undefined,
                    duration: typeof t.duration === 'number' ? t.duration : undefined,
                  });
                }
              }
            }
          } catch {}
        }

        const voxFiles = fs.readdirSync(voxDir)
          .filter(f => /\.(wav|mp3)$/i.test(f) && !/^test_|^hf_test|^voxcpm2_cloud|^live_logan_test/i.test(f))
          .map(f => {
            const full = path.join(voxDir, f);
            const stat = fs.statSync(full);
            const meta = takeMetaMap.get(f);
            return { f, full, stat, meta };
          })
          .filter(x => {
            if (!x.stat.isFile() || x.stat.size <= 0) return false;
            const speaker = x.meta?.speaker || '';
            const isLogan = speaker.toLowerCase() === 'logan' || /logan/i.test(x.f);
            if (!isLogan) return false;
            const prompt = (x.meta?.prompt || '').toLowerCase();
            if (prompt.includes('verification take')) return false;
            if (x.meta?.duration !== undefined && (x.meta.duration < 10 || x.meta.duration > 15)) {
              return false;
            }
            return true;
          })
          .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
          .slice(0, 20);

        for (const { f, full, stat } of voxFiles) {
          audioCandidates.push({
            id: `vox_${f.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase()}`,
            name: `Logan Vox — ${formatAssetTitle(f)}`,
            category: 'vox',
            speaker: 'Logan',
            url: encodeUrlPath(['output', 'vox', f]),
            absPath: full,
            fileSizeBytes: stat.size,
            sortKey: stat.mtimeMs,
          });
        }
      }

      audioCandidates.sort((a, b) => b.sortKey - a.sortKey);

      // Probe real durations and strictly enforce 10.0s <= duration <= 15.0s for Avatar Studio driving audio
      const audioFiles: AvatarAudioAsset[] = [];
      for (let i = 0; i < audioCandidates.length; i += 5) {
        const chunk = audioCandidates.slice(i, i + 5);
        const probed = await Promise.all(
          chunk.map(async item => {
            const dur = await probeDuration(item.absPath, options.rootDir);
            if (!dur || dur < 10 || dur > 15) return null;
            return {
              id: item.id,
              name: item.name,
              category: item.category,
              ...(item.speaker ? { speaker: item.speaker } : {}),
              url: item.url,
              durationSec: Math.round(dur * 10) / 10,
              fileSizeBytes: item.fileSizeBytes,
            } as AvatarAudioAsset;
          })
        );
        for (const p of probed) {
          if (p) audioFiles.push(p);
        }
      }

      const payload = AvatarAssetsResponseSchema.parse({
        ok: true,
        portraits,
        audioFiles,
      });
      sendJson(res, 200, payload);
    } catch (err: any) {
      sendJson(res, 500, { ok: false, message: err?.message || 'Failed listing local avatar assets.' });
    }
  };
}

/** Lists and deletes real rendered `.mp4` episodes in `public/output/episodes/`. */
export function createAvatarRendersMiddleware(options: { rootDir: string }) {
  return async (req: any, res: any, next?: () => void) => {
    const url = new URL(req.url || '', 'http://localhost:5000');
    const relPath = url.pathname.replace(/^\/api\/avatar\/renders(?=\/|$)/, '') || '/';
    const episodesDir = path.resolve(options.rootDir, 'public/output/episodes');

    if (req.method === 'GET' && (relPath === '/' || relPath === '')) {
      try {
        const renders: AvatarRenderRecord[] = [];
        if (fs.existsSync(episodesDir)) {
          const mp4Files = fs.readdirSync(episodesDir)
            .filter(f => /\.mp4$/i.test(f) && !/\.raw\.mp4$/i.test(f))
            .map(f => {
              const full = path.join(episodesDir, f);
              const stat = fs.statSync(full);
              return { f, full, stat };
            })
            .filter(x => x.stat.isFile() && x.stat.size > 0)
            .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
            .slice(0, 30);

          for (const { f, full, stat } of mp4Files) {
            const jobId = f.replace(/\.mp4$/i, '');
            const metaPath = path.join(episodesDir, `${jobId}.json`);
            let meta: any = null;
            if (fs.existsSync(metaPath)) {
              try {
                meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
              } catch {}
            }

            const durationSec = typeof meta?.durationSec === 'number' && meta.durationSec > 0
              ? Math.round(meta.durationSec * 10) / 10
              : await probeDuration(full, options.rootDir);
            const resolution = typeof meta?.resolution === 'string' && meta.resolution
              ? meta.resolution
              : (await probeVideoResolution(full, options.rootDir)) || '1920x1080';

            renders.push({
              jobId,
              videoUrl: encodeUrlPath(['output', 'episodes', f]),
              resolution,
              fps: Number.isFinite(Number(meta?.fps)) ? Number(meta.fps) : 25,
              durationSec: durationSec ?? null,
              renderMode: typeof meta?.engine === 'string' && meta.engine ? meta.engine : 'JoyVASA + LivePortrait MP4',
              ...(typeof meta?.elapsedSec === 'number' ? { elapsedSec: meta.elapsedSec } : {}),
              createdAt: typeof meta?.createdAt === 'string' ? meta.createdAt : stat.mtime.toISOString(),
              fileSizeBytes: stat.size,
              ...(typeof meta?.request?.personaName === 'string' ? { personaName: meta.request.personaName } : {}),
            });
          }
        }

        const payload = AvatarRenderHistoryResponseSchema.parse({
          ok: true,
          renders,
        });
        sendJson(res, 200, payload);
      } catch (err: any) {
        sendJson(res, 500, { ok: false, message: err?.message || 'Failed listing rendered episodes.' });
      }
      return;
    }

    if (req.method === 'DELETE') {
      const id = relPath.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
        sendJson(res, 400, { ok: false, message: 'Invalid render ID.' });
        return;
      }
      const mp4Path = path.join(episodesDir, `${id}.mp4`);
      const jsonPath = path.join(episodesDir, `${id}.json`);
      if (!fs.existsSync(mp4Path)) {
        sendJson(res, 404, { ok: false, message: `Render ${id} not found.` });
        return;
      }
      try { fs.unlinkSync(mp4Path); } catch (err: any) {
        sendJson(res, 500, { ok: false, message: err?.message || 'Failed deleting render.' });
        return;
      }
      if (fs.existsSync(jsonPath)) {
        try { fs.unlinkSync(jsonPath); } catch {}
      }
      sendJson(res, 200, { ok: true, deletedId: id });
      return;
    }

    if (next) return next();
    sendJson(res, 405, { ok: false, message: 'Use GET /api/avatar/renders or DELETE /api/avatar/renders/:id.' });
  };
}

export function createAvatarRenderHandler(options: { rootDir: string; getEnv: () => NodeJS.ProcessEnv }) {
  const vastManager = getVastAvatarManager(options.rootDir);
  let modalRenderStage: {
    active: boolean;
    stepIndex: 1 | 2 | 3;
    stepTotal: 3;
    stepLabel: string;
    startedAt: string;
  } | null = null;

  return async (req: any, res: any) => {
    const host = req.headers.host || 'localhost:5000';
    const parsedUrl = new URL(req.url || '', `http://${host}`);
    const action = parsedUrl.searchParams.get('action');

    // Engine Health Check
    if (req.method === 'GET' || action === 'status') {
      const env = options.getEnv();
      const vastSession = vastManager.getSession();
      const modalEndpoint = env.MODAL_LIVEPORTRAIT_ENDPOINT || env.LIVEPORTRAIT_API_URL || null;
      sendJson(res, 200, {
        ok: true,
        engine: 'joyvasa-liveportrait',
        defaultEngine: 'modal',
        status: modalEndpoint ? 'ready' : vastSession.status === 'ready' ? 'ready' : 'offline',
        modalConfigured: Boolean(modalEndpoint),
        modalEndpoint,
        modalActiveRender: modalRenderStage
          ? {
              ...modalRenderStage,
              elapsedSec: Math.max(0, Math.round((Date.now() - Date.parse(modalRenderStage.startedAt)) / 1000)),
            }
          : null,
        activeGpu: modalEndpoint ? 'Modal L40S' : vastSession.gpuName || null,
        pricePerHour: vastSession.pricePerHour || null,
        fps: 25,
        vastStatus: vastSession.status,
        endpoint: modalEndpoint || vastSession.endpointUrl || null,
      });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use POST /api/avatar/render or GET /api/avatar/render?action=status.' });
      return;
    }

    try {
      const input = await readJsonBody(req);
      const request = normalizeAvatarRenderRequest(input);
      const env = options.getEnv();

      // 1. Local draft preview mode
      if (request.engine === 'local') {
        const localResult = await renderLocalFallback(request, options.rootDir);
        sendJson(res, 200, localResult);
        return;
      }

      // 2. Vast.ai GPU Session primary mode
      if (request.engine === 'vast') {
        const session = vastManager.getSession();
        if (session.status !== 'ready' || !session.endpointUrl) {
          throw new AvatarRenderInputError(
            `Vast.ai GPU session is currently ${session.status}. Please click "Start Vast GPU" in Avatar Studio to start an active editing session.`,
            503,
            'VAST_SESSION_OFFLINE'
          );
        }

        try {
          const baseEndpoint = session.endpointUrl.replace(/\/render\/?$/, '').replace(/\/$/, '');
          const result = await renderRemoteLivePortrait(request, options.rootDir, {
            endpointUrl: `${baseEndpoint}/render`,
            healthUrl: `${baseEndpoint}/health`,
            authBearer: session.apiKey,
            renderModeLabel: session.gpuName ? `Vast.ai JoyVASA + LivePortrait (${session.gpuName})` : 'Vast.ai JoyVASA + LivePortrait',
            onActivity: () => vastManager.markActivity(),
            onRenderStage: (step, label) => vastManager.setRenderStage?.(step, label),
          });
          sendJson(res, 200, result);
          return;
        } catch (err: any) {
          console.warn('[AvatarRender] Vast.ai render error:', err);
          if (env.AVATAR_ALLOW_LOCAL_FALLBACK === '1') {
            const fallback = await renderLocalFallback(request, options.rootDir);
            sendJson(res, 200, {
              ...fallback,
              warning: `Vast.ai GPU render failed (${err?.message || 'unreachable'}). Using local draft preview.`,
            });
            return;
          }
          throw err;
        } finally {
          vastManager.clearRenderProgress?.();
        }
      }

      // 3. Modal Serverless L40S Engine
      if (request.engine === 'modal') {
        const modalEndpoint = env.MODAL_LIVEPORTRAIT_ENDPOINT || env.LIVEPORTRAIT_API_URL || '';
        if (!modalEndpoint) {
          throw new AvatarRenderInputError(
            'MODAL_LIVEPORTRAIT_ENDPOINT / LIVEPORTRAIT_API_URL is not configured in .env.local.',
            503,
            'MODAL_ENDPOINT_UNCONFIGURED'
          );
        }
        const startedAt = new Date().toISOString();
        try {
          const result = await renderRemoteLivePortrait(request, options.rootDir, {
            endpointUrl: modalEndpoint,
            authBearer: env.MODAL_AVATAR_API_KEY,
            renderModeLabel: 'Modal JoyVASA + LivePortrait FP16 (L40S)',
            onRenderStage: (stepIndex, stepLabel) => {
              modalRenderStage = { active: true, stepIndex, stepTotal: 3, stepLabel, startedAt };
            },
          });
          sendJson(res, 200, result);
          return;
        } catch (modalErr: any) {
          console.warn('[AvatarRender] Modal JoyVASA failed:', modalErr);
          if (env.AVATAR_ALLOW_LOCAL_FALLBACK === '1') {
            const fallback = await renderLocalFallback(request, options.rootDir);
            sendJson(res, 200, {
              ...fallback,
              warning: `Modal JoyVASA failed (${modalErr?.message || 'unreachable'}). Using local draft preview.`,
            });
            return;
          }
          throw modalErr;
        } finally {
          modalRenderStage = null;
        }
      }

      throw new AvatarRenderInputError(`Unsupported engine: ${request.engine}`);
    } catch (error: any) {
      const statusCode = error instanceof AvatarRenderInputError ? error.statusCode : 500;
      const errorCode = (error instanceof AvatarRenderInputError && error.code)
        ? error.code
        : (statusCode === 400 ? 'INVALID_AVATAR_REQUEST' : 'AVATAR_RENDER_FAILED');
      sendJson(res, statusCode, {
        ok: false,
        code: errorCode,
        message: error?.message || 'Avatar render failed.',
      });
    }
  };
}
