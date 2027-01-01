import { describe, it, expect } from 'vitest';
import {
  findActiveWordIndex,
  buildTranscriptExportSegments,
  buildTranscriptExportPayload,
  buildTranscriptExportFile,
  formatSubtitleTimestamp,
  formatTranscriptPlainText,
  formatTranscriptSrt,
  formatTranscriptVtt,
  formatTranscriptMarkdown,
  resolveCueRange,
  sanitizeExportFilename,
  buildClipMatcher,
  getErrorMessage,
} from '../transcriptHelpers';
import {
  isGenericSpeakerLabel,
  parseTranscriptPayload,
  getSpeakerTheme,
} from '../../../utils/transcriptData';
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

  it('recognizes both legacy Speaker N and new UNKNOWN_XX generic labels and preserves review suggestions across save/reopen', () => {
    expect(isGenericSpeakerLabel('Speaker 1')).toBe(true);
    expect(isGenericSpeakerLabel('UNKNOWN_00')).toBe(true);
    expect(isGenericSpeakerLabel('UNKNOWN_01')).toBe(true);
    expect(isGenericSpeakerLabel('SPEAKER_02')).toBe(true);
    expect(isGenericSpeakerLabel('Logan')).toBe(false);
    expect(isGenericSpeakerLabel('Sav')).toBe(false);

    // Consecutive UNKNOWN_XX labels get distinct high-contrast colors
    expect(getSpeakerTheme('UNKNOWN_00').dot).not.toBe(getSpeakerTheme('UNKNOWN_01').dot);

    const rawSaved = {
      title: 'Test Episode',
      release_tag: '20261228_test',
      voice_matching: {
        status: 'completed',
        model: 'redimnet2-b6',
        checked_profiles: 60,
        matched_speakers: ['Logan'],
        borderline_speakers: [
          {
            speaker_label: 'UNKNOWN_00',
            candidate_speaker: 'Angela',
            candidate_score: 0.64,
            runner_up_speaker: 'Sav',
            runner_up_score: 0.51,
            margin: 0.13,
            status: 'needs_review',
            reason: 'borderline_similarity',
            model: 'redimnet2-b6',
          },
          {
            speaker_label: 'UNKNOWN_01',
            candidate_speaker: 'Shane',
            candidate_score: 0.62,
            margin: 0.11,
            status: 'needs_review',
            reason: 'borderline_similarity',
            model: 'redimnet2-b6',
          },
        ],
      },
      borderline_speakers: [
        {
          speaker_label: 'UNKNOWN_00',
          candidate_speaker: 'Angela',
          candidate_score: 0.64,
          margin: 0.13,
          status: 'needs_review',
          reason: 'borderline_similarity',
          model: 'redimnet2-b6',
        },
        {
          speaker_label: 'UNKNOWN_01',
          candidate_speaker: 'Shane',
          candidate_score: 0.62,
          margin: 0.11,
          status: 'needs_review',
          reason: 'borderline_similarity',
          model: 'redimnet2-b6',
        },
      ],
      segments: [
        {
          start: 0.0,
          end: 4.5,
          speaker: 'UNKNOWN_00',
          raw_speaker: 'UNKNOWN_00',
          attribution: {
            method: 'diarization',
            status: 'needs_review',
            candidate_speaker: 'Angela',
            candidate_score: 0.64,
          },
          text: 'Borderline speaker turn one.',
        },
        {
          start: 5.0,
          end: 9.0,
          speaker: 'UNKNOWN_01',
          raw_speaker: 'UNKNOWN_01',
          attribution: {
            method: 'diarization',
            status: 'needs_review',
            candidate_speaker: 'Shane',
            candidate_score: 0.62,
          },
          text: 'Borderline speaker turn two.',
        },
        {
          start: 10.0,
          end: 13.0,
          speaker: 'Speaker 1',
          raw_speaker: 'Speaker 1',
          text: 'Legacy speaker label.',
        },
      ],
    };

    // 1. Parse initial payload: speaker stays UNKNOWN_00 (never candidate name) & metadata preserved
    const parsed = parseTranscriptPayload(rawSaved);
    expect(parsed.utterances.map((u) => u.speaker)).toEqual(['UNKNOWN_00', 'UNKNOWN_01', 'Speaker 1']);
    expect(parsed.metadata.borderlineSpeakers).toHaveLength(2);
    expect(parsed.metadata.voiceMatching?.model).toBe('redimnet2-b6');

    // Plain-text export uses assigned label UNKNOWN_00, never unconfirmed candidate name 'Angela'
    const plain = formatTranscriptPlainText(parsed.utterances);
    expect(plain).toContain('UNKNOWN_00: Borderline speaker turn one.');
    expect(plain).not.toContain('Angela');

    // 2. Simulate user manually verifying UNKNOWN_01 -> 'Shane', leaving UNKNOWN_00 unresolved
    const editedUtterances = parsed.utterances.map((u) =>
      u.rawSpeaker === 'UNKNOWN_01' ? { ...u, speaker: 'Shane' } : u,
    );
    const savedPayload = buildTranscriptExportPayload({
      episode: 'Test Episode',
      tag: '20261228_test',
      utterances: editedUtterances,
      speakerMap: { UNKNOWN_01: 'Shane' },
      speakerAssignments: { UNKNOWN_01: { name: 'Shane', profileId: 'shane_vp' } },
      turnSpeakerAssignments: {},
      metadata: parsed.metadata,
    });

    // 3. Reopen saved JSON: unresolved UNKNOWN_00 review survives; resolved UNKNOWN_01 pruned; manual lock preserved
    const reopened = parseTranscriptPayload(JSON.stringify(savedPayload));
    expect(reopened.utterances[0].speaker).toBe('UNKNOWN_00');
    expect(reopened.utterances[0].attribution?.candidate_speaker).toBe('Angela');
    expect(reopened.utterances[1].speaker).toBe('Shane');
    expect(reopened.utterances[1].speakerVerified).toBe(true);
    expect(reopened.utterances[2].speaker).toBe('Speaker 1');
    expect(reopened.metadata.borderlineSpeakers).toHaveLength(1);
    expect(reopened.metadata.borderlineSpeakers?.[0].speaker_label).toBe('UNKNOWN_00');
    expect(reopened.metadata.borderlineSpeakers?.[0].candidate_speaker).toBe('Angela');
  });

  it('formats subtitle timestamps safely across rollover, invalid values, and marathon 10h+ Spaces', () => {
    expect(formatSubtitleTimestamp(-5, ',')).toBe('00:00:00,000');
    expect(formatSubtitleTimestamp(Number.NaN, '.')).toBe('00:00:00.000');
    expect(formatSubtitleTimestamp(Number.POSITIVE_INFINITY, ',')).toBe('00:00:00,000');
    expect(formatSubtitleTimestamp(59.9999, ',')).toBe('00:01:00,000');
    expect(formatSubtitleTimestamp(3661.25, '.')).toBe('01:01:01.250');
    expect(formatSubtitleTimestamp(36615.5, ',')).toBe('10:10:15,500');
  });

  it('resolves missing subtitle end times without freezing across long gaps', () => {
    const sample: ParsedUtterance[] = [
      {
        id: 'a',
        rawStartSec: 10,
        rawEndSec: null,
        startSec: 10,
        endSec: null,
        startLabel: '00:10',
        endLabel: '',
        rawSpeaker: 'Speaker 1',
        speaker: 'Maya',
        text: 'One two three four five',
        raw: '',
      },
      {
        id: 'b',
        rawStartSec: 11,
        rawEndSec: 14,
        startSec: 11,
        endSec: 14,
        startLabel: '00:11',
        endLabel: '00:14',
        rawSpeaker: 'Speaker 2',
        speaker: 'Marcus',
        text: 'Quick follow-up.',
        raw: '',
      },
      {
        id: 'c',
        rawStartSec: 900,
        rawEndSec: null,
        startSec: 900,
        endSec: null,
        startLabel: '15:00',
        endLabel: '',
        rawSpeaker: 'Speaker 1',
        speaker: 'Maya',
        text: 'Closing thought.',
        raw: '',
      },
    ];
    expect(resolveCueRange(sample, 0)).toEqual({ startSec: 10, endSec: 11 });
    expect(resolveCueRange(sample, 1)).toEqual({ startSec: 11, endSec: 14 });
    expect(resolveCueRange(sample, 2)).toEqual({ startSec: 900, endSec: 902 });
  });

  it('exports valid .srt, .vtt, .md, .txt, and .json transcript files', () => {
    const utterances: ParsedUtterance[] = [
      {
        id: 'u1',
        rawStartSec: 0,
        rawEndSec: 4.5,
        startSec: 0,
        endSec: 4.5,
        startLabel: '00:00',
        endLabel: '00:04',
        rawSpeaker: 'Speaker 1',
        speaker: 'Maya Lin',
        text: 'Welcome back.\r\n\r\nCheck this arrow --> A < B & C',
        raw: '',
      },
      {
        id: 'u_empty',
        rawStartSec: 5,
        rawEndSec: 6,
        startSec: 5,
        endSec: 6,
        startLabel: '00:05',
        endLabel: '00:06',
        rawSpeaker: 'Speaker 1',
        speaker: 'Maya Lin',
        text: '   \n  ',
        raw: '',
      },
      {
        id: 'u2',
        rawStartSec: 62.125,
        rawEndSec: 68.25,
        startSec: 62.125,
        endSec: 68.25,
        startLabel: '01:02',
        endLabel: '01:08',
        rawSpeaker: 'Speaker 2',
        speaker: 'Marcus Vance',
        text: 'Great to be here.',
        raw: '',
      },
    ];

    // SRT skips blank turns, renumbers sequentially, and collapses internal blank lines
    const srt = formatTranscriptSrt(utterances);
    expect(srt).toBe(
      '1\n00:00:00,000 --> 00:00:04,500\nMaya Lin: Welcome back.\nCheck this arrow --> A < B & C\n\n' +
      '2\n00:01:02,125 --> 00:01:08,250\nMarcus Vance: Great to be here.\n',
    );

    // WebVTT includes header and escapes &, <, >, and --> inside cue text
    const vtt = formatTranscriptVtt(utterances);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vtt).toContain('00:00:00.000 --> 00:00:04.500\nMaya Lin: Welcome back.\nCheck this arrow → A &lt; B &amp; C');
    expect(vtt).toContain('00:01:02.125 --> 00:01:08.250\nMarcus Vance: Great to be here.');
    expect(formatTranscriptVtt([])).toBe('WEBVTT\n');

    // Markdown sanitizes single-line metadata, blocks javascript: URLs, and lists speakers once
    const md = formatTranscriptMarkdown(utterances, {
      title: 'Edge Audio\nDeep Dive',
      hostHandle: '@@mayalin',
      recordedDate: 'Dec 31, 2026',
      durationLabel: '01:08:00',
      sourceUrl: 'javascript:alert(1)',
    });
    expect(md).toContain('# Edge Audio Deep Dive\n');
    expect(md).toContain('- **Host:** @mayalin');
    expect(md).toContain('- **Date:** Dec 31, 2026');
    expect(md).toContain('- **Duration:** 01:08:00');
    expect(md).not.toContain('javascript:');
    expect(md).toContain('- **Speakers:** Maya Lin, Marcus Vance');
    expect(md).toContain('**Maya Lin** `[00:00 - 00:04]`');
    expect(md).toContain('**Marcus Vance** `[01:02 - 01:08]`');

    // Markdown preserves valid https:// source URLs
    const mdWithUrl = formatTranscriptMarkdown(utterances, {
      title: 'Space Title',
      sourceUrl: 'https://x.com/i/spaces/1abcXYZ',
    });
    expect(mdWithUrl).toContain('- **Source:** https://x.com/i/spaces/1abcXYZ');

    // Unified export file builder produces accurate MIME types and sanitized filenames
    expect(sanitizeExportFilename('  My Space: Part #1 / Live!  ')).toBe('My_Space_Part_1_Live');
    expect(sanitizeExportFilename('***')).toBe('transcript');

    const txtFile = buildTranscriptExportFile('txt', { episode: 'My Space: #1', tag: 't1', utterances });
    expect(txtFile.filename).toBe('My_Space_1_transcript.txt');
    expect(txtFile.mimeType).toBe('text/plain;charset=utf-8');
    expect(txtFile.content).toContain('[01:02 - 01:08] Marcus Vance: Great to be here.');

    const srtFile = buildTranscriptExportFile('srt', { episode: 'My Space: #1', tag: 't1', utterances });
    expect(srtFile.filename).toBe('My_Space_1_transcript.srt');
    expect(srtFile.mimeType).toBe('application/x-subrip;charset=utf-8');
    expect(srtFile.content).toBe(srt);

    const vttFile = buildTranscriptExportFile('vtt', { episode: 'My Space: #1', tag: 't1', utterances });
    expect(vttFile.filename).toBe('My_Space_1_transcript.vtt');
    expect(vttFile.mimeType).toBe('text/vtt;charset=utf-8');
    expect(vttFile.content).toBe(vtt);

    const mdFile = buildTranscriptExportFile('md', { episode: 'My Space: #1', tag: 't1', utterances });
    expect(mdFile.filename).toBe('My_Space_1_transcript.md');
    expect(mdFile.mimeType).toBe('text/markdown;charset=utf-8');
    expect(mdFile.content).toContain('# My Space: #1');

    const jsonFile = buildTranscriptExportFile('json', { episode: 'My Space: #1', tag: 't1', utterances });
    expect(jsonFile.filename).toBe('My_Space_1_transcript.json');
    expect(jsonFile.mimeType).toBe('application/json;charset=utf-8');
    expect(JSON.parse(jsonFile.content).segments).toHaveLength(3);
  });
});
