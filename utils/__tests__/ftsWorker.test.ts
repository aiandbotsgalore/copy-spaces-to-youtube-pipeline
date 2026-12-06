import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  sanitizeFTS5Query,
  initDB,
  batchIngest,
  batchIngestEpisodes,
  searchTurns,
  deleteEpisode,
} from '../../workers/fts-worker';
import { SearchWorkerClient } from '../searchWorker';

describe('SQLite WASM FTS5 Full-Text Search Worker Engine', () => {
  describe('Query Sanitization', () => {
    it('handles empty query', () => {
      expect(sanitizeFTS5Query('')).toBe('');
      expect(sanitizeFTS5Query('   ')).toBe('');
      expect(sanitizeFTS5Query('!@#$%^&*()')).toBe('');
    });

    it('strips handles like @user and wraps terms in quotes with prefix wildcard', () => {
      const sanitized = sanitizeFTS5Query('@logan whistleblower');
      expect(sanitized).toBe('"logan"* "whistleblower"*');
    });

    it('strips timestamps and colons that break FTS5 grammar', () => {
      const sanitized = sanitizeFTS5Query('12:34:56 speaker: hello!');
      expect(sanitized).toBe('"12"* "34"* "56"* "speaker"* "hello"*');
    });

    it('preserves unicode characters and diacritics', () => {
      const sanitized = sanitizeFTS5Query('café résumé naïve');
      expect(sanitized).toBe('"café"* "résumé"* "naïve"*');
    });
  });

  describe('Database Operations', () => {
    beforeAll(async () => {
      await initDB();
    });

    it('initializes DB schema and ingests turns in batch transaction', () => {
      const turns = [
        { turn_id: 't1', episode_id: 'ep1', speaker: 'Logan', text: 'Welcome to SpacePipe Studio podcast archiving.', start_time: 1.0, end_time: 5.0 },
        { turn_id: 't2', episode_id: 'ep1', speaker: 'Angela', text: 'We are discussing UFO whistleblower testimonies and radar evidence.', start_time: 5.5, end_time: 12.0 },
        { turn_id: 't3', episode_id: 'ep2', speaker: 'Logan', text: 'Another episode about artificial intelligence and web workers.', start_time: 0.0, end_time: 4.2 },
      ];

      const count = batchIngest(turns, 'ep1');
      expect(count).toBe(3);
    });

    it('executes BM25 ranked search across indexed turns', () => {
      const results = searchTurns({ query: 'whistleblower' });
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].speaker).toBe('Angela');
      expect(results[0].text).toContain('whistleblower');
      expect(typeof results[0].rank).toBe('number');
      expect(results[0].startSec).toBe(5.5);
    });

    it('filters search by episodeId', () => {
      const resultsEp1 = searchTurns({ query: 'SpacePipe', episodeId: 'ep1' });
      expect(resultsEp1.length).toBe(1);
      expect(resultsEp1[0].turn_id).toBe('t1');

      const resultsEp2 = searchTurns({ query: 'SpacePipe', episodeId: 'ep2' });
      expect(resultsEp2.length).toBe(0);
    });

    it('filters search by speaker with exact normalized matching', () => {
      const results = searchTurns({ query: 'SpacePipe', speaker: 'Logan' });
      expect(results.length).toBe(1);
      expect(results[0].speaker).toBe('Logan');

      // Case-insensitive and whitespace tolerant
      const resultsCase = searchTurns({ query: 'SpacePipe', speaker: '  logan  ' });
      expect(resultsCase.length).toBe(1);

      // Rejects substring match
      const resultsSub = searchTurns({ query: 'SpacePipe', speaker: 'Log' });
      expect(resultsSub.length).toBe(0);

      // Rejects extended name match
      const resultsExt = searchTurns({ query: 'SpacePipe', speaker: 'Logan Smith' });
      expect(resultsExt.length).toBe(0);

      const noMatch = searchTurns({ query: 'SpacePipe', speaker: 'Angela' });
      expect(noMatch.length).toBe(0);
    });

    it('deletes episode turns cleanly', () => {
      deleteEpisode('ep1');
      const results = searchTurns({ query: 'whistleblower' });
      expect(results.length).toBe(0);

      // ep2 should still exist
      const resultsEp2 = searchTurns({ query: 'intelligence' });
      expect(resultsEp2.length).toBe(1);
      expect(resultsEp2[0].speaker).toBe('Logan');
    });

    it('batch ingests episodes with nested segments', () => {
      const episodes = [
        {
          release_id: 101,
          release_tag: 'tag-101',
          segments: [
            { speaker: 'Sav', text: 'This is a test segment for full pipeline verification.', start: 10, end: 20 },
            { speaker: 'Deacon', text: 'Acknowledged, audio synchronized and ready.', start: 21, end: 30 },
          ],
        },
      ];

      const count = batchIngestEpisodes(episodes);
      expect(count).toBe(2);

      const searchRes = searchTurns({ query: 'pipeline' });
      expect(searchRes.length).toBe(1);
      expect(searchRes[0].speaker).toBe('Sav');
      expect(searchRes[0].release_tag).toBe('101');
    });

    it('filters by categoryKeywords and mentionKeywords even when query is empty', () => {
      batchIngest(
        [
          {
            turn_id: 'cat1',
            episode_id: 'ep_cat',
            speaker: 'Angela',
            text: 'Logan called the police about the warrant last night.',
            start_time: 10,
            end_time: 15,
          },
          {
            turn_id: 'cat2',
            episode_id: 'ep_cat',
            speaker: 'Deacon',
            text: 'We talked about gardening and weather.',
            start_time: 20,
            end_time: 25,
          },
        ],
        'ep_cat'
      );

      const catOnly = searchTurns({
        query: '',
        episodeId: 'ep_cat',
        categoryKeywords: ['police', 'warrant'],
      });
      expect(catOnly.map(r => r.turn_id)).toEqual(['cat1']);

      const mentionOnly = searchTurns({
        query: '',
        episodeId: 'ep_cat',
        mentionKeywords: ['logan'],
        mentionId: 'LOGAN',
      });
      expect(mentionOnly.map(r => r.turn_id)).toEqual(['cat1']);

      const combinedNoMatch = searchTurns({
        query: '',
        episodeId: 'ep_cat',
        categoryKeywords: ['gardening'],
        mentionKeywords: ['logan'],
      });
      expect(combinedNoMatch).toEqual([]);

      deleteEpisode('ep_cat');
    });
  });

  describe('SearchWorkerClient', () => {
    it('forwards category/mention filters and resolves to [] on worker ERROR messages', async () => {
      const posted: any[] = [];
      let activeWorker: any = null;

      class FakeWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: ErrorEvent) => void) | null = null;
        postMessage = vi.fn((msg: any) => {
          posted.push(msg);
        });
        terminate = vi.fn();
        constructor() {
          activeWorker = this;
        }
      }

      const prevWindow = (globalThis as any).window;
      const prevWorker = (globalThis as any).Worker;
      (globalThis as any).window = {};
      (globalThis as any).Worker = FakeWorker;

      try {
        const client = new SearchWorkerClient();
        expect(client.isAvailable()).toBe(true);

        const p = client.search({
          query: 'tunnels',
          speakerFilter: 'Angela',
          categoryKeywords: ['police', 'warrant'],
          mentionKeywords: ['logan'],
          mentionId: 'LOGAN',
        });

        const searchMsg = posted.find(m => m.type === 'SEARCH');
        expect(searchMsg).toMatchObject({
          type: 'SEARCH',
          query: 'tunnels',
          speaker: 'Angela',
          categoryKeywords: ['police', 'warrant'],
          mentionKeywords: ['logan'],
          mentionId: 'LOGAN',
        });

        activeWorker.onmessage?.({
          data: { type: 'ERROR', id: searchMsg.id, error: 'SQLITE_ERROR: boom' },
        } as MessageEvent);

        await expect(p).resolves.toEqual([]);
        client.terminate();
      } finally {
        (globalThis as any).window = prevWindow;
        (globalThis as any).Worker = prevWorker;
      }
    });
  });
});
