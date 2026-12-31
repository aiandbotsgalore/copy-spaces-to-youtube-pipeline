import { describe, expect, it, vi } from 'vitest';
import type { CloudEnv, CloudWatcherRow, D1DatabaseLike, PagesEventContext } from '../../functions/_shared/cloudTypes';
import { onRequestPatch } from '../../functions/api/cloud/watchers/[id]';

const MANAGED_LIST_ID = '2134478133965574304';
const RAW_SESSION_TOKEN = 'test-session-token-0123456789abcdef';

function makeMockDb(watcherRow: CloudWatcherRow) {
  const executed: Array<{ sql: string; args: unknown[] }> = [];
  const db: D1DatabaseLike = {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          boundArgs = args;
          return stmt;
        },
        async first<T>() {
          if (sql.includes('FROM sessions')) {
            return {
              id: 'u-1',
              email: 'user@example.com',
              email_verified: 1,
              display_name: 'Test User',
              avatar_url: '',
              feed_slug: 'test-user',
              podcast_title: 'Test Feed',
              podcast_description: '',
              podcast_author: 'Test',
              artwork_r2_key: null,
              storage_bytes_used: 0,
              storage_bytes_reserved: 0,
              storage_quota_bytes: 1_000_000_000,
              status: 'active',
              created_at: '2026-12-01T00:00:00Z',
              last_login_at: new Date().toISOString(),
            } as unknown as T;
          }
          if (sql.includes('FROM cloud_watchers')) {
            return watcherRow as unknown as T;
          }
          return null;
        },
        async all<T>() {
          return { results: [] as T[], success: true };
        },
        async run<T = Record<string, unknown>>() {
          executed.push({ sql, args: boundArgs });
          return { results: [] as T[], success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
  return { db, executed };
}

async function makeAuthedPatchContext(
  watcherRow: CloudWatcherRow,
  body: Record<string, unknown>
): Promise<{ ctx: PagesEventContext<CloudEnv, { id: string }>; executed: Array<{ sql: string; args: unknown[] }> }> {
  const { db, executed } = makeMockDb(watcherRow);
  const request = new Request(`https://spacepipe.app/api/cloud/watchers/${watcherRow.id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `sp_session=${RAW_SESSION_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
  return {
    executed,
    ctx: {
      request,
      env: {
        CLOUD_DB: db,
        X_SERVICE_LIST_ID: MANAGED_LIST_ID,
      },
      params: { id: watcherRow.id },
      waitUntil: vi.fn(),
    },
  };
}

describe('PATCH /api/cloud/watchers/:id managed watcher invariants', () => {
  const managedWatcher: CloudWatcherRow = {
    id: 'w-managed-1',
    user_id: 'u-1',
    list_id: MANAGED_LIST_ID,
    label: 'Tracked X Accounts',
    filter_handles: 'hostone,guesttwo',
    enabled: 1,
    last_checked_at: null,
    last_dispatched_at: null,
    last_error: null,
    spaces_queued_count: 0,
    created_at: '2026-12-30T00:00:00Z',
  };

  it('rejects injecting unverified new handles on a managed watcher via PATCH', async () => {
    const { ctx, executed } = await makeAuthedPatchContext(managedWatcher, {
      filterHandles: ['hostone', 'guesttwo', 'newuser123'],
    });
    const res = await onRequestPatch(ctx);
    const data = (await res.json()) as { ok: boolean; code?: string };
    expect(res.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.code).toBe('use_post_to_add_handles');
    expect(executed.filter(e => e.sql.includes('UPDATE cloud_watchers'))).toHaveLength(0);
  });

  it('allows removing an existing handle from a managed watcher via PATCH', async () => {
    const { ctx, executed } = await makeAuthedPatchContext(managedWatcher, {
      filterHandles: ['hostone'],
    });
    const res = await onRequestPatch(ctx);
    const data = (await res.json()) as { ok: boolean; watcher?: { filterHandles: string[] } };
    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.watcher?.filterHandles).toEqual(['hostone']);
    expect(executed.some(e => e.sql.includes('UPDATE cloud_watchers'))).toBe(true);
  });

  it('deletes the managed watcher cleanly when removing the last remaining handle', async () => {
    const { ctx, executed } = await makeAuthedPatchContext(managedWatcher, {
      filterHandles: [],
    });
    const res = await onRequestPatch(ctx);
    const data = (await res.json()) as { ok: boolean; deleted?: boolean };
    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.deleted).toBe(true);
    expect(executed.some(e => e.sql.includes('DELETE FROM cloud_watchers'))).toBe(true);
  });

  it('still allows adding filter handles on a custom (non-managed) Public X List watcher', async () => {
    const customWatcher: CloudWatcherRow = {
      ...managedWatcher,
      id: 'w-custom-1',
      list_id: '9999999999999999999',
      label: 'My Custom List',
    };
    const { ctx } = await makeAuthedPatchContext(customWatcher, {
      filterHandles: ['hostone', 'otherhost'],
    });
    const res = await onRequestPatch(ctx);
    const data = (await res.json()) as { ok: boolean; watcher?: { filterHandles: string[] } };
    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.watcher?.filterHandles).toEqual(['hostone', 'otherhost']);
  });
});
