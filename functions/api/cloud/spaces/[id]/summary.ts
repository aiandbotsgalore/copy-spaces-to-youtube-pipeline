/**
 * GET  /api/cloud/spaces/:id/summary — Return cached AI summary, suggested title, and chapters
 * POST /api/cloud/spaces/:id/summary — Generate (or force-regenerate) summary & chapters from transcript
 *
 * Strictly authenticated and scoped to the signed-in user's Space (zero cross-user leakage).
 */
import { getAuthenticatedUser, jsonResponse } from '../../../../_shared/cloudAuth';
import {
  generateAndSaveSpaceSummary,
  getSpaceSummary,
  isSummaryAiConfigured,
} from '../../../../_shared/cloudSummaries';
import { isSafeUserTranscriptKey } from '../../../../_shared/cloudTranscriptSearch';
import type { CloudEnv, CloudSpaceRow, PagesEventContext } from '../../../../_shared/cloudTypes';

export const onRequestGet = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  const space = await db
    .prepare(
      `SELECT id, transcript_r2_key FROM spaces
        WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`
    )
    .bind(spaceId, user.id)
    .first<Pick<CloudSpaceRow, 'id' | 'transcript_r2_key'>>();
  if (!space) return jsonResponse({ ok: false, error: 'Space not found.' }, 404);

  const summary = await getSpaceSummary(db, user.id, spaceId).catch(() => null);
  return jsonResponse({
    ok: true,
    aiConfigured: isSummaryAiConfigured(context.env),
    hasTranscript: Boolean(space.transcript_r2_key),
    summary,
  });
};

export const onRequestPost = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  let force = false;
  const ct = (context.request.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    try {
      const raw = (await context.request.json()) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        force = (raw as { force?: unknown }).force === true;
      }
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
    }
  }

  const space = await db
    .prepare(
      `SELECT id, title, host_handle, duration_sec, transcript_r2_key FROM spaces
        WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`
    )
    .bind(spaceId, user.id)
    .first<Pick<CloudSpaceRow, 'id' | 'title' | 'host_handle' | 'duration_sec' | 'transcript_r2_key'>>();

  if (!space) return jsonResponse({ ok: false, error: 'Space not found.' }, 404);
  if (!space.transcript_r2_key) {
    return jsonResponse({ ok: false, error: 'Transcribe this Space first before generating a summary.' }, 400);
  }
  if (!isSafeUserTranscriptKey(space.transcript_r2_key, user.id)) {
    return jsonResponse({ ok: false, error: 'Invalid transcript path.' }, 403);
  }

  if (!isSummaryAiConfigured(context.env)) {
    return jsonResponse(
      { ok: false, code: 'ai_not_configured', error: 'AI summaries are not configured on this server yet.' },
      503
    );
  }

  const result = await generateAndSaveSpaceSummary(context.env, {
    spaceId: space.id,
    userId: user.id,
    transcriptR2Key: space.transcript_r2_key,
    episodeTitle: space.title,
    hostHandle: space.host_handle,
    durationSec: space.duration_sec,
    force,
  });

  if (result.ok === false) {
    const status =
      result.code === 'ai_not_configured'
        ? 503
        : result.code === 'rate_limited'
          ? 429
          : result.code === 'empty_transcript'
            ? 400
            : 502;
    const headers: Record<string, string> = {};
    if (result.retryAfterSec && result.retryAfterSec > 0) {
      headers['Retry-After'] = String(Math.ceil(result.retryAfterSec));
    }
    return jsonResponse(
      { ok: false, code: result.code, error: result.error },
      status,
      headers
    );
  }

  return jsonResponse({
    ok: true,
    cached: result.cached,
    summary: result.summary,
  });
};
