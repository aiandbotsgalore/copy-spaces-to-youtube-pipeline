/**
 * Same-origin audio proxy for Montage Studio & Search Clip Playback: GET/HEAD /api/montage/audio?url=<https url>
 *
 * Architecture & Stability Lock:
 * 1. Global search results & micro-clips must NEVER stream multi-gigabyte/hour monolithic files
 *    expecting browser byte-range seeking, because VBR MP3 Xing TOC interpolation drifts by 30-60+ seconds.
 * 2. On-demand micro-clips are cut with frame accuracy via FFmpeg and cached to .cache/slices/ and Cloudflare R2 CDN.
 * 3. Security: loopback only, https only, host allowlist re-checked on every redirect hop, no credentials forwarded.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const AUDIO_PROXY_PATH = '/api/montage/audio';
const MAX_REDIRECTS = 5;
const MAX_SLICE_DURATION = 300; // 5 minutes maximum for on-demand micro-clips

// In-memory cache for Content-Length, duration lookup, audio_parts boundaries, and R2 fast-start .m4a stream mapping
const contentLengthCache = new Map<string, number>();
let durationIndexCache: Map<string, number> | null = null;
interface IndexedAudioPart {
  audio_url: string;
  start_sec: number;
  end_sec: number;
  duration_sec?: number;
}
let audioPartsIndexCache: Map<string, IndexedAudioPart[]> | null = null;
let audioPartsIndexMtimeMs = -1;
let r2StreamMapCache: Map<string, string> = new Map();
let r2StreamManifestMtimeMs = -1;

function loadAudioPartsIndex(): Map<string, IndexedAudioPart[]> {
  try {
    const p = path.resolve('public/transcripts/transcripts_summary_index.json');
    if (!fs.existsSync(p)) return audioPartsIndexCache || new Map();
    const stat = fs.statSync(p);
    if (audioPartsIndexCache && stat.mtimeMs === audioPartsIndexMtimeMs) {
      return audioPartsIndexCache;
    }
    const next = new Map<string, IndexedAudioPart[]>();
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (Array.isArray(item.audio_parts) && item.audio_parts.length > 1) {
          const validParts: IndexedAudioPart[] = item.audio_parts
            .filter((pt: any) => pt && typeof pt.audio_url === 'string' && Number.isFinite(pt.start_sec))
            .map((pt: any) => ({
              audio_url: pt.audio_url,
              start_sec: Number(pt.start_sec),
              end_sec: Number.isFinite(pt.end_sec) ? Number(pt.end_sec) : Number(pt.start_sec) + Number(pt.duration_sec || 36000),
              duration_sec: Number.isFinite(pt.duration_sec) ? Number(pt.duration_sec) : undefined,
            }));
          if (validParts.length > 1) {
            if (item.audio_url) next.set(String(item.audio_url).toLowerCase(), validParts);
            next.set(validParts[0].audio_url.toLowerCase(), validParts);
          }
        }
      }
    }
    audioPartsIndexCache = next;
    audioPartsIndexMtimeMs = stat.mtimeMs;
    return next;
  } catch {
    return audioPartsIndexCache || new Map();
  }
}

export function resolveServerR2StreamUrl(targetUrl: string): string | null {
  try {
    const manifestPath = path.resolve('public/r2_audio_streams.json');
    if (!fs.existsSync(manifestPath)) return null;
    const stat = fs.statSync(manifestPath);
    if (stat.mtimeMs !== r2StreamManifestMtimeMs) {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      const cdnBase = String(raw?.cdn_base || R2_CDN_BASE).replace(/\/+$/, '');
      const next = new Map<string, string>();
      if (raw?.by_url && typeof raw.by_url === 'object') {
        for (const [k, v] of Object.entries(raw.by_url)) {
          if (typeof k === 'string' && typeof v === 'string' && v) {
            const abs = /^https?:\/\//i.test(v)
              ? v
              : `${cdnBase}/${v.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;
            next.set(k.toLowerCase(), abs);
          }
        }
      }
      r2StreamMapCache = next;
      r2StreamManifestMtimeMs = stat.mtimeMs;
    }
    return r2StreamMapCache.get(targetUrl.toLowerCase()) || null;
  } catch {
    return null;
  }
}

export const SLICES_CACHE_DIR = path.resolve('.cache/slices');
export const R2_CDN_BASE = (process.env.R2_PUBLIC_BASE_URL || 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev').replace(/\/+$/, '');

const inFlightSlices = new Map<string, Promise<string>>();

const FFMPEG_FALLBACK_PATHS = [
  'C:\\Program Files\\ShareX\\ffmpeg.exe',
  'C:\\Users\\Logan\\Downloads\\ytdlp-gui-windows-64\\ffmpeg.exe',
  'C:\\Users\\Logan\\Documents\\twitterspacedownloader\\ffmpeg.exe',
];
let cachedFfmpegBinary: string | null = null;

/**
 * Finds a usable ffmpeg: FFMPEG_PATH env override, then a real file on PATH, then known local installs.
 * Falls back to plain 'ffmpeg'. Prevents ENOENT when a stale PATH entry points at a deleted folder.
 */
export function resolveFfmpegBinary(): string {
  if (cachedFfmpegBinary) return cachedFfmpegBinary;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates: string[] = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, exe));
  }
  if (process.platform === 'win32') candidates.push(...FFMPEG_FALLBACK_PATHS);
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) {
        cachedFfmpegBinary = c;
        return c;
      }
    } catch {}
  }
  return 'ffmpeg';
}

export function getDurationForUrl(targetUrl: string): number | null {
  if (!durationIndexCache) {
    durationIndexCache = new Map();
    try {
      const p = path.resolve('public/transcripts/transcripts_summary_index.json');
      if (fs.existsSync(p)) {
        const raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (item.audio_url && item.duration_sec) {
              durationIndexCache.set(item.audio_url.toLowerCase(), Number(item.duration_sec));
            }
          }
        }
      }
    } catch {}
  }
  return durationIndexCache.get(targetUrl.toLowerCase()) || null;
}

export function isAllowedAudioHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'github.com' ||
    h === 'githubusercontent.com' ||
    h.endsWith('.githubusercontent.com') ||
    h === 'r2.dev' ||
    h.endsWith('.r2.dev')
  );
}

export function isAllowedAudioUrl(u: URL): boolean {
  return u.protocol === 'https:' && isAllowedAudioHost(u.hostname) && !u.username && !u.password;
}

/**
 * GitHub rewrites apostrophes in release-asset names to dots ("That's" is stored as "That.s"), so a catalog URL
 * containing %27 or ' 404s. Returns the alternate spelling, or null when there is nothing to rewrite.
 */
export function apostropheAlternate(href: string): string | null {
  try {
    const u = new URL(href);
    const alt = u.pathname.replace(/%27|'/gi, '.');
    if (alt === u.pathname) return null;
    u.pathname = alt;
    return u.toString();
  } catch {
    return null;
  }
}

const MARATHON_PART_SECONDS = 36000; // 10-hour YouTube marathon chunk length (ARCHITECTURE.md Invariant 1)

/**
 * Maps an absolute marathon timestamp targeting a Part 1 release URL onto the
 * corresponding part chunk with its local offset, preventing FFmpeg EOF empty slices.
 * Uses real `audio_parts` boundaries from transcripts_summary_index.json when available
 * (supporting variable part lengths like 15,540s / 26,761s / 36,000s), falling back to 36,000s chunks.
 */
export function resolveMarathonPartTarget(
  target: string,
  startSec: number
): { url: string; startSec: number } {
  if (!Number.isFinite(startSec) || startSec <= 0) {
    return { url: target, startSec: Math.max(0, startSec || 0) };
  }

  // 1. Check real audio_parts metadata from transcripts_summary_index.json first
  const partsIndex = loadAudioPartsIndex();
  const indexedParts = partsIndex.get(target.toLowerCase());
  if (indexedParts && indexedParts.length > 1) {
    const firstPartEnd = indexedParts[0].end_sec;
    if (startSec >= firstPartEnd) {
      let chosen = indexedParts[indexedParts.length - 1];
      for (let i = 0; i < indexedParts.length; i++) {
        const p = indexedParts[i];
        const isLast = i === indexedParts.length - 1;
        if (startSec >= p.start_sec && (isLast || startSec < p.end_sec)) {
          chosen = p;
          break;
        }
      }
      return {
        url: chosen.audio_url,
        startSec: Math.max(0, startSec - chosen.start_sec),
      };
    }
    return { url: target, startSec };
  }

  // 2. Fallback: standard 10-hour `_Part1.mp3` chunking
  if (startSec < MARATHON_PART_SECONDS) {
    return { url: target, startSec };
  }
  const partMatch = target.match(/_Part1(\.(?:mp3|m4a))(?:[?#].*)?$/i);
  if (!partMatch) {
    return { url: target, startSec };
  }
  const partIndex = Math.floor(startSec / MARATHON_PART_SECONDS) + 1;
  const localStart = startSec - (partIndex - 1) * MARATHON_PART_SECONDS;
  const rewritten = target.replace(/_Part1(\.(?:mp3|m4a))(?=[?#]|$)/i, `_Part${partIndex}$1`);
  return { url: rewritten, startSec: localStart };
}

export function buildSliceFfmpegArgs(
  target: string,
  startSec: number,
  durationSec: number,
  outputPath: string,
  outputFormat: 'mp3' | 'wav' = 'mp3'
): string[] {
  // Note: intentionally omit `-usetoc 1` — MP3 Xing TOC has only 100 coarse 1% buckets,
  // which measured +-7.5s drift at 1h (and up to +-60s at 10h). Standard CBR byte-rate
  // seeking and fast-start M4A MOOV tables both achieve <0.5s accuracy.
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', startSec.toFixed(2),
    '-i', target,
    '-t', durationSec.toFixed(2),
    '-vn',
    '-sn',
    '-dn',
  ];
  if (outputFormat === 'wav') {
    args.push('-c:a', 'pcm_s16le', '-ar', '16000', '-ac', '1');
  } else {
    args.push('-c:a', 'libmp3lame', '-b:a', '128k');
  }
  args.push('-y', outputPath);
  return args;
}

export function getSliceKey(target: string, startSec: number, endSec: number): string {
  return crypto
    .createHash('sha256')
    .update(`${target}_${startSec.toFixed(2)}_${endSec.toFixed(2)}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Serves a local audio file with proper RFC 7233 byte-range support and connection lifecycle cleanup.
 */
export function serveAudioFile(filePath: string, req: IncomingMessage, res: ServerResponse): void {
  const normalized = path.normalize(filePath);
  if (!normalized.startsWith(SLICES_CACHE_DIR)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Access denied');
    return;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(normalized);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('File not found');
    return;
  }
  const fileSize = stat.size;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  const ext = path.extname(normalized).toLowerCase();
  const contentType = ext === '.wav' ? 'audio/wav' : ext === '.m4a' ? 'audio/mp4' : 'audio/mpeg';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');

  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const parts = range.replace(/bytes=/, '').split('-');
    let start: number;
    let end: number;
    if (fileSize === 0 || (parts[0] === '' && parts[1] === '')) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      res.end();
      return;
    }
    if (parts[0] === '') {
      // RFC 7233 suffix-byte-range-spec: bytes=-N returns the final N bytes
      const suffixLength = parseInt(parts[1], 10);
      if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        res.end();
        return;
      }
      start = Math.max(0, fileSize - suffixLength);
      end = fileSize - 1;
    } else {
      start = parseInt(parts[0], 10);
      end = parts[1] ? Math.min(fileSize - 1, parseInt(parts[1], 10)) : fileSize - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= fileSize || start > end) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', chunkSize);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(normalized, { start, end });
    const cleanup = () => stream.destroy();
    res.on('close', cleanup);
    res.on('finish', cleanup);
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
    stream.pipe(res);
  } else {
    res.statusCode = 200;
    res.setHeader('Content-Length', fileSize);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(normalized);
    const cleanup = () => stream.destroy();
    res.on('close', cleanup);
    res.on('finish', cleanup);
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
    stream.pipe(res);
  }
}

/**
 * Ensures a frame-accurate audio slice is available in local cache (.cache/slices/),
 * downloading from Cloudflare R2 CDN if cached, or cutting with FFmpeg and auto-uploading to R2.
 */
export async function ensureSliceAvailable(
  target: string,
  startSec: number,
  endSec: number,
  f: typeof fetch = fetch
): Promise<string> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    throw new Error('Invalid slice time boundaries');
  }
  const safeStart = Math.max(0, startSec);
  const duration = Math.min(MAX_SLICE_DURATION, Math.max(0.2, endSec - safeStart));
  const safeEnd = safeStart + duration;

  const sliceKey = getSliceKey(target, safeStart, safeEnd);
  if (!/^[a-f0-9]{16}$/.test(sliceKey)) {
    throw new Error('Invalid slice key format');
  }

  const sliceFilename = `slice_${sliceKey}.mp3`;
  const slicePath = path.join(SLICES_CACHE_DIR, sliceFilename);

  const minGeneratedBytes = duration >= 1 ? 4800 : 1024;

  // 1. Check local disk cache
  if (fs.existsSync(slicePath)) {
    try {
      const stat = fs.statSync(slicePath);
      if (stat.size > 1024) {
        return slicePath;
      }
    } catch {}
  }

  // 2. Deduplicate in-flight generation
  const existing = inFlightSlices.get(sliceKey);
  if (existing) {
    return existing;
  }

  const p = (async () => {
    const tempPath = path.join(SLICES_CACHE_DIR, `tmp_${sliceKey}_${process.pid}_${Date.now()}.mp3`);
    try {
      if (!fs.existsSync(SLICES_CACHE_DIR)) {
        fs.mkdirSync(SLICES_CACHE_DIR, { recursive: true });
      }

      // 3. Check R2 CDN in a single GET round-trip (instant 404 on miss, audio bytes directly on hit)
      const r2Url = `${R2_CDN_BASE}/slices/${sliceFilename}`;
      try {
        const getRes = await f(r2Url);
        if (getRes.ok) {
          const buf = Buffer.from(await getRes.arrayBuffer());
          if (buf.length > 1024) {
            fs.writeFileSync(slicePath, buf);
            return slicePath;
          }
        } else {
          try { await getRes.body?.cancel(); } catch {}
        }
      } catch {
        // Fall through to FFmpeg generation
      }

      // 4. Generate frame-accurate slice with FFmpeg (never use linear byte-range math on VBR MP3s,
      //    which drifts by minutes on multi-hour episodes; -vn strips embedded cover art so FFmpeg never hangs).
      //    For multi-part marathon episodes (>= 10h), remap _Part1.mp3 to the right _PartN.mp3 + local offset.
      const resolved = resolveMarathonPartTarget(target, safeStart);
      const fastM4aSource = resolveServerR2StreamUrl(resolved.url) || resolved.url;
      await execFileAsync(
        resolveFfmpegBinary(),
        buildSliceFfmpegArgs(fastM4aSource, resolved.startSec, duration, tempPath),
        { timeout: 120000, windowsHide: true }
      );

      if (fs.existsSync(tempPath) && fs.statSync(tempPath).size > minGeneratedBytes) {
        fs.renameSync(tempPath, slicePath);

        // 5. Asynchronous background upload to R2
        try {
          const uploaderScript = path.resolve('scripts/upload_slice_to_r2.py');
          if (fs.existsSync(uploaderScript)) {
            const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
            const child = spawn(
              pythonBin,
              [uploaderScript, '--file', slicePath, '--key', `slices/${sliceFilename}`],
              { stdio: 'ignore', detached: true, windowsHide: true }
            );
            child.unref();
          }
        } catch {
          // Background upload failure should not block playback
        }

        return slicePath;
      }
      throw new Error('Failed to generate slice audio: output was invalid or missing');
    } finally {
      if (fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {}
      }
      inFlightSlices.delete(sliceKey);
    }
  })();

  inFlightSlices.set(sliceKey, p);
  return p;
}

export interface AudioProxyDeps {
  fetchImpl?: typeof fetch;
  allowRemote?: () => boolean;
}

function text(res: ServerResponse, status: number, msg: string) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(msg);
}

async function fetchFollowing(
  start: string,
  headers: Record<string, string>,
  method: string,
  signal: AbortSignal,
  f: typeof fetch
): Promise<{ res: Response } | { error: string; status: number }> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { error: 'Bad URL.', status: 400 };
    }
    if (!isAllowedAudioUrl(parsed)) return { error: 'That host is not allowed.', status: 403 };
    const res = await f(url, { method, headers, redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { error: 'Redirect without a location.', status: 502 };
      url = new URL(loc, url).toString();
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      continue;
    }
    return { res };
  }
  return { error: 'Too many redirects.', status: 502 };
}

export function createAudioProxy(deps: AudioProxyDeps = {}) {
  const f = deps.fetchImpl ?? fetch;
  return async (req: IncomingMessage, res: ServerResponse, next?: () => void) => {
    try {
      const remote = req.socket?.remoteAddress;
      const loop = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (!loop && !deps.allowRemote?.()) return text(res, 403, 'This endpoint only accepts requests from this computer.');
      if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'GET or HEAD only.');

      const host = req.headers.host || 'localhost';
      const searchParams = new URL(req.url || '', `http://${host}`).searchParams;
      const target = searchParams.get('url');
      if (!target) return text(res, 400, 'Missing url query parameter.');

      let parsedTarget: URL;
      try {
        parsedTarget = new URL(target);
      } catch {
        return text(res, 400, 'Bad URL.');
      }
      if (!isAllowedAudioUrl(parsedTarget)) return text(res, 403, 'That host is not allowed.');

      const startStr = searchParams.get('start');
      const endStr = searchParams.get('end');
      const durStr = searchParams.get('dur');

      const headers: Record<string, string> = { 'User-Agent': 'SpacePipe-Audio-Proxy' };
      const range = req.headers.range;
      if (typeof range === 'string' && /^bytes=\d*-\d*(,\s*\d*-\d*)*$/.test(range)) headers.Range = range;

      const ctl = new AbortController();
      res.on('close', () => ctl.abort());

      // If client provided start and end time slices
      if (startStr !== null && endStr !== null) {
        const startSec = Math.max(0, parseFloat(startStr));
        const endSec = parseFloat(endStr);
        if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
          // In production (not under mock fetchImpl in unit tests):
          if (!deps.fetchImpl) {
            try {
              const sliceFile = await ensureSliceAvailable(target, startSec, endSec, f);
              return serveAudioFile(sliceFile, req, res);
            } catch (sliceErr) {
              console.warn('[AudioProxy] Slicing error, falling back to byte range:', sliceErr);
            }
          }

          // Fallback to byte-range logic for unit tests or if FFmpeg fails:
          let totalBytes = contentLengthCache.get(target);
          if (!totalBytes) {
            const headHeaders = { ...headers };
            delete headHeaders.Range;
            const headAttempt = await fetchFollowing(target, headHeaders, 'HEAD', ctl.signal, f);
            if ('res' in headAttempt) {
              const cl = headAttempt.res.headers.get('content-length');
              const cr = headAttempt.res.headers.get('content-range');
              if (cr && /\/(\d+)$/.test(cr)) {
                totalBytes = parseInt(cr.split('/').pop() as string, 10);
              } else if (cl) {
                totalBytes = parseInt(cl, 10);
              }
              if (totalBytes && totalBytes > 0) contentLengthCache.set(target, totalBytes);
              try {
                await headAttempt.res.body?.cancel();
              } catch {}
            }
          }

          if (totalBytes && totalBytes > 0) {
            let totalDur = parseFloat(durStr || '0') || getDurationForUrl(target);
            if (!totalDur || totalDur <= 0) {
              totalDur = totalBytes / (128_000 / 8);
            }

            const bytesPerSec = totalBytes / totalDur;
            const preRoll = Math.max(0, startSec - 0.8);
            const postRoll = endSec + 0.8;
            const startByte = Math.max(0, Math.floor(preRoll * bytesPerSec));
            const endByte = Math.min(totalBytes - 1, Math.ceil(postRoll * bytesPerSec));

            headers.Range = `bytes=${startByte}-${endByte}`;
          }
        }
      }

      let attempt = await fetchFollowing(target, headers, req.method, ctl.signal, f);
      if ('res' in attempt && attempt.res.status === 404) {
        const alt = apostropheAlternate(target);
        if (alt) {
          const retry = await fetchFollowing(alt, headers, req.method, ctl.signal, f);
          if ('res' in retry && retry.res.ok) attempt = retry;
        }
      }
      if ('error' in attempt) return text(res, attempt.status, attempt.error);

      const up = attempt.res;
      res.statusCode = up.status;
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const v = up.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      if (!up.headers.get('accept-ranges')) res.setHeader('accept-ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (req.method === 'HEAD' || !up.body) return res.end();
      Readable.fromWeb(up.body as any)
        .on('error', () => res.destroy())
        .pipe(res);
    } catch (err: any) {
      if (res.headersSent) return res.destroy();
      if (err?.name === 'AbortError') return res.end();
      text(res, 502, 'Could not fetch the audio.');
    }
  };
}
