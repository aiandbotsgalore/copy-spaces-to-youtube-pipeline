/**
 * POST /api/cloud/watchers/scan
 * On-demand zero-cookie scan of the signed-in user's enabled Public X List Watchers.
 * Rate-limited to once every 2 minutes per user to protect X syndication rate limits.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import type { CloudEnv, CloudWatcherRow, PagesEventContext } from '../../../_shared/cloudTypes';
import { scanWatchersBatch } from '../../../_shared/cloudWatcherCore';

const MIN_SCAN_INTERVAL_MS = 2 * 60 * 1000;

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  if (!context.env.INGEST_WORKER_URL?.trim() || !context.env.INGEST_WORKER_SECRET?.trim()) {
    return jsonResponse({ ok: false, error: 'Cloud downloader worker is not configured.' }, 503);
  }

  const res = await db
    .prepare('SELECT * FROM cloud_watchers WHERE user_id = ? AND enabled = 1 ORDER BY created_at ASC')
    .bind(user.id)
    .all<CloudWatcherRow>();

  const watchers = res.results || [];
  if (watchers.length === 0) {
    return jsonResponse({ ok: false, error: 'Add and enable at least one X username or Public X List first.' }, 400);
  }

  const mostRecentCheck = watchers.reduce((maxMs, w) => {
    const ms = w.last_checked_at ? Date.parse(w.last_checked_at) : 0;
    return Number.isFinite(ms) && ms > maxMs ? ms : maxMs;
  }, 0);
  const elapsed = Date.now() - mostRecentCheck;
  if (mostRecentCheck > 0 && elapsed < MIN_SCAN_INTERVAL_MS) {
    const waitSec = Math.ceil((MIN_SCAN_INTERVAL_MS - elapsed) / 1000);
    return jsonResponse(
      { ok: false, error: `Please wait ${waitSec}s before scanning again.` },
      429
    );
  }

  const origin = new URL(context.request.url).origin;
  const summary = await scanWatchersBatch(context.env, watchers, origin);
  return jsonResponse({ ok: true, ...summary });
};
