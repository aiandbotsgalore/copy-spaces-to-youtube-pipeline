/**
 * POST /api/cloud/internal/job-callback
 * Receives HMAC-signed progress, completion, and failure callbacks from Modal.
 *   - Verifies HMAC-SHA256 + ±5 minute replay window
 *   - Enforces idempotency via `completion_id`
 *   - Wraps the completion quota swap in try/catch: if a mid-transcode quota
 *     collision triggers a CHECK constraint error, deletes all newly uploaded
 *     R2 part keys immediately, releases `reserved_bytes`, and marks failed.
 */
import * as Sentry from '@sentry/cloudflare';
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
import type { CloudEnv, CloudIngestJobRow, D1Result, PagesEventContext } from '../../../_shared/cloudTypes';
import { normalizeStoredAudioMime } from '../../../_shared/cloudUrlPolicy';

const ALLOWED_CALLBACK_STATUSES = new Set(['downloading', 'splitting', 'ready', 'failed']);

function isZeroChanges(res: D1Result<unknown> | undefined): boolean {
  return typeof res?.meta?.changes === 'number' && res.meta.changes === 0;
}

function isSafeScopedR2Key(key: string, expectedPrefix: string): boolean {
  return (
    key.startsWith(expectedPrefix) &&
    key.length > expectedPrefix.length &&
    !key.includes('..') &&
    !key.includes('\\') &&
    !key.includes('\0')
  );
}

function reportCallbackIssueToSentry(
  env: CloudEnv,
  details: {
    message: string;
    jobId: string;
    spaceId: string;
    jobType: string;
    phase: string;
    category?: string;
    err?: unknown;
    level?: 'warning' | 'error';
  }
): void {
  if (!env.SENTRY_DSN?.trim()) return;
  try {
    Sentry.withScope(scope => {
      scope.setTag('job_id', details.jobId);
      scope.setTag('space_id', details.spaceId);
      scope.setTag('job_type', details.jobType);
      scope.setTag('callback_phase', details.phase);
      if (details.category) scope.setTag('failure_category', details.category);
      const level = details.level || 'warning';
      scope.setLevel(level);
      if (details.err) {
        Sentry.captureException(details.err);
      } else {
        Sentry.captureMessage(redactAlertText(details.message, 300), level);
      }
    });
  } catch {
    // Never break callback handling if Sentry reporting throws
  }
}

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
  if (!ALLOWED_CALLBACK_STATUSES.has(body.status)) {
    return jsonResponse({ ok: false, error: 'Invalid callback status.' }, 400);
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
      const updateRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'downloading', stage_label = ?, progress_pct = ?,
                  started_at = COALESCE(started_at, ?)
            WHERE id = ?
              AND status NOT IN ('ready', 'failed')
              AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
        )
        .bind(stageLabel, pct, nowIso, job.id)
        .run();
      if (isZeroChanges(updateRes)) {
        return jsonResponse({ ok: true, ignoredStaleProgress: true });
      }
      return jsonResponse({ ok: true });
    }
    if (body.status === 'failed') {
      if (job.status === 'queued' && job.next_retry_at) {
        return jsonResponse({ ok: true, ignoredStaleFailure: true });
      }
      const rawErr = redactAlertText(body.internal_error || body.error_message || 'Transcription failed.', 800);
      const category = body.failure_category || 'transient';
      const maxAttempts = job.max_attempts || DEFAULT_MAX_ATTEMPTS;
      const nextRetry = computeNextRetryIso(job.attempts || 1, maxAttempts, category);
      if (nextRetry) {
        const retryRes = await db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'queued', stage_label = 'Hit a snag — retrying transcription automatically…',
                    progress_pct = 8, completion_id = NULL, failure_category = ?,
                    next_retry_at = ?, internal_error = ?, error_message = NULL
              WHERE id = ?
                AND status NOT IN ('ready', 'failed')
                AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
          )
          .bind(category, nextRetry, rawErr, job.id)
          .run();
        if (isZeroChanges(retryRes)) {
          return jsonResponse({ ok: true, ignoredStaleFailure: true });
        }
        return jsonResponse({ ok: true, retrying: true, nextRetryAt: nextRetry });
      }
      const cleanErr = sanitizeUserFacingError(body.error_message || rawErr, 'transcribe', category);
      const failRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Transcription Failed', progress_pct = 0,
                  completion_id = ?, failure_category = ?, next_retry_at = NULL,
                  error_message = ?, internal_error = ?, finished_at = ?
            WHERE id = ?
              AND status NOT IN ('ready', 'failed')
              AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
        )
        .bind(body.completion_id || null, category, cleanErr, rawErr, nowIso, job.id)
        .run();
      if (isZeroChanges(failRes)) {
        return jsonResponse({ ok: true, duplicate: true });
      }
      if (category !== 'permanent' && category !== 'quota') {
        reportCallbackIssueToSentry(context.env, {
          message: `Transcription job failed: ${rawErr}`,
          jobId: job.id,
          spaceId: job.space_id,
          jobType: 'transcribe',
          phase: 'terminal_failure',
          category,
          level: 'warning',
        });
      }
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
    if (!trKey || !isSafeScopedR2Key(trKey, expectedTrPrefix)) {
      return jsonResponse({ ok: false, error: 'Invalid transcript R2 key.' }, 400);
    }
    const finalDur = Math.max(0, Math.round(body.duration_sec || 0));
    const claimCompletionId = (body.completion_id || '').trim() || `claim:${job.id}:${crypto.randomUUID()}`;
    const claimRes = await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'ready', stage_label = 'Transcribed', progress_pct = 100,
                audio_duration_sec = CASE WHEN ? > 0 THEN ? ELSE audio_duration_sec END,
                completion_id = ?, failure_category = NULL, next_retry_at = NULL,
                error_message = NULL, internal_error = NULL, finished_at = ?
          WHERE id = ?
            AND status NOT IN ('ready', 'failed')
            AND completion_id IS NULL`
      )
      .bind(finalDur, finalDur, claimCompletionId, nowIso, job.id)
      .run();
    if (isZeroChanges(claimRes)) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    await db
      .prepare(
        `UPDATE spaces
            SET transcript_r2_key = ?,
                duration_sec = CASE WHEN duration_sec = 0 AND ? > 0 THEN ? ELSE duration_sec END,
                updated_at = ?
          WHERE id = ? AND user_id = ? AND status != 'deleting'`
      )
      .bind(trKey, finalDur, finalDur, nowIso, job.space_id, job.user_id)
      .run();
    return jsonResponse({ ok: true, status: 'ready', transcriptKey: trKey });
  }

  if (body.status === 'downloading' || body.status === 'splitting') {
    if (job.status === 'queued' && job.next_retry_at) {
      return jsonResponse({ ok: true, ignoredStaleProgress: true });
    }
    const stageLabel = (body.stage_label || body.status).slice(0, 80);
    const pct = Math.min(99, Math.max(0, Math.round(body.progress_pct ?? 20)));
    const updateRes = await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = ?, stage_label = ?, progress_pct = ?,
                started_at = COALESCE(started_at, ?)
          WHERE id = ?
            AND status NOT IN ('ready', 'failed')
            AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
      )
      .bind(body.status, stageLabel, pct, nowIso, job.id)
      .run();
    if (isZeroChanges(updateRes)) {
      return jsonResponse({ ok: true, ignoredStaleProgress: true });
    }
    await db
      .prepare(`UPDATE spaces SET status = ?, updated_at = ? WHERE id = ? AND status NOT IN ('ready', 'failed', 'deleting')`)
      .bind(body.status, nowIso, job.space_id)
      .run();
    return jsonResponse({ ok: true });
  }

  if (body.status === 'failed') {
    if (job.status === 'queued' && job.next_retry_at) {
      return jsonResponse({ ok: true, ignoredStaleFailure: true });
    }
    const rawErr = redactAlertText(body.internal_error || body.error_message || 'Download failed.', 800);
    const category = body.failure_category || 'transient';

    // Convert still-live X Spaces to automatic background watching instead of failing
    if (category === 'live_wait') {
      const nextPollIso = computeNextRetryIso(job.attempts || 1, job.max_attempts || DEFAULT_MAX_ATTEMPTS, 'live_wait');
      const waitUntilIso = new Date(Date.now() + LIVE_WAIT_MAX_HOURS * 60 * 60 * 1000).toISOString();
      const liveRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'queued', stage_label = 'Space is live on X — waiting to auto-save when it ends…',
                  progress_pct = 5, completion_id = NULL, failure_category = 'live_wait',
                  next_retry_at = ?, internal_error = ?, error_message = NULL
            WHERE id = ?
              AND status NOT IN ('ready', 'failed')
              AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
        )
        .bind(nextPollIso, rawErr, job.id)
        .run();
      if (isZeroChanges(liveRes)) {
        return jsonResponse({ ok: true, ignoredStaleFailure: true });
      }
      await db
        .prepare(
          `UPDATE spaces
              SET status = 'queued', live_wait_until = COALESCE(live_wait_until, ?),
                  error_message = NULL, internal_error = ?, updated_at = ?
            WHERE id = ? AND status != 'deleting'`
        )
        .bind(waitUntilIso, rawErr, nowIso, job.space_id)
        .run();
      return jsonResponse({ ok: true, liveWait: true, nextCheckAt: nextPollIso });
    }

    // Schedule silent background retry for transient failures while attempts remain
    const maxAttempts = job.max_attempts || DEFAULT_MAX_ATTEMPTS;
    const nextRetry = computeNextRetryIso(job.attempts || 1, maxAttempts, category);
    if (nextRetry) {
      const retryRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'queued', stage_label = 'Hit a snag — retrying download automatically…',
                  progress_pct = 8, completion_id = NULL, failure_category = ?,
                  next_retry_at = ?, internal_error = ?, error_message = NULL
            WHERE id = ?
              AND status NOT IN ('ready', 'failed')
              AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
        )
        .bind(category, nextRetry, rawErr, job.id)
        .run();
      if (isZeroChanges(retryRes)) {
        return jsonResponse({ ok: true, ignoredStaleFailure: true });
      }
      await db
        .prepare(
          `UPDATE spaces
              SET status = 'queued', error_message = NULL, internal_error = ?, updated_at = ?
            WHERE id = ? AND status != 'deleting'`
        )
        .bind(rawErr, nowIso, job.space_id)
        .run();
      return jsonResponse({ ok: true, retrying: true, nextRetryAt: nextRetry });
    }

    const cleanErr = sanitizeUserFacingError(body.error_message || rawErr, 'url_ingest', category);
    const failRes = await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'failed', stage_label = 'Failed', progress_pct = 0,
                reserved_bytes = 0, completion_id = ?, failure_category = ?, next_retry_at = NULL,
                error_message = ?, internal_error = ?, finished_at = ?
          WHERE id = ?
            AND status NOT IN ('ready', 'failed')
            AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
      )
      .bind(body.completion_id || null, category, cleanErr, rawErr, nowIso, job.id)
      .run();
    if (isZeroChanges(failRes)) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes);
    await db
      .prepare(
        `UPDATE spaces
            SET status = 'failed', error_message = ?, internal_error = ?, updated_at = ?
          WHERE id = ? AND status != 'deleting'`
      )
      .bind(cleanErr, rawErr, nowIso, job.space_id)
      .run();
    if (category !== 'permanent' && category !== 'quota') {
      reportCallbackIssueToSentry(context.env, {
        message: `Space download failed: ${rawErr}`,
        jobId: job.id,
        spaceId: job.space_id,
        jobType: job.job_type,
        phase: 'terminal_failure',
        category,
        level: 'warning',
      });
    }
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
    const emptyFailRes = await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'failed', stage_label = 'Failed', reserved_bytes = 0,
                completion_id = ?, error_message = 'Worker returned no audio parts.', finished_at = ?
          WHERE id = ?
            AND status NOT IN ('ready', 'failed')`
      )
      .bind(body.completion_id || null, nowIso, job.id)
      .run();
    if (isZeroChanges(emptyFailRes)) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes);
    await db
      .prepare(
        `UPDATE spaces SET status = 'failed', error_message = 'No audio parts produced.', updated_at = ? WHERE id = ? AND status != 'deleting'`
      )
      .bind(nowIso, job.space_id)
      .run();
    reportCallbackIssueToSentry(context.env, {
      message: 'Worker returned status=ready with an empty parts array.',
      jobId: job.id,
      spaceId: job.space_id,
      jobType: job.job_type,
      phase: 'ready_empty_parts',
      level: 'warning',
    });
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

  // Validate all R2 keys stay strictly inside this user's namespace (and contain no traversal characters)
  const expectedPrefix = `u/${job.user_id}/spaces/${job.space_id}/`;
  for (const part of parts) {
    if (!part.r2_key || !isSafeScopedR2Key(part.r2_key, expectedPrefix)) {
      return jsonResponse({ ok: false, error: 'Invalid part key namespace.' }, 400);
    }
  }

  // Skip finalizing if the owning Space was deleted while the worker ran
  const spaceRow = await db
    .prepare('SELECT status FROM spaces WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(job.space_id, job.user_id)
    .first<{ status: string }>();
  if (!spaceRow || spaceRow.status === 'deleting') {
    return jsonResponse({ ok: true, skippedDeletedSpace: true });
  }

  // Atomically claim this job before committing quota or inserting space_parts
  // so concurrent duplicate `ready` callbacks can never double-charge or duplicate parts.
  const claimCompletionId = (body.completion_id || '').trim() || `claim:${job.id}:${crypto.randomUUID()}`;
  const claimRes = await db
    .prepare(
      `UPDATE ingest_jobs
          SET completion_id = ?, stage_label = 'Finalizing…'
        WHERE id = ?
          AND status NOT IN ('ready', 'failed')
          AND completion_id IS NULL`
    )
    .bind(claimCompletionId, job.id)
    .run();
  if (isZeroChanges(claimRes)) {
    return jsonResponse({ ok: true, duplicate: true });
  }

  const totalActualBytes = parts.reduce((acc, p) => acc + Math.max(0, Math.floor(p.size_bytes || 0)), 0);

  // Mid-transcode quota collision guard: CHECK constraint rolls back batch if over quota
  try {
    await commitReservedToUsedAtomic(db, job.user_id, job.reserved_bytes, totalActualBytes);
  } catch (err) {
    // Delete all newly uploaded R2 part files so zero orphan bytes leak
    await Promise.allSettled(parts.map(p => r2.delete(p.r2_key)));
    await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes).catch(() => {});
    const quotaMsg =
      'Storage limit reached while finishing download. Delete an older Space to free up room.';
    reportCallbackIssueToSentry(context.env, {
      message: quotaMsg,
      jobId: job.id,
      spaceId: job.space_id,
      jobType: job.job_type,
      phase: 'quota_commit',
      category: 'quota',
      err,
      level: 'warning',
    });
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Storage Full', progress_pct = 0,
                  reserved_bytes = 0, completion_id = ?, error_message = ?, finished_at = ?
            WHERE id = ?`
        )
        .bind(claimCompletionId, quotaMsg, nowIso, job.id),
      db
        .prepare(
          `UPDATE spaces
              SET status = 'failed', error_message = ?, updated_at = ?
            WHERE id = ? AND status != 'deleting'`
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

  try {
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
            WHERE id = ? AND status != 'deleting'`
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
        .bind(claimCompletionId, nowIso, job.id),
    ]);
  } catch (err) {
    reportCallbackIssueToSentry(context.env, {
      message: 'Failed to finalize ready Space batch.',
      jobId: job.id,
      spaceId: job.space_id,
      jobType: job.job_type,
      phase: 'finalize_batch',
      err,
      level: 'error',
    });
    return jsonResponse({ ok: false, error: 'Failed to finalize Space.' }, 500);
  }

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
