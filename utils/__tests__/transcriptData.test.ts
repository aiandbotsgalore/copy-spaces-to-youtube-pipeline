import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  normalizeSpeakerLabel,
  parseTranscriptPayload,
  fetchSummaryIndex,
  clearSummaryIndexCache,
} from '../transcriptData';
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
});
