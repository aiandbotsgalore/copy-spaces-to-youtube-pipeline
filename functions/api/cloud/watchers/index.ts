/**
 * GET  /api/cloud/watchers — Lists authenticated user's Auto-Watchers (managed @usernames + custom Public X Lists)
 * POST /api/cloud/watchers — Adds either X @username(s) (via SpacePipe's managed Public X List) or a custom Public X List
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import type { CloudEnv, CloudWatcherRow, PagesEventContext } from '../../../_shared/cloudTypes';
import {
  addMemberToManagedXList,
  extractPublicListId,
  fetchSpacesFromPublicList,
  getManagedServiceListConfig,
  isManagedUsernameWatchConfigured,
  normalizeFilterHandles,
  parseWatcherTarget,
  resolveXUserByScreenName,
} from '../../../_shared/cloudWatcherCore';

const MAX_WATCHERS_PER_USER = 10_000; // Unlimited X List watchers per user
const MAX_HANDLES_PER_SUBMIT = 10;

function serializeWatcher(w: CloudWatcherRow, managedListId: string | null) {
  const isManagedList = Boolean(managedListId && w.list_id === managedListId);
  return {
    id: w.id,
    listId: isManagedList ? 'managed' : w.list_id,
    listUrl: isManagedList ? '' : `https://x.com/i/lists/${w.list_id}`,
    isManagedList,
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

  const managedListId = extractPublicListId(context.env.X_SERVICE_LIST_ID || '');
  const res = await db
    .prepare('SELECT * FROM cloud_watchers WHERE user_id = ? ORDER BY created_at DESC')
    .bind(user.id)
    .all<CloudWatcherRow>();

  return jsonResponse({
    ok: true,
    maxWatchers: MAX_WATCHERS_PER_USER,
    usernameWatchEnabled: isManagedUsernameWatchConfigured(context.env),
    watchers: (res.results || []).map(w => serializeWatcher(w, managedListId)),
  });
};

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let body: {
    listUrl?: unknown;
    username?: unknown;
    handles?: unknown;
    label?: unknown;
    filterHandles?: unknown;
  };
  try {
    const parsedBody = await context.request.json();
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
    }
    body = parsedBody as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const managedCfg = getManagedServiceListConfig(context.env);
  const managedListId = managedCfg?.listId || extractPublicListId(context.env.X_SERVICE_LIST_ID || '');

  // Determine whether the user submitted @username(s) or a Public X List URL/ID
  const toHandleString = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join(',');
    return '';
  };
  const explicitHandlesRaw = (
    body.handles !== undefined ? toHandleString(body.handles) : typeof body.username === 'string' ? body.username : ''
  ).trim();
  const rawListUrl = typeof body.listUrl === 'string' ? body.listUrl : '';
  const explicitListTarget = rawListUrl ? parseWatcherTarget(rawListUrl) : { kind: 'invalid' as const };

  const wantsUsernameMode =
    Boolean(explicitHandlesRaw) ||
    (!explicitHandlesRaw && explicitListTarget.kind === 'handles');

  if (wantsUsernameMode) {
    const rawTarget = explicitHandlesRaw || rawListUrl;
    const parsed = parseWatcherTarget(rawTarget);
    // If someone pasted a Public X List URL into the username box, fall through to Public X List mode seamlessly
    if (parsed.kind !== 'list') {
      const handles = parsed.kind === 'handles' ? parsed.handles : normalizeFilterHandles(rawTarget);
      if (handles.length === 0) {
        return jsonResponse(
          { ok: false, error: 'Enter a valid X username like @username or https://x.com/username.' },
          400
        );
      }
      if (handles.length > MAX_HANDLES_PER_SUBMIT) {
        return jsonResponse(
          { ok: false, error: `You can add up to ${MAX_HANDLES_PER_SUBMIT} usernames at once.` },
          400
        );
      }

      if (!managedCfg) {
        return jsonResponse(
          {
            ok: false,
            code: 'service_not_configured',
            error:
              'Direct @username auto-watch is being connected right now. Switch to the Public X List tab below to start watching immediately with zero cookies.',
          },
          503
        );
      }

      const nowIso = new Date().toISOString();
      const verifiedHandles: string[] = [];
      const failedHandles: Array<{
        handle: string;
        code: string;
        error: string;
        retryable: boolean;
      }> = [];
      let poolWriteBlocked: { code: string; error: string; status: number } | null = null;

      for (const handle of handles) {
        // 1. Check D1 cache first — if another user already added this handle, zero X write calls needed
        let cached: { x_user_id?: string } | null = null;
        try {
          cached = await db
            .prepare('SELECT x_user_id FROM managed_list_members WHERE list_id = ? AND handle = ? LIMIT 1')
            .bind(managedCfg.listId, handle)
            .first<{ x_user_id?: string }>();
        } catch {
          // Table might not exist yet in an older local DB; continue gracefully
          cached = null;
        }

        if (cached?.x_user_id) {
          verifiedHandles.push(handle);
          continue;
        }

        // If a pool-wide failure already occurred (rate limit, expired cookie, full list),
        // avoid hammering X for remaining uncached handles while still letting cached handles succeed.
        if (poolWriteBlocked) {
          failedHandles.push({
            handle,
            code: poolWriteBlocked.code,
            error: poolWriteBlocked.error,
            retryable: poolWriteBlocked.code === 'rate_limited',
          });
          continue;
        }

        // 2. Verify the X account exists and is public
        const resolved = await resolveXUserByScreenName(handle, {
          authToken: managedCfg.authToken,
          ct0: managedCfg.ct0,
        });
        if (!resolved.ok || !resolved.userId) {
          const code = resolved.code || 'not_found';
          const msg = resolved.error || `@${handle} could not be found on X.`;
          failedHandles.push({
            handle,
            code,
            error: msg,
            retryable: code === 'upstream_error' || code === 'rate_limited',
          });
          if (code === 'rate_limited') {
            poolWriteBlocked = { code, error: msg, status: 429 };
          }
          continue;
        }
        if (resolved.isProtected) {
          failedHandles.push({
            handle,
            code: 'account_private',
            error: `@${resolved.screenName || handle} is a private X account. Only public X accounts can be auto-watched.`,
            retryable: false,
          });
          continue;
        }

        // 3. Register the account in SpacePipe's managed Public X List
        const addRes = await addMemberToManagedXList({
          listId: managedCfg.listId,
          userId: resolved.userId,
          handle,
          authToken: managedCfg.authToken,
          ct0: managedCfg.ct0,
          queryId: managedCfg.queryId,
        });
        if (!addRes.ok) {
          const mappedCode =
            addRes.code === 'cookie_expired' ? 'service_cookie_expired' : addRes.code || 'upstream_error';
          const msg =
            addRes.code === 'cookie_expired'
              ? 'SpacePipe’s auto-watch X session needs a quick refresh. In the meantime, you can switch to the Public X List tab below.'
              : addRes.error || `Could not add @${handle} right now.`;
          const status =
            addRes.code === 'rate_limited'
              ? 429
              : addRes.code === 'cookie_expired' || addRes.code === 'list_full'
                ? 503
                : 502;
          failedHandles.push({
            handle,
            code: mappedCode,
            error: msg,
            retryable: addRes.code === 'rate_limited' || addRes.code === 'upstream_error' || !addRes.code,
          });
          if (
            addRes.code === 'rate_limited' ||
            addRes.code === 'cookie_expired' ||
            addRes.code === 'list_full'
          ) {
            poolWriteBlocked = { code: mappedCode, error: msg, status };
          }
          continue;
        }

        try {
          await db
            .prepare(
              `INSERT OR IGNORE INTO managed_list_members (list_id, handle, x_user_id, added_at)
               VALUES (?, ?, ?, ?)`
            )
            .bind(managedCfg.listId, handle, resolved.userId, nowIso)
            .run();
        } catch {
          // Non-fatal cache write error
        }

        verifiedHandles.push(handle);
      }

      // Never upsert an empty managed watcher row (safety invariant).
      if (verifiedHandles.length === 0) {
        const primary = failedHandles[0] || {
          handle: handles[0],
          code: 'upstream_error',
          error: 'Could not add those X accounts right now.',
          retryable: true,
        };
        const status =
          poolWriteBlocked?.status ??
          (primary.code === 'rate_limited'
            ? 429
            : primary.code === 'service_cookie_expired' || primary.code === 'list_full'
              ? 503
              : primary.code === 'upstream_error'
                ? 502
                : 400);
        const allSamePoolError =
          failedHandles.length > 1 &&
          (primary.code === 'rate_limited' ||
            primary.code === 'service_cookie_expired' ||
            primary.code === 'list_full') &&
          failedHandles.every(f => f.code === primary.code);
        const summaryError =
          failedHandles.length <= 1
            ? primary.error
            : allSamePoolError
              ? `Could not add ${failedHandles.map(f => `@${f.handle}`).join(', ')}: ${primary.error}`
              : `Could not add ${failedHandles.length} accounts: ${failedHandles.map(f => `@${f.handle}`).join(', ')}.`;
        return jsonResponse(
          {
            ok: false,
            code: primary.code,
            error: summaryError,
            failedHandles,
          },
          status
        );
      }

      // 4. Upsert the user's single managed watcher row, merging filter_handles
      const existing = await db
        .prepare('SELECT * FROM cloud_watchers WHERE user_id = ? AND list_id = ? LIMIT 1')
        .bind(user.id, managedCfg.listId)
        .first<CloudWatcherRow>();

      const priorHandles = existing ? normalizeFilterHandles(existing.filter_handles) : [];
      const priorSet = new Set(priorHandles);
      const addedHandles = verifiedHandles.filter(h => !priorSet.has(h));
      const alreadyTrackedHandles = verifiedHandles.filter(h => priorSet.has(h));
      const mergedHandles = normalizeFilterHandles([...priorHandles, ...verifiedHandles].join(','));

      let savedRow: CloudWatcherRow;
      if (existing) {
        await db
          .prepare(
            `UPDATE cloud_watchers
                SET filter_handles = ?, enabled = 1, last_error = NULL
              WHERE id = ? AND user_id = ?`
          )
          .bind(mergedHandles.join(','), existing.id, user.id)
          .run();
        savedRow = {
          ...existing,
          filter_handles: mergedHandles.join(','),
          enabled: 1,
          last_error: null,
        };
      } else {
        const id = crypto.randomUUID();
        const label = 'Tracked X Accounts';
        await db
          .prepare(
            `INSERT INTO cloud_watchers (
               id, user_id, list_id, label, filter_handles, enabled,
               last_checked_at, last_dispatched_at, last_error, spaces_queued_count, created_at
             ) VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, NULL, 0, ?)`
          )
          .bind(id, user.id, managedCfg.listId, label, mergedHandles.join(','), nowIso)
          .run();
        savedRow = {
          id,
          user_id: user.id,
          list_id: managedCfg.listId,
          label,
          filter_handles: mergedHandles.join(','),
          enabled: 1,
          last_checked_at: null,
          last_dispatched_at: null,
          last_error: null,
          spaces_queued_count: 0,
          created_at: nowIso,
        };
      }

      return jsonResponse({
        ok: true,
        partial: failedHandles.length > 0,
        mode: 'username',
        addedHandles,
        alreadyTrackedHandles,
        failedHandles,
        discoveredOnCheck: 0,
        watcher: serializeWatcher(savedRow, managedCfg.listId),
      });
    }
  }

  // Fallback / power-user path: Public X List URL or numeric List ID
  const listId = extractPublicListId(rawListUrl || explicitHandlesRaw || '');
  if (!listId) {
    return jsonResponse(
      { ok: false, error: 'Paste a Public X List URL (like https://x.com/i/lists/1234567890) or numeric List ID.' },
      400
    );
  }

  if (managedListId && listId === managedListId) {
    return jsonResponse(
      { ok: false, error: 'Use the Track @Username tab to add individual X accounts.' },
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

  const rawHandles = toHandleString(body.filterHandles);
  const normalizedHandles = normalizeFilterHandles(rawHandles);
  const label = (typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '') || `X List ${listId}`;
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
    mode: 'list',
    discoveredOnCheck: probe.spaces.length,
    watcher: {
      id,
      listId,
      listUrl: `https://x.com/i/lists/${listId}`,
      isManagedList: false,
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
