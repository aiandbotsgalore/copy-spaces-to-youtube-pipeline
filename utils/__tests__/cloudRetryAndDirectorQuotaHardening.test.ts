import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthenticatedUser, SESSION_COOKIE_NAME } from '../../functions/_shared/cloudAuth';
import { dispatchAutoHealWorkflow, processSelfHealingRetries } from '../../functions/_shared/cloudRetry';
import { parsePositiveInt, reserveDirectorQuotaAtomic } from '../../functions/_shared/directorQuota';
import * as watcherCore from '../../functions/_shared/cloudWatcherCore';
import { onRequest as onMontageAudio } from '../../functions/api/montage/audio';

describe('cloudRetry, directorQuota, cloudAuth, and montage audio hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('does not double-release quota or overwrite spaces when an expired live_wait job was already claimed', async () => {
    const executedSql: string[] = [];
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          sql,
          bind() {
            return stmt;
          },
          async all() {
            if (sql.includes("failure_category = 'live_wait'")) {
              return {
                results: [
                  {
                    id: 'job_exp_1',
                    user_id: 'u1',
                    space_id: 'sp_exp_1',
                    job_type: 'url_ingest',
                    status: 'queued',
                    reserved_bytes: 50_000_000,
                    attempts: 1,
                    source_url: 'https://x.com/i/spaces/1abcDEFghiJK',
                    source_id: 'xspace:1abcDEFghiJK',
                    live_wait_until: '2026-12-01T00:00:00.000Z',
                  },
                ],
                success: true,
              };
            }
            return { results: [], success: true };
          },
          async first() {
            return null;
          },
          async run() {
            executedSql.push(sql);
            if (sql.includes("SET status = 'failed'")) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            return { results: [], success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch() {
        executedSql.push('BATCH');
        return [];
      },
    };

    const summary = await processSelfHealingRetries(
      {
        CLOUD_DB: fakeDb,
        INGEST_WORKER_URL: 'https://example.modal.run',
        INGEST_WORKER_SECRET: 'sec',
      },
      'https://spacepipe.app'
    );

    expect(summary.liveSpacesClosed).toBe(0);
    expect(executedSql.some(s => s.includes('storage_bytes_reserved'))).toBe(false);
    expect(executedSql.some(s => s.includes('UPDATE spaces'))).toBe(false);
    expect(executedSql[0]).toContain("WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'");
  });

  it('guards live_wait ready dispatch and cancels unread response bodies so fast callbacks cannot regress spaces', async () => {
    vi.spyOn(watcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'was_live',
      isReplayAvailable: true,
      title: 'Fast Space',
    });

    const cancelSpy = vi.fn(async () => {});
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return {
        ok: true,
        status: 202,
        body: { cancel: cancelSpy },
      } as unknown as Response;
    });

    const batchedSql: string[] = [];
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          sql,
          bind() {
            return stmt;
          },
          async all() {
            if (sql.includes("failure_category = 'live_wait'")) {
              return {
                results: [
                  {
                    id: 'job_lw_fast',
                    user_id: 'u1',
                    space_id: 'sp_lw_fast',
                    job_type: 'url_ingest',
                    status: 'queued',
                    reserved_bytes: 1000,
                    attempts: 1,
                    source_url: 'https://x.com/i/spaces/1abcDEFghiJK',
                    source_id: 'xspace:1abcDEFghiJK',
                    live_wait_until: new Date(Date.now() + 86_400_000).toISOString(),
                    storage_bytes_used: 0,
                    storage_bytes_reserved: 1000,
                    storage_quota_bytes: 1_000_000_000,
                  },
                ],
                success: true,
              };
            }
            return { results: [], success: true };
          },
          async first() {
            return null;
          },
          async run() {
            return { results: [], success: true, meta: { changes: 0 } };
          },
        };
        return stmt;
      },
      async batch(stmts: any[]) {
        for (const s of stmts) batchedSql.push(s.sql);
        return stmts.map(() => ({ results: [], success: true, meta: { changes: 0 } }));
      },
    };

    const summary = await processSelfHealingRetries(
      {
        CLOUD_DB: fakeDb,
        INGEST_WORKER_URL: 'https://example.modal.run',
        INGEST_WORKER_SECRET: 'sec',
      },
      'https://spacepipe.app'
    );

    expect(summary.liveSpacesReady).toBe(0);
    expect(capturedSignal).toBeDefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(batchedSql[0]).toContain("WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'");
    expect(batchedSql[1]).toContain("AND status NOT IN ('ready', 'deleting')");
    expect(batchedSql[1]).toContain('AND EXISTS (');
  });

  it('skips quota release and alerts when an exhausted transient retry or stuck job lost the atomic claim', async () => {
    const fetchSpy = vi.fn(async () => new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchSpy);

    const executedSql: string[] = [];
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          sql,
          bind() {
            return stmt;
          },
          async all() {
            if (sql.includes("failure_category = 'transient'")) {
              return {
                results: [
                  {
                    id: 'job_exhaust_1',
                    user_id: 'u1',
                    space_id: 'sp_exhaust_1',
                    job_type: 'url_ingest',
                    status: 'queued',
                    attempts: 2,
                    max_attempts: 3,
                    reserved_bytes: 50_000_000,
                    source_url: 'https://x.com/i/spaces/1abcDEFghiJK',
                  },
                ],
                success: true,
              };
            }
            if (sql.includes("j.status IN ('downloading', 'splitting')")) {
              return {
                results: [
                  {
                    id: 'job_stuck_1',
                    user_id: 'u1',
                    space_id: 'sp_stuck_1',
                    job_type: 'url_ingest',
                    status: 'downloading',
                    attempts: 3,
                    max_attempts: 3,
                    reserved_bytes: 50_000_000,
                    started_at: '2026-01-01T00:00:00.000Z',
                    created_at: '2026-01-01T00:00:00.000Z',
                  },
                ],
                success: true,
              };
            }
            return { results: [], success: true };
          },
          async first() {
            return null;
          },
          async run() {
            executedSql.push(sql);
            if (sql.includes("SET status = 'failed'")) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            return { results: [], success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch() {
        executedSql.push('BATCH');
        return [];
      },
    };

    const summary = await processSelfHealingRetries(
      {
        CLOUD_DB: fakeDb,
        INGEST_WORKER_URL: 'https://example.modal.run',
        INGEST_WORKER_SECRET: 'sec',
        ALERT_DISCORD_WEBHOOK_URL: 'https://discord.example/hook',
      },
      'https://spacepipe.app'
    );

    expect(summary.stuckJobsRecovered).toBeUndefined();
    expect(executedSql.some(s => s.includes('storage_bytes_reserved'))).toBe(false);
    expect(executedSql.some(s => s.includes('UPDATE spaces'))).toBe(false);
    // Only the initial retry POST was sent — no Discord alert webhook calls
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('passes an abort signal and cancels unread body in dispatchAutoHealWorkflow', async () => {
    const cancelSpy = vi.fn(async () => {});
    let capturedSignal: AbortSignal | undefined;
    const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return {
        ok: true,
        status: 204,
        body: { cancel: cancelSpy },
      } as unknown as Response;
    }) as typeof fetch;

    const ok = await dispatchAutoHealWorkflow(
      {
        GITHUB_AUTO_HEAL_TOKEN: 'gh_tok',
        GITHUB_AUTO_HEAL_REPO: 'owner/repo',
      },
      { jobId: 'j1', spaceId: 's1', jobType: 'url_ingest', errorMessage: 'boom' },
      fakeFetch
    );

    expect(ok).toBe(true);
    expect(capturedSignal).toBeDefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('guards parsePositiveInt against blanks when min is 0 and sanitizes NaN units in reserveDirectorQuotaAtomic', async () => {
    expect(parsePositiveInt('', 7, 0)).toBe(7);
    expect(parsePositiveInt('   ', 7, 0)).toBe(7);
    expect(parsePositiveInt('0', 7, 0)).toBe(0);

    const boundArgs: Array<{ sql: string; args: unknown[] }> = [];
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          sql,
          args: [] as unknown[],
          bind(...args: unknown[]) {
            stmt.args = args;
            boundArgs.push({ sql, args });
            return stmt;
          },
          async first() {
            return null;
          },
          async run() {
            return { results: [], success: true };
          },
        };
        return stmt;
      },
      async batch() {
        return [];
      },
    };

    const res = await reserveDirectorQuotaAtomic(fakeDb, {
      userId: 'u1',
      requestKey: 'rk_nan',
      units: Number.NaN,
      limits: { userDailyLimit: 30, globalDailyLimit: 100, minIntervalMs: 0 },
      nowMs: 1_700_000_000_000,
    });

    expect(res.ok).toBe(true);
    const usageUpdate = boundArgs.find(b => b.sql.includes('UPDATE director_usage_daily'));
    expect(usageUpdate?.args[1]).toBe(1);
    const idemInsert = boundArgs.find(b => b.sql.includes('INSERT INTO director_idempotency'));
    expect(idemInsert?.args[2]).toBe(1);
  });

  it('returns duplicate_completed when a concurrent UNIQUE error matches an already-completed director_idempotency row', async () => {
    let firstCheck = true;
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            if (sql.includes('FROM director_idempotency')) {
              if (firstCheck) {
                firstCheck = false;
                return null;
              }
              return { status: 'completed' };
            }
            return null;
          },
          async run() {
            return { results: [], success: true };
          },
        };
        return stmt;
      },
      async batch() {
        throw new Error('UNIQUE constraint failed: director_idempotency.request_key');
      },
    };

    const res = await reserveDirectorQuotaAtomic(fakeDb, {
      userId: 'u1',
      requestKey: 'rk_dup',
      units: 1,
      limits: { userDailyLimit: 30, globalDailyLimit: 100, minIntervalMs: 0 },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('duplicate_completed');
    }
  });

  it('rejects oversized session cookies without querying D1 and guards last_login_at refresh to active users', async () => {
    let queried = false;
    const fakeDb: any = {
      prepare(sql: string) {
        queried = true;
        return {
          bind() {
            return this;
          },
          async first() {
            return { id: 'u1', last_login_at: '2020-01-01T00:00:00.000Z' };
          },
          async run() {
            expect(sql).toContain("AND status = 'active'");
            return { results: [], success: true };
          },
        };
      },
    };

    const hugeCookie = `${SESSION_COOKIE_NAME}=${'a'.repeat(300)}`;
    const rejected = await getAuthenticatedUser(
      new Request('https://spacepipe.app/api/auth/session', { headers: { Cookie: hugeCookie } }),
      { CLOUD_DB: fakeDb }
    );
    expect(rejected).toBeNull();
    expect(queried).toBe(false);

    const pending: Promise<unknown>[] = [];
    const validCookie = `${SESSION_COOKIE_NAME}=${'b'.repeat(40)}`;
    const user = await getAuthenticatedUser(
      new Request('https://spacepipe.app/api/auth/session', { headers: { Cookie: validCookie } }),
      { CLOUD_DB: fakeDb },
      p => pending.push(p)
    );
    expect(user?.id).toBe('u1');
    await Promise.all(pending);
    expect(pending).toHaveLength(1);
  });

  it('passes an abort signal and cancels unread redirect bodies in montage audio probeContentLength', async () => {
    const cancelSpy = vi.fn(async () => {});
    let headCalls = 0;
    const seenSignals: Array<AbortSignal | undefined> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      seenSignals.push(init?.signal as AbortSignal | undefined);
      if (init?.method === 'HEAD') {
        headCalls++;
        if (headCalls === 1) {
          return {
            status: 302,
            headers: new Headers({ Location: 'https://objects.githubusercontent.com/test/audio.mp3' }),
            body: { cancel: cancelSpy },
          } as unknown as Response;
        }
        return {
          status: 200,
          headers: new Headers({ 'Content-Length': '200000' }),
          body: { cancel: cancelSpy },
        } as unknown as Response;
      }
      return new Response('ok', {
        status: 206,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Content-Range': 'bytes 0-100/200000',
        },
      });
    });

    const target = 'https://github.com/owner/repo/releases/download/v1/audio.mp3';
    const res = await onMontageAudio({
      request: new Request(
        `https://spacepipe.app/api/montage/audio?url=${encodeURIComponent(target)}&start=1&end=5&dur=60`
      ),
      env: {},
      params: {},
      waitUntil: () => {},
    });

    expect(res.status).toBe(206);
    expect(headCalls).toBe(2);
    expect(seenSignals[0]).toBeDefined();
    expect(seenSignals[1]).toBeDefined();
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });
});
