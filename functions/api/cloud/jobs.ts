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
  job_type: string;
  status: string;
  stage_label: string;
  progress_pct: number;
  failure_category: string | null;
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
      `SELECT j.id, j.space_id, s.title AS space_title, j.job_type, j.status,
              j.stage_label, j.progress_pct, j.failure_category, j.error_message,
              j.started_at, j.finished_at, j.created_at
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
    jobs: (res.results || []).map(j => ({
      id: j.id,
      spaceId: j.space_id,
      spaceTitle: j.space_title || 'Space',
      jobType: j.job_type,
      status: j.status,
      stageLabel: j.stage_label,
      progressPct: j.progress_pct,
      errorMessage: j.error_message
        ? sanitizeUserFacingError(
            j.error_message,
            j.job_type === 'transcribe' ? 'transcribe' : j.job_type === 'local_upload' ? 'local_upload' : 'url_ingest',
            j.failure_category
          )
        : null,
      startedAt: j.started_at,
      finishedAt: j.finished_at,
      createdAt: j.created_at,
    })),
  });
};
