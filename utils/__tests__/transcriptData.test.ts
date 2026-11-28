import { describe, it, expect } from 'vitest';
import { normalizeSpeakerLabel } from '../transcriptData';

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
