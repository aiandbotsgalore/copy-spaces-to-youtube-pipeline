import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  normalizeSpeakerLabel,
  parseTranscriptPayload,
  fetchSummaryIndex,
  clearSummaryIndexCache,
  computePartSliceBounds,
  resolvePartForGlobalSec,
  isLikelyTranscriptAsset,
  type ParsedUtterance,
} from '../transcriptData';
import { getReleaseParts, pickFullEpisodeMp3Asset, stableEpisodeNumericId } from '../github';
import { resolveStitchedPartIndex } from '../../contexts/PlayerContext';
import type { Release } from '../../types';
import { yieldToMain } from '../yieldToMain';

describe('normalizeSpeakerLabel', () => {
  it('never prepends "Speaker " to short real names like Oor, Sav, KB, Dan, or Al', () => {
    expect(normalizeSpeakerLabel('Oor')).toBe('Oor');
    expect(normalizeSpeakerLabel('Sav')).toBe('Sav');
    expect(normalizeSpeakerLabel('KB')).toBe('KB');
    expect(normalizeSpeakerLabel('Dan')).toBe('Dan');
    expect(normalizeSpeakerLabel('Al')).toBe('Al');
    expect(normalizeSpeakerLabel('Alana')).toBe('Alana');
    expect(normalizeSpeakerLabel('Holly Wood')).toBe('Holly Wood');
  });

  it('strips an accidental "Speaker " prefix from named speakers', () => {
    expect(normalizeSpeakerLabel('Speaker Oor')).toBe('Oor');
    expect(normalizeSpeakerLabel('Speaker Sav')).toBe('Sav');
    expect(normalizeSpeakerLabel('Speaker Angela')).toBe('Angela');
    expect(normalizeSpeakerLabel('speaker holly wood')).toBe('holly wood');
  });

  it('formats pure generic diarization IDs cleanly', () => {
    expect(normalizeSpeakerLabel('1')).toBe('Speaker 1');
    expect(normalizeSpeakerLabel('13')).toBe('Speaker 13');
    expect(normalizeSpeakerLabel('A')).toBe('Speaker A');
    expect(normalizeSpeakerLabel('B')).toBe('Speaker B');
    expect(normalizeSpeakerLabel('Speaker 1')).toBe('Speaker 1');
    expect(normalizeSpeakerLabel('Speaker A')).toBe('Speaker A');
    expect(normalizeSpeakerLabel('')).toBe('Speaker A');
    expect(normalizeSpeakerLabel(null)).toBe('Speaker A');
  });
});

describe('parseTranscriptPayload & caching', () => {
  beforeEach(() => {
    clearSummaryIndexCache();
    vi.restoreAllMocks();
  });

  it('parses both legacy inline words and split words_sidecar metadata in one pass', () => {
    const legacy = parseTranscriptPayload(JSON.stringify({
      language: 'en',
      segments: [{
        start: 10,
        end: 14,
        speaker: 'Logan',
        raw_speaker: 'Speaker 2',
        attribution: { method: 'acoustic' },
        speaker_verified: true,
        text: 'Hello there',
        words: [{ word: 'Hello', start: 10, end: 11 }, { word: 'there', start: 11.2, end: 12 }],
      }],
    }));
    expect(legacy.metadata.language).toBe('en');
    expect(legacy.utterances).toHaveLength(1);
    expect(legacy.utterances[0].words).toHaveLength(2);
    expect(legacy.utterances[0].rawSpeaker).toBe('Speaker 2');

    const split = parseTranscriptPayload({
      has_words: true,
      words_sidecar: 'ep1.words.json',
      segments: [{ start: 1, end: 3, speaker: 'Oor', text: 'Split sidecar line' }],
    });
    expect(split.hasWords).toBe(true);
    expect(split.wordsSidecar).toBe('ep1.words.json');
    expect(split.utterances[0].sourceIndex).toBe(0);
    expect(split.utterances[0].words).toBeUndefined();
  });

  it('caches and deduplicates fetchSummaryIndex calls across callers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => [{ release_id: 1, release_tag: '20261130_test', title: 'Test', published_at: '', audio_url: '', segment_count: 3 }],
    });
    vi.stubGlobal('fetch', fetchMock);

    const [a, b] = await Promise.all([
      fetchSummaryIndex('aiandbotsgalore', 'copy-spaces-to-youtube-pipeline'),
      fetchSummaryIndex('aiandbotsgalore', 'copy-spaces-to-youtube-pipeline'),
    ]);
    const c = await fetchSummaryIndex('aiandbotsgalore', 'copy-spaces-to-youtube-pipeline');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(1);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('yieldToMain resolves cleanly with setTimeout fallback', async () => {
    await expect(yieldToMain()).resolves.toBeUndefined();
  });

  it('binds combined marathon transcript across Part 1..5 and rebases part time windows accurately', () => {
    const release: Release = {
      id: 123,
      tag_name: '20261128_1lgdQpMkyKEZXp',
      name: 'While_the_Cat_s_Away....',
      body: '',
      published_at: '2026-11-30T14:48:12Z',
      html_url: '',
      draft: false,
      prerelease: false,
      assets: [
        { id: 1, name: '20261128_1lgdQpMkyKEZXp.embeddings.json', size: 5194714, browser_download_url: 'https://example.com/emb.json', content_type: 'application/json' },
        { id: 2, name: '20261128_1lgdQpMkyKEZXp_While_the_Cat_s_Away._Part1.mp3', size: 720056688, browser_download_url: 'https://example.com/p1.mp3', content_type: 'audio/mpeg' },
        { id: 3, name: '20261128_1lgdQpMkyKEZXp_While_the_Cat_s_Away._Part2.mp3', size: 720056688, browser_download_url: 'https://example.com/p2.mp3', content_type: 'audio/mpeg' },
        { id: 4, name: '20261128_1lgdQpMkyKEZXp_While_the_Cat_s_Away._Part3.mp3', size: 720056688, browser_download_url: 'https://example.com/p3.mp3', content_type: 'audio/mpeg' },
        { id: 5, name: '20261128_1lgdQpMkyKEZXp_While_the_Cat_s_Away._Part4.mp3', size: 720056688, browser_download_url: 'https://example.com/p4.mp3', content_type: 'audio/mpeg' },
        { id: 6, name: '20261128_1lgdQpMkyKEZXp_While_the_Cat_s_Away._Part5.mp3', size: 257038128, browser_download_url: 'https://example.com/p5.mp3', content_type: 'audio/mpeg' },
        { id: 7, name: 'While_the_Cat_s_Away.json', size: 60337386, browser_download_url: 'https://example.com/cat.json', content_type: 'application/json' },
      ],
    };

    expect(isLikelyTranscriptAsset({ name: '20261128_1lgdQpMkyKEZXp.embeddings.json' })).toBe(false);
    expect(isLikelyTranscriptAsset({ name: '20261128_1lgdQpMkyKEZXp.words.json' })).toBe(false);

    const parts = getReleaseParts(release);
    expect(parts).toHaveLength(5);
    expect(parts.every(p => p.transcriptAsset?.name === 'While_the_Cat_s_Away.json' && p.isCombinedTranscript)).toBe(true);
    expect(parts.map(p => [p.partNumber, p.partStartSec, p.partEndSec])).toEqual([
      [1, 0, 36000],
      [2, 36000, 72000],
      [3, 72000, 108000],
      [4, 108000, 144000],
      [5, 144000, 156852],
    ]);

    const payload = parseTranscriptPayload({
      duration_seconds: 156849,
      segments: [
        { start: 188.76, end: 197.63, speaker: 'Logan', text: 'check this out' },
        { start: 36005.12, end: 36010.84, speaker: 'Speaker 46', text: 'Part 2 UAPs' },
        { start: 144003.33, end: 144008.26, speaker: 'Speaker 55', text: 'skydiving track' },
      ],
    });
    expect(payload.metadata.audioDurationSec).toBe(156849);

    const boundsP2 = computePartSliceBounds(parts, 2, payload.utterances as ParsedUtterance[]);
    expect(boundsP2).toMatchObject({ sliced: true, partNumber: 2, offsetSec: 36000, startSec: 36000, endSec: 72000, durationSec: 36000 });

    const boundsP5 = computePartSliceBounds(parts, 5, payload.utterances as ParsedUtterance[]);
    expect(boundsP5).toMatchObject({ sliced: true, partNumber: 5, offsetSec: 144000, startSec: 144000, endSec: null });

    expect(resolvePartForGlobalSec(parts, 36005.12)?.partNumber).toBe(2);
    expect(resolvePartForGlobalSec(parts, 144003.33)?.partNumber).toBe(5);

    const stitched = parts.map(p => ({
      partNumber: p.partNumber,
      label: p.label,
      audioUrl: p.mp3Asset!.browser_download_url,
      startSec: p.partStartSec ?? 0,
      endSec: p.partEndSec ?? null,
      durationSec: p.durationSec,
    }));
    expect(resolveStitchedPartIndex(stitched, 188.76)).toMatchObject({ index: 0, localSec: 188.76 });
    expect(resolveStitchedPartIndex(stitched, 36000)).toMatchObject({ index: 1, localSec: 0 });
    const s2 = resolveStitchedPartIndex(stitched, 36005.12);
    expect(s2.index).toBe(1);
    expect(s2.localSec).toBeCloseTo(5.12, 5);
    const s5 = resolveStitchedPartIndex(stitched, 144003.33);
    expect(s5.index).toBe(4);
    expect(s5.localSec).toBeCloseTo(3.33, 5);
  });

  it('pickFullEpisodeMp3Asset ignores highlight clips sorted alphabetically first', () => {
    const picked = pickFullEpisodeMp3Asset([
      { id: 1, name: '01h01m19s_Speaker_Did_you_see_the_picture_341b6b.mp3', size: 1486275, browser_download_url: 'https://example.com/clip1.mp3', content_type: 'audio/mpeg' },
      { id: 2, name: 'clip_intro.mp3', size: 512000, browser_download_url: 'https://example.com/clip2.mp3', content_type: 'audio/mpeg' },
      { id: 3, name: '20261205_1ZByyddXekXrMY_Hi.mp3', size: 194990413, browser_download_url: 'https://example.com/full.mp3', content_type: 'audio/mpeg' },
    ]);
    expect(picked?.name).toBe('20261205_1ZByyddXekXrMY_Hi.mp3');
  });

  it('stableEpisodeNumericId returns unique non-zero fallback IDs when release_id is missing', () => {
    expect(stableEpisodeNumericId(470243360, '20261205_1ZByyddXekXrMY')).toBe(470243360);
    const idA = stableEpisodeNumericId(null, '20261205_1ZByyddXekXrMY');
    const idB = stableEpisodeNumericId(0, '20261202_1XyMVdZbOrNWdZ');
    const idC = stableEpisodeNumericId(undefined, '20260827_1qJVmyoXDOaGB');
    expect(idA).not.toBe(0);
    expect(idB).not.toBe(0);
    expect(idA).not.toBe(idB);
    expect(idB).not.toBe(idC);
    expect(idA).toBe(stableEpisodeNumericId(null, '20261205_1ZByyddXekXrMY'));
  });
});
