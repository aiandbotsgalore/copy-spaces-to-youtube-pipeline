import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import * as cloudWatcherCore from '../../functions/_shared/cloudWatcherCore';
import { onRequestGet as getJobs } from '../../functions/api/cloud/jobs';
import { onRequestGet as getSpaces } from '../../functions/api/cloud/spaces/index';
import { onRequestPost as postIngest } from '../../functions/api/cloud/spaces/ingest';
import { onRequestPost as postRetry } from '../../functions/api/cloud/spaces/[id]/retry';
import { onRequestPost as postWatchers } from '../../functions/api/cloud/watchers/index';
import type { CloudEnv, CloudSpaceRow, D1DatabaseLike } from '../../functions/_shared/cloudTypes';

function makeUser() {
  return {
    id: 'user-1',
    email: 'test@example.com',
    email_verified: 1,
    display_name: 'Test User',
    avatar_url: '',
    feed_slug: 'test-user',
    podcast_title: 'Test Show',
    podcast_description: '',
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

function makeSpace(overrides: Partial<CloudSpaceRow> = {}): CloudSpaceRow {
  return {
    id: 'sp-1',
    user_id: 'user-1',
    source_url: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
    source_id: 'xspace:1MELZdQvPOEOlk',
    title: 'Failed Space',
    host_handle: 'host',
    description: '',
    recorded_at: '2026-12-30T00:00:00Z',
    duration_sec: 0,
    status: 'failed',
    error_message: 'Temporary error',
    youtube_status: 'approved',
    transcript_r2_key: null,
    audio_cleared_at: null,
    total_bytes: 0,
    created_at: '2026-12-30T00:00:00Z',
    updated_at: '2026-12-30T00:00:00Z',
    ...overrides,
  };
}

function makeMockDb(handlers: {
  first?: (sql: string, params: unknown[]) => unknown;
  all?: (sql: string, params: unknown[]) => unknown[];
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
          return { results: (handlers.all ? handlers.all(sql, bound) : []) as T[], success: true };
        },
        async run() {
          executed.push({ sql, params: bound });
          const res = handlers.run ? handlers.run(sql, bound) : { changes: 1 };
          return { results: [], success: true, meta: { changes: res.changes ?? 1 } };
        },
        _sql: sql,
        _params: () => bound,
      };
      return stmt;
    },
    async batch<T>(statements: Parameters<D1DatabaseLike['batch']>[0]) {
      for (const raw of statements) {
        const s = raw as unknown as { _sql: string; _params: () => unknown[] };
        executed.push({ sql: s._sql, params: s._params() });
      }
      return statements.map(() => ({ results: [] as T[], success: true, meta: { changes: 1 } }));
    },
  };
  return { db, executed };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 1: ingest, retry, jobs, spaces, and watcher rate-limit resilience', () => {
  it('rejects null, array, and non-string url bodies cleanly on POST /api/cloud/spaces/ingest', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({});
    const env: CloudEnv = {
      CLOUD_DB: db,
      INGEST_WORKER_URL: 'https://modal.example/ingest',
      INGEST_WORKER_SECRET: 'secret',
    };

    for (const badBody of ['null', '[]', '{"url":123}']) {
      const res = await postIngest({
        request: new Request('https://spacepipe.app/api/cloud/spaces/ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: badBody,
        }),
        env,
        params: {},
        waitUntil: () => {},
      });
      expect(res.status).toBe(400);
    }
  });

  it('attaches an abort signal and cancels unread response bodies on ingest dispatch', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    vi.spyOn(cloudWatcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'was_live',
      isReplayAvailable: true,
      title: 'Replay Space',
      uploaderId: 'host',
    });
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return { ok: true, status: 202, body: { cancel: cancelSpy } } as unknown as Response;
    });
    const { db } = makeMockDb({
      first: sql => {
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 0, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 0, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
    });

    const res = await postIngest({
      request: new Request('https://spacepipe.app/api/cloud/spaces/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://x.com/i/spaces/1MELZdQvPOEOlk' }),
      }),
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example/ingest',
        INGEST_WORKER_SECRET: 'secret',
      },
      params: {},
      waitUntil: () => {},
    });

    expect(res.status).toBe(202);
    expect(capturedSignal).toBeDefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('retries a failed Cloud Space in-place without inserting a duplicate space row', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    vi.spyOn(cloudWatcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'was_live',
      isReplayAvailable: true,
      title: 'Recovered Space',
      uploaderId: 'host',
    });
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return { ok: true, status: 202, body: { cancel: cancelSpy } } as unknown as Response;
    });
    const { db, executed } = makeMockDb({
      first: sql => {
        if (sql.includes('FROM spaces')) return makeSpace();
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 0, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 0, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
    });

    const res = await postRetry({
      request: new Request('https://spacepipe.app/api/cloud/spaces/sp-1/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobType: 'url_ingest' }),
      }),
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example/ingest',
        INGEST_WORKER_SECRET: 'secret',
      },
      params: { id: 'sp-1' },
      waitUntil: () => {},
    });
    const body = (await res.json()) as { ok: boolean; spaceId: string };

    expect(res.status).toBe(202);
    expect(body.ok).toBe(true);
    expect(body.spaceId).toBe('sp-1');
    expect(capturedSignal).toBeDefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(executed.some(e => e.sql.includes('INSERT INTO spaces'))).toBe(false);
    expect(executed.some(e => e.sql.includes("WHERE id = ? AND user_id = ? AND status = 'failed'"))).toBe(true);
  });

  it('releases reserved quota and returns 409 when two retry clicks race on a failed Space', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    vi.spyOn(cloudWatcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'was_live',
      isReplayAvailable: true,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { db, executed } = makeMockDb({
      first: sql => {
        if (sql.includes('FROM spaces')) return makeSpace();
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 0, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 0, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
      run: sql => {
        if (sql.includes('UPDATE spaces') && sql.includes("status = 'failed'")) {
          return { changes: 0 };
        }
        return { changes: 1 };
      },
    });

    const res = await postRetry({
      request: new Request('https://spacepipe.app/api/cloud/spaces/sp-1/retry', { method: 'POST' }),
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example/ingest',
        INGEST_WORKER_SECRET: 'secret',
      },
      params: { id: 'sp-1' },
      waitUntil: () => {},
    });

    expect(res.status).toBe(409);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(executed.some(e => e.sql.includes('MAX(0, storage_bytes_reserved -'))).toBe(true);
  });

  it('moves a still-live failed Space retry directly into live_wait without calling Modal', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    vi.spyOn(cloudWatcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'is_live',
      isReplayAvailable: true,
      title: 'Still Live Show',
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { db, executed } = makeMockDb({
      first: sql => {
        if (sql.includes('FROM spaces')) return makeSpace();
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 0, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 0, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
    });

    const res = await postRetry({
      request: new Request('https://spacepipe.app/api/cloud/spaces/sp-1/retry', { method: 'POST' }),
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example/ingest',
        INGEST_WORKER_SECRET: 'secret',
      },
      params: { id: 'sp-1' },
      waitUntil: () => {},
    });
    const body = (await res.json()) as { ok: boolean; liveWait?: boolean; message?: string };

    expect(res.status).toBe(202);
    expect(body.liveWait).toBe(true);
    expect(body.message).toMatch(/still live/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(executed.some(e => e.sql.includes("'live_wait'"))).toBe(true);
  });

  it('exposes canRetry and liveWaitUntil cleanly in GET /api/cloud/jobs and GET /api/cloud/spaces', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({
      all: sql => {
        if (sql.includes('FROM ingest_jobs j')) {
          return [
            {
              id: 'j-live',
              space_id: 'sp-live',
              space_title: 'Live One',
              space_status: 'queued',
              source_url: 'https://x.com/i/spaces/1abc',
              live_wait_until: '2027-01-02T00:00:00Z',
              transcript_r2_key: null,
              audio_cleared_at: null,
              job_type: 'url_ingest',
              status: 'queued',
              stage_label: 'Waiting…',
              progress_pct: 5,
              failure_category: 'live_wait',
              next_retry_at: '2027-01-01T00:05:00Z',
              attempts: 1,
              max_attempts: 3,
              error_message: null,
              started_at: null,
              finished_at: null,
              created_at: '2026-12-31T18:00:00Z',
            },
            {
              id: 'j-retry',
              space_id: 'sp-fail',
              space_title: 'Retryable One',
              space_status: 'failed',
              source_url: 'https://x.com/i/spaces/2def',
              live_wait_until: null,
              transcript_r2_key: null,
              audio_cleared_at: null,
              job_type: 'url_ingest',
              status: 'failed',
              stage_label: 'Failed',
              progress_pct: 0,
              failure_category: 'transient',
              next_retry_at: null,
              attempts: 3,
              max_attempts: 3,
              error_message: 'Download timed out before finishing.',
              started_at: null,
              finished_at: '2026-12-31T18:00:00Z',
              created_at: '2026-12-31T17:50:00Z',
            },
            {
              id: 'j-perm',
              space_id: 'sp-perm',
              space_title: 'Canceled One',
              space_status: 'failed',
              source_url: 'https://x.com/i/spaces/3ghi',
              live_wait_until: null,
              transcript_r2_key: null,
              audio_cleared_at: null,
              job_type: 'url_ingest',
              status: 'failed',
              stage_label: 'Failed',
              progress_pct: 0,
              failure_category: 'permanent',
              next_retry_at: null,
              attempts: 1,
              max_attempts: 3,
              error_message: 'This Space was canceled by the host.',
              started_at: null,
              finished_at: '2026-12-31T18:00:00Z',
              created_at: '2026-12-31T17:40:00Z',
            },
          ];
        }
        if (sql.includes('FROM spaces')) {
          return [
            makeSpace({
              id: 'sp-live',
              status: 'queued',
              live_wait_until: '2027-01-02T00:00:00Z',
            }),
          ];
        }
        if (sql.includes('FROM ingest_jobs')) {
          return [
            {
              space_id: 'sp-live',
              job_type: 'url_ingest',
              status: 'queued',
              stage_label: 'Waiting…',
              progress_pct: 5,
              error_message: null,
              failure_category: 'live_wait',
              next_retry_at: '2027-01-01T00:05:00Z',
              started_at: null,
              created_at: '2026-12-31T18:00:00Z',
            },
          ];
        }
        return [];
      },
    });

    const jobsRes = await getJobs({
      request: new Request('https://spacepipe.app/api/cloud/jobs'),
      env: { CLOUD_DB: db },
      params: {},
      waitUntil: () => {},
    });
    const jobsBody = (await jobsRes.json()) as {
      jobs: Array<{ id: string; stageLabel: string; canRetry: boolean; liveWaitUntil: string | null }>;
    };
    expect(jobsBody.jobs[0].stageLabel).toBe('Space is still live — auto-retrying when it ends');
    expect(jobsBody.jobs[0].liveWaitUntil).toBe('2027-01-02T00:00:00Z');
    expect(jobsBody.jobs[1].canRetry).toBe(true);
    expect(jobsBody.jobs[2].canRetry).toBe(false);

    const spacesRes = await getSpaces({
      request: new Request('https://spacepipe.app/api/cloud/spaces'),
      env: { CLOUD_DB: db },
      params: {},
      waitUntil: () => {},
    });
    const spacesBody = (await spacesRes.json()) as {
      spaces: Array<{
        id: string;
        liveWaitUntil: string | null;
        ingestFailureCategory: string | null;
        ingestStage: string | null;
      }>;
    };
    expect(spacesBody.spaces[0].liveWaitUntil).toBe('2027-01-02T00:00:00Z');
    expect(spacesBody.spaces[0].ingestFailureCategory).toBe('live_wait');
    expect(spacesBody.spaces[0].ingestStage).toBe('Space is still live — auto-retrying when it ends');
  });

  it('short-circuits uncached X lookups on rate_limited while saving cached handles', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const resolveSpy = vi.spyOn(cloudWatcherCore, 'resolveXUserByScreenName').mockResolvedValue({
      ok: false,
      code: 'rate_limited',
      error: 'X temporarily rate-limited lookups.',
    });
    const { db } = makeMockDb({
      first: (sql, params) => {
        if (sql.includes('FROM managed_list_members') && params[1] === 'cachedhost') {
          return { x_user_id: '999' };
        }
        return null;
      },
    });

    const res = await postWatchers({
      request: new Request('https://spacepipe.app/api/cloud/watchers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handles: '@cachedhost, @secondhost, @thirdhost' }),
      }),
      env: {
        CLOUD_DB: db,
        X_SERVICE_LIST_ID: '2134478133965574304',
        X_SERVICE_AUTH_TOKEN: 'tok',
        X_SERVICE_CT0: 'ct0',
      },
      params: {},
      waitUntil: () => {},
    });
    const body = (await res.json()) as {
      ok: boolean;
      partial: boolean;
      addedHandles: string[];
      failedHandles: Array<{ handle: string; code: string; retryable: boolean }>;
    };

    expect(res.status).toBe(200);
    expect(body.partial).toBe(true);
    expect(body.addedHandles).toEqual(['cachedhost']);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(body.failedHandles).toHaveLength(2);
    expect(body.failedHandles.every(f => f.code === 'rate_limited' && f.retryable)).toBe(true);
  });
});
