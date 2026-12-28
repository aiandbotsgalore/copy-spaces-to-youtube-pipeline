import { describe, expect, it } from 'vitest';
import { getGlobalResultAirDate, sortGlobalSearchResults } from '../globalSearchSort';
import type { GlobalSearchResult, EpisodeSummary } from '../transcriptData';

function makeHit(overrides: Partial<GlobalSearchResult> & { start?: number } = {}): GlobalSearchResult {
  const { start = 10, ...rest } = overrides;
  return {
    release_id: 1,
    release_tag: '20261015_1abc',
    title: 'Sample Episode',
    published_at: '2026-12-20T10:00:00Z',
    audio_url: 'https://example.com/a.m4a',
    segmentIndex: 0,
    segment: {
      start,
      end: start + 5,
      speaker: 'Speaker 1',
      text: 'Lattice test mention',
    },
    ...rest,
  };
}

describe('globalSearchSort', () => {
  it('resolves original episode air date from summaryIndex episode_date before published_at', () => {
    const summaryMap = new Map<string | number, EpisodeSummary>([
      [
        'backfilled_space_tag',
        {
          release_id: 99,
          release_tag: 'backfilled_space_tag',
          title: 'Backfilled Space',
          published_at: '2026-12-25T10:00:00Z',
          episode_date: '2026-08-14',
          audio_url: '',
          segment_count: 10,
          speakers: [],
        },
      ],
    ]);
    const hit = makeHit({
      release_id: 99,
      release_tag: 'backfilled_space_tag',
      published_at: '2026-12-25T10:00:00Z',
    });
    const info = getGlobalResultAirDate(hit, summaryMap);
    expect(info.rawDateStr).toBe('2026-08-14');
    expect(info.displayDate).toBe('Aug 14, 2026');

    const titlePrefixHit = makeHit({
      release_id: 100,
      release_tag: 'haunted_hump_day',
      title: '20260217 1vAxRvZrEPaxl Haunted Hump Day',
      published_at: '',
    });
    expect(getGlobalResultAirDate(titlePrefixHit).displayDate).toBe('Feb 17, 2026');
  });

  it('sorts newest and oldest by original air date while keeping turns chronological within an episode', () => {
    const oldEpLateTurn = makeHit({ release_id: 1, release_tag: '20260901_old', start: 420 });
    const oldEpEarlyTurn = makeHit({ release_id: 1, release_tag: '20260901_old', start: 35 });
    const newEp = makeHit({ release_id: 2, release_tag: '20261224_new', start: 100 });
    const midEp = makeHit({ release_id: 3, release_tag: '20261110_mid', start: 50 });

    const input = [midEp, oldEpLateTurn, newEp, oldEpEarlyTurn];
    const getMs = (r: GlobalSearchResult) => getGlobalResultAirDate(r).timestampMs;

    // Relevance preserves input order
    expect(sortGlobalSearchResults(input, 'relevance', getMs)).toBe(input);

    // Newest air date first; within same episode, earlier timestamp first
    const newest = sortGlobalSearchResults(input, 'air-date-desc', getMs);
    expect(newest.map(r => `${r.release_tag}@${r.segment.start}`)).toEqual([
      '20261224_new@100',
      '20261110_mid@50',
      '20260901_old@35',
      '20260901_old@420',
    ]);

    // Oldest air date first; within same episode, earlier timestamp first
    const oldest = sortGlobalSearchResults(input, 'air-date-asc', getMs);
    expect(oldest.map(r => `${r.release_tag}@${r.segment.start}`)).toEqual([
      '20260901_old@35',
      '20260901_old@420',
      '20261110_mid@50',
      '20261224_new@100',
    ]);
  });
});
