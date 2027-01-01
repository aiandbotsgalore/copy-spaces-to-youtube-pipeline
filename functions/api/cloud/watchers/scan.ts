/**
 * POST /api/cloud/watchers/scan
 * On-demand zero-cookie scan of the signed-in user's enabled Public X List Watchers.
 * Rate-limited to once every 2 minutes per user to protect X syndication rate limits.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import type { CloudEnv, CloudWatcherRow, PagesEventContext } from '../../../_shared/cloudTypes';
import { scanWatchersBatch } from '../../../_shared/cloudWatcherCore';

const MIN_SCAN_INTERVAL_MS = 2 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 1000;
const MAX_WAIT_SEC = Math.ceil(MIN_SCAN_INTERVAL_MS / 1000);

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  if (!context.env.INGEST_WORKER_URL?.trim() || !context.env.INGEST_WORKER_SECRET?.trim()) {
    return jsonResponse({ ok: false, error: 'Cloud downloader worker is not configured.' }, 503);
  }

  let allWatchers: CloudWatcherRow[] = [];
  try {
    const res = await db
      .prepare('SELECT * FROM cloud_watchers WHERE user_id = ? ORDER BY created_at ASC')
      .bind(user.id)
      .all<CloudWatcherRow>();
    allWatchers = res.results || [];
  } catch {
    return jsonResponse({ ok: false, error: 'Could not load your watchers right now. Please try again.' }, 503);
  }

  const watchers = allWatchers.filter(w => Boolean(w.enabled));
  if (watchers.length === 0) {
    return jsonResponse({ ok: false, error: 'Add and enable at least one X username or Public X List first.' }, 400);
  }

  const nowMs = Date.now();
  const mostRecentCheck = allWatchers.reduce((maxMs, w) => {
    const ms = w.last_checked_at ? Date.parse(w.last_checked_at) : 0;
    if (!Number.isFinite(ms) || ms <= 0) return maxMs;
    // Ignore corrupted far-future timestamps so a bad value cannot lock out scanning
    if (ms > nowMs + MAX_CLOCK_SKEW_MS) return maxMs;
    return ms > maxMs ? ms : maxMs;
  }, 0);
  const elapsed = nowMs - mostRecentCheck;
  if (mostRecentCheck > 0 && elapsed >= -MAX_CLOCK_SKEW_MS && elapsed < MIN_SCAN_INTERVAL_MS) {
    const waitSec = Math.min(
      MAX_WAIT_SEC,
      Math.max(1, Math.ceil((MIN_SCAN_INTERVAL_MS - Math.max(0, elapsed)) / 1000))
    );
    return jsonResponse(
      { ok: false, error: `Please wait ${waitSec}s before scanning again.` },
      429,
      { 'Retry-After': String(waitSec) }
    );
  }

  // Atomically claim the 2-minute per-user scan slot so simultaneous clicks cannot double-scan X
  const nowIso = new Date(nowMs).toISOString();
  const cooldownCutoffIso = new Date(nowMs - MIN_SCAN_INTERVAL_MS).toISOString();
  const futureLimitIso = new Date(nowMs + MAX_CLOCK_SKEW_MS).toISOString();
  try {
    const claimRes = await db
      .prepare(
        `UPDATE cloud_watchers
            SET last_checked_at = ?
          WHERE user_id = ?
            AND enabled = 1
            AND NOT EXISTS (
              SELECT 1 FROM cloud_watchers
               WHERE user_id = ?
                 AND last_checked_at IS NOT NULL
                 AND last_checked_at >= ?
                 AND last_checked_at <= ?
            )`
      )
      .bind(nowIso, user.id, user.id, cooldownCutoffIso, futureLimitIso)
      .run();
    if (typeof claimRes?.meta?.changes === 'number' && claimRes.meta.changes === 0) {
      return jsonResponse(
        { ok: false, error: 'A scan is already running. Please wait a moment before scanning again.' },
        429,
        { 'Retry-After': String(MAX_WAIT_SEC) }
      );
    }
  } catch {
    return jsonResponse({ ok: false, error: 'Could not start a scan right now. Please try again.' }, 503);
  }

  const origin = new URL(context.request.url).origin;
  try {
    const summary = await scanWatchersBatch(context.env, watchers, origin);
    return jsonResponse({ ok: true, ...summary });
  } catch {
    return jsonResponse(
      { ok: false, error: 'Could not finish scanning your watchers right now. Please try again shortly.' },
      503
    );
  }
};
