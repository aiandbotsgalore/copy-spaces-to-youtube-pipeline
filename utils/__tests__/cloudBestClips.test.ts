import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import {
  condenseTranscriptForBestClips,
  generateBestClipsFromTranscript,
  validateClipSuggestionsOutput,
} from '../../functions/_shared/cloudBestClips';
import type {
  CloudClipRow,
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  D1DatabaseLike,
  R2BucketLike,
  R2ObjectLike,
} from '../../functions/_shared/cloudTypes';
import { buildTriFeedRss } from '../../functions/_shared/rssBuilder';
import {
  onRequestGet as getBestClips,
  onRequestPost as postBestClips,
} from '../../functions/api/cloud/spaces/[id]/best-clips';
import { onRequestPost as postCutClip } from '../../functions/api/cloud/spaces/[id]/clips/cut';

const ENC = new TextEncoder();

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function box(type: string, payloads: Uint8Array[]): Uint8Array {
  const body = concat(payloads);
  return concat([u32(8 + body.byteLength), ENC.encode(type), body]);
}

function buildMinimalM4a(sampleCount = 60, sampleSize = 16): Uint8Array {
  const timescale = 10;
  const delta = 10; // 1s/sample
  const totalDur = sampleCount * delta;
  const ftyp = box('ftyp', [ENC.encode('M4A '), u32(0), ENC.encode('M4A isom')]);
  const mvhdBody = new Uint8Array(100);
  const mvhdDv = new DataView(mvhdBody.buffer);
  mvhdDv.setUint32(12, timescale, false);
  mvhdDv.setUint32(16, totalDur, false);
  mvhdDv.setUint32(96, 2, false);
  const tkhdBody = new Uint8Array(84);
  new DataView(tkhdBody.buffer).setUint32(12, 1, false);
  new DataView(tkhdBody.buffer).setUint32(20, totalDur, false);
  const mdhdBody = new Uint8Array(24);
  new DataView(mdhdBody.buffer).setUint32(12, timescale, false);
  new DataView(mdhdBody.buffer).setUint32(16, totalDur, false);
  const hdlrBody = new Uint8Array(25);
  hdlrBody.set(ENC.encode('soun'), 8);
  const dinf = box('dinf', [box('dref', [u32(0), u32(1), box('url ', [u32(1)])])]);
  const stsd = box('stsd', [u32(0), u32(1), box('mp4a', [new Uint8Array(28)])]);
  const stts = box('stts', [u32(0), u32(1), u32(sampleCount), u32(delta)]);
  const stsc = box('stsc', [u32(0), u32(1), u32(1), u32(sampleCount), u32(1)]);
  const stsz = box('stsz', [u32(0), u32(sampleSize), u32(sampleCount)]);
  const buildMoov = (dataOff: number) =>
    box('moov', [
      box('mvhd', [mvhdBody]),
      box('trak', [
        box('tkhd', [tkhdBody]),
        box('mdia', [
          box('mdhd', [mdhdBody]),
          box('hdlr', [hdlrBody]),
          box('minf', [
            box('smhd', [new Uint8Array(8)]),
            dinf,
            box('stbl', [stsd, stts, stsc, stsz, box('stco', [u32(0), u32(1), u32(dataOff)])]),
          ]),
        ]),
      ]),
    ]);
  const probe = buildMoov(0);
  const moov = buildMoov(ftyp.byteLength + probe.byteLength + 8);
  const mdatPayload = new Uint8Array(sampleCount * sampleSize);
  for (let i = 0; i < sampleCount; i++) mdatPayload[i * sampleSize] = i & 0xff;
  return concat([ftyp, moov, box('mdat', [mdatPayload])]);
}

function makeUser(id = 'user-1') {
  return {
    id,
    email: 'creator@example.com',
    email_verified: 1,
    display_name: 'Creator',
    avatar_url: '',
    feed_slug: 'creator-show',
    podcast_title: 'Creator Show',
    podcast_description: 'Spaces',
    podcast_author: 'Creator',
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
    id: 'space-1',
    user_id: 'user-1',
    source_url: 'https://x.com/i/spaces/1abcdeFGHIJKl',
    source_id: 'xspace:1abcdeFGHIJKl',
    title: 'Product Deep Dive',
    host_handle: 'hostuser',
    description: '',
    recorded_at: '2026-12-30T10:00:00Z',
    duration_sec: 1200,
    status: 'ready',
    error_message: null,
    youtube_status: 'approved',
    transcript_r2_key: 'u/user-1/spaces/space-1/transcript.json',
    audio_cleared_at: null,
    total_bytes: 5000,
    created_at: '2026-12-30T10:00:00Z',
    updated_at: '2026-12-30T10:00:00Z',
    ...overrides,
  };
}

function makeR2(initial: Record<string, Uint8Array | string> = {}) {
  const store = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, typeof v === 'string' ? ENC.encode(v) : v);
  }
  const toStream = (buf: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(buf.slice());
        c.close();
      },
    });
  const bucket: R2BucketLike = {
    async head(key): Promise<R2ObjectLike | null> {
      const v = store.get(key);
      return v ? { key, size: v.byteLength } : null;
    },
    async get(key, opts) {
      const v = store.get(key);
      if (!v) return null;
      const r = opts?.range;
      if (r && !(r instanceof Headers)) {
        const off = Math.max(0, r.offset ?? 0);
        const end = r.length !== undefined ? Math.min(v.byteLength, off + r.length) : v.byteLength;
        return { key, size: v.byteLength, body: toStream(v.subarray(off, end)) };
      }
      return { key, size: v.byteLength, body: toStream(v) };
    },
    async put(key, value) {
      if (value instanceof Uint8Array) {
        store.set(key, value.slice());
      } else if (typeof value === 'string') {
        store.set(key, ENC.encode(value));
      } else if (value instanceof ArrayBuffer) {
        store.set(key, new Uint8Array(value));
      }
      return { key, size: store.get(key)?.byteLength ?? 0 };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
    async list() {
      return { objects: Array.from(store.entries()).map(([key, v]) => ({ key, size: v.byteLength })), truncated: false };
    },
  };
  return { bucket, store };
}

function makeDb(handlers: {
  first?: (sql: string, params: unknown[]) => unknown;
  all?: (sql: string, params: unknown[]) => unknown[];
  run?: (sql: string, params: unknown[]) => { changes?: number };
}): D1DatabaseLike {
  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T>() {
      return (handlers.first?.(sql, params) ?? null) as T | null;
    },
    async all<T>() {
      return { success: true, results: (handlers.all?.(sql, params) ?? []) as T[] };
    },
    async run() {
      const res = handlers.run?.(sql, params) ?? { changes: 1 };
      return { success: true, results: [], meta: { changes: res.changes ?? 1 } };
    },
  });
  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch<T = Record<string, unknown>>(stmts: Parameters<D1DatabaseLike['batch']>[0]) {
      const out = [];
      for (const s of stmts) out.push(await s.run<T>());
      return out;
    },
  };
}

describe('cloudBestClips', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('samples 10h+ marathon transcripts across start, middle, and end', () => {
    const segs = Array.from({ length: 600 }, (_, i) => ({
      start: i * 65,
      end: i * 65 + 40,
      speaker: i % 2 === 0 ? 'Maya' : 'Devon',
      text: `Discussion segment ${i} covering real audio takeaways and stories for listeners.`,
    }));
    const res = condenseTranscriptForBestClips(segs, 6000);
    expect(res.turnCount).toBe(600);
    expect(res.durationSec).toBeGreaterThan(36000);
    expect(res.excerpt.length).toBeLessThanOrEqual(6000);
    expect(res.excerpt).toContain('segment 0');
    expect(res.excerpt).toContain('...');
    expect(res.excerpt).toMatch(/segment 5[6-9]\d/);
  });

  it('snaps timestamps to segment boundaries, deduplicates overlaps, and validates fields', () => {
    const segs = [
      { start: 100, end: 132, speaker: 'Maya', text: 'Here is the real turning point of our launch.' },
      { start: 133, end: 160, speaker: 'Devon', text: 'We cut latency by eighty percent overnight.' },
      { start: 400, end: 445, speaker: 'Maya', text: 'Always ship small reliable slices first.' },
    ];
    const validated = validateClipSuggestionsOutput(
      {
        clips: [
          {
            title: 'Latency breakthrough\u0000story',
            hook: 'Devon explains how latency dropped sharply.',
            category: 'insight',
            score: 12,
            start_sec: 102,
            end_sec: 158,
          },
          {
            title: 'Overlapping duplicate clip',
            hook: 'Should be dropped because overlap > 50%.',
            category: 'invalid_cat',
            score: 6,
            start_sec: 100,
            end_sec: 150,
          },
          {
            title: 'Shipping small slices',
            hook: 'Practical advice for solo builders.',
            category: 'takeaway',
            score: 8,
            start_sec: 401,
            end_sec: 444,
          },
        ],
      },
      segs,
      600
    );
    expect(validated).toHaveLength(2);
    expect(validated![0].startSec).toBe(100);
    expect(validated![0].endSec).toBe(160);
    expect(validated![0].score).toBe(10);
    expect(validated![0].title).toBe('Latency breakthroughstory');
    expect(validated![1].startSec).toBe(400);
    expect(validated![1].endSec).toBe(445);
    expect(validated![1].category).toBe('takeaway');
  });

  it('skips gracefully without AI keys and falls back to Gemini on Groq 429', async () => {
    const segs = [{ start: 0, end: 40, speaker: 'Alex', text: 'Real conversation turn with strong insight.' }];
    const missing = await generateBestClipsFromTranscript({}, {
      spaceId: 's1',
      episodeTitle: 'Test',
      segments: segs,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('ai_not_configured');

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('groq.com')) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '30' } });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      clips: [
                        {
                          title: 'Opening insight',
                          hook: 'Sharp thesis from Alex.',
                          quote: 'Real conversation turn with strong insight.',
                          speaker: 'Alex',
                          category: 'insight',
                          score: 9,
                          start_sec: 0,
                          end_sec: 40,
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const ok = await generateBestClipsFromTranscript(
      { GROQ_API_KEY: 'gsk_secret_123456', GEMINI_API_KEY: 'gem_secret_123456' },
      { spaceId: 's1', episodeTitle: 'Test', segments: segs },
      mockFetch as typeof fetch
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.model).toBe('gemini-2.5-flash');
      expect(ok.data.suggestions).toHaveLength(1);
    }
  });

  it('enforces auth, cross-user isolation, and safe R2 prefix checks on /best-clips', async () => {
    const db = makeDb({ first: () => null });
    const env: CloudEnv = { CLOUD_DB: db, CLOUD_R2: makeR2().bucket, GROQ_API_KEY: 'gsk_test_123456' };

    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValueOnce(null);
    const unauth = await getBestClips({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/best-clips'),
      env,
      params: { id: 'space-1' },
      waitUntil: () => {},
    });
    expect(unauth.status).toBe(401);

    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValueOnce(makeUser('user-2'));
    const otherUser = await postBestClips({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/best-clips', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env,
      params: { id: 'space-1' },
      waitUntil: () => {},
    });
    expect(otherUser.status).toBe(404);

    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValueOnce(makeUser('user-1'));
    const badKeyDb = makeDb({
      first: () => makeSpace({ transcript_r2_key: 'u/user-other/spaces/space-1/transcript.json' }),
    });
    const crossUserKey = await postBestClips({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/best-clips', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env: { ...env, CLOUD_DB: badKeyDb },
      params: { id: 'space-1' },
      waitUntil: () => {},
    });
    expect(crossUserKey.status).toBe(403);
  });

  it('cuts a real .m4a clip via /clips/cut and isolates it strictly inside clips.xml', async () => {
    const m4a = buildMinimalM4a(60, 16);
    const part: CloudSpacePartRow = {
      id: 'part-1',
      space_id: 'space-1',
      part_number: 1,
      label: '',
      part_token: 'partTokenAbCdEfGhIjKlMnOp',
      r2_key: 'u/user-1/spaces/space-1/part1.m4a',
      mime_type: 'audio/mp4',
      size_bytes: m4a.byteLength,
      etag: 'etag1',
      duration_sec: 60,
      start_sec: 0,
      end_sec: 60,
      is_archive_only: 0,
    };
    const insertedClips: CloudClipRow[] = [];
    const { bucket, store } = makeR2({ [part.r2_key]: m4a });

    const db = makeDb({
      first: (sql) => {
        if (sql.includes('FROM spaces')) return makeSpace({ duration_sec: 60 });
        return null;
      },
      all: (sql) => {
        if (sql.includes('FROM space_parts')) return [part];
        return [];
      },
      run: (sql, params) => {
        if (sql.includes('INSERT INTO clips')) {
          insertedClips.push({
            id: String(params[0]),
            user_id: String(params[1]),
            space_id: String(params[2]),
            title: String(params[3]),
            start_sec: Number(params[4]),
            end_sec: Number(params[5]),
            part_token: String(params[6]),
            r2_key: String(params[7]),
            mime_type: params[8] as 'audio/mp4',
            size_bytes: Number(params[9]),
            audio_cleared_at: null,
            created_at: String(params[10]),
          });
        }
        return { changes: 1 };
      },
    });

    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValueOnce(makeUser('user-1'));
    const res = await postCutClip({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/clips/cut', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 10, endSec: 30, title: 'Best Launch Takeaway' }),
      }),
      env: { CLOUD_DB: db, CLOUD_R2: bucket },
      params: { id: 'space-1' },
      waitUntil: () => {},
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; clip: { id: string; sizeBytes: number; mediaUrl: string; mimeType: string } };
    expect(json.ok).toBe(true);
    expect(json.clip.mimeType).toBe('audio/mp4');
    expect(json.clip.mediaUrl).toContain('/media/');
    expect(insertedClips).toHaveLength(1);
    expect(store.has(insertedClips[0].r2_key)).toBe(true);

    // Verify tri-feed RSS isolation: new clip appears ONLY in clips.xml
    const clipsRss = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'clips.xml',
      user: makeUser('user-1'),
      spaces: [{ space: makeSpace({ duration_sec: 60 }), parts: [part] }],
      clips: insertedClips,
    });
    const podcastRss = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'podcast.xml',
      user: makeUser('user-1'),
      spaces: [{ space: makeSpace({ duration_sec: 60 }), parts: [part] }],
      clips: insertedClips,
    });
    expect(clipsRss).toContain('Best Launch Takeaway');
    expect(clipsRss).toContain(insertedClips[0].part_token);
    expect(podcastRss).not.toContain('Best Launch Takeaway');
  });
});
