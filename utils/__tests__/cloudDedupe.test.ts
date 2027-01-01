import { describe, expect, it, vi } from 'vitest';
import {
  isDeduplicatablePublicSourceId,
  sanitizeTranscriptForClone,
  tryCloneTranscriptFromCache,
  tryInstantClonePublicSpace,
} from '../../functions/_shared/cloudDedupe';
import { enqueueCloudTranscription } from '../../functions/_shared/cloudTranscribe';
import type { CloudEnv, D1DatabaseLike, R2BucketLike, R2ObjectLike } from '../../functions/_shared/cloudTypes';

function makeStream(content: string | Uint8Array): ReadableStream<Uint8Array> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createFakeR2(initial: Record<string, { data: string; contentType?: string }> = {}) {
  const store = new Map<string, { data: string; contentType: string }>();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, { data: v.data, contentType: v.contentType || 'audio/mp4' });
  }
  const deletedKeys: string[] = [];

  const r2: R2BucketLike = {
    async head(key) {
      const hit = store.get(key);
      if (!hit) return null;
      return { key, size: hit.data.length, httpMetadata: { contentType: hit.contentType } };
    },
    async get(key): Promise<R2ObjectLike | null> {
      const hit = store.get(key);
      if (!hit) return null;
      return {
        key,
        size: new TextEncoder().encode(hit.data).byteLength,
        etag: `etag-${key}`,
        httpMetadata: { contentType: hit.contentType },
        body: makeStream(hit.data),
      };
    },
    async put(key, value, options) {
      let text = '';
      if (typeof value === 'string') {
        text = value;
      } else if (value instanceof Uint8Array) {
        text = new TextDecoder().decode(value);
      } else if (value instanceof ReadableStream) {
        text = await new Response(value).text();
      }
      store.set(key, {
        data: text,
        contentType: options?.httpMetadata?.contentType || 'application/octet-stream',
      });
      return { key, size: text.length, etag: `etag-${key}` };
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

  return { r2, store, deletedKeys };
}

function createMockDb(handlers: {
  all?: (sql: string, params: unknown[]) => unknown[];
  first?: (sql: string, params: unknown[]) => unknown;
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
          const results = handlers.all ? handlers.all(sql, bound) : [];
          return { results: results as T[], success: true };
        },
        async run() {
          executed.push({ sql, params: bound });
          return { results: [], success: true };
        },
        _sql: sql,
        _params: () => bound,
      };
      return stmt;
    },
    async batch(statements: any[]) {
      for (const s of statements) {
        executed.push({ sql: s._sql, params: s._params() });
      }
      return statements.map(() => ({ results: [], success: true }));
    },
  };
  return { db, executed };
}

describe('cloudDedupe public instant-clone deduplication', () => {
  it('only allows deduplication for verified public X Space and YouTube source IDs', () => {
    expect(isDeduplicatablePublicSourceId('xspace:1MELZdQvPOEOlk')).toBe(true);
    expect(isDeduplicatablePublicSourceId('yt:dQw4w9WgXcQ')).toBe(true);
    expect(isDeduplicatablePublicSourceId(null)).toBe(false);
    expect(isDeduplicatablePublicSourceId('')).toBe(false);
    expect(isDeduplicatablePublicSourceId('local_8f3a92b1c4')).toBe(false);
    expect(isDeduplicatablePublicSourceId('../etc/passwd')).toBe(false);
  });

  it('strips donor speaker renames and edit timestamps when sanitizing a transcript for cloning', () => {
    const donorJson = JSON.stringify({
      language: 'en',
      updatedAt: '2026-12-25T10:00:00Z',
      speakerNames: { 'Speaker 1': 'My Secret Nickname', 'Speaker 2': 'Private Friend' },
      segments: [
        {
          start: 0,
          end: 4.5,
          speaker: 'My Secret Nickname',
          raw_speaker: 'Speaker 1',
          text: 'Hello everyone',
          words: [
            { word: 'Hello', start: 0, end: 1, speaker: 'My Secret Nickname' },
            { word: 'everyone', start: 1.1, end: 2, speaker: 'My Secret Nickname' },
          ],
        },
      ],
    });

    const sanitizedRaw = sanitizeTranscriptForClone(donorJson);
    expect(sanitizedRaw).toBeTruthy();
    const parsed = JSON.parse(sanitizedRaw!);
    expect(parsed.speakerNames).toEqual({});
    expect(parsed.updatedAt).toBeUndefined();
    expect(parsed.segments[0].speaker).toBe('Speaker 1');
    expect(parsed.segments[0].raw_speaker).toBe('Speaker 1');
    expect(parsed.segments[0].words[0].speaker).toBe('Speaker 1');
    expect(parsed.segments[0].words[1].speaker).toBe('Speaker 1');
    expect(JSON.stringify(parsed)).not.toContain('My Secret Nickname');
    expect(JSON.stringify(parsed)).not.toContain('Private Friend');

    expect(sanitizeTranscriptForClone('not json')).toBeNull();
    expect(sanitizeTranscriptForClone(JSON.stringify({ segments: [] }))).toBeNull();
  });

  it('clones audio parts + sanitized neutral transcript across users with zero Modal calls', async () => {
    const donorTranscript = JSON.stringify({
      speakerNames: { 'Speaker 1': 'User A Private Name' },
      segments: [{ start: 0, end: 3, speaker: 'User A Private Name', raw_speaker: 'Speaker 1', text: 'Hi' }],
    });

    const { r2, store } = createFakeR2({
      'u/user-a/spaces/donor-space/part_1.m4a': { data: 'AUDIO-PART-1-BYTES', contentType: 'audio/mp4' },
      'u/user-a/spaces/donor-space/part_2.m4a': { data: 'AUDIO-PART-2-BYTES', contentType: 'audio/mp4' },
      'u/user-a/spaces/donor-space/transcript.json': { data: donorTranscript, contentType: 'application/json' },
    });

    const { db, executed } = createMockDb({
      all: sql => {
        if (sql.includes('FROM spaces')) {
          return [
            {
              id: 'donor-space',
              user_id: 'user-a',
              title: 'User A Edited Title',
              host_handle: 'hostuser',
              recorded_at: '2026-12-20T00:00:00Z',
              duration_sec: 75123,
              transcript_r2_key: 'u/user-a/spaces/donor-space/transcript.json',
              total_bytes: 36,
            },
          ];
        }
        if (sql.includes('FROM space_parts')) {
          return [
            {
              part_number: 1,
              label: 'Part 1',
              r2_key: 'u/user-a/spaces/donor-space/part_1.m4a',
              mime_type: 'audio/mp4',
              size_bytes: 18,
              etag: 'e1',
              duration_sec: 36000,
              start_sec: 0,
              end_sec: 36000,
              is_archive_only: 0,
            },
            {
              part_number: 2,
              label: 'Part 2',
              r2_key: 'u/user-a/spaces/donor-space/part_2.m4a',
              mime_type: 'audio/mp4',
              size_bytes: 18,
              etag: 'e2',
              duration_sec: 39123,
              start_sec: 36000,
              end_sec: 75123,
              is_archive_only: 0,
            },
          ];
        }
        return [];
      },
      first: sql => {
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 36, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 36, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
    });

    const env: CloudEnv = { CLOUD_DB: db, CLOUD_R2: r2 };
    const result = await tryInstantClonePublicSpace({
      env,
      origin: 'https://spacepipe.app',
      userId: 'user-b',
      sourceId: 'xspace:1MELZdQvPOEOlk',
      sourceUrl: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
      preferredTitle: 'Fresh Public Title',
      preferredHostHandle: 'realhost',
    });

    expect(result.cloned).toBe(true);
    expect(result.hasTranscript).toBe(true);
    expect(result.partCount).toBe(2);
    expect(result.copiedBytes).toBe(36);

    // Recipient gets their own isolated R2 keys under canonical `u/<userId>/spaces/<spaceId>/`
    const newId = result.spaceId!;
    expect(store.get(`u/user-b/spaces/${newId}/part_1.m4a`)?.data).toBe('AUDIO-PART-1-BYTES');
    expect(store.get(`u/user-b/spaces/${newId}/part_2.m4a`)?.data).toBe('AUDIO-PART-2-BYTES');
    const clonedTr = store.get(`u/user-b/spaces/${newId}/transcript.json`)?.data || '';
    expect(clonedTr).toContain('Speaker 1');
    expect(clonedTr).not.toContain('User A Private Name');

    // Uses fresh public title instead of donor's potentially edited title
    const spaceInsert = executed.find(e => e.sql.includes('INSERT INTO spaces'));
    expect(spaceInsert?.params).toContain('Fresh Public Title');
    expect(spaceInsert?.params).toContain('realhost');
  });

  it('cleans up partial R2 copies and releases quota if a donor part is missing in R2', async () => {
    const { r2, deletedKeys } = createFakeR2({
      'u/user-a/spaces/donor-space/part_1.m4a': { data: 'PART-1', contentType: 'audio/mp4' },
      // part_2 intentionally missing!
    });

    const { db, executed } = createMockDb({
      all: sql => {
        if (sql.includes('FROM spaces')) {
          return [{ id: 'donor-space', user_id: 'user-a', title: 'Test', host_handle: '', recorded_at: '2026-12-20T00:00:00Z', duration_sec: 120, transcript_r2_key: null, total_bytes: 12 }];
        }
        if (sql.includes('FROM space_parts')) {
          return [
            { part_number: 1, label: 'Part 1', r2_key: 'u/user-a/spaces/donor-space/part_1.m4a', mime_type: 'audio/mp4', size_bytes: 6, etag: null, duration_sec: 60, start_sec: 0, end_sec: 60, is_archive_only: 0 },
            { part_number: 2, label: 'Part 2', r2_key: 'u/user-a/spaces/donor-space/part_2.m4a', mime_type: 'audio/mp4', size_bytes: 6, etag: null, duration_sec: 60, start_sec: 60, end_sec: 120, is_archive_only: 0 },
          ];
        }
        return [];
      },
      first: sql => {
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 12, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 12, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
    });

    const res = await tryInstantClonePublicSpace({
      env: { CLOUD_DB: db, CLOUD_R2: r2 },
      origin: 'https://spacepipe.app',
      userId: 'user-b',
      sourceId: 'xspace:1MELZdQvPOEOlk',
      sourceUrl: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
    });

    expect(res.cloned).toBe(false);
    expect(deletedKeys.length).toBe(1);
    expect(deletedKeys[0]).toMatch(/^u\/user-b\/spaces\/.+\/part_1\.m4a$/);
    // Quota reservation was released back cleanly
    expect(executed.some(e => e.sql.includes('storage_bytes_reserved = MAX(0, storage_bytes_reserved - ?)'))).toBe(true);
  });

  it('reuses cached sanitized transcript inside enqueueCloudTranscription without calling Modal GPU', async () => {
    const donorTranscript = JSON.stringify({
      speakerNames: { 'Speaker 2': 'Private Alias' },
      segments: [{ start: 1, end: 5, speaker: 'Private Alias', raw_speaker: 'Speaker 2', text: 'Cached speech' }],
    });
    const { r2, store } = createFakeR2({
      'u/user-a/spaces/donor-1/transcript.json': { data: donorTranscript, contentType: 'application/json' },
    });

    const { db } = createMockDb({
      all: sql => {
        if (sql.includes('FROM spaces')) {
          return [{ id: 'donor-1', transcript_r2_key: 'u/user-a/spaces/donor-1/transcript.json', duration_sec: 1200 }];
        }
        return [];
      },
      first: () => null,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const trRes = await enqueueCloudTranscription({
        env: {
          CLOUD_DB: db,
          CLOUD_R2: r2,
          INGEST_WORKER_URL: 'https://example-modal.run',
          INGEST_WORKER_SECRET: 'test-secret',
        },
        origin: 'https://spacepipe.app',
        userId: 'user-b',
        space: {
          id: 'space-b',
          source_id: 'xspace:1MELZdQvPOEOlk',
          duration_sec: 1200,
          status: 'ready',
          audio_cleared_at: null,
        },
        parts: [{ part_number: 1, r2_key: 'u/user-b/spaces/space-b/part_1.m4a', start_sec: 0, duration_sec: 1200 }],
      });

      expect(trRes.ok).toBe(true);
      expect(trRes.cloned).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      const saved = store.get('u/user-b/spaces/space-b/transcript.json')?.data || '';
      expect(saved).toContain('Cached speech');
      expect(saved).toContain('Speaker 2');
      expect(saved).not.toContain('Private Alias');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('skips transcript cache cloning for local uploads (null source_id)', async () => {
    const { r2 } = createFakeR2();
    const { db } = createMockDb({});
    const res = await tryCloneTranscriptFromCache({
      env: { CLOUD_DB: db, CLOUD_R2: r2 },
      userId: 'user-b',
      spaceId: 'local-space',
      sourceId: null,
    });
    expect(res.cloned).toBe(false);
  });

  it('skips inserting a duplicate ready job if a concurrent write already set transcript_r2_key', async () => {
    const donorTranscript = JSON.stringify({
      segments: [{ start: 0, end: 2, speaker: 'Speaker 1', raw_speaker: 'Speaker 1', text: 'Hi' }],
    });
    const { r2 } = createFakeR2({
      'u/user-a/spaces/donor-1/transcript.json': { data: donorTranscript, contentType: 'application/json' },
    });
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const db: D1DatabaseLike = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            bound = values;
            return stmt;
          },
          async first() {
            executed.push({ sql, params: bound });
            return null;
          },
          async all<T>() {
            executed.push({ sql, params: bound });
            if (sql.includes('FROM spaces')) {
              return {
                results: [{ id: 'donor-1', transcript_r2_key: 'u/user-a/spaces/donor-1/transcript.json', duration_sec: 60 }] as T[],
                success: true,
              };
            }
            return { results: [] as T[], success: true };
          },
          async run() {
            executed.push({ sql, params: bound });
            if (sql.includes('UPDATE spaces')) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            return { results: [], success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch() {
        return [];
      },
    };

    const res = await tryCloneTranscriptFromCache({
      env: { CLOUD_DB: db, CLOUD_R2: r2 },
      userId: 'user-b',
      spaceId: 'space-b',
      sourceId: 'xspace:1MELZdQvPOEOlk',
    });

    expect(res.cloned).toBe(false);
    expect(executed.some(e => e.sql.includes('INSERT INTO ingest_jobs'))).toBe(false);
  });

  it('rejects malformed segment entries and drops non-object word entries when sanitizing', () => {
    expect(
      sanitizeTranscriptForClone(JSON.stringify({ segments: [null, { start: 0, end: 1, text: 'Hi' }] }))
    ).toBeNull();
    expect(
      sanitizeTranscriptForClone(JSON.stringify({ segments: ['bad'] }))
    ).toBeNull();

    const cleaned = sanitizeTranscriptForClone(
      JSON.stringify({
        segments: [
          {
            start: 0,
            end: 2,
            speaker: 'Private',
            raw_speaker: 'Speaker 1',
            text: 'Hello',
            words: [null, 'junk', { word: 'Hello', start: 0, end: 1, speaker: 'Private' }],
          },
        ],
      })
    );
    expect(cleaned).toBeTruthy();
    const parsed = JSON.parse(cleaned!);
    expect(parsed.segments[0].words).toEqual([{ word: 'Hello', start: 0, end: 1, speaker: 'Speaker 1' }]);
  });

  it('still reports cloned transcript success when ingest_jobs telemetry insert throws', async () => {
    const donorTranscript = JSON.stringify({
      segments: [{ start: 0, end: 2, speaker: 'Speaker 1', raw_speaker: 'Speaker 1', text: 'Saved' }],
    });
    const { r2 } = createFakeR2({
      'u/user-a/spaces/donor-1/transcript.json': { data: donorTranscript, contentType: 'application/json' },
    });

    const db: D1DatabaseLike = {
      prepare(sql: string) {
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            return null;
          },
          async all<T>() {
            if (sql.includes('FROM spaces')) {
              return {
                results: [
                  {
                    id: 'donor-1',
                    user_id: 'user-a',
                    transcript_r2_key: 'u/user-a/spaces/donor-1/transcript.json',
                    duration_sec: Number.NaN,
                  },
                ] as T[],
                success: true,
              };
            }
            return { results: [] as T[], success: true };
          },
          async run() {
            if (sql.includes('INSERT INTO ingest_jobs')) {
              throw new Error('telemetry write blip');
            }
            return { results: [], success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch() {
        return [];
      },
    };

    const res = await tryCloneTranscriptFromCache({
      env: { CLOUD_DB: db, CLOUD_R2: r2 },
      userId: 'user-b',
      spaceId: 'space-b',
      sourceId: 'xspace:1MELZdQvPOEOlk',
    });

    expect(res.cloned).toBe(true);
    expect(res.transcriptKey).toBe('u/user-b/spaces/space-b/transcript.json');
  });

  it('skips donor Spaces whose part R2 key escapes the donor prefix without reserving quota', async () => {
    const { r2 } = createFakeR2({
      'u/other-user/spaces/secret/part_1.m4a': { data: 'SECRET', contentType: 'audio/mp4' },
    });

    const { db, executed } = createMockDb({
      all: sql => {
        if (sql.includes('FROM spaces')) {
          return [
            {
              id: 'donor-bad',
              user_id: 'user-a',
              title: 'Bad Donor',
              host_handle: '',
              recorded_at: '2026-12-20T00:00:00Z',
              duration_sec: 120,
              transcript_r2_key: null,
              total_bytes: 6,
            },
          ];
        }
        if (sql.includes('FROM space_parts')) {
          return [
            {
              part_number: 1,
              label: 'Part 1',
              r2_key: 'u/other-user/spaces/secret/part_1.m4a',
              mime_type: 'audio/mp4',
              size_bytes: 6,
              etag: null,
              duration_sec: 120,
              start_sec: 0,
              end_sec: 120,
              is_archive_only: 0,
            },
          ];
        }
        return [];
      },
    });

    const res = await tryInstantClonePublicSpace({
      env: { CLOUD_DB: db, CLOUD_R2: r2 },
      origin: 'https://spacepipe.app',
      userId: 'user-b',
      sourceId: 'xspace:1MELZdQvPOEOlk',
      sourceUrl: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
    });

    expect(res.cloned).toBe(false);
    expect(executed.some(e => e.sql.includes('storage_bytes_reserved = storage_bytes_reserved +'))).toBe(false);
  });

  it('deduplicates colliding donor part_number values and sanitizes non-finite durations', async () => {
    const { r2, store } = createFakeR2({
      'u/user-a/spaces/donor-dup/part_1a.m4a': { data: 'PART-A', contentType: 'audio/mp4' },
      'u/user-a/spaces/donor-dup/part_1b.m4a': { data: 'PART-B', contentType: 'audio/mp4' },
    });

    const { db, executed } = createMockDb({
      all: sql => {
        if (sql.includes('FROM spaces')) {
          return [
            {
              id: 'donor-dup',
              user_id: 'user-a',
              title: 'Dup Donor',
              host_handle: '',
              recorded_at: '2026-12-20T00:00:00Z',
              duration_sec: Number.POSITIVE_INFINITY,
              transcript_r2_key: null,
              total_bytes: 12,
            },
          ];
        }
        if (sql.includes('FROM space_parts')) {
          return [
            {
              part_number: 1,
              label: 'Part 1',
              r2_key: 'u/user-a/spaces/donor-dup/part_1a.m4a',
              mime_type: 'audio/mp4',
              size_bytes: 6,
              etag: null,
              duration_sec: Number.NaN,
              start_sec: -10,
              end_sec: Number.POSITIVE_INFINITY,
              is_archive_only: 0,
            },
            {
              part_number: 1,
              label: 'Part 2',
              r2_key: 'u/user-a/spaces/donor-dup/part_1b.m4a',
              mime_type: 'audio/mp4',
              size_bytes: 6,
              etag: null,
              duration_sec: 60,
              start_sec: 60,
              end_sec: 120,
              is_archive_only: 0,
            },
          ];
        }
        return [];
      },
      first: sql => {
        if (sql.includes('FROM users')) {
          return { storage_bytes_used: 0, storage_bytes_reserved: 12, storage_quota_bytes: 1_099_511_627_776 };
        }
        if (sql.includes('FROM global_stats')) {
          return { total_bytes_used: 0, total_bytes_reserved: 12, global_quota_bytes: 109_951_162_777_600 };
        }
        return null;
      },
    });

    const res = await tryInstantClonePublicSpace({
      env: { CLOUD_DB: db, CLOUD_R2: r2 },
      origin: 'https://spacepipe.app',
      userId: 'user-b',
      sourceId: 'xspace:1MELZdQvPOEOlk',
      sourceUrl: 'https://x.com/i/spaces/1MELZdQvPOEOlk',
    });

    expect(res.cloned).toBe(true);
    expect(store.get(`u/user-b/spaces/${res.spaceId}/part_1.m4a`)?.data).toBe('PART-A');
    expect(store.get(`u/user-b/spaces/${res.spaceId}/part_2.m4a`)?.data).toBe('PART-B');

    const spaceInsert = executed.find(e => e.sql.includes('INSERT INTO spaces'));
    expect(spaceInsert?.params[7]).toBe(0);
    const partInserts = executed.filter(e => e.sql.includes('INSERT INTO space_parts'));
    expect(partInserts[0].params[9]).toBe(0);
    expect(partInserts[0].params[10]).toBe(0);
    expect(partInserts[0].params[11]).toBeNull();
  });
});
