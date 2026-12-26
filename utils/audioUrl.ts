/**
 * Browser-side audio URL routing. Cross-origin GitHub release assets cannot be fetch()ed directly (no CORS headers),
 * so Web Audio decoding, WAV export and duration probing go through the local /api/montage/audio proxy.
 * Same-origin URLs, blob: URLs and unknown hosts are left untouched.
 */
export const AUDIO_PROXY_PATH = '/api/montage/audio';

/**
 * Checks if a given audio URL is a placeholder, dummy, or invalid URL
 * (e.g., example.com, undefined, or missing protocol).
 */
export function isPlaceholderAudioUrl(url?: string | null): boolean {
  if (!url) return true;
  const s = String(url).trim().toLowerCase();
  return (
    s.includes('example.com') ||
    s.includes('placeholder') ||
    s.includes('dummy') ||
    s.includes('undefined') ||
    s.includes('null') ||
    !/^https?:\/\//i.test(s)
  );
}

const CLOUD_MEDIA_PATH_RE = /^\/media\/[A-Za-z0-9_-]{16,64}\.(?:m4a|mp3)$/i;

/** Returns true when `url` is a same-origin SpacePipe cloud media URL (`/media/<token>.m4a|mp3`). */
export function isSameOriginCloudMediaUrl(url?: string | null, pageOrigin?: string): boolean {
  if (!url) return false;
  const trimmed = String(url).trim();
  if (CLOUD_MEDIA_PATH_RE.test(trimmed)) return true;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    const origin = pageOrigin ?? (typeof location !== 'undefined' ? location.origin : '');
    return Boolean(origin && u.origin === origin && CLOUD_MEDIA_PATH_RE.test(u.pathname));
  } catch {
    return false;
  }
}

export function needsAudioProxy(url: string, pageOrigin?: string): boolean {
  if (!url) return false;
  if (isSameOriginCloudMediaUrl(url, pageOrigin)) return true;
  if (!/^https:\/\//i.test(url)) return false;
  if (isPlaceholderAudioUrl(url)) return false;
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    const githubHost = h === 'github.com' || h === 'githubusercontent.com' || h.endsWith('.githubusercontent.com');
    if (!githubHost) return false;
    const origin = pageOrigin ?? (typeof location !== 'undefined' ? location.origin : '');
    return u.origin !== origin;
  } catch {
    return false;
  }
}

/** The URL to use when the browser must read the bytes (fetch / decodeAudioData / metadata probe). */
export function toFetchableUrl(url: string, pageOrigin?: string): string {
  if (!url) return '';
  if (isSameOriginCloudMediaUrl(url, pageOrigin)) {
    return `${AUDIO_PROXY_PATH}?url=${encodeURIComponent(url)}`;
  }
  if (isPlaceholderAudioUrl(url)) return url || '';
  if (!needsAudioProxy(url, pageOrigin)) return url;
  const edgeBase = getEdgeSlicerBaseUrl();
  if (edgeBase) {
    return `${edgeBase}/slice?url=${encodeURIComponent(url)}`;
  }
  return `${AUDIO_PROXY_PATH}?url=${encodeURIComponent(url)}`;
}

export function getEdgeSlicerBaseUrl(): string {
  try {
    if (typeof import.meta !== 'undefined' && import.meta.env?.VITE_EDGE_SLICER_URL) {
      const edge = String(import.meta.env.VITE_EDGE_SLICER_URL).trim().replace(/\/+$/, '');
      if (__PUBLIC_BUILD__) {
        return edge;
      }
      // Guard against non-functioning or unconfigured Cloudflare worker domains that lack CORS
      if (edge && !edge.includes('spacepipe-edge-slicer.edge-slicer.workers.dev')) {
        return edge;
      }
    }
  } catch {}
  return '';
}

/**
 * Resolves an audio URL to a sliced proxy URL if start/end timestamps are provided,
 * preventing multi-gigabyte monolithic file downloads into Web Audio memory.
 * If VITE_EDGE_SLICER_URL is configured, routes directly to the Cloudflare Worker edge slicer.
 */
export function toSliceableUrl(
  url: string,
  startSec?: number,
  endSec?: number,
  durationSec?: number,
  pageOrigin?: string
): string {
  if (!url) return '';
  // Same-origin cloud media always routes through the ownership-checked /api/montage/audio
  // endpoint without mid-file raw byte-range slicing (MP4/M4A files require intact container headers).
  if (isSameOriginCloudMediaUrl(url, pageOrigin)) {
    return `${AUDIO_PROXY_PATH}?url=${encodeURIComponent(url)}`;
  }
  if (isPlaceholderAudioUrl(url)) return url || '';
  if (
    startSec !== undefined &&
    endSec !== undefined &&
    Number.isFinite(startSec) &&
    Number.isFinite(endSec) &&
    endSec > startSec &&
    (startSec > 0 || (durationSec && durationSec > 180))
  ) {
    const params = new URLSearchParams({
      url,
      start: String(startSec),
      end: String(endSec),
    });
    if (durationSec && Number.isFinite(durationSec) && durationSec > 0) {
      params.set('dur', String(durationSec));
    }
    const edgeBase = getEdgeSlicerBaseUrl();
    if (edgeBase) {
      return `${edgeBase}/slice?${params.toString()}`;
    }
    return `${AUDIO_PROXY_PATH}?${params.toString()}`;
  }
  return toFetchableUrl(url, pageOrigin);
}

export const EDGE_SLICER_PREROLL_SEC = 0.8;

export interface SliceFetchPlan {
  url: string;
  isSliced: boolean;
  isApproximateByteRange: boolean;
  sliceOriginSec: number;
}

/**
 * Resolves a time-bounded slice URL together with the exact AudioBuffer origin offset
 * (`sliceOriginSec`, where buffer sample 0 corresponds to `sliceOriginSec` in episode time).
 * Uses frame-accurate local FFmpeg `/api/montage/audio` when available (always preferred for `requireExact`).
 */
export function resolveAudioSliceTarget(
  url: string,
  sliceStartSec: number,
  sliceEndSec: number,
  options: { durationSec?: number; requireExact?: boolean; pageOrigin?: string } = {}
): SliceFetchPlan {
  if (!url || isPlaceholderAudioUrl(url)) {
    return { url: url || '', isSliced: false, isApproximateByteRange: false, sliceOriginSec: 0 };
  }
  const safeStart = Math.max(0, Number.isFinite(sliceStartSec) ? sliceStartSec : 0);
  const safeEnd = Math.max(safeStart + 0.1, Number.isFinite(sliceEndSec) ? sliceEndSec : safeStart + 10);
  const params = new URLSearchParams({
    url,
    start: String(safeStart),
    end: String(safeEnd),
  });
  if (options.durationSec && Number.isFinite(options.durationSec) && options.durationSec > 0) {
    params.set('dur', String(options.durationSec));
  }

  const edgeBase = getEdgeSlicerBaseUrl();
  const hostname = options.pageOrigin
    ? (() => { try { return new URL(options.pageOrigin).hostname; } catch { return ''; } })()
    : (typeof location !== 'undefined' ? location.hostname : '');
  const hasLocalProxy = hostname === '' || hostname === 'localhost' || hostname === '127.0.0.1';

  if (edgeBase && !(options.requireExact && hasLocalProxy)) {
    return {
      url: `${edgeBase}/slice?${params.toString()}`,
      isSliced: true,
      isApproximateByteRange: true,
      sliceOriginSec: Math.max(0, safeStart - EDGE_SLICER_PREROLL_SEC),
    };
  }

  return {
    url: `${AUDIO_PROXY_PATH}?${params.toString()}`,
    isSliced: true,
    isApproximateByteRange: false,
    sliceOriginSec: safeStart,
  };
}

/** Maps episode-relative `[startSec, endSec]` into slice-buffer-relative `[localStart, localEnd]`. */
export function mapEpisodeRangeToBufferRange(
  episodeStartSec: number,
  episodeEndSec: number,
  sliceOriginSec: number,
  bufferDurationSec: number
): { localStart: number; localEnd: number } {
  const safeDur = Math.max(0, Number.isFinite(bufferDurationSec) ? bufferDurationSec : 0);
  const rawStart = Math.max(0, Math.min(safeDur, episodeStartSec - sliceOriginSec));
  const rawEnd = Math.max(rawStart, Math.min(safeDur, episodeEndSec - sliceOriginSec));
  return {
    localStart: Math.round(rawStart * 1_000_000) / 1_000_000,
    localEnd: Math.round(rawEnd * 1_000_000) / 1_000_000,
  };
}
