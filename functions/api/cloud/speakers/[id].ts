/**
 * DELETE /api/cloud/speakers/:id — Remove a saved speaker strictly owned by the signed-in user.
 */
import * as Sentry from '@sentry/cloudflare';
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { deleteUserSpeaker } from '../../../_shared/cloudSpeakers';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';

export const onRequestDelete = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let idOrName = '';
  try {
    idOrName = decodeURIComponent(context.params.id || '').trim();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid speaker ID.' }, 400);
  }
  if (!idOrName) return jsonResponse({ ok: false, error: 'Missing speaker ID.' }, 400);

  try {
    const deleted = await deleteUserSpeaker(db, user.id, idOrName);
    if (!deleted) {
      return jsonResponse({ ok: false, error: 'Saved speaker not found.' }, 404);
    }
    return jsonResponse({ ok: true }, 200, { 'Cache-Control': 'private, no-store' });
  } catch (err) {
    Sentry.withScope(scope => {
      scope.setTag('route', 'cloud_speakers_delete');
      scope.setLevel('error');
      Sentry.captureException(err);
    });
    return jsonResponse({ ok: false, error: 'Could not remove saved speaker right now.' }, 503);
  }
};
