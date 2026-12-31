/**
 * POST /api/cloud/spaces/complete-upload
 * Finalizes a direct pre-signed R2 PUT upload:
 *   1. Runs R2 `head` and verifies exact `expected_size_bytes` and `pending_uploads.content_type`
 *   2. On ANY mismatch, immediately deletes the R2 object, expires the upload, and refunds reservation
 *   3. On match, normalizes `audio/x-m4a` -> `audio/mp4` when inserting into `space_parts.mime_type`
 *   4. Atomically commits reserved -> used bytes on both `users` and `global_stats`
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { generateRandomToken } from '../../../_shared/cloudCrypto';
import {
  commitReservedToUsedAtomic,
  releaseReservedQuotaAtomic,
} from '../../../_shared/cloudQuota';
import { enqueueCloudTranscription } from '../../../_shared/cloudTranscribe';
import type { CloudEnv, CloudPendingUploadRow, PagesEventContext } from '../../../_shared/cloudTypes';
import { extensionForMime, isSafeScopedR2Key, normalizeStoredAudioMime } from '../../../_shared/cloudUrlPolicy';

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) {
    return jsonResponse({ ok: false, error: 'Cloud storage is not configured yet.' }, 503);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
  }

  let body: { uploadId?: string; durationSec?: number; title?: string; description?: string };
  try {
    body = (await context.request.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const uploadId = (body.uploadId || '').trim();
  if (!uploadId) {
    return jsonResponse({ ok: false, error: 'Missing uploadId.' }, 400);
  }

  const pending = await db
    .prepare(
      `SELECT * FROM pending_uploads
        WHERE id = ? AND user_id = ? AND status = 'pending' LIMIT 1`
    )
    .bind(uploadId, user.id)
    .first<CloudPendingUploadRow>();

  if (!pending) {
    return jsonResponse({ ok: false, error: 'Upload not found or already completed.' }, 404);
  }

  // Validate R2 key stays inside this user's namespace before touching R2
  const expectedPrefix = `u/${user.id}/spaces/`;
  const parts = pending.r2_key.split('/');
  const spaceId = parts.length >= 5 ? parts[3] : '';
  if (!isSafeScopedR2Key(pending.r2_key, expectedPrefix) || !spaceId) {
    return jsonResponse({ ok: false, error: 'Invalid upload storage path.' }, 400);
  }

  const head = await r2.head(pending.r2_key);
  const actualType = (head?.httpMetadata?.contentType || '').split(';')[0].trim().toLowerCase();
  const sizeMatches = head !== null && head.size === pending.expected_size_bytes;
  const typeMatches = !actualType || actualType === pending.content_type;

  if (!head || !sizeMatches || !typeMatches) {
    const expireRes = await db
      .prepare(`UPDATE pending_uploads SET status = 'expired' WHERE id = ? AND user_id = ? AND status = 'pending'`)
      .bind(pending.id, user.id)
      .run();
    if (typeof expireRes.meta?.changes === 'number' && expireRes.meta.changes === 0) {
      return jsonResponse({ ok: false, error: 'Upload not found or already completed.' }, 409);
    }
    await r2.delete(pending.r2_key).catch(() => {});
    await releaseReservedQuotaAtomic(db, user.id, pending.expected_size_bytes).catch(() => {});
    return jsonResponse(
      { ok: false, error: 'Uploaded file did not match the expected size or audio type and was removed.' },
      400
    );
  }

  // Atomically claim the pending upload so concurrent calls cannot double-charge or delete R2 audio
  const claimRes = await db
    .prepare(`UPDATE pending_uploads SET status = 'completed' WHERE id = ? AND user_id = ? AND status = 'pending'`)
    .bind(pending.id, user.id)
    .run();
  if (typeof claimRes.meta?.changes === 'number' && claimRes.meta.changes === 0) {
    return jsonResponse({ ok: false, error: 'Upload not found or already completed.' }, 409);
  }

  const normalizedMime = normalizeStoredAudioMime(pending.content_type);
  const partToken = generateRandomToken(24);
  const rawDuration = Number(body.durationSec ?? pending.duration_sec ?? 0);
  const finalDurationSec = Number.isFinite(rawDuration) ? Math.max(0, Math.round(rawDuration)) : 0;
  const finalTitle = (body.title || pending.title || 'Uploaded Audio').trim().slice(0, 160);
  const finalDesc = (body.description ?? pending.description ?? '').trim().slice(0, 1000);
  const nowIso = new Date().toISOString();

  try {
    await commitReservedToUsedAtomic(db, user.id, pending.expected_size_bytes, head.size);
  } catch {
    await r2.delete(pending.r2_key).catch(() => {});
    await db
      .prepare(`UPDATE pending_uploads SET status = 'expired' WHERE id = ? AND user_id = ?`)
      .bind(pending.id, user.id)
      .run();
    await releaseReservedQuotaAtomic(db, user.id, pending.expected_size_bytes).catch(() => {});
    return jsonResponse(
      { ok: false, error: 'Storage limit reached while saving upload.' },
      409
    );
  }

  await db.batch([
    db
      .prepare(
        `INSERT INTO spaces (
           id, user_id, source_url, source_id, title, host_handle, description,
           recorded_at, duration_sec, status, youtube_status, total_bytes, created_at, updated_at
         ) VALUES (?, ?, NULL, NULL, ?, '', ?, ?, ?, 'ready', 'approved', ?, ?, ?)`
      )
      .bind(
        spaceId,
        user.id,
        finalTitle,
        finalDesc,
        pending.recorded_at,
        finalDurationSec,
        head.size,
        nowIso,
        nowIso
      ),
    db
      .prepare(
        `INSERT INTO space_parts (
           id, space_id, part_number, label, part_token, r2_key, mime_type,
           size_bytes, etag, duration_sec, start_sec, end_sec, is_archive_only
         ) VALUES (?, ?, 1, '', ?, ?, ?, ?, ?, ?, 0, ?, 0)`
      )
      .bind(
        crypto.randomUUID(),
        spaceId,
        partToken,
        pending.r2_key,
        normalizedMime,
        head.size,
        head.etag ? head.etag.replace(/"/g, '') : null,
        finalDurationSec,
        finalDurationSec || null
      ),
    db
      .prepare(
        `INSERT INTO ingest_jobs (
           id, user_id, space_id, job_type, status, stage_label, progress_pct,
           reserved_bytes, attempts, started_at, finished_at, created_at
         ) VALUES (?, ?, ?, 'local_upload', 'ready', 'Ready', 100, 0, 1, ?, ?, ?)`
      )
      .bind(crypto.randomUUID(), user.id, spaceId, nowIso, nowIso, nowIso),
  ]);

  const origin = new URL(context.request.url).origin;
  context.waitUntil(
    enqueueCloudTranscription({
      env: context.env,
      origin,
      userId: user.id,
      space: {
        id: spaceId,
        duration_sec: finalDurationSec,
        status: 'ready',
        audio_cleared_at: null,
      },
      parts: [
        {
          part_number: 1,
          r2_key: pending.r2_key,
          start_sec: 0,
          duration_sec: finalDurationSec,
        },
      ],
    }).catch(() => {})
  );

  return jsonResponse({
    ok: true,
    spaceId,
    mediaUrl: `${origin}/media/${encodeURIComponent(partToken)}${extensionForMime(normalizedMime)}`,
  });
};
