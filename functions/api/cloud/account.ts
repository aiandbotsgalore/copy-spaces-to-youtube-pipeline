/**
 * DELETE /api/cloud/account
 * Safe self-service account wipe:
 *   1. Sets `users.status = 'deleting'` first
 *   2. Paginates and deletes every R2 object under `u/{user_id}/`
 *   3. Only after R2 confirms deletion, removes the user row (cascading D1 rows),
 *      reconciles `global_stats`, and clears the `sp_session` cookie.
 */
import {
  buildCookieHeader,
  getAuthenticatedUser,
  jsonResponse,
  SESSION_COOKIE_NAME,
} from '../../_shared/cloudAuth';
import { reconcileGlobalStats } from '../../_shared/cloudQuota';
import type { CloudEnv, PagesEventContext } from '../../_shared/cloudTypes';

export const onRequestDelete = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const origin = context.request.headers.get('Origin');
  if (origin && origin !== reqUrl.origin) {
    return jsonResponse({ ok: false, error: 'Forbidden origin.' }, 403);
  }

  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env);
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const isHttps = reqUrl.protocol === 'https:';

  await db
    .prepare(`UPDATE users SET status = 'deleting' WHERE id = ?`)
    .bind(user.id)
    .run();

  try {
    // Delete canonical `u/{user_id}/` objects plus legacy `users/{user_id}/` keys
    // created before the cloudDedupe prefix fix.
    for (const prefix of [`u/${user.id}/`, `users/${user.id}/`]) {
      let cursor: string | undefined;
      do {
        const listed = await r2.list({ prefix, cursor, limit: 500 });
        const keys = listed.objects.map(o => o.key);
        if (keys.length > 0) {
          await r2.delete(keys);
        }
        cursor = listed.truncated && listed.cursor ? listed.cursor : undefined;
      } while (cursor);
    }
  } catch {
    return jsonResponse(
      { ok: false, error: 'Account deletion is queued and will finish automatically shortly.' },
      502
    );
  }

  await db.prepare('DELETE FROM users WHERE id = ?').bind(user.id).run();
  await reconcileGlobalStats(db).catch(() => {});

  const clearCookie = buildCookieHeader(SESSION_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/',
    isHttps,
    httpOnly: true,
    sameSite: 'Lax',
  });
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearCookie });
};
