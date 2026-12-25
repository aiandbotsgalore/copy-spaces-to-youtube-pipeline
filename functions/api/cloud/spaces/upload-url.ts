/**
 * POST /api/cloud/spaces/upload-url
 * Issues an exact-size, exact-MIME pre-signed R2 PUT URL for direct browser uploads.
 * Drops Pages Function streaming (100 MB body limit) completely.
 *
 * Strictly allows podcast-compatible `.mp3` and `.m4a` (`audio/mpeg`, `audio/mp4`,
 * `audio/x-m4a`). Preserves the exact browser contentType inside `pending_uploads`
 * so the SigV4 signature and subsequent R2 `head` verification always match
 * (Safari/macOS often report `.m4a` as `audio/x-m4a`).
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { signR2PresignedPutUrl } from '../../../_shared/cloudCrypto';
import { releaseReservedQuotaAtomic, reserveQuotaAtomic } from '../../../_shared/cloudQuota';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';
import {
  extensionForMime,
  isAllowedUploadContentType,
  normalizeStoredAudioMime,
} from '../../../_shared/cloudUrlPolicy';

const UPLOAD_TTL_SEC = 60 * 60 * 2; // 2 hours

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2Endpoint = context.env.PUBLIC_R2_ENDPOINT?.trim();
  const r2AccessKey = context.env.PUBLIC_R2_ACCESS_KEY?.trim();
  const r2SecretKey = context.env.PUBLIC_R2_SECRET_KEY?.trim();
  const r2Bucket = (context.env.PUBLIC_R2_BUCKET || 'spacepipe-public-spaces').trim();

  if (!db || !r2Endpoint || !r2AccessKey || !r2SecretKey) {
    return jsonResponse(
      { ok: false, error: 'Direct cloud uploads are not configured on this deployment yet.' },
      503
    );
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
  }

  let body: {
    sizeBytes?: number;
    contentType?: string;
    durationSec?: number;
    title?: string;
    description?: string;
    recordedAt?: string;
  };
  try {
    body = (await context.request.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const sizeBytes = Math.floor(Number(body.sizeBytes || 0));
  const rawContentType = (body.contentType || '').split(';')[0].trim().toLowerCase();
  const durationSec = Math.max(0, Math.round(Number(body.durationSec || 0)));

  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return jsonResponse({ ok: false, error: 'File size must be greater than 0 bytes.' }, 400);
  }
  if (!isAllowedUploadContentType(rawContentType)) {
    return jsonResponse(
      { ok: false, error: 'Only .mp3 and .m4a audio files are supported for podcast feeds.' },
      400
    );
  }

  const reserve = await reserveQuotaAtomic(db, user.id, sizeBytes);
  if (!reserve.ok) {
    return jsonResponse({ ok: false, error: reserve.message }, 403);
  }

  const uploadId = crypto.randomUUID();
  const spaceId = crypto.randomUUID();
  const ext = extensionForMime(normalizeStoredAudioMime(rawContentType));
  const r2Key = `u/${user.id}/spaces/${spaceId}/part-1${ext}`;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + UPLOAD_TTL_SEC * 1000).toISOString();

  const recordedAt =
    body.recordedAt && !Number.isNaN(Date.parse(body.recordedAt))
      ? new Date(body.recordedAt).toISOString()
      : nowIso;
  const title = (body.title || 'Uploaded Audio').trim().slice(0, 160);
  const description = (body.description || '').trim().slice(0, 1000);

  let uploadUrl: string;
  try {
    uploadUrl = await signR2PresignedPutUrl({
      endpoint: r2Endpoint,
      bucket: r2Bucket,
      key: r2Key,
      accessKeyId: r2AccessKey,
      secretAccessKey: r2SecretKey,
      contentLength: sizeBytes,
      contentType: rawContentType,
      expiresInSec: 900, // 15 min PUT link validity
      now,
    });
  } catch {
    await releaseReservedQuotaAtomic(db, user.id, sizeBytes).catch(() => {});
    return jsonResponse({ ok: false, error: 'Could not generate upload link.' }, 500);
  }

  try {
    await db
      .prepare(
        `INSERT INTO pending_uploads (
           id, user_id, r2_key, expected_size_bytes, content_type,
           title, description, recorded_at, duration_sec, status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .bind(
        uploadId,
        user.id,
        r2Key,
        sizeBytes,
        rawContentType,
        title,
        description,
        recordedAt,
        durationSec,
        expiresAtIso,
        nowIso
      )
      .run();
  } catch {
    await releaseReservedQuotaAtomic(db, user.id, sizeBytes).catch(() => {});
    return jsonResponse({ ok: false, error: 'Could not initialize upload.' }, 500);
  }

  return jsonResponse({
    ok: true,
    uploadId,
    spaceId,
    r2Key,
    uploadUrl,
    requiredHeaders: {
      'Content-Type': rawContentType,
      'Content-Length': String(sizeBytes),
    },
  });
};
