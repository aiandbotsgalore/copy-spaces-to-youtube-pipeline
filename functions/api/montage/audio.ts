/**
 * GET / HEAD /api/montage/audio
 *
 * Dual-mode audio stream proxy for Montage Studio:
 *   1. Same-origin cloud media (`/media/<token>.m4a|mp3`):
 *      - Requires an authenticated Google session (`getAuthenticatedUser`).
 *      - Verifies strict per-user ownership (`user_id = user.id`) in Cloudflare D1
 *        across `clips` and `space_parts JOIN spaces`.
 *      - Streams directly from `CLOUD_R2` with HTTP Range (`206 Partial Content`)
 *        support and `Cache-Control: private, no-store` so Cloudflare never caches
 *        private user audio publicly.
 *      - Never fabricates arbitrary mid-file byte slices for `.m4a` files, ensuring
 *        complete standalone clips decode cleanly in Web Audio.
 *   2. Public GitHub Release assets (demo clips / public feeds):
 *      - Delegates to the hardened `proxyPublicReleaseStream` allowlist.
 */
import { getAuthenticatedUser } from '../../_shared/cloudAuth';
import type { CloudEnv, PagesEventContext, StoredAudioMime } from '../../_shared/cloudTypes';
import { isAllowedPublicReleaseUrl, proxyPublicReleaseStream } from '../fetch-asset';

const PREROLL_SEC = 0.8;
const MEDIA_PATH_RE = /^\/media\/([A-Za-z0-9_-]{16,64})(\.(?:m4a|mp3))$/i;

interface OwnedMediaRow {
  r2_key: string;
  mime_type: StoredAudioMime;
  size_bytes: number;
  etag: string | null;
}

function parseRangeHeader(
  rangeHeader: string | null,
  totalSize: number
): { offset: number; length: number; start: number; end: number } | null {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=') || totalSize <= 0) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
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

function privateError(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'private, no-store',
      Vary: 'Cookie',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function extractSameOriginMediaToken(target: string, selfOrigin: string): { token: string; ext: string } | null {
  let pathname = '';
  if (target.startsWith('/media/')) {
    pathname = target.split('?')[0];
  } else if (/^https?:\/\//i.test(target)) {
    try {
      const parsed = new URL(target);
      if (parsed.origin !== selfOrigin) return null;
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    return null;
  }
  const m = pathname.match(MEDIA_PATH_RE);
  if (!m) return null;
  return { token: m[1], ext: m[2].toLowerCase() };
}

async function serveAuthorizedCloudMedia(
  context: PagesEventContext<CloudEnv>,
  token: string,
  ext: string
): Promise<Response> {
  if (context.request.method !== 'GET' && context.request.method !== 'HEAD') {
    return privateError('Method not allowed', 405);
  }
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) {
    return privateError('Cloud media storage is not configured', 503);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return privateError('Authentication required to access private cloud audio', 401);
  }

  // Strictly scope lookup to the authenticated user's own clips and Space parts
  let media = await db
    .prepare(
      `SELECT r2_key, mime_type, size_bytes, NULL AS etag
         FROM clips
        WHERE part_token = ?
          AND user_id = ?
          AND audio_cleared_at IS NULL
        LIMIT 1`
    )
    .bind(token, user.id)
    .first<OwnedMediaRow>();

  if (!media) {
    media = await db
      .prepare(
        `SELECT p.r2_key, p.mime_type, p.size_bytes, p.etag
           FROM space_parts p
           JOIN spaces s ON s.id = p.space_id
          WHERE p.part_token = ?
            AND s.user_id = ?
            AND s.status = 'ready'
            AND s.audio_cleared_at IS NULL
          LIMIT 1`
      )
      .bind(token, user.id)
      .first<OwnedMediaRow>();
  }

  if (!media) {
    return privateError('Forbidden: you do not have access to this audio asset', 403);
  }

  const expectedExt = media.mime_type === 'audio/mpeg' ? '.mp3' : '.m4a';
  if (expectedExt !== ext) {
    return privateError('Not found', 404);
  }

  const rangeHeader = context.request.headers.get('Range');
  const headObj = await r2.head(media.r2_key);
  if (!headObj) {
    return privateError('Audio object not found in storage', 404);
  }
  const totalSize = headObj.size || media.size_bytes;

  const baseHeaders = new Headers({
    'Content-Type': media.mime_type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  const etag = headObj.httpEtag || media.etag;
  if (etag) baseHeaders.set('ETag', etag);

  if (context.request.method === 'HEAD') {
    baseHeaders.set('Content-Length', String(totalSize));
    return new Response(null, { status: 200, headers: baseHeaders });
  }

  if (rangeHeader) {
    const parsedRange = parseRangeHeader(rangeHeader, totalSize);
    if (!parsedRange) {
      baseHeaders.set('Content-Range', `bytes */${totalSize}`);
      return new Response('Range Not Satisfiable', { status: 416, headers: baseHeaders });
    }
    const obj = await r2.get(media.r2_key, {
      range: { offset: parsedRange.offset, length: parsedRange.length },
    });
    if (!obj || !obj.body) {
      return privateError('Audio range unavailable', 404);
    }
    baseHeaders.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
    baseHeaders.set('Content-Length', String(parsedRange.length));
    return new Response(obj.body, { status: 206, headers: baseHeaders });
  }

  const obj = await r2.get(media.r2_key);
  if (!obj || !obj.body) {
    return privateError('Audio stream unavailable', 404);
  }
  baseHeaders.set('Content-Length', String(totalSize));
  return new Response(obj.body, { status: 200, headers: baseHeaders });
}

async function probeContentLength(targetUrl: string): Promise<number | null> {
  let current = new URL(targetUrl);
  for (let hop = 0; hop <= 4; hop++) {
    if (!isAllowedPublicReleaseUrl(current, hop > 0)) return null;
    const res = await fetch(current.toString(), {
      method: 'HEAD',
      headers: { 'User-Agent': 'SpacePipe-Edge-Stream' },
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('Location');
      if (!loc) return null;
      current = new URL(loc, current);
      continue;
    }
    const len = Number(res.headers.get('Content-Length'));
    return Number.isFinite(len) && len > 0 ? len : null;
  }
  return null;
}

export const onRequest = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const target = (reqUrl.searchParams.get('url') || '').trim();
  if (!target) {
    return privateError('Missing url parameter', 400);
  }

  // 1. Authenticated same-origin cloud media (`/media/<token>.m4a|mp3`)
  const cloudMedia = extractSameOriginMediaToken(target, reqUrl.origin);
  if (cloudMedia) {
    return serveAuthorizedCloudMedia(context, cloudMedia.token, cloudMedia.ext);
  }

  // 2. Public GitHub Release assets (demo pack & public feeds)
  const startSec = Number(reqUrl.searchParams.get('start'));
  const endSec = Number(reqUrl.searchParams.get('end'));
  const durSec = Number(reqUrl.searchParams.get('dur'));

  // Approximate byte-range slicing only for non-M4A public streams (MP3 frames tolerate mid-stream seeks)
  const isM4a = target.toLowerCase().includes('.m4a');
  if (
    !isM4a &&
    !context.request.headers.has('Range') &&
    Number.isFinite(startSec) &&
    Number.isFinite(endSec) &&
    endSec > startSec &&
    Number.isFinite(durSec) &&
    durSec > 0
  ) {
    try {
      const parsed = new URL(target);
      if (isAllowedPublicReleaseUrl(parsed, false)) {
        const totalBytes = await probeContentLength(target);
        if (totalBytes && totalBytes > 65536) {
          const bytesPerSec = totalBytes / durSec;
          const safeStart = Math.max(0, Math.floor((startSec - PREROLL_SEC) * bytesPerSec));
          const safeEnd = Math.min(totalBytes - 1, Math.ceil((endSec + PREROLL_SEC) * bytesPerSec));
          if (safeEnd > safeStart) {
            return proxyPublicReleaseStream(context.request, target, `bytes=${safeStart}-${safeEnd}`);
          }
        }
      }
    } catch {
      // Fall through to standard full-stream / browser Range passthrough
    }
  }

  return proxyPublicReleaseStream(context.request, target);
};
