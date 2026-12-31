/**
 * POST /api/auth/logout
 * Deletes the active session token from D1 and clears the `sp_session` cookie.
 */
import {
  buildCookieHeader,
  jsonResponse,
  readCookie,
  SESSION_COOKIE_NAME,
} from '../../_shared/cloudAuth';
import { sha256Hex } from '../../_shared/cloudCrypto';
import type { CloudEnv, PagesEventContext } from '../../_shared/cloudTypes';

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const origin = context.request.headers.get('Origin');
  if (origin && origin !== reqUrl.origin) {
    return jsonResponse({ ok: false, error: 'Forbidden origin.' }, 403);
  }

  const isHttps = reqUrl.protocol === 'https:';
  const rawToken = readCookie(context.request.headers.get('Cookie'), SESSION_COOKIE_NAME);

  if (rawToken && context.env.CLOUD_DB) {
    try {
      const tokenHash = await sha256Hex(rawToken);
      await context.env.CLOUD_DB.prepare('DELETE FROM sessions WHERE token_hash = ?')
        .bind(tokenHash)
        .run();
    } catch {
      // Always clear cookie even if DB delete fails
    }
  }

  const clearCookie = buildCookieHeader(SESSION_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/',
    isHttps,
    httpOnly: true,
    sameSite: 'Lax',
  });

  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearCookie });
};
