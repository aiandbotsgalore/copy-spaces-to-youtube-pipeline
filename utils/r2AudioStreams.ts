/**
 * Client-side resolver for 48 kbps fast-start AAC (.m4a) audio streams hosted on Cloudflare R2.
 *
 * Loads the static manifest at `/r2_audio_streams.json` and merges live updates from the
 * Cloudflare R2 manifest (`streams/manifest.json`) so newly transcoded episodes go live
 * immediately without needing a full web app rebuild.
 */

export const R2_STREAM_CDN_BASE = __PUBLIC_BUILD__
  ? ''
  : 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev';
const R2_LIVE_MANIFEST_URL = R2_STREAM_CDN_BASE ? `${R2_STREAM_CDN_BASE}/streams/manifest.json` : '';
const LOCAL_MANIFEST_PATH = `${import.meta.env?.BASE_URL || '/'}r2_audio_streams.json`.replace(/\/{2,}/g, '/');
const LIVE_REFRESH_TTL_MS = 5 * 60 * 1000;

export interface R2AudioStreamsManifest {
  version?: number;
  updated_at?: string;
  cdn_base?: string;
  by_url?: Record<string, string>;
  by_key?: Record<string, string>;
}

const urlToStream = new Map<string, string>();
const keyToStream = new Map<string, string>();
let loadPromise: Promise<void> | null = null;
let lastLiveFetchAt = 0;

/**
 * Extracts a canonical `<release_tag>/<stem>` key from a GitHub Release audio URL so minor
 * percent-encoding differences (e.g. %27 vs ', %40 vs @) still resolve cleanly.
 */
export function normalizeAudioAssetKey(audioUrl?: string | null): string | null {
  if (!audioUrl) return null;
  try {
    const u = new URL(audioUrl);
    const decoded = decodeURIComponent(u.pathname);
    const m = decoded.match(/\/releases\/download\/([^/]+)\/([^/]+)$/i);
    if (!m) return null;
    const tag = m[1].trim().toLowerCase();
    const stem = m[2]
      .replace(/\.(?:mp3|m4a|wav|ogg|opus)$/i, '')
      .replace(/[^a-z0-9._-]+/gi, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .toLowerCase();
    if (!tag || !stem) return null;
    return `${tag}/${stem}`;
  } catch {
    return null;
  }
}

function toAbsoluteStreamUrl(value: string, cdnBase: string): string {
  if (/^https?:\/\//i.test(value)) return value;
  const cleanBase = cdnBase.replace(/\/+$/, '');
  const encodedPath = value
    .replace(/^\/+/, '')
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
  return `${cleanBase}/${encodedPath}`;
}

export function ingestR2StreamsManifest(manifest: R2AudioStreamsManifest | null | undefined): void {
  if (!manifest || typeof manifest !== 'object') return;
  const cdnBase = (manifest.cdn_base || R2_STREAM_CDN_BASE).replace(/\/+$/, '');
  if (manifest.by_url && typeof manifest.by_url === 'object') {
    for (const [origUrl, target] of Object.entries(manifest.by_url)) {
      if (!origUrl || !target) continue;
      const abs = toAbsoluteStreamUrl(target, cdnBase);
      urlToStream.set(origUrl.toLowerCase(), abs);
      const key = normalizeAudioAssetKey(origUrl);
      if (key) keyToStream.set(key, abs);
    }
  }
  if (manifest.by_key && typeof manifest.by_key === 'object') {
    for (const [k, target] of Object.entries(manifest.by_key)) {
      if (!k || !target) continue;
      keyToStream.set(k.toLowerCase(), toAbsoluteStreamUrl(target, cdnBase));
    }
  }
}

async function fetchManifestSafe(url: string, cacheMode: RequestCache): Promise<R2AudioStreamsManifest | null> {
  try {
    const res = await fetch(url, { cache: cacheMode });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? (data as R2AudioStreamsManifest) : null;
  } catch {
    return null;
  }
}

/**
 * Ensures the R2 streams manifest is loaded at least once (and refreshes the live R2 copy
 * every 5 minutes so newly transcoded episodes activate automatically).
 */
export function ensureR2StreamsLoaded(): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve();
  const now = Date.now();
  if (loadPromise && now - lastLiveFetchAt < LIVE_REFRESH_TTL_MS) {
    return loadPromise;
  }
  lastLiveFetchAt = now;
  loadPromise = (async () => {
    const [localManifest, liveManifest] = await Promise.all([
      fetchManifestSafe(LOCAL_MANIFEST_PATH, 'default'),
      R2_LIVE_MANIFEST_URL ? fetchManifestSafe(R2_LIVE_MANIFEST_URL, 'no-cache') : Promise.resolve(null),
    ]);
    ingestR2StreamsManifest(localManifest);
    ingestR2StreamsManifest(liveManifest);
  })();
  return loadPromise;
}

/**
 * Returns the fast-start 48 kbps `.m4a` Cloudflare R2 URL for a GitHub Release MP3 URL if
 * available in the loaded manifest, or `null` to fall back to the original source.
 */
export function resolveR2StreamUrl(audioUrl?: string | null): string | null {
  if (!audioUrl) return null;
  if (/\.r2\.dev\//i.test(audioUrl)) return audioUrl;
  const direct = urlToStream.get(audioUrl.toLowerCase());
  if (direct) return direct;
  const key = normalizeAudioAssetKey(audioUrl);
  if (key) {
    const byKey = keyToStream.get(key);
    if (byKey) return byKey;
  }
  return null;
}

export function getR2StreamCount(): number {
  return Math.max(urlToStream.size, keyToStream.size);
}
