import { describe, expect, it, vi } from 'vitest';
import {
  compactTranscriptForSearch,
  compileCloudQuery,
  getOrBuildCompactTranscript,
  matchesCompiledCloudQuery,
  parseCloudSearchQuery,
  searchCompactTranscript,
  stableNumericId,
  transcriptSearchCacheKey,
} from '../../functions/_shared/cloudTranscriptSearch';
import { onRequestGet as searchGet } from '../../functions/api/cloud/search';
import { onRequestPatch as patchTranscript } from '../../functions/api/cloud/spaces/[id]/transcript';
import { onRequestDelete as deleteSpace } from '../../functions/api/cloud/spaces/[id]';
import { cloudSpaceToRelease } from '../cloudApi';
import type { CloudEnv, D1DatabaseLike, R2BucketLike, R2ObjectLike } from '../../functions/_shared/cloudTypes';

vi.mock('@sentry/cloudflare', () => ({
  withScope: (fn: (scope: { setTag: () => void; setLevel: () => void }) => void) =>
    fn({ setTag: () => {}, setLevel: () => {} }),
  captureException: vi.fn(),
}));

const SESSION_TOKEN = 'valid_session_token_for_search_tests_123456';

function makeR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const deletedKeys: string[] = [];
  const putKeys: string[] = [];
  const getCalls: string[] = [];

  const r2: R2BucketLike = {
    async head(key) {
      const val = store.get(key);
      if (val === undefined) return null;
      return { key, size: new TextEncoder().encode(val).byteLength };
    },
    async get(key): Promise<R2ObjectLike | null> {
      getCalls.push(key);
      const val = store.get(key);
      if (val === undefined) return null;
      const bytes = new TextEncoder().encode(val);
      return {
        key,
        size: bytes.byteLength,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
    async put(key, value) {
      putKeys.push(key);
      const text =
        typeof value === 'string'
          ? value
          : value instanceof Uint8Array
            ? new TextDecoder().decode(value)
            : value instanceof ArrayBuffer
              ? new TextDecoder().decode(new Uint8Array(value))
              : '';
      store.set(key, text);
      return { key, size: text.length };
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        deletedKeys.push(k);
        store.delete(k);
      }
    },
    async list() {
      return { objects: [], truncated: false };
    },
  };

  return { r2, store, deletedKeys, putKeys, getCalls };
}

function makeDb(options: {
  spaces?: Array<Record<string, unknown>>;
  parts?: Array<Record<string, unknown>>;
  userId?: string;
  throwOnSpaces?: boolean;
}) {
  const activeUser = {
    id: options.userId || 'user-a',
    email: 'host@example.com',
    email_verified: 1,
    display_name: 'Host',
    avatar_url: '',
    feed_slug: 'host-feed',
    podcast_title: 'Host Feed',
    podcast_description: '',
    podcast_author: 'Host',
    artwork_r2_key: null,
    storage_bytes_used: 0,
    storage_bytes_reserved: 0,
    storage_quota_bytes: 1_000_000_000,
    status: 'active',
    created_at: '2026-12-01T00:00:00.000Z',
    last_login_at: '2026-12-31T00:00:00.000Z',
  };

  const makeStmt = (sql: string, args: unknown[] = []) => ({
    bind: (...vals: unknown[]) => makeStmt(sql, vals),
    async first<T = Record<string, unknown>>() {
      if (sql.includes('FROM sessions')) {
        return { user_id: activeUser.id, ...activeUser, expires_at: '2099-01-01T00:00:00.000Z' } as unknown as T;
      }
      if (sql.includes('FROM users')) {
        return activeUser as unknown as T;
      }
      if (sql.includes('transcript_r2_key') && sql.includes('FROM spaces')) {
        const spaceId = args[0];
        const uid = args[1];
        const found = (options.spaces || []).find(s => s.id === spaceId && s.user_id === uid);
        return (found || null) as unknown as T;
      }
      if (sql.includes('SELECT * FROM spaces WHERE id = ?')) {
        const spaceId = args[0];
        const uid = args[1];
        const found = (options.spaces || []).find(s => s.id === spaceId && s.user_id === uid);
        return (found || null) as unknown as T;
      }
      if (sql.includes('SUM(reserved_bytes)')) {
        return { total_reserved: 0 } as unknown as T;
      }
      return null;
    },
    async all<T = Record<string, unknown>>() {
      if (sql.includes('FROM spaces')) {
        if (options.throwOnSpaces) throw new Error('D1 transient failure');
        const uid = args[0];
        const rows = (options.spaces || []).filter(
          s => s.user_id === uid && s.status !== 'deleting' && s.transcript_r2_key
        );
        return { results: rows as unknown as T[], success: true };
      }
      if (sql.includes('FROM space_parts p')) {
        const uid = args[0];
        const userSpaceIds = new Set(
          (options.spaces || []).filter(s => s.user_id === uid).map(s => s.id)
        );
        const rows = (options.parts || []).filter(p => userSpaceIds.has(p.space_id));
        return { results: rows as unknown as T[], success: true };
      }
      if (sql.includes('FROM space_parts WHERE space_id = ?')) {
        return {
          results: (options.parts || []).filter(p => p.space_id === args[0]) as unknown as T[],
          success: true,
        };
      }
      if (sql.includes('FROM clips WHERE space_id = ?')) {
        return { results: [], success: true };
      }
      return { results: [], success: true };
    },
    async run() {
      return { results: [], success: true, meta: { changes: 1 } };
    },
  });

  const db: D1DatabaseLike = {
    prepare: sql => makeStmt(sql),
    async batch<T = Record<string, unknown>>(stmts: Parameters<D1DatabaseLike['batch']>[0]) {
      const out = [];
      for (const s of stmts) {
        out.push(await s.run<T>());
      }
      return out;
    },
  };
  return db;
}

function makeCtx(
  url: string,
  db: D1DatabaseLike,
  r2: R2BucketLike,
  init: RequestInit = {},
  params: Record<string, string> = {},
  authenticated = true
) {
  const headers = new Headers(init.headers);
  if (authenticated && !headers.has('Cookie')) {
    headers.set('Cookie', `sp_session=${SESSION_TOKEN}`);
  }
  const request = new Request(url, { ...init, headers });
  const env: CloudEnv = {
    CLOUD_DB: db,
    CLOUD_R2: r2,
    SESSION_SIGNING_SECRET: 'test-secret',
  };
  return {
    request,
    env,
    params,
    waitUntil: () => {},
  };
}

describe('cloudTranscriptSearch helpers', () => {
  it('compacts transcripts by stripping word timings and invalid entries', () => {
    const compact = compactTranscriptForSearch({
      segments: [
        {
          start: 12.345,
          end: 18.9,
          speaker: '  Maya ',
          text: ' Welcome to the show! ',
          words: [{ word: 'Welcome', start: 12.345, end: 12.8 }],
        },
        { start: Number.NaN, end: 2, speaker: '', text: 'Fallback speaker' },
        { start: 3, end: 4, speaker: 'Ghost', text: '   ' },
        null,
        { start: 25, end: 10, speaker: 'Alex', text: 'End before start' },
      ],
    });

    expect(compact.v).toBe(1);
    expect(compact.segmentCount).toBe(3);
    expect(compact.speakers).toEqual(['Maya', 'Speaker 1', 'Alex']);
    expect(compact.segments[0]).toEqual({
      start: 12.35,
      end: 18.9,
      speaker: 'Maya',
      text: 'Welcome to the show!',
    });
    expect('words' in compact.segments[0]).toBe(false);
    expect(compact.segments[1]).toEqual({
      start: 0,
      end: 2,
      speaker: 'Speaker 1',
      text: 'Fallback speaker',
    });
    expect(compact.segments[2].end).toBeNull();
  });

  it('evaluates exact phrases, exclusions, OR groups, speaker prefix, and regex chars', () => {
    const doc = compactTranscriptForSearch({
      segments: [
        { start: 0, end: 5, speaker: 'Maya', text: 'The audio feed (v2.0) sounds super crisp.' },
        { start: 6, end: 10, speaker: 'Devon', text: 'Audio drops happened during the marathon live stream.' },
        { start: 11, end: 15, speaker: 'Maya', text: 'Podcast RSS feeds update every hour.' },
      ],
    });

    const exact = compileCloudQuery(parseCloudSearchQuery('"super crisp"'));
    expect(searchCompactTranscript(doc, exact, 10).hits.map(h => h.speaker)).toEqual(['Maya']);

    const exclude = compileCloudQuery(parseCloudSearchQuery('audio -drops'));
    expect(searchCompactTranscript(doc, exclude, 10).hits).toHaveLength(1);
    expect(searchCompactTranscript(doc, exclude, 10).hits[0].speaker).toBe('Maya');

    const orQ = compileCloudQuery(parseCloudSearchQuery('RSS OR marathon'));
    expect(searchCompactTranscript(doc, orQ, 10).hits).toHaveLength(2);

    const spkQ = compileCloudQuery(parseCloudSearchQuery('speaker:Maya podcast'));
    expect(searchCompactTranscript(doc, spkQ, 10).hits).toHaveLength(1);
    expect(searchCompactTranscript(doc, spkQ, 10).hits[0].startSec).toBe(11);

    const metachars = compileCloudQuery(parseCloudSearchQuery('(v2.0)'));
    expect(matchesCompiledCloudQuery('Maya', 'The audio feed (v2.0) sounds crisp', metachars)).toBe(true);
    expect(matchesCompiledCloudQuery('Maya', 'The audio feed v2X0 sounds crisp', metachars)).toBe(false);
  });

  it('uses .search.json cache, rebuilds on corrupt cache, and rejects cross-user keys', async () => {
    const key = 'u/user-a/spaces/sp1/transcript.json';
    const raw = JSON.stringify({
      segments: [{ start: 1, end: 4, speaker: 'Maya', text: 'Hello cloud', words: [{ word: 'Hello', start: 1, end: 1.5 }] }],
    });
    const { r2, putKeys, getCalls, store } = makeR2({ [key]: raw });

    const first = await getOrBuildCompactTranscript(r2, key, 'user-a');
    expect(first?.segmentCount).toBe(1);
    expect(putKeys).toEqual([transcriptSearchCacheKey(key)]);

    getCalls.length = 0;
    const second = await getOrBuildCompactTranscript(r2, key, 'user-a');
    expect(second?.segments[0].text).toBe('Hello cloud');
    expect(getCalls).toEqual([transcriptSearchCacheKey(key)]);

    store.set(transcriptSearchCacheKey(key), '{not-valid-json');
    const rebuilt = await getOrBuildCompactTranscript(r2, key, 'user-a');
    expect(rebuilt?.segmentCount).toBe(1);

    // Cross-user or traversal key rejected
    expect(await getOrBuildCompactTranscript(r2, 'u/user-b/spaces/sp2/transcript.json', 'user-a')).toBeNull();
    expect(await getOrBuildCompactTranscript(r2, 'u/user-a/../user-b/transcript.json', 'user-a')).toBeNull();
  });

  it('matches cloudSpaceToRelease stable numeric ID and emits METADATA::HOST', () => {
    const rel = cloudSpaceToRelease({
      id: 'space-uuid-123',
      sourceUrl: 'https://x.com/i/spaces/1abc',
      sourceId: 'xspace:1abc',
      title: 'Test Space',
      hostHandle: '@podcast_host',
      description: 'Desc',
      recordedAt: '2026-12-30T10:00:00.000Z',
      durationSec: 120,
      status: 'ready',
      errorMessage: null,
      youtubeStatus: 'approved',
      hasTranscript: true,
      audioClearedAt: null,
      totalBytes: 1000,
      createdAt: '2026-12-30T10:00:00.000Z',
      parts: [],
    });
    expect(rel.id).toBe(stableNumericId('space-uuid-123'));
    expect(rel.body).toContain('METADATA::HOST::@podcast_host');
  });
});

describe('GET /api/cloud/search and cache lifecycle', () => {
  it('returns 401 when unauthenticated', async () => {
    const db = makeDb({});
    const { r2 } = makeR2();
    const ctx = makeCtx('https://spacepipe.app/api/cloud/search?q=hello', db, r2, {}, {}, false);
    const res = await searchGet(ctx as never);
    expect(res.status).toBe(401);
  });

  it('caps scan at 40 Spaces and reports partial metadata honestly', async () => {
    const spaces = Array.from({ length: 42 }, (_, idx) => ({
      id: `sp-${idx}`,
      user_id: 'user-a',
      title: `Space ${idx}`,
      host_handle: 'host',
      recorded_at: `2026-12-${String(Math.max(1, 31 - (idx % 28))).padStart(2, '0')}T12:00:00.000Z`,
      created_at: '2026-12-30T12:00:00.000Z',
      status: 'ready',
      transcript_r2_key: `u/user-a/spaces/sp-${idx}/transcript.json`,
      audio_cleared_at: null,
    }));
    const files: Record<string, string> = {};
    for (const s of spaces) {
      files[s.transcript_r2_key] = JSON.stringify({
        segments: [{ start: 1, end: 2, speaker: 'Host', text: `hello from ${s.id}` }],
      });
    }
    const db = makeDb({ spaces, parts: [], userId: 'user-a' });
    const { r2 } = makeR2(files);
    const res = await searchGet(makeCtx('https://spacepipe.app/api/cloud/search?q=hello', db, r2) as never);
    expect(res.status).toBe(200);
    const data = await res.json() as { partial: boolean; scannedSpaces: number; totalSpaces: number; results: unknown[] };
    expect(data.partial).toBe(true);
    expect(data.scannedSpaces).toBe(40);
    expect(data.totalSpaces).toBe(42);
    expect(data.results).toHaveLength(40);
  });

  it('isolates search strictly per user and supports index + host/speaker/query filters', async () => {
    const spaces = [
      {
        id: 'sp-a1',
        user_id: 'user-a',
        title: 'Creator Show #1',
        host_handle: 'maya_host',
        recorded_at: '2026-12-30T12:00:00.000Z',
        created_at: '2026-12-30T12:05:00.000Z',
        status: 'ready',
        transcript_r2_key: 'u/user-a/spaces/sp-a1/transcript.json',
        audio_cleared_at: null,
      },
      {
        id: 'sp-a2',
        user_id: 'user-a',
        title: 'Tech Recap',
        host_handle: 'devon_host',
        recorded_at: '2026-12-29T12:00:00.000Z',
        created_at: '2026-12-29T12:05:00.000Z',
        status: 'ready',
        transcript_r2_key: 'u/user-a/spaces/sp-a2/transcript.json',
        audio_cleared_at: null,
      },
      {
        id: 'sp-other',
        user_id: 'user-b',
        title: 'Private Other User Space',
        host_handle: 'maya_host',
        recorded_at: '2026-12-31T12:00:00.000Z',
        created_at: '2026-12-31T12:05:00.000Z',
        status: 'ready',
        transcript_r2_key: 'u/user-b/spaces/sp-other/transcript.json',
        audio_cleared_at: null,
      },
    ];
    const parts = [
      { space_id: 'sp-a1', part_number: 1, part_token: 'tok_a1_part_0000001', mime_type: 'audio/mp4', is_archive_only: 0, r2_key: 'u/user-a/spaces/sp-a1/p1.m4a', size_bytes: 100 },
      { space_id: 'sp-a2', part_number: 1, part_token: 'tok_a2_part_0000001', mime_type: 'audio/mpeg', is_archive_only: 0, r2_key: 'u/user-a/spaces/sp-a2/p1.mp3', size_bytes: 100 },
    ];
    const { r2 } = makeR2({
      'u/user-a/spaces/sp-a1/transcript.json': JSON.stringify({
        segments: [
          { start: 10, end: 15, speaker: 'Maya', text: 'Let us launch the new podcast feed today.' },
          { start: 20, end: 25, speaker: 'Guest', text: 'That podcast audio sounds awesome.' },
        ],
      }),
      'u/user-a/spaces/sp-a2/transcript.json': JSON.stringify({
        segments: [
          { start: 42, end: 48, speaker: 'Devon', text: 'Our podcast workflow saves hours.' },
        ],
      }),
      'u/user-b/spaces/sp-other/transcript.json': JSON.stringify({
        segments: [
          { start: 1, end: 3, speaker: 'Secret', text: 'Confidential podcast secret.' },
        ],
      }),
    });
    const db = makeDb({ spaces, parts, userId: 'user-a' });

    const idxRes = await searchGet(makeCtx('https://spacepipe.app/api/cloud/search?mode=index', db, r2) as never);
    expect(idxRes.status).toBe(200);
    const idxData = await idxRes.json() as { summaries: Array<{ release_tag: string; speakers: string[]; audio_url: string }>; totalSegments: number };
    expect(idxData.summaries.map(s => s.release_tag)).toEqual(['cloud-sp-a1', 'cloud-sp-a2']);
    expect(idxData.totalSegments).toBe(3);
    expect(idxData.summaries[0].speakers).toEqual(['Maya', 'Guest']);
    expect(idxData.summaries[0].audio_url).toBe('https://spacepipe.app/media/tok_a1_part_0000001.m4a');

    const qRes = await searchGet(
      makeCtx('https://spacepipe.app/api/cloud/search?q=podcast&host=@maya_host&speaker=Maya&limit=NaN', db, r2) as never
    );
    expect(qRes.status).toBe(200);
    const qData = await qRes.json() as { results: Array<{ releaseTag: string; startSec: number; speaker: string; audioUrl: string }>; totalMatches: number };
    expect(qData.totalMatches).toBe(1);
    expect(qData.results[0]).toMatchObject({
      releaseTag: 'cloud-sp-a1',
      startSec: 10,
      speaker: 'Maya',
      audioUrl: 'https://spacepipe.app/media/tok_a1_part_0000001.m4a',
    });
  });

  it('invalidates .search.json when renaming speakers and deletes it when deleting a Space', async () => {
    const trKey = 'u/user-a/spaces/sp-del/transcript.json';
    const cacheKey = transcriptSearchCacheKey(trKey);
    const spaces = [
      {
        id: 'sp-del',
        user_id: 'user-a',
        title: 'Rename Test',
        host_handle: '',
        recorded_at: '2026-12-30T12:00:00.000Z',
        created_at: '2026-12-30T12:00:00.000Z',
        status: 'ready',
        transcript_r2_key: trKey,
        audio_cleared_at: null,
      },
    ];
    const { r2, store, deletedKeys } = makeR2({
      [trKey]: JSON.stringify({ segments: [{ start: 0, end: 3, speaker: 'Speaker 1', text: 'Testing rename' }] }),
      [cacheKey]: JSON.stringify({ v: 1, segmentCount: 1, speakers: ['Speaker 1'], segments: [] }),
    });
    const db = makeDb({ spaces, parts: [], userId: 'user-a' });

    const patchRes = await patchTranscript(
      makeCtx(
        'https://spacepipe.app/api/cloud/spaces/sp-del/transcript',
        db,
        r2,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'relabel', scope: 'cluster', rawSpeaker: 'Speaker 1', resolvedName: 'Jordan' }),
        },
        { id: 'sp-del' }
      ) as never
    );
    expect(patchRes.status).toBe(200);
    expect(store.has(cacheKey)).toBe(false);

    const delRes = await deleteSpace(
      makeCtx(
        'https://spacepipe.app/api/cloud/spaces/sp-del',
        db,
        r2,
        { method: 'DELETE' },
        { id: 'sp-del' }
      ) as never
    );
    expect(delRes.status).toBe(200);
    expect(deletedKeys).toContain(trKey);
    expect(deletedKeys).toContain(cacheKey);
  });

  it('returns clean 503 JSON on D1 failure', async () => {
    const db = makeDb({ throwOnSpaces: true });
    const { r2 } = makeR2();
    const res = await searchGet(makeCtx('https://spacepipe.app/api/cloud/search?q=test', db, r2) as never);
    expect(res.status).toBe(503);
    const data = await res.json() as { ok: boolean; error: string };
    expect(data.ok).toBe(false);
    expect(data.error).toMatch(/try again/i);
  });
});
