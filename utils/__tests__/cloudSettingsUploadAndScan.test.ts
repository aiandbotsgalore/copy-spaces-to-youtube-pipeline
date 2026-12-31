import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import {
  queueDiscoveredSpaceForUser,
  scanWatchersBatch,
} from '../../functions/_shared/cloudWatcherCore';
import { onRequestPatch as patchSettings } from '../../functions/api/cloud/settings';
import { onRequestPost as createUploadUrl } from '../../functions/api/cloud/spaces/upload-url';
import type { CloudEnv, CloudWatcherRow, D1DatabaseLike } from '../../functions/_shared/cloudTypes';

function makeUser() {
  return {
    id: 'user-1',
    email: 'test@example.com',
    email_verified: 1,
    display_name: 'Test User',
    avatar_url: '',
    feed_slug: 'test-user',
    podcast_title: 'Test Show',
    podcast_description: 'Desc',
    podcast_author: 'Test',
    artwork_r2_key: null,
    storage_bytes_used: 0,
    storage_bytes_reserved: 0,
    storage_quota_bytes: 1_099_511_627_776,
    status: 'active' as const,
    created_at: '2026-12-30T00:00:00Z',
    last_login_at: '2026-12-30T00:00:00Z',
  };
}

function makeMockDb(handlers: {
  first?: (sql: string, params: unknown[]) => unknown;
  run?: (sql: string, params: unknown[]) => { changes?: number };
}) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const db: D1DatabaseLike = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          bound = values;
          return stmt;
        },
        async first<T>() {
          executed.push({ sql, params: bound });
          return (handlers.first ? handlers.first(sql, bound) : null) as T | null;
        },
        async all<T>() {
          executed.push({ sql, params: bound });
          return { results: [] as T[], success: true };
        },
        async run() {
          executed.push({ sql, params: bound });
          const res = handlers.run ? handlers.run(sql, bound) : {};
          return { results: [], success: true, meta: { changes: res.changes ?? 1 } };
        },
        _sql: sql,
        _params: () => bound,
      };
      return stmt;
    },
    async batch<T>(statements: Parameters<D1DatabaseLike['batch']>[0]) {
      return statements.map(raw => {
        const s = raw as unknown as { _sql: string; _params: () => unknown[] };
        const params = s._params();
        executed.push({ sql: s._sql, params });
        const res = handlers.run ? handlers.run(s._sql, params) : {};
        return { results: [] as T[], success: true, meta: { changes: res.changes ?? 1 } };
      });
    },
  };
  return { db, executed };
}

function makeContext(req: Request, env: CloudEnv) {
  return {
    request: req,
    env,
    params: {},
    waitUntil() {},
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PATCH /api/cloud/settings hardening', () => {
  it('returns 400 on null or array JSON bodies', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({});
    const env: CloudEnv = { CLOUD_DB: db };

    for (const payload of ['null', '[]']) {
      const res = await patchSettings(
        makeContext(
          new Request('https://spacepipe.app/api/cloud/settings', {
            method: 'PATCH',
            body: payload,
            headers: { 'Content-Type': 'application/json' },
          }),
          env
        )
      );
      expect(res.status).toBe(400);
    }
  });

  it('returns 409 instead of 500 when a concurrent request claims the same feed_slug', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({
      first: () => null,
      run: sql => {
        if (sql.includes('UPDATE users')) {
          throw new Error('D1_ERROR: UNIQUE constraint failed: users.feed_slug');
        }
        return { changes: 1 };
      },
    });
    const env: CloudEnv = { CLOUD_DB: db };

    const res = await patchSettings(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/settings', {
          method: 'PATCH',
          body: JSON.stringify({ feedSlug: 'taken-slug' }),
          headers: { 'Content-Type': 'application/json' },
        }),
        env
      )
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/already taken/i);
  });
});

describe('POST /api/cloud/spaces/upload-url hardening', () => {
  const baseEnv = (db: D1DatabaseLike): CloudEnv => ({
    CLOUD_DB: db,
    PUBLIC_R2_ENDPOINT: 'https://r2.example.com',
    PUBLIC_R2_ACCESS_KEY: 'test-key',
    PUBLIC_R2_SECRET_KEY: 'test-secret',
  });

  it('returns 400 for null body and non-string contentType without reserving quota', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db, executed } = makeMockDb({});
    const env = baseEnv(db);

    const nullRes = await createUploadUrl(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/upload-url', {
          method: 'POST',
          body: 'null',
          headers: { 'Content-Type': 'application/json' },
        }),
        env
      )
    );
    expect(nullRes.status).toBe(400);

    const badTypeRes = await createUploadUrl(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/upload-url', {
          method: 'POST',
          body: JSON.stringify({ sizeBytes: 1024, contentType: 123 }),
          headers: { 'Content-Type': 'application/json' },
        }),
        env
      )
    );
    expect(badTypeRes.status).toBe(400);
    expect(executed.some(q => q.sql.includes('storage_bytes_reserved'))).toBe(false);
  });

  it('sanitizes NaN durationSec and non-string metadata fields safely', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db, executed } = makeMockDb({
      first: sql => {
        if (sql.includes('storage_bytes_used') || sql.includes('SUM(')) {
          return {
            total: 0,
            storage_bytes_used: 0,
            storage_bytes_reserved: 0,
            storage_quota_bytes: 1_099_511_627_776,
          };
        }
        return null;
      },
    });
    const env = baseEnv(db);

    const res = await createUploadUrl(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/upload-url', {
          method: 'POST',
          body: JSON.stringify({
            sizeBytes: 2048,
            contentType: 'audio/x-m4a',
            durationSec: 'not-a-number',
            title: 999,
            description: { bad: true },
            recordedAt: 12345,
          }),
          headers: { 'Content-Type': 'application/json' },
        }),
        env
      )
    );

    expect(res.status).toBe(200);
    const insertPending = executed.find(q => q.sql.includes('INSERT INTO pending_uploads'));
    expect(insertPending).toBeDefined();
    expect(insertPending?.params[5]).toBe('Uploaded Audio');
    expect(insertPending?.params[6]).toBe('');
    expect(insertPending?.params[8]).toBe(0);
    expect(typeof insertPending?.params[7]).toBe('string');
  });
});

describe('cloudWatcherCore resilience', () => {
  it('records last_error and keeps scanning remaining watchers when X syndication throws', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('network reset'))
      .mockResolvedValueOnce(
        new Response(
          '<html><script id="__NEXT_DATA__">{"props":{"pageProps":{"timeline":{"entries":[]}}}}</script></html>',
          { status: 200 }
        )
      );

    const { db, executed } = makeMockDb({});
    const env: CloudEnv = {
      CLOUD_DB: db,
      INGEST_WORKER_URL: 'https://modal.example.com/ingest',
      INGEST_WORKER_SECRET: 'secret',
    };
    const watchers: CloudWatcherRow[] = [
      {
        id: 'w-1',
        user_id: 'user-1',
        list_id: '111111111',
        label: 'First',
        filter_handles: '',
        enabled: 1,
        last_checked_at: null,
        last_dispatched_at: null,
        last_error: null,
        spaces_queued_count: 0,
        created_at: '2026-12-30T00:00:00Z',
      },
      {
        id: 'w-2',
        user_id: 'user-1',
        list_id: '222222222',
        label: 'Second',
        filter_handles: '',
        enabled: 1,
        last_checked_at: null,
        last_dispatched_at: null,
        last_error: null,
        spaces_queued_count: 0,
        created_at: '2026-12-30T00:00:00Z',
      },
    ];

    const summary = await scanWatchersBatch(env, watchers, 'https://spacepipe.app');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(summary.watchersChecked).toBe(2);
    const errUpdate = executed.find(
      q => q.sql.includes('UPDATE cloud_watchers SET last_checked_at') && q.params[2] === 'w-1'
    );
    expect(errUpdate?.params[1]).toMatch(/Could not reach X right now/i);
    const okUpdate = executed.find(
      q => q.sql.includes('last_error = NULL') && q.params[4] === 'w-2'
    );
    expect(okUpdate).toBeDefined();
  });

  it('guards watcher dispatch-failure retry update so finished jobs cannot regress to queued', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('response dropped'));
    const { db, executed } = makeMockDb({
      first: sql => {
        if (sql.includes('SELECT id FROM spaces')) return null;
        return {
          total: 0,
          storage_bytes_used: 0,
          storage_bytes_reserved: 0,
          storage_quota_bytes: 1_099_511_627_776,
        };
      },
    });

    const result = await queueDiscoveredSpaceForUser({
      db,
      workerUrl: 'https://modal.example.com/ingest',
      workerSecret: 'secret',
      callbackOrigin: 'https://spacepipe.app',
      userId: 'user-1',
      space: {
        spaceId: '1abcdeFGHIJKl',
        url: 'https://x.com/i/spaces/1abcdeFGHIJKl',
        tweetText: 'Test Space',
        foundVia: 'host',
      },
      probe: {
        ok: true,
        liveStatus: 'was_live',
        isReplayAvailable: true,
        title: 'Test Space',
        uploaderId: 'host',
      },
    });

    expect(result).toEqual({ queued: true, reason: 'retry_scheduled' });
    const retryUpdate = executed.find(q => q.sql.includes("failure_category = 'transient'"));
    expect(retryUpdate?.sql).toContain("status NOT IN ('ready', 'failed')");
  });
});
