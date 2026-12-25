/**
 * GET  /api/cloud/watchers — Lists authenticated user's Zero-Cookie Public X List Watchers
 * POST /api/cloud/watchers — Adds a Public X List Watcher (max 5/user), verifying it is public via syndication
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import type { CloudEnv, CloudWatcherRow, PagesEventContext } from '../../../_shared/cloudTypes';
import {
  extractPublicListId,
  fetchSpacesFromPublicList,
  normalizeFilterHandles,
} from '../../../_shared/cloudWatcherCore';

const MAX_WATCHERS_PER_USER = 10_000; // Unlimited X List watchers per user

function serializeWatcher(w: CloudWatcherRow) {
  return {
    id: w.id,
    listId: w.list_id,
    listUrl: `https://x.com/i/lists/${w.list_id}`,
    label: w.label,
    filterHandles: normalizeFilterHandles(w.filter_handles),
    enabled: w.enabled === 1,
    lastCheckedAt: w.last_checked_at,
    lastDispatchedAt: w.last_dispatched_at,
    lastError: w.last_error,
    spacesQueuedCount: w.spaces_queued_count,
    createdAt: w.created_at,
  };
}

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const res = await db
    .prepare('SELECT * FROM cloud_watchers WHERE user_id = ? ORDER BY created_at DESC')
    .bind(user.id)
    .all<CloudWatcherRow>();

  return jsonResponse({
    ok: true,
    maxWatchers: MAX_WATCHERS_PER_USER,
    watchers: (res.results || []).map(serializeWatcher),
  });
};

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let body: { listUrl?: string; label?: string; filterHandles?: string | string[] };
  try {
    body = (await context.request.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const listId = extractPublicListId(body.listUrl || '');
  if (!listId) {
    return jsonResponse(
      { ok: false, error: 'Paste a Public X List URL (like https://x.com/i/lists/1234567890) or numeric List ID.' },
      400
    );
  }

  // Zero-cookie validation: confirm the X List is actually public and readable right now
  const probe = await fetchSpacesFromPublicList(listId);
  if (!probe.ok) {
    return jsonResponse(
      { ok: false, error: probe.error || 'Could not read that X List. Make sure it is set to Public.' },
      400
    );
  }

  const rawHandles = Array.isArray(body.filterHandles)
    ? body.filterHandles.join(',')
    : String(body.filterHandles || '');
  const normalizedHandles = normalizeFilterHandles(rawHandles);
  const label = (body.label || '').trim().slice(0, 80) || `X List ${listId}`;
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  try {
    await db
      .prepare(
        `INSERT INTO cloud_watchers (
           id, user_id, list_id, label, filter_handles, enabled,
           last_checked_at, last_dispatched_at, last_error, spaces_queued_count, created_at
         ) VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, NULL, 0, ?)`
      )
      .bind(id, user.id, listId, label, normalizedHandles.join(','), nowIso)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || ''))) {
      return jsonResponse({ ok: false, error: 'You are already watching this X List.' }, 409);
    }
    return jsonResponse({ ok: false, error: 'Could not save watcher.' }, 500);
  }

  return jsonResponse({
    ok: true,
    discoveredOnCheck: probe.spaces.length,
    watcher: {
      id,
      listId,
      listUrl: `https://x.com/i/lists/${listId}`,
      label,
      filterHandles: normalizedHandles,
      enabled: true,
      lastCheckedAt: null,
      lastDispatchedAt: null,
      lastError: null,
      spacesQueuedCount: 0,
      createdAt: nowIso,
    },
  });
};
