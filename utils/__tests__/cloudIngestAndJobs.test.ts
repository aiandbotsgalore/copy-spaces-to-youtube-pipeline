import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import * as cloudWatcherCore from '../../functions/_shared/cloudWatcherCore';
import { enqueueCloudTranscription } from '../../functions/_shared/cloudTranscribe';
import { onRequestDelete as deleteAccount } from '../../functions/api/cloud/account';
import { onRequestGet as getJobs } from '../../functions/api/cloud/jobs';
import { onRequestPost as postIngest } from '../../functions/api/cloud/spaces/ingest';
import { onRequestPost as postTranscribe } from '../../functions/api/cloud/spaces/[id]/transcribe';
import type { CloudEnv, D1DatabaseLike, R2BucketLike } from '../../functions/_shared/cloudTypes';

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

function makeMockDb(handlers: {
  all?: (sql: string, params: unknown[]) => unknown[];
  first?: (sql: string, params: unknown[]) => unknown;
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
          return { results: [], success: true, meta: { changes: 1 } };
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

function makeContext(req: Request, env: CloudEnv) {
  const background: Promise<unknown>[] = [];
  return {
    request: req,
    env,
    params: {},
    waitUntil(p: Promise<unknown>) {
      background.push(p);
    },
    background,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cloud ingest, transcribe, jobs, and account cleanup hardening', () => {
  it('rejects canceled X Spaces cleanly before reserving quota or calling Modal', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    vi.spyOn(cloudWatcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'canceled',
      isReplayAvailable: false,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { db, executed } = makeMockDb({ first: () => null });

    const req = new Request('https://spacepipe.app/api/cloud/spaces/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://x.com/i/spaces/1MELZdQvPOEOlk' }),
    });
    const res = await postIngest(
      makeContext(req, {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example/ingest',
        INGEST_WORKER_SECRET: 'secret',
      })
    );
    const body = (await res.json()) as { ok: boolean; error: string };

    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toBe('This Space was canceled by the host.');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(executed.some(e => e.sql.includes('storage_bytes_reserved = storage_bytes_reserved +'))).toBe(false);
  });

  it('guards ingest dispatch-failure update so terminal callbacks are never reset to queued', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    vi.spyOn(cloudWatcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'was_live',
      isReplayAvailable: true,
      title: 'Recovered Space',
      uploaderId: 'host',
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network blip'));

    const { db, executed } = makeMockDb({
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

    const req = new Request('https://spacepipe.app/api/cloud/spaces/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://x.com/i/spaces/1MELZdQvPOEOlk' }),
    });
    const ctx = makeContext(req, {
      CLOUD_DB: db,
      INGEST_WORKER_URL: 'https://modal.example/ingest',
      INGEST_WORKER_SECRET: 'secret',
    });
    const res = await postIngest(ctx);
    await Promise.allSettled(ctx.background);

    expect(res.status).toBe(202);
    const retryUpdate = executed.find(
      e => e.sql.includes('UPDATE ingest_jobs') && e.sql.includes("failure_category = 'transient'")
    );
    expect(retryUpdate?.sql).toContain("AND status NOT IN ('ready', 'failed')");
  });

  it('guards transcribe dispatch-failure update and does not mutate caller parts array', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timeout'));
    const { db, executed } = makeMockDb({ first: () => null });
    const parts = [
      { part_number: 2, r2_key: 'u/user-1/spaces/sp-1/part-2.m4a', start_sec: 100, duration_sec: 100 },
      { part_number: 1, r2_key: 'u/user-1/spaces/sp-1/part-1.m4a', start_sec: 0, duration_sec: 100 },
    ];

    const res = await enqueueCloudTranscription({
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example',
        INGEST_WORKER_SECRET: 'secret',
      },
      origin: 'https://spacepipe.app',
      userId: 'user-1',
      space: { id: 'sp-1', duration_sec: 200, status: 'ready', audio_cleared_at: null },
      parts,
    });

    expect(res.ok).toBe(true);
    expect(parts[0].part_number).toBe(2);
    const retryUpdate = executed.find(
      e => e.sql.includes('UPDATE ingest_jobs') && e.sql.includes("failure_category = 'transient'")
    );
    expect(retryUpdate?.sql).toContain("AND status NOT IN ('ready', 'failed')");
  });

  it('attaches an abort signal, cancels unread response bodies, and sanitizes non-finite durations on transcribe dispatch', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const captured: {
      signal?: AbortSignal;
      body?: { parts: Array<{ start_sec: number; duration_sec: number }> };
    } = {};
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      captured.signal = init?.signal ?? undefined;
      captured.body = JSON.parse(String(init?.body || '{}')) as {
        parts: Array<{ start_sec: number; duration_sec: number }>;
      };
      return {
        ok: true,
        status: 202,
        body: { cancel: cancelSpy },
      } as unknown as Response;
    });
    const { db, executed } = makeMockDb({ first: () => null });

    const res = await enqueueCloudTranscription({
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example',
        INGEST_WORKER_SECRET: 'secret',
      },
      origin: 'https://spacepipe.app',
      userId: 'user-1',
      space: { id: 'sp-1', duration_sec: Number.NaN, status: 'ready', audio_cleared_at: null },
      parts: [
        { part_number: 1, r2_key: 'u/user-1/spaces/sp-1/part-1.m4a', start_sec: Number.NaN, duration_sec: 120 },
        { part_number: 2, r2_key: 'u/user-1/spaces/sp-1/part-2.m4a', start_sec: 120, duration_sec: Number.POSITIVE_INFINITY },
      ],
    });

    expect(res.ok).toBe(true);
    expect(captured.signal).toBeDefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(captured.body?.parts).toEqual([
      { part_number: 1, r2_key: 'u/user-1/spaces/sp-1/part-1.m4a', start_sec: 0, duration_sec: 120 },
      { part_number: 2, r2_key: 'u/user-1/spaces/sp-1/part-2.m4a', start_sec: 120, duration_sec: 0 },
    ]);
    const insertJob = executed.find(e => e.sql.includes('INSERT INTO ingest_jobs'));
    expect(insertJob?.params[3]).toBe(120);
  });

  it('records a plain-English timeout message when transcribe dispatch aborts', async () => {
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(abortErr);
    const { db, executed } = makeMockDb({ first: () => null });

    const res = await enqueueCloudTranscription({
      env: {
        CLOUD_DB: db,
        INGEST_WORKER_URL: 'https://modal.example',
        INGEST_WORKER_SECRET: 'secret',
      },
      origin: 'https://spacepipe.app',
      userId: 'user-1',
      space: { id: 'sp-1', duration_sec: 180, status: 'ready', audio_cleared_at: null },
      parts: [{ part_number: 1, r2_key: 'u/user-1/spaces/sp-1/part-1.m4a', start_sec: 0, duration_sec: 180 }],
    });

    expect(res.ok).toBe(true);
    const retryUpdate = executed.find(
      e => e.sql.includes('UPDATE ingest_jobs') && e.sql.includes("failure_category = 'transient'")
    );
    expect(String(retryUpdate?.params[1])).toContain('timed out after 15s');
  });

  it('rejects blank spaceId in POST /api/cloud/spaces/:id/transcribe before querying D1', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db, executed } = makeMockDb({ first: () => null });

    const res = await postTranscribe({
      request: new Request('https://spacepipe.app/api/cloud/spaces/%20/transcribe', { method: 'POST' }),
      env: { CLOUD_DB: db },
      params: { id: '   ' },
      waitUntil: () => {},
    });
    const body = (await res.json()) as { ok: boolean; error: string };

    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toBe('Missing Space ID.');
    expect(executed).toHaveLength(0);
  });

  it('passes failure_category to sanitizeUserFacingError in GET /api/cloud/jobs', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({
      all: () => [
        {
          id: 'job-1',
          space_id: 'sp-1',
          space_title: 'Live Show',
          job_type: 'url_ingest',
          status: 'queued',
          stage_label: 'Waiting…',
          progress_pct: 5,
          failure_category: 'live_wait',
          error_message: 'raw worker note',
          started_at: null,
          finished_at: null,
          created_at: '2026-12-31T10:00:00Z',
        },
        {
          id: 'job-2',
          space_id: 'sp-2',
          space_title: 'Full Quota Show',
          job_type: 'url_ingest',
          status: 'failed',
          stage_label: 'Failed',
          progress_pct: 0,
          failure_category: 'quota',
          error_message: 'raw check constraint error',
          started_at: null,
          finished_at: '2026-12-31T10:05:00Z',
          created_at: '2026-12-31T10:00:00Z',
        },
      ],
    });

    const res = await getJobs(makeContext(new Request('https://spacepipe.app/api/cloud/jobs'), { CLOUD_DB: db }));
    const body = (await res.json()) as { ok: boolean; jobs: Array<{ id: string; errorMessage: string | null }> };

    expect(res.status).toBe(200);
    expect(body.jobs[0].errorMessage).toContain('Space is live right now');
    expect(body.jobs[1].errorMessage).toContain('Storage limit reached');
  });

  it('flags stalled active jobs and overdue retries, keeps live_wait scoped to url_ingest, and suppresses stale transcribe retry buttons', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const now = Date.now();
    const minAgo = (m: number) => new Date(now - m * 60_000).toISOString();
    const { db } = makeMockDb({
      all: () => [
        {
          id: 'job-tr-stale-fail',
          space_id: 'sp-tr',
          space_title: 'Retrying Transcript',
          space_status: 'ready',
          source_url: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
          live_wait_until: '2027-01-02T00:00:00.000Z',
          transcript_r2_key: null,
          audio_cleared_at: null,
          job_type: 'transcribe',
          status: 'failed',
          stage_label: 'Transcription Failed',
          progress_pct: 0,
          failure_category: 'transient',
          next_retry_at: null,
          attempts: 3,
          max_attempts: 3,
          error_message: 'timeout',
          started_at: minAgo(50),
          finished_at: minAgo(40),
          created_at: minAgo(50),
        },
        {
          id: 'job-tr-active',
          space_id: 'sp-tr',
          space_title: 'Retrying Transcript',
          space_status: 'ready',
          source_url: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
          live_wait_until: '2027-01-02T00:00:00.000Z',
          transcript_r2_key: null,
          audio_cleared_at: null,
          job_type: 'transcribe',
          status: 'queued',
          stage_label: 'Queued',
          progress_pct: Number.NaN,
          failure_category: null,
          next_retry_at: null,
          attempts: 0,
          max_attempts: 0,
          error_message: null,
          started_at: minAgo(20),
          finished_at: null,
          created_at: minAgo(20),
        },
        {
          id: 'job-overdue-retry',
          space_id: 'sp-ov',
          space_title: 'Delayed Retry',
          space_status: 'queued',
          source_url: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
          live_wait_until: null,
          transcript_r2_key: null,
          audio_cleared_at: null,
          job_type: 'url_ingest',
          status: 'queued',
          stage_label: 'Retrying…',
          progress_pct: 8,
          failure_category: 'transient',
          next_retry_at: minAgo(20),
          attempts: 1,
          max_attempts: 3,
          error_message: null,
          started_at: minAgo(30),
          finished_at: null,
          created_at: minAgo(30),
        },
      ],
    });

    const res = await getJobs(makeContext(new Request('https://spacepipe.app/api/cloud/jobs'), { CLOUD_DB: db }));
    const body = (await res.json()) as {
      ok: boolean;
      jobs: Array<{
        id: string;
        stageLabel: string;
        progressPct: number;
        attempts: number;
        maxAttempts: number;
        failureCategory: string | null;
        liveWaitUntil: string | null;
        isStalled: boolean;
        canRetry: boolean;
      }>;
    };

    expect(res.status).toBe(200);
    const staleFail = body.jobs.find(j => j.id === 'job-tr-stale-fail')!;
    const activeTr = body.jobs.find(j => j.id === 'job-tr-active')!;
    const overdue = body.jobs.find(j => j.id === 'job-overdue-retry')!;

    expect(staleFail.canRetry).toBe(false);
    expect(activeTr.failureCategory).toBeNull();
    expect(activeTr.liveWaitUntil).toBeNull();
    expect(activeTr.progressPct).toBe(0);
    expect(activeTr.attempts).toBe(1);
    expect(activeTr.maxAttempts).toBe(3);
    expect(activeTr.isStalled).toBe(true);
    expect(activeTr.stageLabel).toContain('Taking longer than usual');

    expect(overdue.isStalled).toBe(true);
    expect(overdue.stageLabel).toContain('Auto-retry is delayed');
  });

  it('returns clean JSON 503 when D1 throws in GET /api/cloud/jobs', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const db: D1DatabaseLike = {
      prepare() {
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            throw new Error('D1 temporarily unavailable');
          },
          async run() {
            return { results: [], success: true, meta: { changes: 0 } };
          },
        };
        return stmt;
      },
      async batch() {
        return [];
      },
    };

    const res = await getJobs(makeContext(new Request('https://spacepipe.app/api/cloud/jobs'), { CLOUD_DB: db }));
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.error).toContain('Could not load recent jobs');
  });

  it('sweeps both canonical u/{id}/ and legacy users/{id}/ R2 prefixes on account deletion', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const store = new Set([
      'u/user-1/spaces/sp-1/part-1.m4a',
      'users/user-1/spaces/sp-legacy/part_1.m4a',
      'users/user-1/spaces/sp-legacy/transcript.json',
      'u/user-2/spaces/other/part-1.m4a',
    ]);
    const deleted: string[] = [];
    const r2: R2BucketLike = {
      head: async () => null,
      get: async () => null,
      put: async () => null,
      async delete(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          deleted.push(k);
          store.delete(k);
        }
      },
      async list(opts) {
        const prefix = opts?.prefix || '';
        const objects = [...store].filter(k => k.startsWith(prefix)).map(key => ({ key, size: 10 }));
        return { objects, truncated: false };
      },
    };
    const { db } = makeMockDb({ first: () => null });

    const res = await deleteAccount(
      makeContext(new Request('https://spacepipe.app/api/cloud/account', { method: 'DELETE' }), {
        CLOUD_DB: db,
        CLOUD_R2: r2,
      })
    );

    expect(res.status).toBe(200);
    expect(deleted).toContain('u/user-1/spaces/sp-1/part-1.m4a');
    expect(deleted).toContain('users/user-1/spaces/sp-legacy/part_1.m4a');
    expect(deleted).toContain('users/user-1/spaces/sp-legacy/transcript.json');
    expect(store.has('u/user-2/spaces/other/part-1.m4a')).toBe(true);
    expect(store.size).toBe(1);
  });
});
