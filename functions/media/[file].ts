/**
 * GET / HEAD /media/[file]
 * Permanent high-entropy capability URL endpoint (`/media/{part_token}.m4a` or `.mp3`).
 *   - Decoupled from `feed_slug` so renaming a user's podcast slug never breaks enclosures.
 *   - Strictly matches file extension to stored `mime_type` so Apple Podcasts & YouTube
 *     never flag MIME/extension mismatches.
 *   - Explicitly handles `HEAD`, `GET` + HTTP `Range` (`206 Partial Content`), `ETag`,
 *     `Accept-Ranges: bytes`, `Cross-Origin-Resource-Policy: cross-origin`, and `?download=1`.
 */
import type { CloudEnv, PagesEventContext, StoredAudioMime } from '../_shared/cloudTypes';
import { extensionForMime, sanitizeFilenameBase } from '../_shared/cloudUrlPolicy';

const MEDIA_FILE_RE = /^([A-Za-z0-9_-]{16,64})(\.(?:m4a|mp3))$/;

interface ResolvedMediaRow {
  r2_key: string;
  mime_type: StoredAudioMime;
  size_bytes: number;
  etag: string | null;
  title: string;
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

async function resolveMedia(
  context: PagesEventContext<CloudEnv, { file: string }>
): Promise<Response> {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) {
    return new Response('Storage not configured', { status: 503 });
  }

  const rawFile = (context.params.file || '').trim();
  const match = rawFile.match(MEDIA_FILE_RE);
  if (!match) {
    return new Response('Not found', { status: 404 });
  }
  const [, token, ext] = match;

  let media = await db
    .prepare(
      `SELECT p.r2_key, p.mime_type, p.size_bytes, p.etag, s.title
         FROM space_parts p
         JOIN spaces s ON s.id = p.space_id
        WHERE p.part_token = ?
          AND s.status = 'ready'
          AND s.audio_cleared_at IS NULL
        LIMIT 1`
    )
    .bind(token)
    .first<ResolvedMediaRow>();

  if (!media) {
    media = await db
      .prepare(
        `SELECT r2_key, mime_type, size_bytes, NULL AS etag, title
           FROM clips
          WHERE part_token = ?
            AND audio_cleared_at IS NULL
          LIMIT 1`
      )
      .bind(token)
      .first<ResolvedMediaRow>();
  }

  if (!media) {
    return new Response('Not found', { status: 404 });
  }

  // Enforce exact extension match (.mp3 vs .m4a)
  const expectedExt = extensionForMime(media.mime_type);
  if (ext !== expectedExt) {
    return new Response('Not found', { status: 404 });
  }

  const url = new URL(context.request.url);
  const wantDownload = url.searchParams.get('download') === '1';
  const baseHeaders = new Headers({
    'Content-Type': media.mime_type,
    'Accept-Ranges': 'bytes',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
  });
  if (media.etag) {
    baseHeaders.set('ETag', `"${media.etag.replace(/"/g, '')}"`);
  }
  if (wantDownload) {
    baseHeaders.set(
      'Content-Disposition',
      `attachment; filename="${sanitizeFilenameBase(media.title)}${expectedExt}"`
    );
  }

  if (context.request.method === 'HEAD') {
    const head = await r2.head(media.r2_key);
    if (!head) return new Response('Not found', { status: 404 });
    baseHeaders.set('Content-Length', String(head.size));
    if (head.httpEtag) baseHeaders.set('ETag', head.httpEtag);
    else if (head.etag) baseHeaders.set('ETag', `"${head.etag.replace(/"/g, '')}"`);
    return new Response(null, { status: 200, headers: baseHeaders });
  }

  const rangeHeader = context.request.headers.get('Range');
  const totalSize = media.size_bytes;
  const parsedRange = parseRangeHeader(rangeHeader, totalSize);

  if (rangeHeader && !parsedRange) {
    baseHeaders.set('Content-Range', `bytes */${totalSize}`);
    return new Response('Range Not Satisfiable', { status: 416, headers: baseHeaders });
  }

  if (parsedRange) {
    const obj = await r2.get(media.r2_key, {
      range: { offset: parsedRange.offset, length: parsedRange.length },
    });
    if (!obj || !obj.body) return new Response('Not found', { status: 404 });
    baseHeaders.set('Content-Length', String(parsedRange.length));
    baseHeaders.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${obj.size}`);
    if (obj.httpEtag) baseHeaders.set('ETag', obj.httpEtag);
    return new Response(obj.body, { status: 206, headers: baseHeaders });
  }

  const obj = await r2.get(media.r2_key);
  if (!obj || !obj.body) return new Response('Not found', { status: 404 });
  baseHeaders.set('Content-Length', String(obj.size));
  if (obj.httpEtag) baseHeaders.set('ETag', obj.httpEtag);
  return new Response(obj.body, { status: 200, headers: baseHeaders });
}

export const onRequestGet = resolveMedia;
export const onRequestHead = resolveMedia;
export const onRequestOptions = async (): Promise<Response> =>
  new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
    },
  });
