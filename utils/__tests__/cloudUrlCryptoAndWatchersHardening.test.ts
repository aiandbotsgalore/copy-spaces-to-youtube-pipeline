import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudEnv, CloudWatcherRow, D1DatabaseLike, PagesEventContext } from '../../functions/_shared/cloudTypes';
import { signHmacSha256, signR2PresignedPutUrl, verifyHmacRequest } from '../../functions/_shared/cloudCrypto';
import { isSafeScopedR2Key, validatePublicIngestUrl } from '../../functions/_shared/cloudUrlPolicy';
import { onRequestPost } from '../../functions/api/cloud/watchers/index';
import { onRequestDelete, onRequestPatch } from '../../functions/api/cloud/watchers/[id]';

const MANAGED_LIST_ID = '2134478133965574304';
const RAW_SESSION_TOKEN = 'test-session-token-0123456789abcdef';

function makeMockDb(existingWatcher: CloudWatcherRow | null = null) {
  const executed: Array<{ sql: string; args: unknown[] }> = [];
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
          return { results: [] as T[], success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
  return { db, executed };
}

function makeRawWatcherCtx<P extends Record<string, string>>(
  method: string,
  url: string,
  body: string | null,
  params: P,
  existingWatcher: CloudWatcherRow | null = null
): { ctx: PagesEventContext<CloudEnv, P>; executed: Array<{ sql: string; args: unknown[] }> } {
  const { db, executed } = makeMockDb(existingWatcher);
  const request = new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Cookie: `sp_session=${RAW_SESSION_TOKEN}`,
    },
    ...(body !== null ? { body } : {}),
  });
  return {
    executed,
    ctx: {
      request,
      env: {
        CLOUD_DB: db,
        X_SERVICE_LIST_ID: MANAGED_LIST_ID,
        X_SERVICE_AUTH_TOKEN: 'fake-auth',
        X_SERVICE_CT0: 'fake-ct0',
      },
      params,
      waitUntil: vi.fn(),
    },
  };
}

describe('cloudCrypto hardening', () => {
  it('rejects non-canonical HMAC timestamps such as floats, hex, or scientific notation', async () => {
    const secret = 'super-secret-key';
    const body = '{"ok":true}';
    const nowSec = 1_767_200_000;
    const validSig = await signHmacSha256(secret, nowSec, body);

    const okRes = await verifyHmacRequest(secret, String(nowSec), validSig, body, 300, nowSec);
    expect(okRes).toEqual({ ok: true });

    for (const badTs of [`${nowSec}.0`, '1.7672e9', `0x${nowSec.toString(16)}`, `+${nowSec}`]) {
      const res = await verifyHmacRequest(secret, badTs, validSig, body, 300, nowSec);
      expect(res).toEqual({ ok: false, reason: 'invalid_timestamp' });
    }
  });

  it('rejects CRLF contentType and empty object keys in R2 presigned PUT URLs', async () => {
    const base = {
      endpoint: 'https://example.r2.cloudflarestorage.com',
      bucket: 'spacepipe-bucket',
      key: 'u/u-1/spaces/s-1/audio.m4a',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      contentLength: 1024,
      contentType: 'audio/mp4',
      now: new Date('2026-12-31T20:00:00Z'),
    };
    const signed = await signR2PresignedPutUrl(base);
    expect(signed).toContain('X-Amz-Signature=');
    await expect(signR2PresignedPutUrl({ ...base, contentType: 'audio/mp4\r\nx-evil: 1' })).rejects.toThrow();
    await expect(signR2PresignedPutUrl({ ...base, key: '///' })).rejects.toThrow();
  });
});

describe('cloudUrlPolicy hardening', () => {
  it('handles non-string URLs and rejects traversal or empty-segment R2 keys', () => {
    expect(validatePublicIngestUrl(null as unknown as string).ok).toBe(false);
    expect(isSafeScopedR2Key('u/u-1/spaces/s-1/part.m4a', 'u/u-1/')).toBe(true);
    expect(isSafeScopedR2Key(null as unknown as string, 'u/u-1/')).toBe(false);
    expect(isSafeScopedR2Key('u/u-1/spaces/./part.m4a', 'u/u-1/')).toBe(false);
    expect(isSafeScopedR2Key('u/u-1//spaces/s-1/part.m4a', 'u/u-1/')).toBe(false);
    expect(isSafeScopedR2Key('u/u-1/../u-2/part.m4a', 'u/u-1/')).toBe(false);
  });
});

describe('watchers route input validation hardening', () => {
  const sampleWatcher: CloudWatcherRow = {
    id: 'w-1',
    user_id: 'u-1',
    list_id: '9999999999999999999',
    label: 'My List',
    filter_handles: 'hostone',
    enabled: 1,
    last_checked_at: null,
    last_dispatched_at: null,
    last_error: null,
    spaces_queued_count: 0,
    created_at: '2026-12-30T00:00:00Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 400 on null or array JSON bodies for POST /api/cloud/watchers', async () => {
    for (const payload of ['null', '[]', '"text"']) {
      const { ctx } = makeRawWatcherCtx('POST', 'https://spacepipe.app/api/cloud/watchers', payload, {});
      const res = await onRequestPost(ctx);
      expect(res.status).toBe(400);
    }
  });

  it('returns 400 instead of 500 for non-string handles/listUrl/label payloads on POST', async () => {
    const { ctx } = makeRawWatcherCtx(
      'POST',
      'https://spacepipe.app/api/cloud/watchers',
      JSON.stringify({ listUrl: 123, label: { bad: true }, handles: [{ nested: true }] }),
      {}
    );
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(400);
  });

  it('returns 400 on empty watcher id, null/array bodies, and non-string filterHandles for PATCH/DELETE', async () => {
    const emptyPatch = makeRawWatcherCtx('PATCH', 'https://spacepipe.app/api/cloud/watchers/', '{}', { id: '   ' });
    expect((await onRequestPatch(emptyPatch.ctx)).status).toBe(400);

    const emptyDelete = makeRawWatcherCtx('DELETE', 'https://spacepipe.app/api/cloud/watchers/', null, { id: '' });
    expect((await onRequestDelete(emptyDelete.ctx)).status).toBe(400);

    const nullBodyPatch = makeRawWatcherCtx(
      'PATCH',
      'https://spacepipe.app/api/cloud/watchers/w-1',
      'null',
      { id: 'w-1' },
      sampleWatcher
    );
    expect((await onRequestPatch(nullBodyPatch.ctx)).status).toBe(400);

    const badHandlesPatch = makeRawWatcherCtx(
      'PATCH',
      'https://spacepipe.app/api/cloud/watchers/w-1',
      JSON.stringify({ filterHandles: { bad: true } }),
      { id: 'w-1' },
      sampleWatcher
    );
    expect((await onRequestPatch(badHandlesPatch.ctx)).status).toBe(400);

    const badArrayPatch = makeRawWatcherCtx(
      'PATCH',
      'https://spacepipe.app/api/cloud/watchers/w-1',
      JSON.stringify({ filterHandles: ['valid', 42] }),
      { id: 'w-1' },
      sampleWatcher
    );
    expect((await onRequestPatch(badArrayPatch.ctx)).status).toBe(400);
  });
});
