/**
 * PATCH  /api/cloud/watchers/:id — Toggle enabled or update label / filterHandles
 * DELETE /api/cloud/watchers/:id — Remove watcher
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import type { CloudEnv, CloudWatcherRow, PagesEventContext } from '../../../_shared/cloudTypes';
import { extractPublicListId, normalizeFilterHandles } from '../../../_shared/cloudWatcherCore';

export const onRequestPatch = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const id = (context.params.id || '').trim();
  if (!id) return jsonResponse({ ok: false, error: 'Watcher ID is required.' }, 400);
  const existing = await db
    .prepare('SELECT * FROM cloud_watchers WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(id, user.id)
    .first<CloudWatcherRow>();
  if (!existing) return jsonResponse({ ok: false, error: 'Watcher not found.' }, 404);

  let body: { enabled?: unknown; label?: unknown; filterHandles?: unknown };
  try {
    const parsedBody = await context.request.json();
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
    }
    body = parsedBody as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const managedListId = extractPublicListId(context.env.X_SERVICE_LIST_ID || '');
  const isManagedList = Boolean(managedListId && existing.list_id === managedListId);

  const nextEnabled = typeof body.enabled === 'boolean' ? (body.enabled ? 1 : 0) : existing.enabled;
  const nextLabel =
    typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : existing.label;
  const existingHandlesArr = normalizeFilterHandles(existing.filter_handles);
  let nextHandlesArr = existingHandlesArr;
  if (body.filterHandles !== undefined) {
    let rawFilterHandles: string;
    if (typeof body.filterHandles === 'string') {
      rawFilterHandles = body.filterHandles;
    } else if (Array.isArray(body.filterHandles)) {
      if (!body.filterHandles.every((item): item is string => typeof item === 'string')) {
        return jsonResponse({ ok: false, error: 'filterHandles must be a string or array of strings.' }, 400);
      }
      rawFilterHandles = body.filterHandles.join(',');
    } else {
      return jsonResponse({ ok: false, error: 'filterHandles must be a string or array of strings.' }, 400);
    }
    nextHandlesArr = normalizeFilterHandles(rawFilterHandles);
  }

  // Safety invariant: managed watchers can only have handles removed via PATCH.
  // Adding new @usernames must go through POST so each account is verified public and registered on X.
  if (isManagedList && body.filterHandles !== undefined) {
    const existingSet = new Set(existingHandlesArr);
    const unauthorizedAdditions = nextHandlesArr.filter(h => !existingSet.has(h));
    if (unauthorizedAdditions.length > 0) {
      return jsonResponse(
        {
          ok: false,
          code: 'use_post_to_add_handles',
          error:
            'Add new @usernames via the Track @Username form so each account is verified and registered on the watch list.',
        },
        400
      );
    }
  }

  // Safety invariant: a managed shared-list watcher must never have an empty handle filter.
  // When the user removes their last tracked @username, delete the managed watcher row cleanly.
  if (isManagedList && nextHandlesArr.length === 0) {
    await db.prepare('DELETE FROM cloud_watchers WHERE id = ? AND user_id = ?').bind(id, user.id).run();
    return jsonResponse({ ok: true, deleted: true, watcher: null });
  }

  const nextHandles = nextHandlesArr.join(',');

  await db
    .prepare(
      `UPDATE cloud_watchers
          SET enabled = ?, label = ?, filter_handles = ?
        WHERE id = ? AND user_id = ?`
    )
    .bind(nextEnabled, nextLabel, nextHandles, id, user.id)
    .run();

  return jsonResponse({
    ok: true,
    watcher: {
      id,
      listId: isManagedList ? 'managed' : existing.list_id,
      isManagedList,
      enabled: nextEnabled === 1,
      label: nextLabel,
      filterHandles: nextHandlesArr,
    },
  });
};

export const onRequestDelete = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const id = (context.params.id || '').trim();
  if (!id) return jsonResponse({ ok: false, error: 'Watcher ID is required.' }, 400);
  await db.prepare('DELETE FROM cloud_watchers WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return jsonResponse({ ok: true });
};
