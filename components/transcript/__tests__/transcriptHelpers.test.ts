import { describe, it, expect } from 'vitest';
import {
  findActiveWordIndex,
  buildTranscriptExportSegments,
  formatTranscriptPlainText,
  buildClipMatcher,
  getErrorMessage,
} from '../transcriptHelpers';
import type { ParsedUtterance } from '../../../utils/transcriptData';
import type { ExtractedClip } from '../../../types';

describe('transcriptHelpers', () => {
  it('finds active word index accurately across boundaries', () => {
    const words = [
      { word: 'Hello', start: 10.0, end: 10.4 },
      { word: 'world', start: 10.5, end: 11.0 },
    ];
    expect(findActiveWordIndex([], 10.0, 10.2)).toBe(-1);
    expect(findActiveWordIndex(words, 9.8, 9.9)).toBe(0);
    expect(findActiveWordIndex(words, 9.8, 10.2)).toBe(0);
    expect(findActiveWordIndex(words, 9.8, 10.6)).toBe(1);
    expect(findActiveWordIndex(words, 9.8, 12.0)).toBe(1);
  });

  it('serializes export segments with cluster and per-turn human_verified attribution', () => {
    const utterances: ParsedUtterance[] = [
      {
        id: 'u1',
        rawStartSec: 10,
        rawEndSec: 12,
        startSec: 10,
        endSec: 12,
        startLabel: '00:10',
        endLabel: '00:12',
        rawSpeaker: 'Speaker 5',
        speaker: 'Danielle',
        text: 'First turn.',
        raw: '[00:10 - 00:12] Speaker 5: First turn.',
      },
      {
        id: 'u2',
        rawStartSec: 13,
        rawEndSec: 14,
        startSec: 13,
        endSec: 14,
        startLabel: '00:13',
        endLabel: '00:14',
        rawSpeaker: 'Speaker 5',
        speaker: 'Min',
        text: 'Second turn.',
        raw: '[00:13 - 00:14] Speaker 5: Second turn.',
      },
      {
        id: 'u3',
        rawStartSec: 15,
        rawEndSec: 17,
        startSec: 15,
        endSec: 17,
        startLabel: '00:15',
        endLabel: '00:17',
        rawSpeaker: 'Speaker 2',
        speaker: 'Speaker 2',
        text: 'Unedited turn.',
        raw: '[00:15 - 00:17] Speaker 2: Unedited turn.',
        confidence: 0.91,
      },
    ];

    const segs = buildTranscriptExportSegments(
      utterances,
      { 'Speaker 5': 'Danielle' },
      { 'Speaker 5': { name: 'Danielle', profileId: 'danielle_vp' } },
      { '13.00_14.00_Speaker 5': { name: 'Min', profileId: 'min_vp' } },
    );

    expect(segs[0].speaker_verified).toBe(true);
    expect(segs[0].attribution).toEqual({ method: 'human_verified', profile_id: 'danielle_vp' });
    expect(segs[1].speaker_verified).toBe(true);
    expect(segs[1].attribution).toEqual({ method: 'human_verified', profile_id: 'min_vp' });
    expect(segs[2].speaker_verified).toBeUndefined();
    expect(segs[2].confidence).toBe(0.91);

    expect(formatTranscriptPlainText(utterances.slice(0, 1))).toBe('[00:10 - 00:12] Danielle: First turn.');
  });

  it('matches extracted clips quickly by space_tag keywords or normalized quote prefix', () => {
    const clips: ExtractedClip[] = [
      {
        id: 'c1',
        filename: 'clip1.mp3',
        space_tag: '20261205_test',
        quote: 'Every single confidential message was recorded privately.',
      } as ExtractedClip,
    ];
    const matcher = buildClipMatcher(clips);
    expect(matcher.match('20261205_test', 'Yes, every single confidential message was recorded privately here.')?.id).toBe('c1');
    expect(matcher.match('other_tag', 'Every single confidential message was recorded privately.')?.id).toBe('c1');
    expect(matcher.match('20261205_test', 'Completely unrelated sentence')).toBeNull();
  });

  it('extracts safe error messages from unknown throwables', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
    expect(getErrorMessage('string error')).toBe('string error');
    expect(getErrorMessage(null, 'fallback')).toBe('fallback');
  });
});
