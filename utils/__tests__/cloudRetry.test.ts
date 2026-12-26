import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  computeNextRetryIso,
  processSelfHealingRetries,
  sanitizeUserFacingError,
} from '../../functions/_shared/cloudRetry';
import { rollbackPagesToPreviousHealthy } from '../../functions/_shared/cloudRollback';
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
                    live_wait_until: '2026-12-27T00:00:00.000Z',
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
});
