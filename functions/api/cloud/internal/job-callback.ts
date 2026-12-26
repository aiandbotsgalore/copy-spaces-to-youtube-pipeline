/**
 * POST /api/cloud/internal/job-callback
 * Receives HMAC-signed progress, completion, and failure callbacks from Modal.
 *   - Verifies HMAC-SHA256 + ±5 minute replay window
 *   - Enforces idempotency via `completion_id`
 *   - Wraps the completion quota swap in try/catch: if a mid-transcode quota
 *     collision triggers a CHECK constraint error, deletes all newly uploaded
 *     R2 part keys immediately, releases `reserved_bytes`, and marks failed.
 */
import { jsonResponse } from '../../../_shared/cloudAuth';
import { redactAlertText, sendFailureAlert } from '../../../_shared/cloudAlerts';
import { generateRandomToken, verifyHmacRequest } from '../../../_shared/cloudCrypto';
import {
  commitReservedToUsedAtomic,
  releaseReservedQuotaAtomic,
} from '../../../_shared/cloudQuota';
import {
  computeNextRetryIso,
  DEFAULT_MAX_ATTEMPTS,
  dispatchAutoHealWorkflow,
  LIVE_WAIT_MAX_HOURS,
  sanitizeUserFacingError,
} from '../../../_shared/cloudRetry';
import { enqueueCloudTranscription } from '../../../_shared/cloudTranscribe';
import type { CloudEnv, CloudIngestJobRow, PagesEventContext } from '../../../_shared/cloudTypes';
import { normalizeStoredAudioMime } from '../../../_shared/cloudUrlPolicy';

interface CallbackPart {
  part_number: number;
  label?: string;
  r2_key: string;
  mime_type?: string;
  size_bytes: number;
  etag?: string;
  duration_sec?: number;
  start_sec?: number;
  end_sec?: number | null;
}

interface CallbackPayload {
  job_type?: 'url_ingest' | 'transcribe';
  job_id: string;
  space_id: string;
  user_id: string;
  status: 'downloading' | 'splitting' | 'ready' | 'failed';
  stage_label?: string;
  progress_pct?: number;
  completion_id?: string;
  title?: string;
  host_handle?: string;
  description?: string;
  recorded_at?: string | null;
  duration_sec?: number;
  total_bytes?: number;
  parts?: CallbackPart[];
  transcript_r2_key?: string;
  segment_count?: number;
  failure_category?: 'transient' | 'live_wait' | 'permanent' | 'quota';
  error_message?: string;
  internal_error?: string;
}

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  const secret = context.env.INGEST_WORKER_SECRET?.trim() || '';

  if (!db || !r2 || !secret) {
    return jsonResponse({ ok: false, error: 'Server not configured.' }, 503);
  }

  const rawBody = await context.request.text();
  const verification = await verifyHmacRequest(
    secret,
    context.request.headers.get('X-SpacePipe-Timestamp'),
    context.request.headers.get('X-SpacePipe-Signature'),
    rawBody,
    300
  );
  if (!verification.ok) {
    return jsonResponse({ ok: false, error: 'Unauthorized callback.' }, 401);
  }

  let body: CallbackPayload;
  try {
    body = JSON.parse(rawBody) as CallbackPayload;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON payload.' }, 400);
  }

  if (!body.job_id || !body.space_id || !body.user_id || !body.status) {
    return jsonResponse({ ok: false, error: 'Missing required callback fields.' }, 400);
  }

  const job = await db
    .prepare('SELECT * FROM ingest_jobs WHERE id = ? AND space_id = ? AND user_id = ? LIMIT 1')
    .bind(body.job_id, body.space_id, body.user_id)
    .first<CloudIngestJobRow>();

  if (!job) {
    return jsonResponse({ ok: false, error: 'Job not found.' }, 404);
  }

  // Idempotency: ignore duplicate terminal callbacks
  if (body.completion_id && job.completion_id === body.completion_id) {
    return jsonResponse({ ok: true, duplicate: true });
  }
  if (job.status === 'ready' || job.status === 'failed') {
    return jsonResponse({ ok: true, duplicate: true });
  }

  const nowIso = new Date().toISOString();
  const isTranscribeJob = job.job_type === 'transcribe' || body.job_type === 'transcribe';

  // Dedicated branch for GPU transcription jobs (never touches audio quota or space audio status)
  if (isTranscribeJob) {
    if (body.status === 'downloading' || body.status === 'splitting') {
      if (job.status === 'queued' && job.next_retry_at) {
        return jsonResponse({ ok: true, ignoredStaleProgress: true });
      }
      const stageLabel = (body.stage_label || 'Transcribing…').slice(0, 80);
      const pct = Math.min(99, Math.max(0, Math.round(body.progress_pct ?? 25)));
      await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'downloading', stage_label = ?, progress_pct = ?,
                  started_at = COALESCE(started_at, ?)
            WHERE id = ?`
        )
        .bind(stageLabel, pct, nowIso, job.id)
        .run();
      return jsonResponse({ ok: true });
    }
    if (body.status === 'failed') {
      const rawErr = redactAlertText(body.internal_error || body.error_message || 'Transcription failed.', 800);
      const category = body.failure_category || 'transient';
      const maxAttempts = job.max_attempts || DEFAULT_MAX_ATTEMPTS;
      const nextRetry = computeNextRetryIso(job.attempts || 1, maxAttempts, category);
      if (nextRetry) {
        await db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'queued', stage_label = 'Hit a snag — retrying transcription automatically…',
                    progress_pct = 8, completion_id = NULL, failure_category = ?,
                    next_retry_at = ?, internal_error = ?, error_message = NULL
              WHERE id = ?`
          )
          .bind(category, nextRetry, rawErr, job.id)
          .run();
        return jsonResponse({ ok: true, retrying: true, nextRetryAt: nextRetry });
      }
      const cleanErr = sanitizeUserFacingError(body.error_message || rawErr, 'transcribe', category);
      await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Transcription Failed', progress_pct = 0,
                  completion_id = ?, failure_category = ?, next_retry_at = NULL,
                  error_message = ?, internal_error = ?, finished_at = ?
            WHERE id = ?`
        )
        .bind(body.completion_id || null, category, cleanErr, rawErr, nowIso, job.id)
        .run();
      context.waitUntil(
        Promise.allSettled([
          sendFailureAlert(context.env, {
            category: 'transcription',
            title: 'Transcription job failed',
            message: rawErr,
            spaceId: job.space_id,
            jobId: job.id,
            userId: job.user_id,
          }),
          category === 'transient'
            ? dispatchAutoHealWorkflow(context.env, {
                jobId: job.id,
                spaceId: job.space_id,
                jobType: 'transcribe',
                errorMessage: rawErr,
              })
            : Promise.resolve(false),
        ])
      );
      return jsonResponse({ ok: true });
    }
    const trKey = (body.transcript_r2_key || '').trim();
    const expectedTrPrefix = `u/${job.user_id}/spaces/${job.space_id}/`;
    if (!trKey || !trKey.startsWith(expectedTrPrefix)) {
      return jsonResponse({ ok: false, error: 'Invalid transcript R2 key.' }, 400);
    }
    const finalDur = Math.max(0, Math.round(body.duration_sec || 0));
    await db.batch([
      db
        .prepare(
          `UPDATE spaces
              SET transcript_r2_key = ?,
                  duration_sec = CASE WHEN duration_sec = 0 AND ? > 0 THEN ? ELSE duration_sec END,
                  updated_at = ?
            WHERE id = ? AND user_id = ?`
        )
        .bind(trKey, finalDur, finalDur, nowIso, job.space_id, job.user_id),
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'ready', stage_label = 'Transcribed', progress_pct = 100,
                  audio_duration_sec = CASE WHEN ? > 0 THEN ? ELSE audio_duration_sec END,
                  completion_id = ?, failure_category = NULL, next_retry_at = NULL,
                  error_message = NULL, internal_error = NULL, finished_at = ?
            WHERE id = ?`
        )
        .bind(finalDur, finalDur, body.completion_id || null, nowIso, job.id),
    ]);
    return jsonResponse({ ok: true, status: 'ready', transcriptKey: trKey });
  }

  if (body.status === 'downloading' || body.status === 'splitting') {
    if (job.status === 'queued' && job.next_retry_at) {
      return jsonResponse({ ok: true, ignoredStaleProgress: true });
    }
    const stageLabel = (body.stage_label || body.status).slice(0, 80);
    const pct = Math.min(99, Math.max(0, Math.round(body.progress_pct ?? 20)));
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = ?, stage_label = ?, progress_pct = ?,
                  started_at = COALESCE(started_at, ?)
            WHERE id = ?`
        )
        .bind(body.status, stageLabel, pct, nowIso, job.id),
      db
        .prepare('UPDATE spaces SET status = ?, updated_at = ? WHERE id = ?')
        .bind(body.status, nowIso, job.space_id),
    ]);
    return jsonResponse({ ok: true });
  }

  if (body.status === 'failed') {
    const rawErr = redactAlertText(body.internal_error || body.error_message || 'Download failed.', 800);
    const category = body.failure_category || 'transient';

    // Convert still-live X Spaces to automatic background watching instead of failing
    if (category === 'live_wait') {
      const nextPollIso = computeNextRetryIso(job.attempts || 1, job.max_attempts || DEFAULT_MAX_ATTEMPTS, 'live_wait');
      const waitUntilIso = new Date(Date.now() + LIVE_WAIT_MAX_HOURS * 60 * 60 * 1000).toISOString();
      await db.batch([
        db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'queued', stage_label = 'Space is live on X — waiting to auto-save when it ends…',
                    progress_pct = 5, completion_id = NULL, failure_category = 'live_wait',
                    next_retry_at = ?, internal_error = ?, error_message = NULL
              WHERE id = ?`
          )
          .bind(nextPollIso, rawErr, job.id),
        db
          .prepare(
            `UPDATE spaces
                SET status = 'queued', live_wait_until = COALESCE(live_wait_until, ?),
                    error_message = NULL, internal_error = ?, updated_at = ?
              WHERE id = ?`
          )
          .bind(waitUntilIso, rawErr, nowIso, job.space_id),
      ]);
      return jsonResponse({ ok: true, liveWait: true, nextCheckAt: nextPollIso });
    }

    // Schedule silent background retry for transient failures while attempts remain
    const maxAttempts = job.max_attempts || DEFAULT_MAX_ATTEMPTS;
    const nextRetry = computeNextRetryIso(job.attempts || 1, maxAttempts, category);
    if (nextRetry) {
      await db.batch([
        db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'queued', stage_label = 'Hit a snag — retrying download automatically…',
                    progress_pct = 8, completion_id = NULL, failure_category = ?,
                    next_retry_at = ?, internal_error = ?, error_message = NULL
              WHERE id = ?`
          )
          .bind(category, nextRetry, rawErr, job.id),
        db
          .prepare(
            `UPDATE spaces
                SET status = 'queued', error_message = NULL, internal_error = ?, updated_at = ?
              WHERE id = ?`
          )
          .bind(rawErr, nowIso, job.space_id),
      ]);
      return jsonResponse({ ok: true, retrying: true, nextRetryAt: nextRetry });
    }

    const cleanErr = sanitizeUserFacingError(body.error_message || rawErr, 'url_ingest', category);
    await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes);
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Failed', progress_pct = 0,
                  reserved_bytes = 0, completion_id = ?, failure_category = ?, next_retry_at = NULL,
                  error_message = ?, internal_error = ?, finished_at = ?
            WHERE id = ?`
        )
        .bind(body.completion_id || null, category, cleanErr, rawErr, nowIso, job.id),
      db
        .prepare(
          `UPDATE spaces
              SET status = 'failed', error_message = ?, internal_error = ?, updated_at = ?
            WHERE id = ?`
        )
        .bind(cleanErr, rawErr, nowIso, job.space_id),
    ]);
    context.waitUntil(
      Promise.allSettled([
        sendFailureAlert(context.env, {
          category: 'download',
          title: 'Space download failed',
          message: rawErr,
          spaceId: job.space_id,
          jobId: job.id,
          userId: job.user_id,
        }),
        category === 'transient'
          ? dispatchAutoHealWorkflow(context.env, {
              jobId: job.id,
              spaceId: job.space_id,
              jobType: 'url_ingest',
              errorMessage: rawErr,
            })
          : Promise.resolve(false),
      ])
    );
    return jsonResponse({ ok: true });
  }

  // status === 'ready'
  const parts = Array.isArray(body.parts) ? body.parts : [];
  if (parts.length === 0) {
    await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes);
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Failed', reserved_bytes = 0,
                  completion_id = ?, error_message = 'Worker returned no audio parts.', finished_at = ?
            WHERE id = ?`
        )
        .bind(body.completion_id || null, nowIso, job.id),
      db
        .prepare(
          `UPDATE spaces SET status = 'failed', error_message = 'No audio parts produced.', updated_at = ? WHERE id = ?`
        )
        .bind(nowIso, job.space_id),
    ]);
    context.waitUntil(
      sendFailureAlert(context.env, {
        category: 'download',
        title: 'Download finished with 0 audio parts',
        message: 'Worker returned status=ready with an empty parts array.',
        spaceId: job.space_id,
        jobId: job.id,
        userId: job.user_id,
      })
    );
    return jsonResponse({ ok: false, error: 'No parts provided.' }, 400);
  }

  // Validate all R2 keys stay strictly inside this user's namespace
  const expectedPrefix = `u/${job.user_id}/spaces/${job.space_id}/`;
  for (const part of parts) {
    if (!part.r2_key || !part.r2_key.startsWith(expectedPrefix)) {
      return jsonResponse({ ok: false, error: 'Invalid part key namespace.' }, 400);
    }
  }

  const totalActualBytes = parts.reduce((acc, p) => acc + Math.max(0, Math.floor(p.size_bytes || 0)), 0);

  // Mid-transcode quota collision guard: CHECK constraint rolls back batch if over quota
  try {
    await commitReservedToUsedAtomic(db, job.user_id, job.reserved_bytes, totalActualBytes);
  } catch {
    // Delete all newly uploaded R2 part files so zero orphan bytes leak
    await Promise.allSettled(parts.map(p => r2.delete(p.r2_key)));
    await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes).catch(() => {});
    const quotaMsg =
      'Storage limit reached while finishing download. Delete an older Space to free up room.';
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Storage Full', progress_pct = 0,
                  reserved_bytes = 0, completion_id = ?, error_message = ?, finished_at = ?
            WHERE id = ?`
        )
        .bind(body.completion_id || null, quotaMsg, nowIso, job.id),
      db
        .prepare(
          `UPDATE spaces
              SET status = 'failed', error_message = ?, updated_at = ?
            WHERE id = ?`
        )
        .bind(quotaMsg, nowIso, job.space_id),
    ]);
    return jsonResponse({ ok: false, error: quotaMsg }, 409);
  }

  const partStatements = parts.map((p, idx) => {
    const partToken = generateRandomToken(24);
    const mime = normalizeStoredAudioMime(p.mime_type || 'audio/mp4');
    return db
      .prepare(
        `INSERT INTO space_parts (
           id, space_id, part_number, label, part_token, r2_key, mime_type,
           size_bytes, etag, duration_sec, start_sec, end_sec, is_archive_only
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .bind(
        crypto.randomUUID(),
        job.space_id,
        p.part_number || idx + 1,
        (p.label || '').slice(0, 40),
        partToken,
        p.r2_key,
        mime,
        Math.max(0, Math.floor(p.size_bytes || 0)),
        p.etag ? String(p.etag).slice(0, 128) : null,
        Math.max(0, Math.round(p.duration_sec || 0)),
        Math.max(0, Math.round(p.start_sec || 0)),
        typeof p.end_sec === 'number' ? Math.round(p.end_sec) : null
      );
  });

  const cleanTitle = (body.title || '').trim().slice(0, 160);
  const cleanRecorded = body.recorded_at && !Number.isNaN(Date.parse(body.recorded_at))
    ? new Date(body.recorded_at).toISOString()
    : nowIso;

  await db.batch([
    ...partStatements,
    db
      .prepare(
        `UPDATE spaces
            SET title = CASE WHEN ? != '' THEN ? ELSE title END,
                host_handle = ?,
                description = ?,
                recorded_at = ?,
                duration_sec = ?,
                status = 'ready',
                error_message = NULL,
                internal_error = NULL,
                live_wait_until = NULL,
                total_bytes = ?,
                updated_at = ?
          WHERE id = ?`
      )
      .bind(
        cleanTitle,
        cleanTitle,
        (body.host_handle || '').trim().slice(0, 60),
        (body.description || '').trim().slice(0, 1000),
        cleanRecorded,
        Math.max(0, Math.round(body.duration_sec || 0)),
        totalActualBytes,
        nowIso,
        job.space_id
      ),
    db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'ready', stage_label = 'Ready', progress_pct = 100,
                reserved_bytes = 0, completion_id = ?, failure_category = NULL,
                next_retry_at = NULL, error_message = NULL, internal_error = NULL, finished_at = ?
          WHERE id = ?`
      )
      .bind(body.completion_id || null, nowIso, job.id),
  ]);

  // Auto-enqueue GPU transcription (with speaker labels) if user is within their 40 hours/day limit
  const origin = new URL(context.request.url).origin;
  context.waitUntil(
    enqueueCloudTranscription({
      env: context.env,
      origin,
      userId: job.user_id,
      space: {
        id: job.space_id,
        duration_sec: Math.max(0, Math.round(body.duration_sec || 0)),
        status: 'ready',
        audio_cleared_at: null,
      },
      parts: parts.map((p, idx) => ({
        part_number: p.part_number || idx + 1,
        r2_key: p.r2_key,
        start_sec: Math.max(0, Math.round(p.start_sec || 0)),
        duration_sec: Math.max(0, Math.round(p.duration_sec || 0)),
      })),
    }).catch(() => {})
  );

  return jsonResponse({ ok: true, status: 'ready', parts: parts.length });
};
