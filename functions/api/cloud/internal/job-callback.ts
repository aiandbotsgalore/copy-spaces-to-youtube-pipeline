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
  revertUsedToReservedAtomic,
} from '../../../_shared/cloudQuota';
import {
  computeNextRetryIso,
  DEFAULT_MAX_ATTEMPTS,
  dispatchAutoHealWorkflow,
  type JobFailureCategory,
  LIVE_WAIT_MAX_HOURS,
  sanitizeUserFacingError,
} from '../../../_shared/cloudRetry';
import { generateAndSaveSpaceSummary, isSummaryAiConfigured } from '../../../_shared/cloudSummaries';
import { enqueueCloudTranscription } from '../../../_shared/cloudTranscribe';
import type { CloudEnv, CloudIngestJobRow, D1Result, PagesEventContext } from '../../../_shared/cloudTypes';
import { isSafeScopedR2Key, normalizeStoredAudioMime } from '../../../_shared/cloudUrlPolicy';

const ALLOWED_CALLBACK_STATUSES = new Set(['downloading', 'splitting', 'ready', 'failed']);
const ALLOWED_FAILURE_CATEGORIES = new Set<JobFailureCategory>(['transient', 'live_wait', 'permanent', 'quota']);
const EMAIL_REDACT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const USER_PREFIX_REDACT_RE = /\b(u|users)\/[A-Za-z0-9._-]{2,}\//g;
const QUOTA_CONSTRAINT_RE = /CHECK constraint|storage_bytes|storage_quota|global_stats|total_bytes/i;

function isZeroChanges(res: D1Result<unknown> | undefined): boolean {
  return typeof res?.meta?.changes === 'number' && res.meta.changes === 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeNonNegativeInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function safeNonNegativeRounded(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

function safeProgressPct(value: unknown, fallback: number): number {
  const n = Number(value);
  const resolved = Number.isFinite(n) ? n : fallback;
  return Math.min(99, Math.max(0, Math.round(resolved)));
}

function normalizeFailureCategory(raw: unknown): JobFailureCategory {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ALLOWED_FAILURE_CATEGORIES.has(val as JobFailureCategory)
    ? (val as JobFailureCategory)
    : 'transient';
}

function sanitizeSentryMessage(message: string, userId?: string): string {
  let clean = redactAlertText(message, 300);
  if (userId && userId.trim()) {
    clean = clean.split(userId.trim()).join('[user]');
  }
  return clean.replace(USER_PREFIX_REDACT_RE, '$1/[user]/').replace(EMAIL_REDACT_RE, '[email]');
}

function reportCallbackIssueToSentry(
  env: CloudEnv,
  details: {
    message: string;
    jobId: string;
    spaceId: string;
    jobType: string;
    phase: string;
    userId?: string;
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
      const safeMsg = sanitizeSentryMessage(details.message, details.userId);
      if (details.err) {
        Sentry.captureException(details.err, { extra: { summary: safeMsg } });
      } else {
        Sentry.captureMessage(safeMsg, level);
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

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON payload.' }, 400);
  }
  if (!isPlainObject(parsed)) {
    return jsonResponse({ ok: false, error: 'Invalid callback payload.' }, 400);
  }
  const body = parsed as unknown as CallbackPayload;

  const bodyJobId = typeof body.job_id === 'string' ? body.job_id.trim() : '';
  const bodySpaceId = typeof body.space_id === 'string' ? body.space_id.trim() : '';
  const bodyUserId = typeof body.user_id === 'string' ? body.user_id.trim() : '';
  const bodyStatus = typeof body.status === 'string' ? body.status.trim() : '';
  const bodyCompletionId =
    typeof body.completion_id === 'string' ? body.completion_id.trim().slice(0, 128) : '';

  if (!bodyJobId || !bodySpaceId || !bodyUserId || !bodyStatus) {
    return jsonResponse({ ok: false, error: 'Missing required callback fields.' }, 400);
  }
  if (!ALLOWED_CALLBACK_STATUSES.has(bodyStatus)) {
    return jsonResponse({ ok: false, error: 'Invalid callback status.' }, 400);
  }

  const job = await db
    .prepare('SELECT * FROM ingest_jobs WHERE id = ? AND space_id = ? AND user_id = ? LIMIT 1')
    .bind(bodyJobId, bodySpaceId, bodyUserId)
    .first<CloudIngestJobRow>();

  if (!job) {
    return jsonResponse({ ok: false, error: 'Job not found.' }, 404);
  }

  // Idempotency: ignore duplicate terminal callbacks
  if (bodyCompletionId && job.completion_id === bodyCompletionId) {
    return jsonResponse({ ok: true, duplicate: true });
  }
  if (job.status === 'ready' || job.status === 'failed') {
    return jsonResponse({ ok: true, duplicate: true });
  }

  const nowIso = new Date().toISOString();
  const isTranscribeJob = job.job_type === 'transcribe' || body.job_type === 'transcribe';

  // Dedicated branch for GPU transcription jobs (never touches audio quota or space audio status)
  if (isTranscribeJob) {
    if (bodyStatus === 'downloading' || bodyStatus === 'splitting') {
      if (job.status === 'queued' && job.next_retry_at) {
        return jsonResponse({ ok: true, ignoredStaleProgress: true });
      }
      const stageLabel = (typeof body.stage_label === 'string' && body.stage_label.trim()
        ? body.stage_label.trim()
        : 'Transcribing…'
      ).slice(0, 80);
      const pct = safeProgressPct(body.progress_pct, 25);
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
    if (bodyStatus === 'failed') {
      if (job.status === 'queued' && job.next_retry_at) {
        return jsonResponse({ ok: true, ignoredStaleFailure: true });
      }
      const rawErr = redactAlertText(
        (typeof body.internal_error === 'string' ? body.internal_error : '') ||
          (typeof body.error_message === 'string' ? body.error_message : '') ||
          'Transcription failed.',
        800
      );
      const category = normalizeFailureCategory(body.failure_category);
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
      const cleanErr = sanitizeUserFacingError(
        (typeof body.error_message === 'string' ? body.error_message : '') || rawErr,
        'transcribe',
        category
      );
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
        .bind(bodyCompletionId || null, category, cleanErr, rawErr, nowIso, job.id)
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
          userId: job.user_id,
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
    const trKey = typeof body.transcript_r2_key === 'string' ? body.transcript_r2_key.trim() : '';
    const expectedTrPrefix = `u/${job.user_id}/spaces/${job.space_id}/`;
    if (!trKey || !isSafeScopedR2Key(trKey, expectedTrPrefix)) {
      return jsonResponse({ ok: false, error: 'Invalid transcript R2 key.' }, 400);
    }
    const finalDur = safeNonNegativeRounded(body.duration_sec, 0);
    const claimCompletionId = bodyCompletionId || `claim:${job.id}:${crypto.randomUUID()}`;
    let batchRes: D1Result<unknown>[];
    try {
      batchRes = await db.batch([
        db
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
          .bind(finalDur, finalDur, claimCompletionId, nowIso, job.id),
        db
          .prepare(
            `UPDATE spaces
                SET transcript_r2_key = ?,
                    duration_sec = CASE WHEN duration_sec = 0 AND ? > 0 THEN ? ELSE duration_sec END,
                    updated_at = ?
              WHERE id = ? AND user_id = ? AND status != 'deleting'
                AND EXISTS (
                  SELECT 1 FROM ingest_jobs
                   WHERE id = ? AND completion_id = ? AND status = 'ready'
                )`
          )
          .bind(trKey, finalDur, finalDur, nowIso, job.space_id, job.user_id, job.id, claimCompletionId),
      ]);
    } catch (err) {
      reportCallbackIssueToSentry(context.env, {
        message: 'Failed to finalize ready transcription batch.',
        jobId: job.id,
        spaceId: job.space_id,
        jobType: 'transcribe',
        phase: 'transcribe_finalize',
        userId: job.user_id,
        err,
        level: 'error',
      });
      return jsonResponse({ ok: false, error: 'Failed to finalize transcript.' }, 500);
    }
    if (isZeroChanges(batchRes[0])) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    if (context.env.CLOUD_R2 && isSummaryAiConfigured(context.env)) {
      context.waitUntil(
        generateAndSaveSpaceSummary(context.env, {
          spaceId: job.space_id,
          userId: job.user_id,
          transcriptR2Key: trKey,
        }).catch(() => {})
      );
    }
    return jsonResponse({ ok: true, status: 'ready', transcriptKey: trKey });
  }

  if (bodyStatus === 'downloading' || bodyStatus === 'splitting') {
    if (job.status === 'queued' && job.next_retry_at) {
      return jsonResponse({ ok: true, ignoredStaleProgress: true });
    }
    const stageLabel = (typeof body.stage_label === 'string' && body.stage_label.trim()
      ? body.stage_label.trim()
      : bodyStatus
    ).slice(0, 80);
    const pct = safeProgressPct(body.progress_pct, 20);
    const updateRes = await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = ?, stage_label = ?, progress_pct = ?,
                started_at = COALESCE(started_at, ?)
          WHERE id = ?
            AND status NOT IN ('ready', 'failed')
            AND NOT (status = 'queued' AND next_retry_at IS NOT NULL)`
      )
      .bind(bodyStatus, stageLabel, pct, nowIso, job.id)
      .run();
    if (isZeroChanges(updateRes)) {
      return jsonResponse({ ok: true, ignoredStaleProgress: true });
    }
    await db
      .prepare(`UPDATE spaces SET status = ?, updated_at = ? WHERE id = ? AND status NOT IN ('ready', 'failed', 'deleting')`)
      .bind(bodyStatus, nowIso, job.space_id)
      .run();
    return jsonResponse({ ok: true });
  }

  if (bodyStatus === 'failed') {
    if (job.status === 'queued' && job.next_retry_at) {
      return jsonResponse({ ok: true, ignoredStaleFailure: true });
    }
    const rawErr = redactAlertText(
      (typeof body.internal_error === 'string' ? body.internal_error : '') ||
        (typeof body.error_message === 'string' ? body.error_message : '') ||
        'Download failed.',
      800
    );
    const category = normalizeFailureCategory(body.failure_category);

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

    const cleanErr = sanitizeUserFacingError(
      (typeof body.error_message === 'string' ? body.error_message : '') || rawErr,
      'url_ingest',
      category
    );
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
      .bind(bodyCompletionId || null, category, cleanErr, rawErr, nowIso, job.id)
      .run();
    if (isZeroChanges(failRes)) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    await releaseReservedQuotaAtomic(db, job.user_id, safeNonNegativeInt(job.reserved_bytes));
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
        userId: job.user_id,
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
            AND status NOT IN ('ready', 'failed')
            AND completion_id IS NULL`
      )
      .bind(bodyCompletionId || null, nowIso, job.id)
      .run();
    if (isZeroChanges(emptyFailRes)) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    await releaseReservedQuotaAtomic(db, job.user_id, safeNonNegativeInt(job.reserved_bytes));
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
      userId: job.user_id,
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

  // Validate all part entries and R2 keys stay strictly inside this user's namespace
  const expectedPrefix = `u/${job.user_id}/spaces/${job.space_id}/`;
  for (const part of parts) {
    if (!isPlainObject(part) || typeof part.r2_key !== 'string' || !isSafeScopedR2Key(part.r2_key, expectedPrefix)) {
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
  const claimCompletionId = bodyCompletionId || `claim:${job.id}:${crypto.randomUUID()}`;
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

  const safeReservedBytes = safeNonNegativeInt(job.reserved_bytes);
  const totalActualBytes = parts.reduce((acc, p) => acc + safeNonNegativeInt(p.size_bytes), 0);
  const totalDurationSec = safeNonNegativeRounded(body.duration_sec, 0);

  // Mid-transcode quota collision guard: only delete R2 objects on a real CHECK/quota error.
  // Transient D1 blips release the claim and return 500 so the worker can safely retry.
  try {
    await commitReservedToUsedAtomic(db, job.user_id, safeReservedBytes, totalActualBytes);
  } catch (err) {
    const errText = String((err as Error)?.message || err);
    if (!QUOTA_CONSTRAINT_RE.test(errText)) {
      await db
        .prepare(
          `UPDATE ingest_jobs
              SET completion_id = NULL, stage_label = 'Retrying finalize…'
            WHERE id = ? AND completion_id = ? AND status NOT IN ('ready', 'failed')`
        )
        .bind(job.id, claimCompletionId)
        .run()
        .catch(() => {});
      reportCallbackIssueToSentry(context.env, {
        message: 'Transient D1 error while committing storage accounting.',
        jobId: job.id,
        spaceId: job.space_id,
        jobType: job.job_type,
        phase: 'quota_commit_transient',
        userId: job.user_id,
        err,
        level: 'error',
      });
      return jsonResponse({ ok: false, error: 'Temporary error finalizing storage accounting.' }, 500);
    }
    // Delete all newly uploaded R2 part files so zero orphan bytes leak
    await Promise.allSettled(parts.map(p => r2.delete(p.r2_key)));
    await releaseReservedQuotaAtomic(db, job.user_id, safeReservedBytes).catch(() => {});
    const quotaMsg =
      'Storage limit reached while finishing download. Delete an older Space to free up room.';
    reportCallbackIssueToSentry(context.env, {
      message: quotaMsg,
      jobId: job.id,
      spaceId: job.space_id,
      jobType: job.job_type,
      phase: 'quota_commit',
      userId: job.user_id,
      category: 'quota',
      err,
      level: 'warning',
    });
    await db.batch([
      db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Storage Full', progress_pct = 0,
                  reserved_bytes = 0, failure_category = 'quota', completion_id = ?, error_message = ?, finished_at = ?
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

  const normalizedParts = parts.map((p, idx) => ({
    partNumber: safeNonNegativeInt(p.part_number, idx + 1) || idx + 1,
    label: typeof p.label === 'string' ? p.label.slice(0, 40) : '',
    r2Key: p.r2_key,
    mime: normalizeStoredAudioMime(typeof p.mime_type === 'string' ? p.mime_type : 'audio/mp4'),
    sizeBytes: safeNonNegativeInt(p.size_bytes),
    etag: p.etag ? String(p.etag).slice(0, 128) : null,
    durationSec: safeNonNegativeRounded(p.duration_sec),
    startSec: safeNonNegativeRounded(p.start_sec),
    endSec: typeof p.end_sec === 'number' && Number.isFinite(p.end_sec) && p.end_sec >= 0 ? Math.round(p.end_sec) : null,
  }));

  const partStatements = normalizedParts.map(p => {
    const partToken = generateRandomToken(24);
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
        p.partNumber,
        p.label,
        partToken,
        p.r2Key,
        p.mime,
        p.sizeBytes,
        p.etag,
        p.durationSec,
        p.startSec,
        p.endSec
      );
  });

  const cleanTitle = (typeof body.title === 'string' ? body.title : '').trim().slice(0, 160);
  const cleanHost = (typeof body.host_handle === 'string' ? body.host_handle : '').trim().slice(0, 60);
  const cleanDesc = (typeof body.description === 'string' ? body.description : '').trim().slice(0, 1000);
  const cleanRecorded =
    typeof body.recorded_at === 'string' && !Number.isNaN(Date.parse(body.recorded_at))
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
          cleanHost,
          cleanDesc,
          cleanRecorded,
          totalDurationSec,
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
    // Release the completion_id claim and revert quota so Modal's retry can complete cleanly
    // instead of hitting `duplicate: true` on a half-finalized job.
    const releaseClaimRes = await db
      .prepare(
        `UPDATE ingest_jobs
            SET completion_id = NULL, stage_label = 'Retrying finalize…'
          WHERE id = ? AND completion_id = ? AND status NOT IN ('ready', 'failed')`
      )
      .bind(job.id, claimCompletionId)
      .run()
      .catch(() => undefined);
    if (releaseClaimRes && isZeroChanges(releaseClaimRes)) {
      return jsonResponse({ ok: true, duplicate: true });
    }
    await revertUsedToReservedAtomic(db, job.user_id, safeReservedBytes, totalActualBytes).catch(() => {});
    reportCallbackIssueToSentry(context.env, {
      message: 'Failed to finalize ready Space batch.',
      jobId: job.id,
      spaceId: job.space_id,
      jobType: job.job_type,
      phase: 'finalize_batch',
      userId: job.user_id,
      err,
      level: 'error',
    });
    return jsonResponse({ ok: false, error: 'Failed to finalize Space.' }, 500);
  }

  // Auto-enqueue GPU transcription (with speaker labels) — beta is currently uncapped
  const origin = new URL(context.request.url).origin;
  context.waitUntil(
    enqueueCloudTranscription({
      env: context.env,
      origin,
      userId: job.user_id,
      space: {
        id: job.space_id,
        duration_sec: totalDurationSec,
        status: 'ready',
        audio_cleared_at: null,
      },
      parts: normalizedParts.map(p => ({
        part_number: p.partNumber,
        r2_key: p.r2Key,
        start_sec: p.startSec,
        duration_sec: p.durationSec,
      })),
    }).catch(err => {
      reportCallbackIssueToSentry(context.env, {
        message: 'Failed to auto-enqueue cloud transcription after ingest.',
        jobId: job.id,
        spaceId: job.space_id,
        jobType: 'transcribe',
        phase: 'auto_transcribe_enqueue',
        userId: job.user_id,
        err,
        level: 'warning',
      });
    })
  );

  return jsonResponse({ ok: true, status: 'ready', parts: normalizedParts.length });
};
