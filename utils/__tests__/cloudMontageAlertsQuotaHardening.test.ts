import { describe, it, expect, vi, afterEach } from 'vitest';
import { onRequest as directorHandler } from '../../functions/api/montage/direct/[[path]]';
import {
  decrementUsedQuotaAtomic,
  incrementUsedQuotaAtomic,
  releaseReservedQuotaAtomic,
  reserveQuotaAtomic,
} from '../../functions/_shared/cloudQuota';
import {
  formatBytesShort,
  redactAlertText,
  sendFailureAlert,
} from '../../functions/_shared/cloudAlerts';
import {
  probePublicSiteHealth,
  rollbackPagesToPreviousHealthy,
} from '../../functions/_shared/cloudRollback';
import type { CloudEnv, D1DatabaseLike, D1PreparedStatement } from '../../functions/_shared/cloudTypes';

function createSessionDb(opts?: { throwOnDirectorSnapshot?: boolean }): D1DatabaseLike {
  const nowIso = new Date().toISOString();
  const makeStmt = (sql: string, args: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T>() {
      if (opts?.throwOnDirectorSnapshot && /FROM director_/i.test(sql)) {
        throw new Error('D1 temporarily unavailable');
      }
      if (/FROM sessions s\s+JOIN users u/i.test(sql)) {
        return {
          id: 'user_a',
          email: 'a@example.com',
          email_verified: 1,
          display_name: 'Alice',
          avatar_url: '',
          feed_slug: 'user_a',
          podcast_title: 'Archive',
          podcast_description: '',
          podcast_author: 'Alice',
          artwork_r2_key: null,
          storage_bytes_used: 0,
          storage_bytes_reserved: 0,
          storage_quota_bytes: 1_000_000_000,
          status: 'active',
          created_at: nowIso,
          last_login_at: nowIso,
        } as T;
      }
      return null;
    },
    async all<T>() {
      return { results: [] as T[], success: true };
    },
    async run<T>() {
      return { results: [] as T[], success: true, meta: { changes: 1 } };
    },
  });
  return {
    prepare: sql => makeStmt(sql),
    async batch() {
      return [];
    },
  };
}

describe('AI Director handler hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const makeEnv = (db: D1DatabaseLike): CloudEnv => ({
    CLOUD_DB: db,
    DIRECTOR_API_KEY: 'sk-test-secret-key',
    DIRECTOR_MODEL: 'mercury-3',
  });

  it('rejects top-level JSON arrays with 400', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;
    const res = await directorHandler({
      request: new Request('https://spacepipe.app/api/montage/direct/generate-all', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'sp_session=valid_session_token_for_testing_123456',
        },
        body: '[]',
      }),
      env: makeEnv(createSessionDb()),
      params: { path: ['generate-all'] },
      waitUntil: () => {},
    });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.message).toContain('JSON object');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects object candidate IDs and non-object refine current entries', async () => {
    const db = createSessionDb();
    const resObjId = await directorHandler({
      request: new Request('https://spacepipe.app/api/montage/direct/generate-all', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'sp_session=valid_session_token_for_testing_123456',
        },
        body: JSON.stringify({
          userPrompt: 'Make a teaser',
          targetWindowSec: 45,
          candidates: [{ id: { nested: true }, durationSec: 12, text: 'hi' }],
        }),
      }),
      env: makeEnv(db),
      params: { path: ['generate-all'] },
      waitUntil: () => {},
    });
    expect(resObjId.status).toBe(400);

    const resBadCurrent = await directorHandler({
      request: new Request('https://spacepipe.app/api/montage/direct', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'sp_session=valid_session_token_for_testing_123456',
        },
        body: JSON.stringify({
          mode: 'refine',
          cutId: 'cut_a',
          userPrompt: 'Tighten intro',
          instruction: 'Drop weak clip',
          targetWindowSec: 45,
          candidates: [{ id: 'c1', durationSec: 12, text: 'hello' }],
          current: [null],
        }),
      }),
      env: makeEnv(db),
      params: { path: [] },
      waitUntil: () => {},
    });
    expect(resBadCurrent.status).toBe(400);
    const json = await resBadCurrent.json();
    expect(json.message).toContain('timeline item');
  });

  it('returns 503 JSON when D1 fails on /api/montage/direct/test', async () => {
    const res = await directorHandler({
      request: new Request('https://spacepipe.app/api/montage/direct/test', {
        method: 'POST',
        headers: { Cookie: 'sp_session=valid_session_token_for_testing_123456' },
      }),
      env: makeEnv(createSessionDb({ throwOnDirectorSnapshot: true })),
      params: { path: ['test'] },
      waitUntil: () => {},
    });
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.code).toBe('SERVER_UNAVAILABLE');
  });
});

describe('cloudQuota hardening', () => {
  it('rejects non-finite byte counts without querying D1', async () => {
    const prepare = vi.fn();
    const batch = vi.fn();
    const db = { prepare, batch } as unknown as D1DatabaseLike;

    const rNan = await reserveQuotaAtomic(db, 'u1', Number.NaN);
    expect(rNan.ok).toBe(false);
    const rInf = await reserveQuotaAtomic(db, 'u1', Number.POSITIVE_INFINITY);
    expect(rInf.ok).toBe(false);
    await releaseReservedQuotaAtomic(db, 'u1', Number.NaN);
    await decrementUsedQuotaAtomic(db, 'u1', Number.POSITIVE_INFINITY);
    await incrementUsedQuotaAtomic(db, 'u1', Number.NaN);

    expect(prepare).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it('releases only global_stats reserved bytes when a deleting account updates 0 rows', async () => {
    const executedSql: string[] = [];
    const makeStmt = (sql: string): D1PreparedStatement => ({
      bind() {
        return makeStmt(sql);
      },
      async first<T>() {
        return null as T;
      },
      async all<T>() {
        return { results: [] as T[], success: true };
      },
      async run<T>() {
        executedSql.push(sql.replace(/\s+/g, ' ').trim());
        return { results: [] as T[], success: true, meta: { changes: 1 } };
      },
    });
    const db: D1DatabaseLike = {
      prepare: sql => makeStmt(sql),
      async batch() {
        return [
          { results: [], success: true, meta: { changes: 0 } },
          { results: [], success: true, meta: { changes: 1 } },
        ];
      },
    };

    const res = await reserveQuotaAtomic(db, 'deleting_user', 1024);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toBe('Account is not active.');
    }
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).toMatch(/^UPDATE global_stats/i);
    expect(executedSql[0]).not.toMatch(/UPDATE users/i);
  });

  it('releases both user and global reserved bytes if account turns inactive after batch update', async () => {
    const batchCalls: string[][] = [];
    const makeStmt = (sql: string): D1PreparedStatement => ({
      bind() {
        return makeStmt(sql);
      },
      async first<T>() {
        if (/FROM users/i.test(sql)) {
          return {
            storage_bytes_used: 0,
            storage_bytes_reserved: 1024,
            storage_quota_bytes: 1_099_511_627_776,
            status: 'deleting',
          } as T;
        }
        return null as T;
      },
      async all<T>() {
        return { results: [] as T[], success: true };
      },
      async run<T>() {
        return { results: [] as T[], success: true, meta: { changes: 1 } };
      },
    });
    const db: D1DatabaseLike = {
      prepare: sql => makeStmt(sql),
      async batch(stmts) {
        batchCalls.push(stmts.map(() => 'stmt'));
        return [
          { results: [], success: true, meta: { changes: 1 } },
          { results: [], success: true, meta: { changes: 1 } },
        ];
      },
    };

    const res = await reserveQuotaAtomic(db, 'flipped_user', 1024);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toBe('Account is not active.');
    }
    expect(batchCalls).toHaveLength(2);
  });

  it('does not show stale 500 MB copy on user CHECK constraint errors', async () => {
    const db: D1DatabaseLike = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [], success: true };
          },
          async run() {
            return { results: [], success: true, meta: { changes: 0 } };
          },
        } as D1PreparedStatement;
      },
      async batch() {
        throw new Error('CHECK constraint failed: storage_bytes_used');
      },
    };

    const res = await reserveQuotaAtomic(db, 'u1', 1024);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('user_quota');
      expect(res.message).not.toContain('500 MB');
    }
  });
});

describe('cloudAlerts hardening', () => {
  it('redacts sp_session cookies, handles maxLen=1, and guards non-finite byte sizes', () => {
    expect(redactAlertText('Cookie: sp_session=secret_abc123; theme=dark')).toBe(
      'Cookie: sp_session=[REDACTED]; theme=dark'
    );
    expect(redactAlertText('hello', 1)).toBe('…');
    expect(formatBytesShort(Number.POSITIVE_INFINITY)).toBe('0 B');
    expect(formatBytesShort(Number.NaN)).toBe('0 B');
  });

  it('caps Discord fields at 25, strips backticks, redacts extra labels, and splits email recipients', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body || '{}')) });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const extra: Record<string, string> = {};
    for (let i = 0; i < 30; i++) {
      extra[i === 0 ? 'Bearer supersecret_token_999' : `k${i}`] = `val\`${i}`;
    }

    const res = await sendFailureAlert(
      {
        ALERT_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/12345/abcde',
        RESEND_API_KEY: 're_test_1234567890',
        ALERT_EMAIL_TO: 'ops@spacepipe.app, backup@spacepipe.app',
      },
      {
        category: 'system',
        title: 'Test alert',
        message: 'Check fields',
        extra,
      },
      fetchImpl
    );

    expect(res).toEqual({ discordSent: true, emailSent: true });
    const discordBody = requests.find(r => r.url.includes('discord.com'))!.body;
    expect(discordBody.embeds[0].fields).toHaveLength(25);
    expect(discordBody.embeds[0].fields[0].name).toBe('[REDACTED]');
    expect(discordBody.embeds[0].fields[0].value).not.toContain('val`0');
    const resendBody = requests.find(r => r.url.includes('api.resend.com'))!.body;
    expect(resendBody.to).toEqual(['ops@spacepipe.app', 'backup@spacepipe.app']);
  });
});

describe('cloudRollback hardening', () => {
  it('handles non-array deployments payload and encodes path segments safely', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const u = String(input);
      urls.push(u);
      if (u.includes('/deployments?')) {
        return new Response(JSON.stringify({ result: { unexpected: true } }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    }) as typeof fetch;

    const outcome = await rollbackPagesToPreviousHealthy(
      {
        CF_ROLLBACK_API_TOKEN: 'tok_test',
        CF_ACCOUNT_ID: 'acc/id',
        CF_PAGES_PROJECT: 'proj name',
      },
      'health failed',
      fetchImpl
    );

    expect(outcome.attempted).toBe(true);
    expect(outcome.rolledBack).toBe(false);
    expect(urls.some(u => u.includes('acc%2Fid/pages/projects/proj%20name'))).toBe(true);
  });

  it('cancels unread bodies when health probes return non-2xx', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const makeStream = () => ({ cancel: cancelSpy }) as unknown as ReadableStream<Uint8Array>;
    const fetchImpl = (async () =>
      ({
        ok: false,
        status: 502,
        body: makeStream(),
      }) as unknown as Response) as typeof fetch;

    const result = await probePublicSiteHealth('https://spacepipe.app', fetchImpl);
    expect(result.ok).toBe(false);
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });
});
