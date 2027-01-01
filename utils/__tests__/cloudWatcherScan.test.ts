import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudEnv, CloudWatcherRow, D1DatabaseLike, PagesEventContext } from '../../functions/_shared/cloudTypes';

const mockScanWatchersBatch = vi.fn();

vi.mock('../../functions/_shared/cloudWatcherCore', async importOriginal => {
  const actual = await importOriginal<typeof import('../../functions/_shared/cloudWatcherCore')>();
  return {
    ...actual,
    scanWatchersBatch: (...args: unknown[]) => mockScanWatchersBatch(...args),
  };
});

import { onRequestPost } from '../../functions/api/cloud/watchers/scan';

const RAW_SESSION_TOKEN = 'test-scan-session-token-0123456789';

function makeWatcher(overrides: Partial<CloudWatcherRow> = {}): CloudWatcherRow {
  return {
    id: overrides.id ?? 'w-1',
    user_id: overrides.user_id ?? 'u-1',
    list_id: overrides.list_id ?? '2138554804662309170',
    label: overrides.label ?? 'Tracked host',
    filter_handles: overrides.filter_handles ?? 'somehost',
    enabled: overrides.enabled ?? 1,
    last_checked_at: overrides.last_checked_at ?? null,
    last_dispatched_at: overrides.last_dispatched_at ?? null,
    last_error: overrides.last_error ?? null,
    spaces_queued_count: overrides.spaces_queued_count ?? 0,
    created_at: overrides.created_at ?? '2026-12-30T00:00:00.000Z',
  };
}

function makeMockDb(opts: {
  watchers?: CloudWatcherRow[];
  selectError?: Error;
  claimChanges?: number;
  claimError?: Error;
}) {
  const db: D1DatabaseLike = {
    prepare(sql: string) {
      const stmt = {
        bind() {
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
              storage_bytes_used: 0,
              storage_bytes_reserved: 0,
              storage_quota_bytes: 1_099_511_627_776,
              last_login_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
              status: 'active',
            } as T;
          }
          return null;
        },
        async all<T>() {
          if (opts.selectError) throw opts.selectError;
          return { results: (opts.watchers ?? []) as T[], success: true };
        },
        async run() {
          if (sql.includes('UPDATE cloud_watchers')) {
            if (opts.claimError) throw opts.claimError;
            return { results: [], success: true, meta: { changes: opts.claimChanges ?? 1 } };
          }
          return { results: [], success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
  return db;
}

function makeContext(db: D1DatabaseLike): PagesEventContext<CloudEnv> {
  return {
    request: new Request('https://spacepipe.app/api/cloud/watchers/scan', {
      method: 'POST',
      headers: {
        Cookie: `sp_session=${RAW_SESSION_TOKEN}`,
      },
    }),
    env: {
      CLOUD_DB: db,
      INGEST_WORKER_URL: 'https://example-modal.run/ingest',
      INGEST_WORKER_SECRET: 'test-secret',
    },
    params: {},
    waitUntil: () => {},
  };
}

describe('POST /api/cloud/watchers/scan hardening', () => {
  beforeEach(() => {
    mockScanWatchersBatch.mockReset();
    mockScanWatchersBatch.mockResolvedValue({
      watchersChecked: 1,
      listsFetched: 1,
      spacesDiscovered: 2,
      spacesQueued: 1,
    });
  });

  it('returns clean 503 JSON when loading watchers from D1 fails', async () => {
    const db = makeMockDb({ selectError: new Error('D1 timeout') });
    const res = await onRequestPost(makeContext(db));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(mockScanWatchersBatch).not.toHaveBeenCalled();
  });

  it('enforces the 2-minute cooldown across disabled watchers and sends Retry-After', async () => {
    const db = makeMockDb({
      watchers: [
        makeWatcher({
          id: 'w-disabled',
          enabled: 0,
          last_checked_at: new Date(Date.now() - 30_000).toISOString(),
        }),
        makeWatcher({
          id: 'w-enabled',
          enabled: 1,
          last_checked_at: null,
        }),
      ],
    });
    const res = await onRequestPost(makeContext(db));
    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThanOrEqual(85);
    expect(retryAfter).toBeLessThanOrEqual(120);
    expect(mockScanWatchersBatch).not.toHaveBeenCalled();
  });

  it('ignores corrupted far-future last_checked_at values instead of locking users out', async () => {
    const db = makeMockDb({
      watchers: [
        makeWatcher({
          enabled: 1,
          last_checked_at: '2099-01-01T00:00:00.000Z',
        }),
      ],
    });
    const res = await onRequestPost(makeContext(db));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(mockScanWatchersBatch).toHaveBeenCalledTimes(1);
  });

  it('returns 429 with Retry-After when a concurrent scan claims the slot first', async () => {
    const db = makeMockDb({
      watchers: [makeWatcher({ enabled: 1, last_checked_at: null })],
      claimChanges: 0,
    });
    const res = await onRequestPost(makeContext(db));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('120');
    expect(mockScanWatchersBatch).not.toHaveBeenCalled();
  });

  it('returns clean 503 JSON when scanWatchersBatch throws unexpectedly', async () => {
    mockScanWatchersBatch.mockRejectedValueOnce(new Error('unexpected crash'));
    const db = makeMockDb({
      watchers: [makeWatcher({ enabled: 1, last_checked_at: null })],
    });
    const res = await onRequestPost(makeContext(db));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });
});
