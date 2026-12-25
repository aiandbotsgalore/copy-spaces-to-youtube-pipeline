/**
 * POST /api/cloud/spaces/ingest
 * Queues a public URL Space download on the shared Modal worker:
 *   - Validates auth + SSRF URL allowlist
 *   - Returns existing active Space if already downloaded/queued
 *   - Unlimited concurrent & daily downloads per user
 *   - Atomically reserves accounting buffer on `users` and `global_stats`
 *   - Passes `max_allowed_bytes` + HMAC + timestamp to Modal webhook
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { signHmacSha256 } from '../../../_shared/cloudCrypto';
import {
  DEFAULT_INGEST_RESERVATION_BYTES,
  releaseReservedQuotaAtomic,
  reserveQuotaAtomic,
} from '../../../_shared/cloudQuota';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';
import { validatePublicIngestUrl } from '../../../_shared/cloudUrlPolicy';

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) {
    return jsonResponse({ ok: false, error: 'Cloud storage is not configured yet.' }, 503);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
  }

  const workerUrl = context.env.INGEST_WORKER_URL?.trim();
  const workerSecret = context.env.INGEST_WORKER_SECRET?.trim();
  if (!workerUrl || !workerSecret) {
    return jsonResponse(
      {
        ok: false,
        error:
          'Cloud downloader worker is not connected yet. You can still upload an .mp3 or .m4a file directly.',
      },
      503
    );
  }

  let body: { url?: string };
  try {
    body = (await context.request.json()) as { url?: string };
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const check = validatePublicIngestUrl(body.url || '');
  if (!check.ok) {
    return jsonResponse({ ok: false, error: check.error }, 400);
  }

  // Return existing active Space immediately if user already saved this Space ID
  if (check.sourceId) {
    const existing = await db
      .prepare(
        `SELECT id, title, status FROM spaces
          WHERE user_id = ? AND source_id = ? AND status NOT IN ('failed', 'deleting')
          LIMIT 1`
      )
      .bind(user.id, check.sourceId)
      .first<{ id: string; title: string; status: string }>();
    if (existing) {
      return jsonResponse(
        {
          ok: true,
          duplicate: true,
          spaceId: existing.id,
          status: existing.status,
          message: 'This Space is already in your archive.',
        },
        200
      );
    }
  }

  // Atomic reservation on both users and global_stats
  const reserve = await reserveQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES);
  if (!reserve.ok) {
    return jsonResponse({ ok: false, error: reserve.message }, 403);
  }

  const maxAllowedBytes =
    Math.min(reserve.userRemainingBytes, reserve.globalRemainingBytes) +
    DEFAULT_INGEST_RESERVATION_BYTES;

  const spaceId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const fallbackTitle = check.sourceId?.startsWith('xspace:')
    ? `X Space ${check.sourceId.slice(7)}`
    : 'Queued Space';

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO spaces (
             id, user_id, source_url, source_id, title, host_handle, description,
             recorded_at, duration_sec, status, youtube_status, total_bytes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, '', '', ?, 0, 'queued', 'approved', 0, ?, ?)`
        )
        .bind(spaceId, user.id, check.normalizedUrl, check.sourceId, fallbackTitle, nowIso, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ingest_jobs (
             id, user_id, space_id, job_type, status, stage_label, progress_pct,
             reserved_bytes, attempts, created_at
           ) VALUES (?, ?, ?, 'url_ingest', 'queued', 'Queued', 5, ?, 1, ?)`
        )
        .bind(jobId, user.id, spaceId, DEFAULT_INGEST_RESERVATION_BYTES, nowIso),
    ]);
  } catch (err) {
    await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
    const msg = String((err as Error)?.message || '');
    if (/UNIQUE/i.test(msg)) {
      return jsonResponse(
        { ok: false, error: 'This Space is already being downloaded in your account.' },
        409
      );
    }
    return jsonResponse({ ok: false, error: 'Could not queue download.' }, 500);
  }

  const origin = new URL(context.request.url).origin;
  const payload = {
    job_id: jobId,
    space_id: spaceId,
    user_id: user.id,
    source_url: check.normalizedUrl,
    max_allowed_bytes: maxAllowedBytes,
    callback_url: `${origin}/api/cloud/internal/job-callback`,
  };
  const rawPayload = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256(workerSecret, ts, rawPayload);

  try {
    const dispatchRes = await fetch(workerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SpacePipe-Timestamp': ts,
        'X-SpacePipe-Signature': `sha256=${sig}`,
      },
      body: rawPayload,
    });
    if (!dispatchRes.ok && dispatchRes.status !== 202) {
      throw new Error(`Worker returned HTTP ${dispatchRes.status}`);
    }
  } catch {
    await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
    const failIso = new Date().toISOString();
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Failed', reserved_bytes = 0,
                  error_message = 'Could not start cloud downloader worker.', finished_at = ?
            WHERE id = ?`
        )
        .bind(failIso, jobId),
      db
        .prepare(
          `UPDATE spaces
              SET status = 'failed', error_message = 'Could not start cloud downloader worker.', updated_at = ?
            WHERE id = ?`
        )
        .bind(failIso, spaceId),
    ]);
    return jsonResponse(
      { ok: false, error: 'Could not reach the cloud downloader worker right now. Please try again.' },
      502
    );
  }

  return jsonResponse(
    {
      ok: true,
      jobId,
      spaceId,
      status: 'queued',
    },
    202
  );
};
