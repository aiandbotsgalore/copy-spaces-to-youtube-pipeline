import { describe, it, expect } from 'vitest';
import {
  toStitchedAudioParts,
  buildAiHitLookup,
  resolveThreadAiTag,
  formatCitation,
  detectFilterConflict,
  exportBookmarksMarkdown,
  type LoganThread,
  type LoganAiTag,
  type LoganFilterState,
} from '../loganMentions';

describe('loganMentions utilities', () => {
  it('maps snake_case audio_parts to camelCase StitchedAudioPart cleanly', () => {
    const mapped = toStitchedAudioParts([
      {
        part: 1,
        label: 'Part 1',
        audio_url: 'https://example.com/p1.mp3',
        start_sec: 0,
        end_sec: 36000,
        duration_sec: 36000,
      },
      {
        part: 2,
        label: 'Part 2',
        audio_url: 'https://example.com/p2.mp3',
        start_sec: 36000,
        end_sec: null,
        duration_sec: 18000,
      },
    ]);
    expect(mapped).toEqual([
      {
        partNumber: 1,
        label: 'Part 1',
        audioUrl: 'https://example.com/p1.mp3',
        startSec: 0,
        endSec: 36000,
        durationSec: 36000,
      },
      {
        partNumber: 2,
        label: 'Part 2',
        audioUrl: 'https://example.com/p2.mp3',
        startSec: 36000,
        endSec: null,
        durationSec: 18000,
      },
    ]);
  });

  it('resolves AI tags even after thread boundary shifts via member hit keys', () => {
    const tags: Record<string, LoganAiTag> = {
      '20260714_ep1:9000': {
        r: 'about_logan',
        t: 'gossip',
        s: 'Talked about Logan behind the scenes.',
        hk: ['20260714_ep1:10000', '20260714_ep1:15000'],
      },
    };
    const lookup = buildAiHitLookup(tags);
    const regroupedThread: LoganThread = {
      id: '20260714_ep1:10000',
      ep: '20260714_ep1',
      m: '2026-07',
      p: '2026-07-14T20:00:00Z',
      r: 'absent_named_roster',
      s: 10,
      e: 15,
      sp: ['Angela'],
      sf: false,
      gr: false,
      h: [{ k: '20260714_ep1:10000', i: 4, s: 10, e: 15, sp: 'Angela', tx: 'Logan said...', sf: false }],
    };

    const resolved = resolveThreadAiTag(regroupedThread, tags, lookup);
    expect(resolved?.t).toBe('gossip');
    expect(resolved?.s).toBe('Talked about Logan behind the scenes.');
  });

  it('detects contradictory room + speaker filters', () => {
    const filters: LoganFilterState = {
      month: 'ALL',
      room: 'absent_named_roster',
      relation: 'all',
      tone: 'all',
      speaker: 'Logan',
      hideSelf: false,
      hideGreetings: true,
      starredOnly: false,
      search: '',
      dateFrom: '',
      dateTo: '',
      sortOrder: 'oldest',
      viewMode: 'threads',
    };
    const msg = detectFilterConflict(filters, 100, 0);
    expect(msg).toContain('Rooms Without Logan');
  });

  it('formats citations and exports chronological Markdown bookmarks', () => {
    const cite = formatCitation('2026-07-14T20:00:00Z', 3725, 'Angela', 'Late Space', 'Logan did this.');
    expect(cite).toBe('[2026-07-14 01:02:05] Angela (Late Space): "Logan did this."');

    const md = exportBookmarksMarkdown(
      {
        '20260714_ep1:10000': {
          hitKey: '20260714_ep1:10000',
          episodeTag: '20260714_ep1',
          startSec: 10,
          speaker: 'Angela',
          quote: 'Logan did this.',
          note: 'Key moment',
          savedAt: '2026-12-10T00:00:00Z',
        },
      },
      {
        '20260714_ep1': {
          t: 'Late Space',
          p: '2026-07-14T20:00:00Z',
          a: 'https://example.com/ep1.mp3',
          r: 'absent_named_roster',
          n: 100,
        },
      }
    );
    expect(md).toContain('2026-07-14 • 00:00:10 — Angela');
    expect(md).toContain('Key moment');
  });
});
