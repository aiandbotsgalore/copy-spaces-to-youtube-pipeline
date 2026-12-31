/**
 * POST /api/cloud/spaces/:id/transcribe
 * Triggers GPU Whisper + Speaker Diarization for a ready Space (unlimited per-user concurrency & hours).
 */
import { getAuthenticatedUser, jsonResponse } from '../../../../_shared/cloudAuth';
import { enqueueCloudTranscription } from '../../../../_shared/cloudTranscribe';
import type { CloudEnv, CloudSpacePartRow, CloudSpaceRow, PagesEventContext } from '../../../../_shared/cloudTypes';

export const onRequestPost = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) {
    return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);
  }
  const space = await db
    .prepare(`SELECT * FROM spaces WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`)
    .bind(spaceId, user.id)
    .first<CloudSpaceRow>();

  if (!space) {
    return jsonResponse({ ok: false, error: 'Space not found.' }, 404);
  }
  if (space.transcript_r2_key) {
    return jsonResponse({ ok: true, alreadyTranscribed: true, message: 'Transcript is already ready.' });
  }

  const partsRes = await db
    .prepare('SELECT part_number, r2_key, start_sec, duration_sec FROM space_parts WHERE space_id = ? ORDER BY part_number ASC')
    .bind(space.id)
    .all<Pick<CloudSpacePartRow, 'part_number' | 'r2_key' | 'start_sec' | 'duration_sec'>>();

  const origin = new URL(context.request.url).origin;
  const result = await enqueueCloudTranscription({
    env: context.env,
    origin,
    userId: user.id,
    space,
    parts: partsRes.results || [],
  });

  if (!result.ok) {
    const status =
      result.reason === 'daily_limit' || result.reason === 'max_active'
        ? 429
        : result.reason === 'no_audio'
          ? 400
          : 503;
    return jsonResponse({ ok: false, error: result.message, reason: result.reason }, status);
  }

  return jsonResponse({ ok: true, jobId: result.jobId, message: result.message }, 202);
};
