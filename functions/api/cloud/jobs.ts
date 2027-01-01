/**
 * GET /api/cloud/jobs
 * Lists the authenticated user's recent Cloud ingest / upload / transcribe jobs.
 */
import { getAuthenticatedUser, jsonResponse } from '../../_shared/cloudAuth';
import { sanitizeUserFacingError } from '../../_shared/cloudRetry';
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

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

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
        ORDER BY j.created_at DESC
        LIMIT 50`
    )
    .bind(user.id)
    .all<JobJoinRow>();

  return jsonResponse({
    ok: true,
    jobs: (res.results || []).map(j => {
      const cat = (j.failure_category || '').toLowerCase();
      const isLiveWait =
        (j.status === 'queued' || j.status === 'downloading') &&
        (cat === 'live_wait' || Boolean(j.live_wait_until));
      const canRetry =
        j.status === 'failed' &&
        cat !== 'permanent' &&
        cat !== 'quota' &&
        ((j.job_type === 'url_ingest' && j.space_status === 'failed' && Boolean(j.source_url)) ||
          (j.job_type === 'transcribe' &&
            j.space_status === 'ready' &&
            !j.transcript_r2_key &&
            !j.audio_cleared_at));
      return {
        id: j.id,
        spaceId: j.space_id,
        spaceTitle: j.space_title || 'Space',
        jobType: j.job_type,
        status: j.status,
        stageLabel: isLiveWait
          ? 'Space is still live — auto-retrying when it ends'
          : j.stage_label,
        progressPct: j.progress_pct,
        failureCategory: j.failure_category || (isLiveWait ? 'live_wait' : null),
        nextRetryAt: j.next_retry_at || null,
        attempts: typeof j.attempts === 'number' ? j.attempts : 1,
        maxAttempts: typeof j.max_attempts === 'number' ? j.max_attempts : 3,
        liveWaitUntil: j.live_wait_until || null,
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
