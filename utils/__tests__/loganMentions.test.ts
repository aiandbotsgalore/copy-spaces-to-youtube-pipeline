import { describe, it, expect } from 'vitest';
import {
  toStitchedAudioParts,
  buildAiHitLookup,
  resolveThreadAiTag,
  getDisplayAiSummary,
  getContextAwareAudioRange,
  filterAndSortThreads,
  formatCitation,
  detectFilterConflict,
  exportBookmarksMarkdown,
  exportMentionsText,
  buildMentionsExportFilename,
  isThreadStarred,
  type LoganThread,
  type LoganAiTag,
  type LoganFilterState,
  type LoganBookmark,
  type LoganEpisodeMeta,
} from '../loganMentions';

const BASE_FILTERS: LoganFilterState = {
  month: 'PRIORITY',
  room: 'all',
  relation: 'all',
  tone: 'all',
  category: 'all',
  refType: 'all',
  speaker: 'ALL',
  hideSelf: true,
  hideGreetings: true,
  starredOnly: false,
  search: '',
  searchAllArchive: true,
  dateFrom: '',
  dateTo: '',
  sortOrder: 'oldest',
  viewMode: 'threads',
};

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

  it('resolves AI tags via hit keys and giant-block parent aliases, and rejects broken summaries', () => {
    const tags: Record<string, LoganAiTag> = {
      '20260714_ep1:9000': {
        v: 2,
        r: 'about_logan',
        t: 'gossip',
        ref: 'direct_logan',
        c: ['relationships_people', 'past_events'],
        s: 'Angela discussed Logan behind the scenes.',
        hk: ['20260714_ep1:10000', '20260714_ep1:15000'],
      },
      '20260714_ep1:20000': {
        r: 'about_logan',
        t: 'casual_neutral',
        s: 'No mention of Logan in this excerpt.',
        hk: ['20260714_ep1:20000'],
      },
    };
    const lookup = buildAiHitLookup(tags);
    const splitThread: LoganThread = {
      id: '20260714_ep1:10000:m1',
      ep: '20260714_ep1',
      m: '2026-07',
      p: '2026-07-14T20:00:00Z',
      r: 'absent_named_roster',
      s: 10,
      e: 15,
      sp: ['Angela'],
      sf: false,
      gr: false,
      h: [{ k: '20260714_ep1:10000:m1', pk: '20260714_ep1:10000', i: 4, s: 10, e: 15, sp: 'Angela', tx: 'Logan said...', sf: false }],
    };

    const resolved = resolveThreadAiTag(splitThread, tags, lookup);
    expect(resolved?.t).toBe('gossip');
    expect(getDisplayAiSummary(resolved)).toBe('Angela discussed Logan behind the scenes.');
    expect(getDisplayAiSummary(tags['20260714_ep1:20000'])).toBe('');

    const bookmarks: Record<string, LoganBookmark> = {
      '20260714_ep1:10000': {
        hitKey: '20260714_ep1:10000',
        episodeTag: '20260714_ep1',
        startSec: 10,
        speaker: 'Angela',
        quote: 'Logan said...',
        note: 'Important fundraiser mention',
        savedAt: '2026-12-10T00:00:00Z',
      },
    };
    expect(isThreadStarred(splitThread, bookmarks)).toBe(true);
  });

  it('searches across context, summaries, categories, and personal notes while keeping room filter independent', () => {
    const episodes: Record<string, LoganEpisodeMeta> = {
      ep1: { t: 'Late Night Space', p: '2026-07-14T20:00:00Z', a: 'https://example.com/1.mp3', r: 'absent_named_roster', n: 50 },
      ep2: { t: 'Morning Recap', p: '2026-08-01T10:00:00Z', a: 'https://example.com/2.mp3', r: 'logan_present', n: 50 },
    };
    const threads: LoganThread[] = [
      {
        id: 'ep1:10000',
        ep: 'ep1',
        m: '2026-07',
        p: '2026-07-14T20:00:00Z',
        r: 'absent_named_roster',
        s: 10,
        e: 18,
        as: 7,
        ae: 22,
        sp: ['Angela'],
        sf: false,
        gr: false,
        px: [{ i: 3, s: 7, e: 9.5, sp: 'Sav', tx: 'Remember the eviction fundraiser?' }],
        h: [{ k: 'ep1:10000', i: 4, s: 10, e: 18, sp: 'Angela', tx: 'Logan never replied.', sf: false }],
      },
      {
        id: 'ep2:20000',
        ep: 'ep2',
        m: '2026-08',
        p: '2026-08-01T10:00:00Z',
        r: 'logan_present',
        s: 20,
        e: 25,
        sp: ['Shane'],
        sf: false,
        gr: false,
        h: [{ k: 'ep2:20000', i: 8, s: 20, e: 25, sp: 'Shane', tx: 'Logan handled the eviction fundraiser.', sf: false }],
      },
    ];
    const tags: Record<string, LoganAiTag> = {
      'ep1:10000': {
        v: 2,
        r: 'about_logan',
        t: 'accusation',
        ref: 'direct_logan',
        c: ['allegation_accusation', 'contradiction_shift'],
        s: 'Angela claims Logan did not reply.',
        hk: ['ep1:10000'],
      },
    };
    const lookup = buildAiHitLookup(tags);
    const bookmarks: Record<string, LoganBookmark> = {
      'ep1:10000': {
        hitKey: 'ep1:10000',
        episodeTag: 'ep1',
        startSec: 10,
        speaker: 'Angela',
        quote: 'Logan never replied.',
        note: 'Verify receipts',
        savedAt: '2026-12-10T00:00:00Z',
      },
    };

    // Global search matches surrounding context ("eviction") AND stays constrained by room filter
    const resRoom = filterAndSortThreads(
      threads,
      { ...BASE_FILTERS, month: '2026-08', room: 'absent_named_roster', search: 'eviction', searchAllArchive: true },
      episodes,
      tags,
      lookup,
      bookmarks
    );
    expect(resRoom.totalConversations).toBe(1);
    expect(resRoom.threads[0].id).toBe('ep1:10000');

    // Search matches personal note ("receipts") + investigative category ("contradiction")
    const resNote = filterAndSortThreads(
      threads,
      { ...BASE_FILTERS, search: 'receipts contradiction', searchAllArchive: true },
      episodes,
      tags,
      lookup,
      bookmarks
    );
    expect(resNote.totalConversations).toBe(1);
    expect(getContextAwareAudioRange(threads[0])).toEqual({ startSec: 7, endSec: 22 });
  });

  it('detects contradictory room + speaker filters', () => {
    const filters: LoganFilterState = {
      ...BASE_FILTERS,
      month: 'ALL',
      room: 'absent_named_roster',
      speaker: 'Logan',
      hideSelf: false,
    };
    const msg = detectFilterConflict(filters, 100, 0);
    expect(msg).toContain('Not in Speaker List');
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

  it('exports all visible mentions as structured plain text with context, summaries, notes, and speaker overrides', () => {
    const episodes: Record<string, LoganEpisodeMeta> = {
      ep1: {
        t: 'Late Night Space',
        p: '2026-07-14T20:00:00Z',
        a: 'https://example.com/1.mp3',
        r: 'absent_named_roster',
        n: 50,
      },
    };
    const threads: LoganThread[] = [
      {
        id: 'ep1:10000',
        ep: 'ep1',
        m: '2026-07',
        p: '2026-07-14T20:00:00Z',
        r: 'absent_named_roster',
        s: 10,
        e: 25,
        sp: ['Speaker 1', 'Logan'],
        sf: false,
        gr: false,
        apx: true,
        px: [{ i: 3, s: 7, e: 9.5, sp: 'Sav', tx: 'Remember the fundraiser?' }],
        nx: [{ i: 6, s: 26, e: 29, sp: 'Sav', tx: 'That is wild.' }],
        h: [
          { k: 'ep1:10000', i: 4, s: 10, e: 18, sp: 'Speaker 1', tx: 'Logan never replied to anyone.', sf: false },
          { k: 'ep1:19000', i: 5, s: 19, e: 25, sp: 'Logan', tx: 'I am Logan and I did.', sf: true },
        ],
      },
    ];
    const tags: Record<string, LoganAiTag> = {
      'ep1:10000': {
        v: 2,
        r: 'about_logan',
        t: 'accusation',
        ref: 'direct_logan',
        c: ['allegation_accusation'],
        s: 'Angela claims Logan never replied.',
        hk: ['ep1:10000'],
      },
    };
    const lookup = buildAiHitLookup(tags);
    const bookmarks: Record<string, LoganBookmark> = {
      'ep1:10000': {
        hitKey: 'ep1:10000',
        episodeTag: 'ep1',
        startSec: 10,
        speaker: 'Speaker 1',
        quote: 'Logan never replied to anyone.',
        note: 'Check timestamps',
        savedAt: '2026-12-10T00:00:00Z',
      },
    };

    const fixedDate = new Date('2026-12-26T18:00:00.000Z');
    const txtThreads = exportMentionsText({
      threads,
      filters: { ...BASE_FILTERS, viewMode: 'threads' },
      episodes,
      aiTags: tags,
      aiHitLookup: lookup,
      bookmarks,
      resolveSpeaker: (_ep, raw) => (raw === 'Speaker 1' ? 'Angela' : raw),
      exportedAt: fixedDate,
    });

    expect(txtThreads).toContain('LOGAN TIMELINE — EXPORTED MENTIONS');
    expect(txtThreads).toContain('1 conversations · 2 mentions');
    expect(txtThreads).toContain('Episode: Late Night Space (ep1)');
    expect(txtThreads).toContain('[Approximate timing]');
    expect(txtThreads).toContain('Before — Sav: Remember the fundraiser?');
    expect(txtThreads).toContain('> [00:00:10] Angela: Logan never replied to anyone.');
    expect(txtThreads).toContain('> [00:00:19] Logan: I am Logan and I did.');
    expect(txtThreads).toContain('After — Sav: That is wild.');
    expect(txtThreads).toContain('Summary: Angela claims Logan never replied.');
    expect(txtThreads).toContain('Topics: Allegation / Accusation');
    expect(txtThreads).toContain('Note: Check timestamps');

    const txtLines = exportMentionsText({
      threads,
      filters: { ...BASE_FILTERS, viewMode: 'lines', hideSelf: true },
      episodes,
      aiTags: tags,
      aiHitLookup: lookup,
      bookmarks,
      resolveSpeaker: (_ep, raw) => (raw === 'Speaker 1' ? 'Angela' : raw),
      exportedAt: fixedDate,
    });

    expect(txtLines).toContain('1 mention lines across 1 conversations');
    expect(txtLines).toContain('> [00:00:10] Angela: Logan never replied to anyone.');
    expect(txtLines).not.toContain('I am Logan and I did.');

    expect(buildMentionsExportFilename(BASE_FILTERS, fixedDate)).toBe(
      'logan-timeline-not-in-speaker-list-2026-12-26.txt'
    );
    expect(
      buildMentionsExportFilename(
        { ...BASE_FILTERS, search: 'eviction fundraiser!', speaker: 'Angela' },
        fixedDate
      )
    ).toBe('logan-timeline-eviction-fundraiser-angela-2026-12-26.txt');
  });
});
