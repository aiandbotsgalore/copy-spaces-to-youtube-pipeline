/**
 * GET /api/auth/session
 * Returns active Cloud account status, storage usage, and personal RSS feed URLs.
 * Refreshes `last_login_at` at most once per day inside `context.waitUntil(...)`.
 */
import {
  buildFeedUrls,
  getAuthenticatedUser,
  isGoogleAuthConfigured,
  jsonResponse,
  serializeCloudUser,
} from '../../_shared/cloudAuth';
import type { CloudEnv, PagesEventContext } from '../../_shared/cloudTypes';

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const configured = isGoogleAuthConfigured(context.env);
  if (!context.env.CLOUD_DB) {
    return jsonResponse({ configured: false, authenticated: false });
  }

  const user = await getAuthenticatedUser(
    context.request,
    context.env,
    p => context.waitUntil(p)
  );
  if (!user) {
    return jsonResponse({ configured, authenticated: false });
  }

  const origin = new URL(context.request.url).origin;
  return jsonResponse({
    configured,
    authenticated: true,
    user: serializeCloudUser(user),
    feeds: buildFeedUrls(origin, user.feed_slug),
  });
};
