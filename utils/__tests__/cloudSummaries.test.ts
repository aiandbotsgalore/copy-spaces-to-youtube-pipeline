import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cloudAuth from '../../functions/_shared/cloudAuth';
import {
  buildRssDescriptionWithSummary,
  condenseTranscriptForSummary,
  formatChapterTimestamp,
  generateSummaryFromTranscript,
  validateSummaryOutput,
  type CloudEpisodeSummary,
} from '../../functions/_shared/cloudSummaries';
import type {
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  D1DatabaseLike,
  R2BucketLike,
} from '../../functions/_shared/cloudTypes';
import { buildTriFeedRss } from '../../functions/_shared/rssBuilder';
import {
  onRequestGet as getSummary,
  onRequestPost as postSummary,
} from '../../functions/api/cloud/spaces/[id]/summary';

function makeUser(id = 'user-1') {
  return {
    id,
    email: 'test@example.com',
    email_verified: 1,
    display_name: 'Test Creator',
    avatar_url: '',
    feed_slug: 'creator-show',
    podcast_title: 'Creator Show',
    podcast_description: 'Hosted Spaces',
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
    title: 'Original Space Title',
    host_handle: 'hostuser',
    description: '',
    recorded_at: '2026-12-30T10:00:00Z',
    duration_sec: 3600,
    status: 'ready',
    error_message: null,
    youtube_status: 'approved',
    transcript_r2_key: 'u/user-1/spaces/space-1/transcript.json',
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
    duration_sec: 3600,
    start_sec: 0,
    end_sec: 3600,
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

function makeMockR2(files: Record<string, string>): R2BucketLike {
  return {
    async put() {
      return null;
    },
    async head(key) {
      return key in files ? { key, size: files[key].length } : null;
    },
    async get(key) {
      if (!(key in files)) return null;
      const bodyText = files[key];
      return {
        key,
        size: bodyText.length,
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(bodyText));
            c.close();
          },
        }),
      };
    },
    async delete() {},
    async list() {
      return { objects: [], truncated: false };
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cloudSummaries pure helpers', () => {
  it('formats YouTube-ready chapter timestamps cleanly', () => {
    expect(formatChapterTimestamp(0)).toBe('0:00');
    expect(formatChapterTimestamp(65)).toBe('1:05');
    expect(formatChapterTimestamp(3661)).toBe('1:01:01');
    expect(formatChapterTimestamp(Number.NaN)).toBe('0:00');
    expect(formatChapterTimestamp(-20)).toBe('0:00');
  });

  it('evenly samples 10-hour+ marathon transcripts within budget covering start, middle, and end', () => {
    const segments = Array.from({ length: 400 }, (_, i) => ({
      start: i * 100, // 0s to 39,900s (>11h)
      end: i * 100 + 80,
      speaker: i % 2 === 0 ? 'Host' : 'Guest',
      text: `Turn ${i}: discussing podcast workflows, speaker diarization, RSS feeds, and audio tools in detail.`,
    }));
    const res = condenseTranscriptForSummary(segments, 4000);
    expect(res.excerpt.length).toBeLessThanOrEqual(4000);
    expect(res.turnCount).toBe(400);
    expect(res.excerpt).toContain('[0:00] Host: Turn 0:');
    expect(res.excerpt).toContain('Turn 399:');
    // Middle section should be sampled too
    expect(res.excerpt).toMatch(/\[5:\d{2}:\d{2}\]/);
  });

  it('validates, strips control chars, sorts, deduplicates, and snaps chapter timestamps', () => {
    const validated = validateSummaryOutput(
      {
        summary: '  Main recap.\u0007\nSecond sentence.  ',
        suggested_title: '"How to Build Reliable Audio Feeds"',
        chapters: [
          { start_sec: 500, title: 'Later topic', summary: 'Deep dive' },
          { start_sec: 12, title: 'Opening remarks' },
          { start_sec: 18, title: 'Too close duplicate' },
          { start_sec: 99999, title: 'Past duration invalid' },
          { start_sec: -5, title: 'Negative invalid' },
          { start_sec: 250, title: 'Middle topic\u0000' },
        ],
      },
      1200
    );

    expect(validated).not.toBeNull();
    expect(validated?.summary).toBe('Main recap.\nSecond sentence.');
    expect(validated?.suggestedTitle).toBe('How to Build Reliable Audio Feeds');
    expect(validated?.chapters).toEqual([
      { startSec: 0, title: 'Opening remarks' },
      { startSec: 250, title: 'Middle topic' },
      { startSec: 500, title: 'Later topic', summary: 'Deep dive' },
    ]);
    expect(validateSummaryOutput({ summary: '   ' }, 100)).toBeNull();
    expect(validateSummaryOutput([], 100)).toBeNull();
  });
});

describe('generateSummaryFromTranscript provider fallback', () => {
  const sampleSegments = [
    { start: 0, end: 30, speaker: 'Alex', text: 'Welcome everyone, today we talk about X Spaces archiving.' },
    { start: 180, end: 240, speaker: 'Maya', text: 'Splitting marathon episodes below 12 hours makes YouTube Podcasts work reliably.' },
  ];

  it('gracefully skips when no free AI key is configured', async () => {
    const fetchSpy = vi.fn();
    const res = await generateSummaryFromTranscript(
      {},
      { spaceId: 'sp-1', episodeTitle: 'Test', segments: sampleSegments },
      fetchSpy as unknown as typeof fetch
    );
    expect(res).toEqual({
      ok: false,
      code: 'ai_not_configured',
      error: expect.stringMatching(/not configured/i),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back across Groq models on 404/429 and falls back to Gemini when Groq fails', async () => {
    const calls: string[] = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${url}:${String((init?.headers as Record<string, string>)?.['x-goog-api-key'] || 'groq')}`);
      if (url.includes('api.groq.com')) {
        const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
        if (body.model === 'openai/gpt-oss-120b') {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '12' } });
        }
        return new Response(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Alex and Maya cover reliable X Spaces archiving and YouTube 12-hour splitting.',
                    suggested_title: 'Reliable X Spaces Archiving Guide',
                    chapters: [
                      { start_sec: 0, title: 'Intro to Archiving' },
                      { start_sec: 180, title: 'YouTube 12-Hour Splits' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected', { status: 500 });
    });

    const groqRes = await generateSummaryFromTranscript(
      { GROQ_API_KEY: 'gsk_test_secret_123456' },
      { spaceId: 'sp-1', episodeTitle: 'Test', durationSec: 300, segments: sampleSegments },
      mockFetch as unknown as typeof fetch
    );
    expect(groqRes.ok).toBe(true);
    if (groqRes.ok) {
      expect(groqRes.summary.model).toBe('openai/gpt-oss-20b');
      expect(groqRes.summary.chapters).toHaveLength(2);
    }

    // Gemini fallback when Groq returns 500s
    const gemFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('api.groq.com')) {
        return new Response('down', { status: 500 });
      }
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe('gem_test_secret_123456');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '```json\n{"summary":"Gemini summary.","suggested_title":"Gemini Title","chapters":[{"start_sec":0,"title":"Start"}]}\n```',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const gemRes = await generateSummaryFromTranscript(
      { GROQ_API_KEY: 'gsk_test_secret_123456', GEMINI_API_KEY: 'gem_test_secret_123456' },
      { spaceId: 'sp-2', episodeTitle: 'Test', durationSec: 300, segments: sampleSegments },
      gemFetch as unknown as typeof fetch
    );
    expect(gemRes.ok).toBe(true);
    if (gemRes.ok) {
      expect(gemRes.summary.summary).toBe('Gemini summary.');
      expect(gemRes.summary.suggestedTitle).toBe('Gemini Title');
    }
  });
});

describe('/api/cloud/spaces/:id/summary isolation & behavior', () => {
  it('enforces auth, user ownership, and safe R2 prefix checks', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(null);
    const unauthRes = await getSummary({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/summary'),
      env: { CLOUD_DB: makeMockDb({}).db },
      params: { id: 'space-1' },
      waitUntil() {},
    });
    expect(unauthRes.status).toBe(401);

    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser('user-2'));
    const { db, executed } = makeMockDb({
      first: () => null, // not owned by user-2
    });
    const otherUserRes = await getSummary({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/summary'),
      env: { CLOUD_DB: db },
      params: { id: 'space-1' },
      waitUntil() {},
    });
    expect(otherUserRes.status).toBe(404);
    expect(executed[0]?.sql).toContain('user_id = ?');
    expect(executed[0]?.params).toEqual(['space-1', 'user-2']);

    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser('user-1'));
    const badKeyDb = makeMockDb({
      first: sql => (sql.includes('FROM spaces') ? makeSpace({ transcript_r2_key: 'u/other-user/spaces/s/t.json' }) : null),
    }).db;
    const crossKeyRes = await postSummary({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/summary', { method: 'POST' }),
      env: { CLOUD_DB: badKeyDb, CLOUD_R2: makeMockR2({}), GROQ_API_KEY: 'gsk_key_123456' },
      params: { id: 'space-1' },
      waitUntil() {},
    });
    expect(crossKeyRes.status).toBe(403);
  });

  it('returns cached summary without re-calling AI, and reports 503 when no key is configured', async () => {
    vi.spyOn(cloudAuth, 'getAuthenticatedUser').mockResolvedValue(makeUser('user-1'));
    const { db: noKeyDb } = makeMockDb({
      first: sql => (sql.includes('FROM spaces') ? makeSpace() : null),
    });
    const noKeyRes = await postSummary({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/summary', { method: 'POST' }),
      env: { CLOUD_DB: noKeyDb, CLOUD_R2: makeMockR2({}) },
      params: { id: 'space-1' },
      waitUntil() {},
    });
    expect(noKeyRes.status).toBe(503);
    expect(await noKeyRes.json()).toMatchObject({ ok: false, code: 'ai_not_configured' });

    const { db: cachedDb } = makeMockDb({
      first: sql => {
        if (sql.includes('FROM spaces')) return makeSpace();
        if (sql.includes('FROM space_summaries')) {
          return {
            space_id: 'space-1',
            user_id: 'user-1',
            summary: 'Cached episode summary.',
            suggested_title: 'Cached Title',
            chapters_json: JSON.stringify([{ startSec: 0, title: 'Intro' }]),
            model: 'openai/gpt-oss-120b',
            updated_at: '2026-12-31T00:00:00Z',
          };
        }
        return null;
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const cachedRes = await postSummary({
      request: new Request('https://spacepipe.app/api/cloud/spaces/space-1/summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      env: { CLOUD_DB: cachedDb, CLOUD_R2: makeMockR2({}), GROQ_API_KEY: 'gsk_key_123456' },
      params: { id: 'space-1' },
      waitUntil() {},
    });
    expect(cachedRes.status).toBe(200);
    expect(await cachedRes.json()).toMatchObject({
      ok: true,
      cached: true,
      summary: { summary: 'Cached episode summary.', suggestedTitle: 'Cached Title' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('RSS descriptions with AI summaries & multi-part offset chapters', () => {
  it('renders summary and part-offset YouTube-ready chapters inside RSS <description>', () => {
    const summary: CloudEpisodeSummary = {
      spaceId: 'space-1',
      summary: 'A deep dive into marathon podcast splitting.',
      suggestedTitle: 'Marathon Splitting Guide',
      chapters: [
        { startSec: 0, title: 'Setup' },
        { startSec: 1200, title: 'Feed Isolation' },
        { startSec: 3660, title: 'Part Two Kickoff' },
        { startSec: 4500, title: 'Wrapping Up' },
      ],
      model: 'openai/gpt-oss-120b',
      updatedAt: '2026-12-31T00:00:00Z',
    };

    const part2Desc = buildRssDescriptionWithSummary({
      customDescription: '',
      hostHandle: 'hostuser',
      summary,
      partStartSec: 3600,
      partEndSec: 7200,
    });
    expect(part2Desc).toContain('A deep dive into marathon podcast splitting.');
    expect(part2Desc).toContain('0:00 Part continued');
    expect(part2Desc).toContain('1:00 Part Two Kickoff');
    expect(part2Desc).toContain('15:00 Wrapping Up');
    expect(part2Desc).not.toContain('Feed Isolation');

    const xml = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'podcast.xml',
      user: makeUser('user-1'),
      spaces: [
        {
          space: makeSpace({ description: 'Bonus notes.' }),
          parts: [makePart({ start_sec: 0, end_sec: 3600, duration_sec: 3600 })],
          summary,
        },
      ],
      clips: [],
    });
    expect(xml).toContain('A deep dive into marathon podcast splitting.');
    expect(xml).toContain('Bonus notes.');
    expect(xml).toContain('Chapters:');
    expect(xml).toContain('0:00 Setup');
    expect(xml).toContain('20:00 Feed Isolation');
  });
});
