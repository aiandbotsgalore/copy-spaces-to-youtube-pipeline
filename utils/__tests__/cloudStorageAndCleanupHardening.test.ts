import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import cleanupWorker from '../../cloudflare/public-cleanup-worker/src/worker';
import { onRequestDelete as deleteClip } from '../../functions/api/cloud/clips/[id]';
import { onRequestPost as postClip } from '../../functions/api/cloud/clips/index';
import { onRequestDelete as deleteSpace } from '../../functions/api/cloud/spaces/[id]';
import { onRequestPost as completeUpload } from '../../functions/api/cloud/spaces/complete-upload';
import {
  onRequestGet as getTranscript,
  onRequestPatch as patchTranscript,
} from '../../functions/api/cloud/spaces/[id]/transcript';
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
  runChanges?: (sql: string, params: unknown[]) => number;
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
          const changes = handlers.runChanges ? handlers.runChanges(sql, bound) : 1;
          return { results: [], success: true, meta: { changes } };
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
        const changes = handlers.runChanges ? handlers.runChanges(s._sql, params) : 1;
        return { results: [] as T[], success: true, meta: { changes } };
      });
    },
  };
  return { db, executed };
}

function makeContext<P extends Record<string, string> = Record<string, string>>(
  req: Request,
  env: CloudEnv,
  params: P = {} as P
) {
  return {
    request: req,
    env,
    params,
    waitUntil() {},
  };
}

function makeR2(overrides: Partial<R2BucketLike> = {}): R2BucketLike {
  return {
    head: async () => null,
    get: async () => null,
    put: async () => null,
    delete: async () => {},
    list: async () => ({ objects: [], truncated: false }),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cloud transcript, clips, space delete, complete-upload, and cleanup worker hardening', () => {
  it('blocks unsafe or cross-user transcript R2 keys on GET and PATCH', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const getSpy = vi.fn(async () => null);
    const putSpy = vi.fn(async () => null);
    const r2 = makeR2({ get: getSpy, put: putSpy });
    const { db } = makeMockDb({
      first: () => ({ id: 'sp-1', transcript_r2_key: 'u/other-user/spaces/sp-1/transcript.json' }),
    });

    const getRes = await getTranscript(
      makeContext(new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript'), { CLOUD_DB: db, CLOUD_R2: r2 }, { id: 'sp-1' })
    );
    const patchRes = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reset_all' }),
        }),
        { CLOUD_DB: db, CLOUD_R2: r2 },
        { id: 'sp-1' }
      )
    );

    expect(getRes.status).toBe(403);
    expect(patchRes.status).toBe(403);
    expect(getSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('normalizes array speakerNames safely during PATCH transcript relabel', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    let savedJson = '';
    const r2 = makeR2({
      get: async key => ({
        key,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  speakerNames: ['bad-array-shape'],
                  segments: [{ start: 0, end: 5, speaker: 'Speaker 1', text: 'hi' }],
                })
              )
            );
            controller.close();
          },
        }),
        size: 100,
      }),
      put: async (_key, value) => {
        savedJson = new TextDecoder().decode(value as Uint8Array);
        return null;
      },
    });
    const { db } = makeMockDb({
      first: () => ({ id: 'sp-1', transcript_r2_key: 'u/user-1/spaces/sp-1/transcript.json' }),
    });

    const res = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'relabel', rawSpeaker: 'Speaker 1', resolvedName: 'Host' }),
        }),
        { CLOUD_DB: db, CLOUD_R2: r2 },
        { id: 'sp-1' }
      )
    );

    expect(res.status).toBe(200);
    const parsed = JSON.parse(savedJson) as { speakerNames: Record<string, string>; segments: Array<{ speaker: string }> };
    expect(Array.isArray(parsed.speakerNames)).toBe(false);
    expect(parsed.speakerNames['Speaker 1']).toBe('Host');
    expect(parsed.segments[0].speaker).toBe('Host');
  });

  it('rejects unowned spaceId on POST /api/cloud/clips before charging quota or uploading to R2', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const putSpy = vi.fn(async () => null);
    const r2 = makeR2({ put: putSpy });
    const { db, executed } = makeMockDb({ first: () => null });

    const form = new FormData();
    form.append('file', new File([new Uint8Array([1, 2, 3])], 'clip.mp3', { type: 'audio/mpeg' }));
    form.append('spaceId', 'other-users-space');
    form.append('startSec', 'not-a-number');

    const res = await postClip(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/clips', { method: 'POST', body: form }),
        { CLOUD_DB: db, CLOUD_R2: r2 }
      )
    );

    expect(res.status).toBe(404);
    expect(putSpy).not.toHaveBeenCalled();
    expect(executed.some(e => e.sql.includes('storage_bytes_used = storage_bytes_used +'))).toBe(false);
  });

  it('sanitizes NaN clip timestamps to finite numbers when saving a clip', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const r2 = makeR2();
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

    const form = new FormData();
    form.append('file', new File([new Uint8Array([1, 2, 3])], 'clip.mp3', { type: 'audio/mpeg' }));
    form.append('startSec', 'oops');
    form.append('endSec', 'NaN');

    const res = await postClip(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/clips', { method: 'POST', body: form }),
        { CLOUD_DB: db, CLOUD_R2: r2 }
      )
    );
    const body = (await res.json()) as { ok: boolean; clip: { startSec: number; endSec: number } };

    expect(res.status).toBe(200);
    expect(body.clip.startSec).toBe(0);
    expect(body.clip.endSec).toBe(0);
    const insertClip = executed.find(e => e.sql.includes('INSERT INTO clips'));
    expect(insertClip?.params[4]).toBe(0);
    expect(insertClip?.params[5]).toBe(0);
  });

  it('does not double-refund quota on concurrent DELETE /api/cloud/clips/:id or DELETE /api/cloud/spaces/:id', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const r2 = makeR2();

    const clipDb = makeMockDb({
      first: () => ({ id: 'clip-1', user_id: 'user-1', r2_key: 'u/user-1/clips/clip-1.mp3', size_bytes: 4096, audio_cleared_at: null }),
      runChanges: sql => (sql.includes('DELETE FROM clips') ? 0 : 1),
    });
    const clipRes = await deleteClip(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/clips/clip-1', { method: 'DELETE' }),
        { CLOUD_DB: clipDb.db, CLOUD_R2: r2 },
        { id: 'clip-1' }
      )
    );
    expect(clipRes.status).toBe(200);
    expect(((await clipRes.json()) as { freedBytes: number }).freedBytes).toBe(0);
    expect(clipDb.executed.some(e => e.sql.includes('storage_bytes_used'))).toBe(false);

    const spaceDb = makeMockDb({
      first: sql => {
        if (sql.includes('FROM spaces')) {
          return { id: 'sp-1', user_id: 'user-1', transcript_r2_key: 'u/user-1/spaces/sp-1/transcript.json' };
        }
        if (sql.includes('SUM(reserved_bytes)')) return { total_reserved: 2048 };
        return null;
      },
      all: sql => (sql.includes('FROM space_parts') ? [{ r2_key: 'u/user-1/spaces/sp-1/part-1.m4a', size_bytes: 4096 }] : []),
      runChanges: sql => (sql.includes('DELETE FROM spaces') ? 0 : 1),
    });
    const spaceRes = await deleteSpace(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1', { method: 'DELETE' }),
        { CLOUD_DB: spaceDb.db, CLOUD_R2: r2 },
        { id: 'sp-1' }
      )
    );
    expect(spaceRes.status).toBe(200);
    expect(((await spaceRes.json()) as { freedBytes: number }).freedBytes).toBe(0);
    expect(spaceDb.executed.some(e => e.sql.includes('storage_bytes_reserved'))).toBe(false);
    expect(spaceDb.executed.some(e => e.sql.includes('storage_bytes_used'))).toBe(false);
  });

  it('prevents concurrent complete-upload calls from double-charging or deleting R2 audio', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const deleteSpy = vi.fn(async () => {});
    const r2 = makeR2({
      head: async key => ({ key, size: 1024, httpMetadata: { contentType: 'audio/mp4' }, etag: '"abc"' }),
      delete: deleteSpy,
    });
    const { db, executed } = makeMockDb({
      first: () => ({
        id: 'up-1',
        user_id: 'user-1',
        r2_key: 'u/user-1/spaces/sp-1/part-1.m4a',
        expected_size_bytes: 1024,
        content_type: 'audio/mp4',
        title: 'Uploaded',
        description: '',
        recorded_at: '2026-12-31T00:00:00Z',
        duration_sec: 120,
        status: 'pending',
      }),
      runChanges: sql => (sql.includes("SET status = 'completed'") ? 0 : 1),
    });

    const res = await completeUpload(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/complete-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId: 'up-1' }),
        }),
        { CLOUD_DB: db, CLOUD_R2: r2 }
      )
    );

    expect(res.status).toBe(409);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(executed.some(e => e.sql.includes('INSERT INTO spaces'))).toBe(false);
    expect(executed.some(e => e.sql.includes('storage_bytes_used'))).toBe(false);
  });

  it('rejects path-traversal r2_key on complete-upload before calling r2.head', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const headSpy = vi.fn(async () => null);
    const r2 = makeR2({ head: headSpy });
    const { db } = makeMockDb({
      first: () => ({
        id: 'up-bad',
        user_id: 'user-1',
        r2_key: 'u/user-1/spaces/../other/part-1.m4a',
        expected_size_bytes: 1024,
        content_type: 'audio/mp4',
        title: 'Bad',
        description: '',
        recorded_at: '2026-12-31T00:00:00Z',
        duration_sec: 60,
        status: 'pending',
      }),
    });

    const res = await completeUpload(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/complete-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId: 'up-bad' }),
        }),
        { CLOUD_DB: db, CLOUD_R2: r2 }
      )
    );

    expect(res.status).toBe(400);
    expect(headSpy).not.toHaveBeenCalled();
  });

  it('cleanup worker sweeps legacy users/ prefix, guards finished jobs, and avoids racing complete-upload', async () => {
    const store = new Set([
      'u/del-user/spaces/s1/part-1.m4a',
      'users/del-user/spaces/s0/part_1.m4a',
      'u/other/spaces/s2/part-1.m4a',
      'u/u1/spaces/fresh/part-1.m4a',
    ]);
    const deleted: string[] = [];
    const r2 = makeR2({
      async list(opts) {
        const prefix = opts?.prefix || '';
        return {
          objects: [...store].filter(k => k.startsWith(prefix)).map(key => ({ key, size: 10 })),
          truncated: false,
        };
      },
      async delete(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          deleted.push(k);
          store.delete(k);
        }
      },
    });
    const { db, executed } = makeMockDb({
      all: sql => {
        if (sql.includes("FROM users WHERE status = 'deleting'")) return [{ id: 'del-user' }];
        if (sql.includes('FROM ingest_jobs')) {
          return [{ id: 'job-race', user_id: 'u1', space_id: 'sp-race', job_type: 'url_ingest', reserved_bytes: 999 }];
        }
        if (sql.includes('FROM pending_uploads')) {
          return [{ id: 'up-race', user_id: 'u1', r2_key: 'u/u1/spaces/fresh/part-1.m4a', expected_size_bytes: 555 }];
        }
        return [];
      },
      runChanges: sql => {
        // Simulate both the job finishing and the upload completing before the worker updates them
        if (sql.includes("SET status = 'failed', stage_label = 'Timed Out'")) return 0;
        if (sql.includes("UPDATE pending_uploads SET status = 'expired'")) return 0;
        return 1;
      },
    });

    const pending: Promise<unknown>[] = [];
    await cleanupWorker.scheduled(
      { scheduledTime: Date.now(), cron: '0 4 * * *' },
      { CLOUD_DB: db, CLOUD_R2: r2 },
      { waitUntil: p => pending.push(p) }
    );
    await Promise.all(pending);

    expect(deleted).toContain('u/del-user/spaces/s1/part-1.m4a');
    expect(deleted).toContain('users/del-user/spaces/s0/part_1.m4a');
    expect(store.has('u/other/spaces/s2/part-1.m4a')).toBe(true);
    // Must not delete the freshly completed upload or release quota for the finished job
    expect(store.has('u/u1/spaces/fresh/part-1.m4a')).toBe(true);
    expect(
      executed.some(e => e.sql.includes('UPDATE users') && e.sql.includes('storage_bytes_reserved'))
    ).toBe(false);
    const stuckUpdate = executed.find(e => e.sql.includes("stage_label = 'Timed Out'"));
    expect(stuckUpdate?.sql).toContain("AND status IN ('queued', 'downloading', 'splitting')");
    expect(stuckUpdate?.sql).toContain("COALESCE(failure_category, '') != 'live_wait'");
    expect(stuckUpdate?.sql).toContain('AND next_retry_at IS NULL');
  });

  it('cleanup worker attaches an abort signal and cancels non-OK RUM telemetry response bodies', async () => {
    const cancelSpy = vi.fn(async () => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
      body: { cancel: cancelSpy },
    } as unknown as Response);

    const { db } = makeMockDb({});
    const r2 = makeR2();
    const pending: Promise<unknown>[] = [];

    await cleanupWorker.scheduled(
      { scheduledTime: Date.now(), cron: '0 4 * * *' },
      {
        CLOUD_DB: db,
        CLOUD_R2: r2,
        CF_ANALYTICS_API_TOKEN: 'dummy-token',
        CF_ACCOUNT_ID: 'acct-1',
      } as CloudEnv,
      { waitUntil: p => pending.push(p) }
    );
    await Promise.all(pending);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});
