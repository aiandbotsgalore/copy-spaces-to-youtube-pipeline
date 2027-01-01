/**
 * GET /api/cloud/jobs
 * Lists the authenticated user's recent Cloud ingest / upload / transcribe jobs.
 */
import * as Sentry from '@sentry/cloudflare';
import { getAuthenticatedUser, jsonResponse } from '../../_shared/cloudAuth';
import {
  sanitizeUserFacingError,
  STUCK_QUEUED_MINUTES,
  STUCK_RUNNING_MINUTES,
} from '../../_shared/cloudRetry';
import type { CloudEnv, PagesEventContext } from '../../_shared/cloudTypes';

interface JobJoinRow {
  id: string;
  space_id: string;
  space_title: string | null;
  space_status: string | null;
  source_url: string | null;
  live_wait_until: string | null;
  transcript_r2_key: string | null;
  audio_cleared_at: string | null;
  job_type: string;
  status: string;
  stage_label: string;
  progress_pct: number;
  failure_category: string | null;
  next_retry_at: string | null;
  attempts: number | null;
  max_attempts: number | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

function clampProgressPct(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n)));
}

function positiveIntOr(raw: unknown, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.round(n);
}

function reportJobsErrorToSentry(env: CloudEnv, err: unknown): void {
  if (!env.SENTRY_DSN?.trim()) return;
  try {
    Sentry.withScope(scope => {
      scope.setTag('route', 'cloud_jobs');
      scope.setTag('phase', 'list_jobs');
      scope.setLevel('error');
      Sentry.captureException(err);
    });
  } catch {
    // Never mask API response if Sentry throws
  }
}

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let rows: JobJoinRow[];
  try {
    const res = await db
      .prepare(
        `SELECT j.id, j.space_id, s.title AS space_title, s.status AS space_status,
                s.source_url, s.live_wait_until, s.transcript_r2_key, s.audio_cleared_at,
                j.job_type, j.status, j.stage_label, j.progress_pct,
                j.failure_category, j.next_retry_at, j.attempts, j.max_attempts,
                j.error_message, j.started_at, j.finished_at, j.created_at
           FROM ingest_jobs j
           LEFT JOIN spaces s ON s.id = j.space_id
          WHERE j.user_id = ?
            AND COALESCE(s.status, '') != 'deleting'
          ORDER BY j.created_at DESC
          LIMIT 50`
      )
      .bind(user.id)
      .all<JobJoinRow>();
    rows = res.results || [];
  } catch (err) {
    reportJobsErrorToSentry(context.env, err);
    return jsonResponse({ ok: false, error: 'Could not load recent jobs right now. Please try again.' }, 503);
  }

  const nowMs = Date.now();
  const stuckQueuedMs = STUCK_QUEUED_MINUTES * 60_000;
  const stuckRunningMs = STUCK_RUNNING_MINUTES * 60_000;
  const activeTranscribeSpaceIds = new Set<string>();
  for (const j of rows) {
    if (
      j.job_type === 'transcribe' &&
      (j.status === 'queued' || j.status === 'downloading' || j.status === 'splitting')
    ) {
      activeTranscribeSpaceIds.add(j.space_id);
    }
  }

  return jsonResponse({
    ok: true,
    jobs: rows.map(j => {
      const cat = (j.failure_category || '').toLowerCase();
      const isLiveWait =
        j.job_type === 'url_ingest' &&
        (j.status === 'queued' || j.status === 'downloading') &&
        (cat === 'live_wait' || Boolean(j.live_wait_until));
      const refMs = Date.parse(j.started_at || j.created_at);
      const retryMs = j.next_retry_at ? Date.parse(j.next_retry_at) : Number.NaN;
      const isRetryOverdue =
        !isLiveWait &&
        j.status === 'queued' &&
        Number.isFinite(retryMs) &&
        nowMs - retryMs >= stuckQueuedMs;
      const isActiveStalled =
        !isLiveWait &&
        !j.next_retry_at &&
        Number.isFinite(refMs) &&
        ((j.status === 'queued' && nowMs - refMs >= stuckQueuedMs) ||
          ((j.status === 'downloading' || j.status === 'splitting') && nowMs - refMs >= stuckRunningMs));
      const isStalled = isRetryOverdue || isActiveStalled;
      const stageLabel = isLiveWait
        ? 'Space is still live — auto-retrying when it ends'
        : isRetryOverdue
          ? 'Auto-retry is delayed — checking again shortly'
          : isActiveStalled
            ? 'Taking longer than usual — auto-checking shortly'
            : j.stage_label;
      const canRetry =
        j.status === 'failed' &&
        cat !== 'permanent' &&
        cat !== 'quota' &&
        ((j.job_type === 'url_ingest' && j.space_status === 'failed' && Boolean(j.source_url)) ||
          (j.job_type === 'transcribe' &&
            j.space_status === 'ready' &&
            !j.transcript_r2_key &&
            !j.audio_cleared_at &&
            !activeTranscribeSpaceIds.has(j.space_id)));
      return {
        id: j.id,
        spaceId: j.space_id,
        spaceTitle: j.space_title || 'Space',
        jobType: j.job_type,
        status: j.status,
        stageLabel,
        progressPct: clampProgressPct(j.progress_pct),
        failureCategory: j.failure_category || (isLiveWait ? 'live_wait' : null),
        nextRetryAt: j.next_retry_at || null,
        attempts: positiveIntOr(j.attempts, 1),
        maxAttempts: positiveIntOr(j.max_attempts, 3),
        liveWaitUntil: j.job_type === 'url_ingest' ? j.live_wait_until || null : null,
        isStalled,
        canRetry,
        errorMessage: j.error_message
          ? sanitizeUserFacingError(
              j.error_message,
              j.job_type === 'transcribe'
                ? 'transcribe'
                : j.job_type === 'local_upload'
                  ? 'local_upload'
                  : 'url_ingest',
              j.failure_category
            )
          : null,
        startedAt: j.started_at,
        finishedAt: j.finished_at,
        createdAt: j.created_at,
      };
    }),
  });
};
