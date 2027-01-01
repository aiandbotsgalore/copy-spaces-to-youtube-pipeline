import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import type {
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  D1DatabaseLike,
  R2BucketLike,
} from '../../functions/_shared/cloudTypes';
import { parseRangeHeader } from '../../functions/_shared/cloudUrlPolicy';
import { buildTriFeedRss, escapeXml, YOUTUBE_MAX_PART_SECONDS } from '../../functions/_shared/rssBuilder';
import { onRequestGet as getSpaces } from '../../functions/api/cloud/spaces/index';
import { onRequestPatch as patchSpace } from '../../functions/api/cloud/spaces/[id]';
import { onRequestGet as getFeed, onRequestHead as headFeed } from '../../functions/feeds/[slug]/[feed]';
import { onRequestGet as getMedia } from '../../functions/media/[file]';

function makeUser() {
  return {
    id: 'user-1',
    email: 'test@example.com',
    email_verified: 1,
    display_name: 'Test User',
    avatar_url: '',
    feed_slug: 'test-show',
    podcast_title: 'Test Show',
    podcast_description: 'Desc',
    podcast_author: 'Test Author',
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
    title: 'Sample Space',
    host_handle: 'hostuser',
    description: 'Description',
    recorded_at: '2026-12-30T10:00:00Z',
    duration_sec: 1800,
    status: 'ready',
    error_message: null,
    youtube_status: 'approved',
    transcript_r2_key: null,
    audio_cleared_at: null,
    total_bytes: 1000,
    created_at: '2026-12-30T10:00:00Z',
    updated_at: '2026-12-30T10:00:00Z',
    ...overrides,
  };
}

function makePart(overrides: Partial<CloudSpacePartRow> = {}): CloudSpacePartRow {
  return {
    id: 'part-1',
    space_id: 'space-1',
    part_number: 1,
    label: '',
    part_token: 'AbCdEfGhIjKlMnOpQrStUvWx',
    r2_key: 'u/user-1/spaces/space-1/part1.m4a',
    mime_type: 'audio/mp4',
    size_bytes: 1000,
    duration_sec: 1800,
    start_sec: 0,
    end_sec: 1800,
    is_archive_only: 0,
    etag: 'etag123',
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
          const res = handlers.run ? handlers.run(sql, bound) : {};
          return { results: [], success: true, meta: { changes: res.changes ?? 1 } };
        },
      };
      return stmt;
    },
    async batch<T>() {
      return [] as Array<{ results: T[]; success: boolean; meta?: { changes?: number } }>;
    },
  };
  return { db, executed };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseRangeHeader', () => {
  it('accepts case-insensitive bytes= prefix and whitespace, rejects invalid specs', () => {
    expect(parseRangeHeader(' Bytes=10-29 ', 100)).toEqual({
      offset: 10,
      length: 20,
      start: 10,
      end: 29,
    });
    expect(parseRangeHeader('bytes=-10', 100)).toEqual({
      offset: 90,
      length: 10,
      start: 90,
      end: 99,
    });
    expect(parseRangeHeader('bytes=50-10', 100)).toBeNull();
    expect(parseRangeHeader('bytes=-0', 100)).toBeNull();
    expect(parseRangeHeader('bytes=-', 100)).toBeNull();
    expect(parseRangeHeader('items=0-10', 100)).toBeNull();
  });
});

describe('rssBuilder and /feeds HEAD support', () => {
  it('strips XML 1.0 illegal control characters and handles NaN dates safely', () => {
    expect(escapeXml('hello\u0000\u0008\u000Bworld\u001F & <tag>')).toBe('helloworld &amp; &lt;tag&gt;');

    const xml = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'podcast.xml',
      user: makeUser(),
      spaces: [
        {
          space: makeSpace({
            id: 'sp-invalid-date',
            title: 'Bad\u0007Date Space',
            recorded_at: 'not-a-date',
          }),
          parts: [makePart({ space_id: 'sp-invalid-date', part_token: 'tokInvalidDate0000000001' })],
        },
        {
          space: makeSpace({
            id: 'sp-monolith',
            title: 'Too Long Unsplit Space',
            duration_sec: YOUTUBE_MAX_PART_SECONDS + 120,
            recorded_at: '2026-12-30T10:00:00Z',
          }),
          // part.duration_sec missing (0) must fall back to space.duration_sec for podcast.xml
          parts: [makePart({ space_id: 'sp-monolith', part_token: 'tokMonolith0000000000001', duration_sec: 0 })],
        },
      ],
      clips: [],
    });

    expect(xml).toContain('BadDate Space');
    expect(xml).not.toContain('\u0007');
    expect(xml).not.toContain('Too Long Unsplit Space');
  });

  it('uses effectiveDuration instead of full Space duration on multi-part items missing part.duration_sec', () => {
    const xml = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'podcast.xml',
      user: makeUser(),
      spaces: [
        {
          space: makeSpace({
            id: 'sp-multi',
            title: 'Long Multi-Part Space',
            duration_sec: 45_000, // 12h 30m total
            recorded_at: '2026-12-30T10:00:00Z',
          }),
          parts: [
            makePart({
              id: 'p1',
              space_id: 'sp-multi',
              part_number: 1,
              label: '(Part 1)',
              part_token: 'tokMultiPart000000000001',
              duration_sec: 36_000,
              start_sec: 0,
              end_sec: 36_000,
            }),
            makePart({
              id: 'p2',
              space_id: 'sp-multi',
              part_number: 2,
              label: '(Part 2)',
              part_token: 'tokMultiPart000000000002',
              duration_sec: 0,
              start_sec: 36_000,
              end_sec: 45_000,
            }),
          ],
        },
      ],
      clips: [],
    });

    expect(xml).toContain('<itunes:duration>10:00:00</itunes:duration>');
    expect(xml).toContain('<itunes:duration>0:00</itunes:duration>');
    expect(xml).not.toContain('<itunes:duration>12:30:00</itunes:duration>');
  });

  it('serves HEAD and GET for RSS feeds with matching Content-Length', async () => {
    const { db } = makeMockDb({
      first: sql => (sql.includes('FROM users') ? makeUser() : null),
      all: sql => {
        if (sql.includes('FROM spaces')) return [makeSpace()];
        if (sql.includes('FROM space_parts')) return [makePart()];
        return [];
      },
    });
    const env: CloudEnv = { CLOUD_DB: db };
    const params = { slug: 'test-show', feed: 'podcast.xml' };

    const getRes = await getFeed({
      request: new Request('https://spacepipe.app/feeds/test-show/podcast.xml'),
      env,
      params,
      waitUntil() {},
    });
    const headRes = await headFeed({
      request: new Request('https://spacepipe.app/feeds/test-show/podcast.xml', { method: 'HEAD' }),
      env,
      params,
      waitUntil() {},
    });

    expect(getRes.status).toBe(200);
    expect(headRes.status).toBe(200);
    const bodyText = await getRes.text();
    expect(Number(headRes.headers.get('Content-Length'))).toBe(
      new TextEncoder().encode(bodyText).byteLength
    );
    expect(await headRes.text()).toBe('');
  });
});

describe('GET /media/[file] range reconciliation', () => {
  it('clamps stale D1 size_bytes against actual R2 object size and returns 416 when out of bounds', async () => {
    const token = 'AbCdEfGhIjKlMnOpQrStUvWx';
    const { db } = makeMockDb({
      first: sql => {
        if (sql.includes('FROM space_parts')) {
          return {
            r2_key: 'u/user-1/spaces/space-1/part1.m4a',
            mime_type: 'audio/mp4',
            size_bytes: 5000, // Stale larger D1 size
            etag: 'abc',
            title: 'Test',
          };
        }
        return null;
      },
    });
    let oobBodyCancelled = false;
    const r2: R2BucketLike = {
      async put() {
        return null;
      },
      async head(key) {
        return { key, size: 1000 };
      },
      async get(key) {
        return {
          key,
          body: new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(100));
              c.close();
            },
            cancel() {
              oobBodyCancelled = true;
            },
          }),
          size: 1000, // Actual smaller R2 size
          httpEtag: '"real"',
        };
      },
      async delete() {},
      async list() {
        return { objects: [], truncated: false };
      },
    };
    const env: CloudEnv = { CLOUD_DB: db, CLOUD_R2: r2 };

    const clampedRes = await getMedia({
      request: new Request(`https://spacepipe.app/media/${token}.m4a`, {
        headers: { Range: 'Bytes=900-4000' },
      }),
      env,
      params: { file: `${token}.m4a` },
      waitUntil() {},
    });
    expect(clampedRes.status).toBe(206);
    expect(clampedRes.headers.get('Content-Range')).toBe('bytes 900-999/1000');
    expect(clampedRes.headers.get('Content-Length')).toBe('100');

    const oobRes = await getMedia({
      request: new Request(`https://spacepipe.app/media/${token}.m4a`, {
        headers: { Range: 'bytes=2000-3000' },
      }),
      env,
      params: { file: `${token}.m4a` },
      waitUntil() {},
    });
    expect(oobRes.status).toBe(416);
    expect(oobRes.headers.get('Content-Range')).toBe('bytes */1000');
    expect(oobBodyCancelled).toBe(true);
  });
});

describe('GET /api/cloud/spaces and PATCH /api/cloud/spaces/:id hardening', () => {
  it('passes failure_category into error sanitizer, hides stale transcribe jobs after audio clear, and avoids NaN progress', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({
      all: sql => {
        if (sql.includes('FROM spaces')) {
          return [
            makeSpace({
              id: 'sp-live',
              status: 'queued',
              error_message: 'Waiting for stream',
            }),
            makeSpace({
              id: 'sp-cleared',
              status: 'ready',
              audio_cleared_at: '2026-12-31T00:00:00Z',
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
              progress_pct: Number.NaN,
              error_message: 'Waiting for stream',
              failure_category: 'live_wait',
              started_at: '2026-12-30T10:00:00Z',
              created_at: '2026-12-30T10:00:00Z',
            },
            {
              space_id: 'sp-cleared',
              job_type: 'transcribe',
              status: 'queued',
              stage_label: 'Queued…',
              progress_pct: 10,
              error_message: null,
              failure_category: null,
              started_at: '2026-12-30T10:00:00Z',
              created_at: '2026-12-30T10:00:00Z',
            },
          ];
        }
        return [];
      },
    });

    const res = await getSpaces({
      request: new Request('https://spacepipe.app/api/cloud/spaces'),
      env: { CLOUD_DB: db },
      params: {},
      waitUntil() {},
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      spaces: Array<{
        id: string;
        errorMessage: string | null;
        ingestProgressPct: number;
        transcribeStatus: string | null;
      }>;
    };
    const live = data.spaces.find(s => s.id === 'sp-live');
    const cleared = data.spaces.find(s => s.id === 'sp-cleared');
    expect(live?.errorMessage).toMatch(/live right now/i);
    expect(live?.ingestProgressPct).toBe(6);
    expect(cleared?.transcribeStatus).toBeNull();
  });

  it('rejects null/array JSON bodies with 400 and returns 404 when Space starts deleting mid-PATCH', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser());
    const { db } = makeMockDb({
      first: sql => (sql.includes('FROM spaces') ? makeSpace() : null),
      run: () => ({ changes: 0 }),
    });
    const env: CloudEnv = { CLOUD_DB: db };

    for (const payload of ['null', '[]']) {
      const badRes = await patchSpace({
        request: new Request('https://spacepipe.app/api/cloud/spaces/space-1', {
          method: 'PATCH',
          body: payload,
          headers: { 'Content-Type': 'application/json' },
        }),
        env,
        params: { id: 'space-1' },
        waitUntil() {},
      });
      expect(badRes.status).toBe(400);
    }

    const raceRes = await patchSpace({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1', {
        method: 'PATCH',
        body: JSON.stringify({ title: 'Renamed' }),
        headers: { 'Content-Type': 'application/json' },
      }),
      env,
      params: { id: 'space-1' },
      waitUntil() {},
    });
    expect(raceRes.status).toBe(404);
  });
});
