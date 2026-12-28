import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  computeAutoHealSignature,
  computeNextRetryIso,
  dispatchAutoHealWorkflow,
  processSelfHealingRetries,
  sanitizeUserFacingError,
} from '../../functions/_shared/cloudRetry';
import { rollbackPagesToPreviousHealthy } from '../../functions/_shared/cloudRollback';
import { signHmacSha256 } from '../../functions/_shared/cloudCrypto';
import { onRequestPost as onJobCallbackPost } from '../../functions/api/cloud/internal/job-callback';
import { onRequestDelete as onSpaceDelete } from '../../functions/api/cloud/spaces/[id]';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import * as watcherCore from '../../functions/_shared/cloudWatcherCore';

describe('cloudRetry', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('sanitizes raw technical errors into calm plain-English customer messages', () => {
    expect(
      sanitizeUserFacingError(
        "Transcription failed: array is too big; `arr.size * arr.dtype.itemsize` is larger than the maximum possible size.",
        'transcribe'
      )
    ).toBe('We hit a temporary transcription issue. Our system has been notified — click Retry to try again.');

    expect(
      sanitizeUserFacingError(
        "Deserialization failed because the 'soundfile' module is not available",
        'transcribe'
      )
    ).toBe('We hit a temporary transcription issue. Our system has been notified — click Retry to try again.');

    expect(
      sanitizeUserFacingError("Command '['yt-dlp', '--no-playlist']' failed", 'url_ingest')
    ).toBe('We hit a temporary download issue. Try again in a moment or upload an .mp3/.m4a file.');

    expect(
      sanitizeUserFacingError('This Space is still live on X.', 'url_ingest', 'live_wait')
    ).toBe('This Space is live right now — SpacePipe will automatically download and transcribe it once it ends.');

    expect(
      sanitizeUserFacingError('This Space replay is disabled on X.', 'url_ingest', 'permanent')
    ).toBe('This Space ended with replays turned off by the host.');

    // Stack traces, Python/JS error classes, paths, SQL errors, and tokens must NEVER leak to users
    expect(
      sanitizeUserFacingError(
        'RuntimeError: Chunk 0 failed (ValueError): FFmpeg decoded 0 bytes at /tmp/sp_chk_0/slice.flac',
        'transcribe'
      )
    ).toBe('We hit a temporary transcription issue. Our system has been notified — click Retry to try again.');

    expect(
      sanitizeUserFacingError(
        'Failed calling https://api.example.com?key=AIzaSySecretKey12345678901234 with github_pat_11ABCDEF123456789',
        'url_ingest'
      )
    ).toBe('We hit a temporary download issue. Try again in a moment or upload an .mp3/.m4a file.');

    // Idempotency: re-sanitizing stored user-facing messages on GET /api/cloud/spaces or GET /api/cloud/jobs
    // must NEVER overwrite specific permanent messages like "did not contain any decodable speech"
    const samples: Array<[string, 'url_ingest' | 'local_upload' | 'transcribe', string | undefined]> = [
      ['Audio contained no decodable speech.', 'transcribe', 'permanent'],
      ['This Space is still live on X.', 'url_ingest', 'live_wait'],
      ['Storage limit reached while finishing download. Delete an older Space to free up room.', 'url_ingest', 'quota'],
      ['This Space was canceled by the host.', 'url_ingest', 'permanent'],
      ['This Space replay is disabled on X.', 'url_ingest', 'permanent'],
      ['Space not found.', 'url_ingest', 'permanent'],
      ['Space stayed live longer than 36 hours.', 'url_ingest', 'permanent'],
      ['Transcription timed out before finishing.', 'transcribe', 'transient'],
      ['Download timed out before finishing.', 'url_ingest', 'transient'],
      ['RuntimeError: internal stack trace', 'transcribe', 'transient'],
    ];
    for (const [raw, jt, cat] of samples) {
      const once = sanitizeUserFacingError(raw, jt, cat);
      const twice = sanitizeUserFacingError(once, jt);
      expect(twice).toBe(once);
    }
    expect(sanitizeUserFacingError('Audio contained no decodable speech.', 'transcribe', 'permanent')).toBe(
      'This audio file did not contain any decodable speech.'
    );
  });

  it('follows the +2m -> +10m -> +30m -> null retry schedule', () => {
    const base = Date.parse('2026-12-25T12:00:00.000Z');
    expect(computeNextRetryIso(1, 3, 'transient', base)).toBe('2026-12-25T12:02:00.000Z');
    expect(computeNextRetryIso(2, 3, 'transient', base)).toBe('2026-12-25T12:10:00.000Z');
    expect(computeNextRetryIso(3, 3, 'transient', base)).toBeNull();
    expect(computeNextRetryIso(1, 3, 'permanent', base)).toBeNull();
    expect(computeNextRetryIso(1, 3, 'quota', base)).toBeNull();
    expect(computeNextRetryIso(1, 3, 'live_wait', base)).toBe('2026-12-25T12:05:00.000Z');
  });

  it('advances ended live-wait Spaces into download and dispatches transient transcription retries', async () => {
    vi.spyOn(watcherCore, 'probeSpaceZeroCookie').mockResolvedValue({
      ok: true,
      liveStatus: 'was_live',
      isReplayAvailable: true,
      title: 'Recovered Live Space',
    });

    const dispatched: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      dispatched.push({ url: String(input), body: JSON.parse(String(init?.body || '{}')) });
      return new Response('{"ok":true}', { status: 202 });
    });

    const executedSql: string[] = [];
    const fakeDb: any = {
      prepare(sql: string) {
        executedSql.push(sql);
        const stmt = {
          sql,
          args: [] as unknown[],
          bind(...args: unknown[]) {
            stmt.args = args;
            return stmt;
          },
          async all() {
            if (sql.includes("failure_category = 'live_wait'")) {
              return {
                results: [
                  {
                    id: 'job_live_1',
                    user_id: 'u1',
                    space_id: 'sp_live_1',
                    job_type: 'url_ingest',
                    status: 'queued',
                    reserved_bytes: 50_000_000,
                    attempts: 1,
                    source_url: 'https://x.com/i/spaces/1abcDEFghiJK',
                    source_id: 'xspace:1abcDEFghiJK',
                    live_wait_until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                    storage_bytes_used: 0,
                    storage_bytes_reserved: 50_000_000,
                    storage_quota_bytes: 1_000_000_000,
                  },
                ],
                success: true,
              };
            }
            if (sql.includes("failure_category = 'transient'")) {
              return {
                results: [
                  {
                    id: 'job_tr_1',
                    user_id: 'u1',
                    space_id: 'sp_tr_1',
                    job_type: 'transcribe',
                    status: 'queued',
                    attempts: 1,
                    max_attempts: 3,
                    reserved_bytes: 0,
                  },
                ],
                success: true,
              };
            }
            if (sql.includes('FROM space_parts')) {
              return {
                results: [
                  { part_number: 1, r2_key: 'u/u1/spaces/sp_tr_1/part-1.m4a', start_sec: 0, duration_sec: 1200 },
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
            return { results: [], success: true };
          },
        };
        return stmt;
      },
      async batch(stmts: any[]) {
        return stmts.map(() => ({ results: [], success: true }));
      },
    };

    const summary = await processSelfHealingRetries(
      {
        CLOUD_DB: fakeDb,
        INGEST_WORKER_URL: 'https://example.modal.run',
        INGEST_WORKER_SECRET: 'test-secret',
      },
      'https://spacepipe.app'
    );

    expect(summary).toEqual({
      retriedDownloads: 0,
      retriedTranscripts: 1,
      liveSpacesReady: 1,
      liveSpacesStillLive: 0,
      liveSpacesClosed: 0,
    });
    expect(dispatched).toHaveLength(2);
    expect(dispatched.some(d => d.url === 'https://example.modal.run')).toBe(true);
    expect(dispatched.some(d => d.url === 'https://example.modal.run/transcribe')).toBe(true);
  });

  it('enforces a 30-minute rollback cooldown so the 2-minute watchdog never flip-flops deployments', async () => {
    let fetchCalled = 0;
    const fakeDb: any = {
      prepare() {
        return {
          bind() { return this; },
          async first() { return { cnt: 1 }; },
        };
      },
    };
    const res = await rollbackPagesToPreviousHealthy(
      {
        CLOUD_DB: fakeDb,
        CF_ROLLBACK_API_TOKEN: 'cf_tok',
        CF_ACCOUNT_ID: 'acc_1',
      },
      'outage',
      (async () => {
        fetchCalled++;
        return new Response('{}', { status: 200 });
      }) as typeof fetch
    );
    expect(res.rolledBack).toBe(false);
    expect(res.message).toMatch(/30 minutes/);
    expect(fetchCalled).toBe(0);
  });

  it('rolls back strictly to a previous non-skipped production deployment (ignoring preview deployments)', async () => {
    const calls: string[] = [];
    const res = await rollbackPagesToPreviousHealthy(
      {
        CF_ROLLBACK_API_TOKEN: 'cf_tok',
        CF_ACCOUNT_ID: 'acc_1',
        CF_PAGES_PROJECT: 'spacepipe-studio',
      },
      'health failed',
      (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('/pages/projects/spacepipe-studio')) {
          return new Response(
            JSON.stringify({ result: { canonical_deployment: { id: 'prod_broken_2' } } }),
            { status: 200 }
          );
        }
        if (url.includes('/deployments?')) {
          return new Response(
            JSON.stringify({
              result: [
                { id: 'preview_999', environment: 'preview', latest_stage: { status: 'success' } },
                { id: 'prod_broken_2', environment: 'production', latest_stage: { status: 'success' } },
                { id: 'prod_skipped', environment: 'production', is_skipped: true, latest_stage: { status: 'success' } },
                { id: 'prod_healthy_1', environment: 'production', latest_stage: { status: 'success' } },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch
    );
    expect(res.rolledBack).toBe(true);
    expect(res.deploymentId).toBe('prod_healthy_1');
    expect(calls.some(u => u.endsWith('/deployments/prod_healthy_1/rollback'))).toBe(true);

    // Must NEVER roll forward back to a newer broken deployment (`prod_broken_2` at index 0)
    // when `canonical_deployment` is already on `prod_healthy_1` (index 1)
    const noForwardFlip = await rollbackPagesToPreviousHealthy(
      {
        CF_ROLLBACK_API_TOKEN: 'cf_tok',
        CF_ACCOUNT_ID: 'acc_1',
        CF_PAGES_PROJECT: 'spacepipe-studio',
      },
      'd1 blip after rollback',
      (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/pages/projects/spacepipe-studio')) {
          return new Response(
            JSON.stringify({ result: { canonical_deployment: { id: 'prod_healthy_1' } } }),
            { status: 200 }
          );
        }
        if (url.includes('/deployments?')) {
          return new Response(
            JSON.stringify({
              result: [
                { id: 'prod_broken_2', environment: 'production', latest_stage: { status: 'success' } },
                { id: 'prod_healthy_1', environment: 'production', latest_stage: { status: 'success' } },
              ],
            }),
            { status: 200 }
          );
        }
        throw new Error('Must not call rollback onto newer broken deployment!');
      }) as typeof fetch
    );
    expect(noForwardFlip.rolledBack).toBe(false);
    expect(noForwardFlip.message).toMatch(/No previous successful production deployment/);
  });

  it('releases pending ingest_jobs.reserved_bytes when a user deletes a queued/live-wait Space', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue({
      id: 'u1',
      email: 'u1@example.com',
    } as any);

    const batchedSql: string[] = [];
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          sql,
          bind() {
            return stmt;
          },
          async first() {
            if (sql.includes('SELECT * FROM spaces')) {
              return { id: 'sp_queued_1', user_id: 'u1', status: 'queued', transcript_r2_key: null };
            }
            if (sql.includes('SUM(reserved_bytes)')) {
              return { total_reserved: 52_428_800 };
            }
            return null;
          },
          async all() {
            return { results: [], success: true };
          },
          async run() {
            return { results: [], success: true };
          },
        };
        return stmt;
      },
      async batch(stmts: any[]) {
        for (const s of stmts) batchedSql.push(s.sql);
        return stmts.map(() => ({ results: [], success: true }));
      },
    };

    const res = await onSpaceDelete({
      request: new Request('https://spacepipe.app/api/cloud/spaces/sp_queued_1', { method: 'DELETE' }),
      env: { CLOUD_DB: fakeDb, CLOUD_R2: { delete: async () => {} } as any },
      params: { id: 'sp_queued_1' },
      waitUntil: () => {},
    });
    expect(res.status).toBe(200);
    expect(batchedSql.some(s => s.includes('storage_bytes_reserved = MAX(0, storage_bytes_reserved - ?)'))).toBe(true);
  });

  it('deduplicates dispatchAutoHealWorkflow in D1 and sends GitHub API version headers with redacted errors', async () => {
    const sig = await computeAutoHealSignature('url_ingest', 'Failed on /tmp/sp_abc_123 for 987654');
    expect(sig).toMatch(/^url-ingest-[0-9a-f]{12}$/);

    // Exact cross-language SHA-256 parity with scripts/ai_auto_healer.py normalize_signature
    const { redactAlertText } = await import('../../functions/_shared/cloudAlerts');
    expect(
      await computeAutoHealSignature(
        'url_ingest',
        redactAlertText('Failed on /tmp/sp_abc_123 for 987654 with key=AIzaSyDummyKey123456789012345', 600)
      )
    ).toBe('url-ingest-f6b364a9179a');
    expect(
      await computeAutoHealSignature(
        'transcribe_long_job_name',
        redactAlertText('RuntimeError: UUID 123e4567-e89b-12d3-a456-426614174000 hf_abcdefghijklmnopqrstuvwxyz1234', 600)
      )
    ).toBe('transcribe-long-91c2e8f1bae1');
    expect(await computeAutoHealSignature('123456789012345_x', 'Simple error 20261226')).toBe(
      '123456789012345-11cc346072d2'
    );

    let recentDispatches = 0;
    const sentRequests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const fakeDb: any = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            return { recent_dispatches: recentDispatches, day_attempts: 0 };
          },
          async run() {
            recentDispatches = 1;
            return { results: [], success: true };
          },
        };
      },
    };
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sentRequests.push({
        url: String(input),
        headers: (init?.headers || {}) as Record<string, string>,
        body: JSON.parse(String(init?.body || '{}')),
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const first = await dispatchAutoHealWorkflow(
      {
        CLOUD_DB: fakeDb,
        GITHUB_AUTO_HEAL_TOKEN: 'gh_tok',
        GITHUB_AUTO_HEAL_REPO: 'owner/repo',
      },
      {
        jobId: 'j1',
        spaceId: 's1',
        jobType: 'url_ingest',
        errorMessage: 'Error with key=AIzaSySecret12345678901234567',
      },
      fakeFetch
    );
    expect(first).toBe(true);
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(sentRequests[0].body.event_type).toBe('spacepipe_auto_heal');
    expect(sentRequests[0].body.client_payload.error_message).not.toContain('AIzaSySecret');

    // Second dispatch within 15m cooldown must be suppressed without hitting GitHub API
    const second = await dispatchAutoHealWorkflow(
      {
        CLOUD_DB: fakeDb,
        GITHUB_AUTO_HEAL_TOKEN: 'gh_tok',
        GITHUB_AUTO_HEAL_REPO: 'owner/repo',
      },
      {
        jobId: 'j2',
        spaceId: 's2',
        jobType: 'url_ingest',
        errorMessage: 'Error with key=AIzaSySecret12345678901234567',
      },
      fakeFetch
    );
    expect(second).toBe(false);
    expect(sentRequests).toHaveLength(1);
  });

  it('recovers frozen stuck jobs in the 2-minute watcher without corrupting ready Spaces on transcribe timeouts', async () => {
    const batchedSql: string[] = [];
    const fakeDb: any = {
      prepare(sql: string) {
        const stmt = {
          sql,
          bind() {
            return stmt;
          },
          async all() {
            if (sql.includes('j.next_retry_at IS NULL') && sql.includes("j.status IN ('downloading', 'splitting')")) {
              return {
                results: [
                  {
                    id: 'stuck_tr_1',
                    user_id: 'u1',
                    space_id: 'sp_ready_1',
                    job_type: 'transcribe',
                    status: 'downloading',
                    attempts: 1,
                    max_attempts: 3,
                    reserved_bytes: 0,
                    started_at: '2026-12-25T00:00:00.000Z',
                    created_at: '2026-12-25T00:00:00.000Z',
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
            return { results: [], success: true };
          },
        };
        return stmt;
      },
      async batch(stmts: any[]) {
        for (const s of stmts) batchedSql.push(s.sql);
        return stmts.map(() => ({ results: [], success: true }));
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
    expect(summary.stuckJobsRecovered).toBe(1);
    expect(batchedSql.some(s => s.includes("SET status = 'queued', failure_category = 'transient'"))).toBe(true);
    expect(batchedSql.some(s => s.includes("UPDATE spaces SET status = 'failed'"))).toBe(false);
  });

  it('ignores stale out-of-order progress callbacks while a job is parked in retry backoff', async () => {
    const secret = 'cb-secret';
    const rawBody = JSON.stringify({
      job_type: 'transcribe',
      job_id: 'j_retry_1',
      space_id: 's_retry_1',
      user_id: 'u1',
      status: 'downloading',
      stage_label: 'Late progress packet',
      progress_pct: 40,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signHmacSha256(secret, ts, rawBody);

    let updateCalled = false;
    const fakeDb: any = {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          async first() {
            if (sql.includes('SELECT * FROM ingest_jobs')) {
              return {
                id: 'j_retry_1',
                space_id: 's_retry_1',
                user_id: 'u1',
                job_type: 'transcribe',
                status: 'queued',
                next_retry_at: '2026-12-26T05:00:00.000Z',
                failure_category: 'transient',
              };
            }
            return null;
          },
          async run() {
            updateCalled = true;
            return { results: [], success: true };
          },
        };
      },
    };

    const res = await onJobCallbackPost({
      request: new Request('https://spacepipe.app/api/cloud/internal/job-callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SpacePipe-Timestamp': ts,
          'X-SpacePipe-Signature': `sha256=${sig}`,
        },
        body: rawBody,
      }),
      env: { CLOUD_DB: fakeDb, CLOUD_R2: {} as any, INGEST_WORKER_SECRET: secret },
      params: {},
      waitUntil: () => {},
    });
    const json = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(json.ignoredStaleProgress).toBe(true);
    expect(updateCalled).toBe(false);
  });
});
