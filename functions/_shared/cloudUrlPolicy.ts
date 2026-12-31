/**
 * Strict URL allowlist, SSRF protections, and audio MIME normalization rules
 * for SpacePipe Public Cloud.
 */
import type { StoredAudioMime } from './cloudTypes';

const ALLOWED_INGEST_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'clubhouse.com',
  'www.clubhouse.com',
  'soundcloud.com',
  'www.soundcloud.com',
  'm.soundcloud.com',
  'linkedin.com',
  'www.linkedin.com',
]);

const SPACE_ID_RE = /\/i\/spaces\/([A-Za-z0-9]{12,18})(?:[/?#]|$)/i;
const YT_WATCH_RE = /[?&]v=([A-Za-z0-9_-]{11})(?:&|$)/;
const YT_SHORT_RE = /^\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/;

const ALLOWED_UPLOAD_MIMES = new Set(['audio/mpeg', 'audio/mp4', 'audio/x-m4a']);

export interface ValidatedIngestUrl {
  ok: true;
  normalizedUrl: string;
  hostname: string;
  sourceId: string | null;
}

export interface RejectedIngestUrl {
  ok: false;
  error: string;
}

function isIpLiteral(hostname: string): boolean {
  // Reject IPv4 literals and bracketed IPv6 literals outright
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.startsWith('[') || hostname.includes(':')) return true;
  return false;
}

export function validatePublicIngestUrl(rawUrl: string): ValidatedIngestUrl | RejectedIngestUrl {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'Please paste a Space or audio link.' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: 'Link is too long.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Please enter a valid https:// link.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only secure https:// links are supported.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Links with embedded credentials are not allowed.' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: 'Custom ports are not allowed.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || isIpLiteral(host)) {
    return { ok: false, error: 'Private or local addresses are not allowed.' };
  }
  if (!ALLOWED_INGEST_HOSTS.has(host)) {
    return {
      ok: false,
      error: 'Supported links: X/Twitter Spaces, YouTube, SoundCloud, Clubhouse, and LinkedIn Audio.',
    };
  }

  let sourceId: string | null = null;
  if (host.endsWith('x.com') || host.endsWith('twitter.com')) {
    const m = parsed.pathname.match(SPACE_ID_RE);
    if (!m) {
      return {
        ok: false,
        error: 'Please paste a direct X Space link (like https://x.com/i/spaces/...).',
      };
    }
    sourceId = `xspace:${m[1]}`;
  } else if (host === 'youtu.be') {
    const m = parsed.pathname.match(YT_SHORT_RE);
    if (m) sourceId = `yt:${m[1]}`;
  } else if (host.endsWith('youtube.com')) {
    const m = parsed.search.match(YT_WATCH_RE);
    if (m) sourceId = `yt:${m[1]}`;
    const shorts = parsed.pathname.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
    if (!sourceId && shorts) sourceId = `yt:${shorts[1]}`;
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    hostname: host,
    sourceId,
  };
}

export function isAllowedUploadContentType(contentType: string): boolean {
  const clean = (contentType || '').split(';')[0].trim().toLowerCase();
  return ALLOWED_UPLOAD_MIMES.has(clean);
}

/**
 * Safari/macOS commonly report `.m4a` files as `audio/x-m4a`.
 * Keep the exact browser value in `pending_uploads.content_type` for presigned PUT
 * and R2 head checks, then normalize to RFC `audio/mp4` when inserting into `space_parts`.
 */
export function normalizeStoredAudioMime(contentType: string): StoredAudioMime {
  const clean = (contentType || '').split(';')[0].trim().toLowerCase();
  if (clean === 'audio/mpeg') return 'audio/mpeg';
  return 'audio/mp4';
}

export function extensionForMime(mime: StoredAudioMime): '.mp3' | '.m4a' {
  return mime === 'audio/mpeg' ? '.mp3' : '.m4a';
}

export function isValidFeedSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9-]{2,39}$/.test(slug);
}

export function sanitizeFilenameBase(title: string): string {
  const cleaned = (title || 'space')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'space';
}

export function isSafeScopedR2Key(key: string, expectedPrefix: string): boolean {
  return (
    typeof key === 'string' &&
    typeof expectedPrefix === 'string' &&
    expectedPrefix.length > 0 &&
    key.startsWith(expectedPrefix) &&
    key.length > expectedPrefix.length &&
    !key.includes('..') &&
    !key.includes('/./') &&
    !key.includes('//') &&
    !key.includes('\\') &&
    !key.includes('\0')
  );
}

export interface ParsedByteRange {
  offset: number;
  length: number;
  start: number;
  end: number;
}

/**
 * Parses an HTTP `Range` header (`bytes=...`, case-insensitive per RFC 9110)
 * for a known resource size. Takes the first range spec when multiple are sent.
 */
export function parseRangeHeader(
  rangeHeader: string | null,
  totalSize: number
): ParsedByteRange | null {
  if (!rangeHeader || !Number.isFinite(totalSize) || totalSize <= 0) return null;
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).split(',')[0].trim();
  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;

  let start = rawStart ? Number(rawStart) : 0;
  let end = rawEnd ? Number(rawEnd) : totalSize - 1;

  if (!rawStart && rawEnd) {
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return null;
  }
  end = Math.min(end, totalSize - 1);
  return { offset: start, length: end - start + 1, start, end };
}
