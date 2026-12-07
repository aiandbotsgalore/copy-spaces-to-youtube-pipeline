import { describe, expect, it } from 'vitest';
import { getClipRecordedDate } from '../dates';
import { clipBandsForRelease } from '../clipCatalog';
import { parseClipItem } from '../contracts/clipCatalog';
import { planAvatarStage, resolveClipReleaseTag } from '../avatarStage';
import { formatClipTimestamp, getClipEpisodeKey, getClipKey } from '../../components/clips/clipUtils';

describe('Canonical clip dates, linkage, and ordering helpers', () => {
  it('prefers explicit episode_date and release_tag for R2 clips and never falls back to Date.now()', () => {
    const r2WithMeta = getClipRecordedDate({
      release_tag: '20260918_1MJgNbdaAPlGL',
      episode_date: '2026-09-18',
      episode: 'LOGAN BLACK UNMASKED - WEAPONIZING WOMEN ON UFO X',
      file_path: 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/07m19s_Clip.mp3',
    });
    expect(r2WithMeta.rawDateStr).toBe('2026-09-18');
    expect(r2WithMeta.displayDate).toBe('Sep 18, 2026');
    expect(r2WithMeta.timestampMs).toBeGreaterThan(0);

    const r2FromTagOnly = getClipRecordedDate({
      release_tag: '20260217_1vAxRvZrEPaxl',
      episode: 'Haunted Hump Day',
      file_path: 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/01m10s_Clip.mp3',
    });
    expect(r2FromTagOnly.rawDateStr).toBe('2026-02-17');

    // Truly undated R2 clip must NOT return today's date
    const undated = getClipRecordedDate({
      episode: 'No Date In Title',
      file_path: 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/05m00s_Clip.mp3',
    });
    expect(undated.timestampMs).toBe(0);
    expect(undated.displayDate).toBe('Date Unknown');
  });

  it('matches R2-hosted clips in clipBandsForRelease via canonical release_tag', () => {
    const clip = parseClipItem({
      release_tag: '20261202_1XyMVdZbOrNWdZ',
      episode_date: '2026-12-02',
      episode: 'Biblical Cosmologist Tayler Vs Man',
      title: 'Debate Highlight',
      category: 'Passionate Rants',
      start_seconds: 1200,
      end_seconds: 1245,
      duration: 47.3,
      speakers: ['Logan'],
      viral_score: 9,
      reason: 'Heated exchange',
      transcript_snippet: 'Real quote here',
      file_path: 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/20m00s_Debate_Highlight.mp3',
    });
    expect(clip).not.toBeNull();
    expect(clip!.id).toBeTruthy();

    const bands = clipBandsForRelease([clip!], '20261202_1XyMVdZbOrNWdZ');
    expect(bands).toEqual([{ startSec: 1200, endSec: 1245, score: 9 }]);
    expect(clipBandsForRelease([clip!], '20261201_other')).toEqual([]);
  });

  it('resolves release tag directly and accounts for pre_roll_seconds in planAvatarStage', () => {
    expect(resolveClipReleaseTag({ release_tag: '20261205_abc', episode: 'Whatever' }, [])).toBe('20261205_abc');
    const stage = planAvatarStage(
      { speakers: ['Logan'], start_seconds: 100, end_seconds: 120, pre_roll_seconds: 1.5 },
      [{ speaker: 'Logan', start: 100, end: 110 }],
    );
    expect(stage.segments[0]).toEqual({ speaker: 'Logan', start: 1.5, end: 11.5 });
  });

  it('builds stable keys and formatted timestamps', () => {
    expect(getClipKey({ id: 'tag::1000_abc', title: 'Same Title' })).toBe('tag::1000_abc');
    expect(getClipEpisodeKey({ release_tag: '20260902_1abc', episode: 'Title' })).toBe('20260902_1abc');
    expect(formatClipTimestamp(65)).toBe('1:05');
    expect(formatClipTimestamp(3665)).toBe('1:01:05');
  });
});
