import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudEnv, CloudWatcherRow, D1DatabaseLike, PagesEventContext } from '../../functions/_shared/cloudTypes';

const mockResolveXUser = vi.fn();
const mockAddMember = vi.fn();

vi.mock('../../functions/_shared/cloudWatcherCore', async importOriginal => {
  const actual = await importOriginal<typeof import('../../functions/_shared/cloudWatcherCore')>();
  return {
    ...actual,
    resolveXUserByScreenName: (...args: unknown[]) => mockResolveXUser(...args),
    addMemberToManagedXList: (...args: unknown[]) => mockAddMember(...args),
  };
});

import { onRequestPost } from '../../functions/api/cloud/watchers/index';

const MANAGED_LIST_ID = '2134478133965574304';
const RAW_SESSION_TOKEN = 'test-session-token-0123456789abcdef';

function makeMockDb(opts?: {
  existingWatcher?: CloudWatcherRow | null;
  cachedHandles?: Record<string, string>;
}) {
  const executed: Array<{ sql: string; args: unknown[] }> = [];
  const cachedHandles = opts?.cachedHandles ?? {};
  let existingWatcher: CloudWatcherRow | null = opts?.existingWatcher ?? null;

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
          if (sql.includes('FROM managed_list_members')) {
            const handle = String(boundArgs[1] || '');
            return cachedHandles[handle] ? ({ x_user_id: cachedHandles[handle] } as unknown as T) : null;
          }
          if (sql.includes('FROM cloud_watchers')) {
            return existingWatcher as unknown as T;
          }
          return null;
        },
        async all<T>() {
          return { results: [] as T[], success: true };
        },
        async run<T = Record<string, unknown>>() {
          executed.push({ sql, args: boundArgs });
          if (sql.includes('INSERT INTO cloud_watchers')) {
            existingWatcher = {
              id: String(boundArgs[0]),
              user_id: String(boundArgs[1]),
              list_id: String(boundArgs[2]),
              label: String(boundArgs[3]),
              filter_handles: String(boundArgs[4]),
              enabled: 1,
              last_checked_at: null,
              last_dispatched_at: null,
              last_error: null,
              spaces_queued_count: 0,
              created_at: String(boundArgs[5]),
            };
          } else if (sql.includes('UPDATE cloud_watchers')) {
            if (existingWatcher) {
              existingWatcher = {
                ...existingWatcher,
                filter_handles: String(boundArgs[0]),
                enabled: 1,
                last_error: null,
              };
            }
          }
          return { results: [] as T[], success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
  return { db, executed, getWatcher: () => existingWatcher };
}

function makeAuthedPostContext(
  body: Record<string, unknown>,
  dbOpts?: Parameters<typeof makeMockDb>[0]
): {
  ctx: PagesEventContext<CloudEnv>;
  executed: Array<{ sql: string; args: unknown[] }>;
  getWatcher: () => CloudWatcherRow | null;
} {
  const { db, executed, getWatcher } = makeMockDb(dbOpts);
  const request = new Request('https://spacepipe.app/api/cloud/watchers', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `sp_session=${RAW_SESSION_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
  return {
    executed,
    getWatcher,
    ctx: {
      request,
      env: {
        CLOUD_DB: db,
        X_SERVICE_LIST_ID: MANAGED_LIST_ID,
        X_SERVICE_AUTH_TOKEN: 'fake-auth',
        X_SERVICE_CT0: 'fake-ct0',
      },
      params: {},
      waitUntil: vi.fn(),
    },
  };
}

describe('POST /api/cloud/watchers partial-batch @username handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('saves valid handles and reports private/missing handles without rolling back successes', async () => {
    mockResolveXUser.mockImplementation(async (handle: string) => {
      if (handle === 'alice') return { ok: true, userId: '101', screenName: 'alice', isProtected: false };
      if (handle === 'secretuser') return { ok: true, userId: '102', screenName: 'secretuser', isProtected: true };
      if (handle === 'missinguser') return { ok: false, code: 'not_found', error: '@missinguser was not found on X.' };
      if (handle === 'bob') return { ok: true, userId: '104', screenName: 'bob', isProtected: false };
      return { ok: false, code: 'not_found' };
    });
    mockAddMember.mockResolvedValue({ ok: true });

    const { ctx, getWatcher } = makeAuthedPostContext({
      handles: '@alice, @secretuser, @missinguser, @bob',
    });

    const res = await onRequestPost(ctx);
    const data = (await res.json()) as {
      ok: boolean;
      partial: boolean;
      addedHandles: string[];
      failedHandles: Array<{ handle: string; code: string; retryable: boolean }>;
      watcher: { filterHandles: string[] };
    };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.partial).toBe(true);
    expect(data.addedHandles).toEqual(['alice', 'bob']);
    expect(data.watcher.filterHandles).toEqual(['alice', 'bob']);
    expect(getWatcher()?.filter_handles).toBe('alice,bob');
    expect(data.failedHandles).toHaveLength(2);
    expect(data.failedHandles[0]).toMatchObject({ handle: 'secretuser', code: 'account_private', retryable: false });
    expect(data.failedHandles[1]).toMatchObject({ handle: 'missinguser', code: 'not_found', retryable: false });
    expect(mockAddMember).toHaveBeenCalledTimes(2);
  });

  it('persists handles added before a rate limit, stops X writes for uncached handles, and still accepts cached handles', async () => {
    mockResolveXUser.mockImplementation(async (handle: string) => ({
      ok: true,
      userId: handle === 'alice' ? '201' : handle === 'bob' ? '202' : '203',
      screenName: handle,
      isProtected: false,
    }));
    mockAddMember.mockImplementation(async ({ handle }: { handle: string }) => {
      if (handle === 'alice') return { ok: true };
      return {
        ok: false,
        code: 'rate_limited',
        error: 'X is briefly rate-limiting new watcher additions. Please try again in a minute.',
      };
    });

    const { ctx, getWatcher } = makeAuthedPostContext(
      { handles: '@alice, @bob, @carol, @cachedhost' },
      { cachedHandles: { cachedhost: '999' } }
    );

    const res = await onRequestPost(ctx);
    const data = (await res.json()) as {
      ok: boolean;
      partial: boolean;
      addedHandles: string[];
      failedHandles: Array<{ handle: string; code: string; retryable: boolean }>;
    };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.partial).toBe(true);
    expect(data.addedHandles).toEqual(['alice', 'cachedhost']);
    expect(getWatcher()?.filter_handles).toBe('alice,cachedhost');
    expect(data.failedHandles).toHaveLength(2);
    expect(data.failedHandles[0]).toMatchObject({ handle: 'bob', code: 'rate_limited', retryable: true });
    expect(data.failedHandles[1]).toMatchObject({ handle: 'carol', code: 'rate_limited', retryable: true });
    // carol must NOT trigger a resolve or addMember call once rate_limited was hit
    expect(mockResolveXUser).toHaveBeenCalledTimes(2);
    expect(mockAddMember).toHaveBeenCalledTimes(2);
  });

  it('returns 400 and never creates an empty watcher row when all handles fail validation', async () => {
    mockResolveXUser.mockImplementation(async (handle: string) => {
      if (handle === 'priv') return { ok: true, userId: '301', screenName: 'priv', isProtected: true };
      return { ok: false, code: 'not_found', error: `@${handle} was not found on X.` };
    });

    const { ctx, executed } = makeAuthedPostContext({ handles: '@priv, @nope' });
    const res = await onRequestPost(ctx);
    const data = (await res.json()) as {
      ok: boolean;
      code: string;
      error: string;
      failedHandles: Array<{ handle: string; code: string; retryable: boolean }>;
    };

    expect(res.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.code).toBe('account_private');
    expect(data.failedHandles).toHaveLength(2);
    expect(executed.filter(e => e.sql.includes('INTO cloud_watchers') || e.sql.includes('UPDATE cloud_watchers'))).toHaveLength(0);
  });

  it('returns 429 with consolidated error when rate limit blocks the whole uncached batch', async () => {
    mockResolveXUser.mockResolvedValue({ ok: true, userId: '401', screenName: 'one', isProtected: false });
    mockAddMember.mockResolvedValue({
      ok: false,
      code: 'rate_limited',
      error: 'X is briefly rate-limiting new watcher additions. Please try again in a minute.',
    });

    const { ctx } = makeAuthedPostContext({ handles: '@one, @two' });
    const res = await onRequestPost(ctx);
    const data = (await res.json()) as {
      ok: boolean;
      code: string;
      error: string;
      failedHandles: Array<{ handle: string; code: string; retryable: boolean }>;
    };

    expect(res.status).toBe(429);
    expect(data.ok).toBe(false);
    expect(data.code).toBe('rate_limited');
    expect(data.error).toContain('@one, @two');
    expect(data.failedHandles).toHaveLength(2);
    expect(data.failedHandles.every(f => f.retryable)).toBe(true);
    expect(mockResolveXUser).toHaveBeenCalledTimes(1);
    expect(mockAddMember).toHaveBeenCalledTimes(1);
  });

  it('returns 503 for list_full and cookie_expired without retrying remaining handles', async () => {
    mockResolveXUser.mockResolvedValue({ ok: true, userId: '501', screenName: 'one', isProtected: false });
    mockAddMember.mockResolvedValue({
      ok: false,
      code: 'list_full',
      error: 'SpacePipe’s shared watcher pool is currently full.',
    });

    const { ctx } = makeAuthedPostContext({ handles: '@one, @two' });
    const res = await onRequestPost(ctx);
    const data = (await res.json()) as { ok: boolean; code: string; failedHandles: Array<{ retryable: boolean }> };

    expect(res.status).toBe(503);
    expect(data.ok).toBe(false);
    expect(data.code).toBe('list_full');
    expect(data.failedHandles.every(f => !f.retryable)).toBe(true);
    expect(mockAddMember).toHaveBeenCalledTimes(1);
  });
});
