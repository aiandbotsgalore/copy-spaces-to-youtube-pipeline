import { describe, it, expect } from 'vitest';
import {
  resolveHostDisplayName,
  formatHostLabel,
  matchesHostQuery,
  resolveCanonicalSpeakerName,
  applySafeTranscriptNameFixes,
  buildSpeakerHintsForOverlap,
} from '../speakerDirectory';

describe('speakerDirectory', () => {
  it('resolves verified X handles to real names', () => {
    expect(resolveHostDisplayName('@txrrxstrxxl')).toBe('Oor');
    expect(resolveHostDisplayName('ourniosaob')).toBe('Lana');
    expect(resolveHostDisplayName('TurtleOfTime12')).toBe('Shane');
    expect(resolveHostDisplayName('__An6el__')).toBe('Sine');
    expect(resolveHostDisplayName('06saves')).toBe('Sine');
    expect(resolveHostDisplayName('sweetnsavvvy')).toBe('Sav');
    expect(resolveHostDisplayName('thatuapgirl')).toBe('Holly Wood');
    expect(resolveHostDisplayName('unknown_random_handle')).toBeNull();
  });

  it('formats host labels cleanly', () => {
    expect(formatHostLabel('txrrxstrxxl')).toBe('@txrrxstrxxl · Oor');
    expect(formatHostLabel('@ourniosaob')).toBe('@ourniosaob · Lana');
    expect(formatHostLabel('RandomUser99')).toBe('@RandomUser99');
  });

  it('matches host queries by handle, canonical name, or alias', () => {
    expect(matchesHostQuery('txrrxstrxxl', 'oor')).toBe(true);
    expect(matchesHostQuery('txrrxstrxxl', 'Dorgy')).toBe(true);
    expect(matchesHostQuery('TurtleOfTime12', 'shane')).toBe(true);
    expect(matchesHostQuery('ourniosaob', 'lana')).toBe(true);
    expect(matchesHostQuery('ourniosaob', 'alana')).toBe(false);
    expect(matchesHostQuery('06saves', 'sine')).toBe(true);
  });

  it('normalizes Whisper mishearings and aliases without merging distinct people', () => {
    expect(resolveCanonicalSpeakerName('Supa')).toBe('Tupa');
    expect(resolveCanonicalSpeakerName('Campbell')).toBe('Kimball');
    expect(resolveCanonicalSpeakerName('Kimble')).toBe('Kimball');
    expect(resolveCanonicalSpeakerName('Hollywood')).toBe('Holly Wood');
    expect(resolveCanonicalSpeakerName('Orr')).toBe('Oor');
    expect(resolveCanonicalSpeakerName('Dorgy Meta')).toBe('Oor');
    expect(resolveCanonicalSpeakerName('Sian')).toBe('Sine');
    expect(resolveCanonicalSpeakerName('UFO Shane')).toBe('Shane');
    expect(resolveCanonicalSpeakerName('Deacon/Chase')).toBe('Deacon');
    // Distinct people must never be merged
    expect(resolveCanonicalSpeakerName('Alana')).toBe('Alana');
    expect(resolveCanonicalSpeakerName('Lana')).toBe('Lana');
    expect(resolveCanonicalSpeakerName('Glow Baby')).toBe('Glow Baby');
    expect(resolveCanonicalSpeakerName('Skittles')).toBe('Skittles');
    expect(resolveCanonicalSpeakerName('Ophelia')).toBe('Ophelia');
    expect(resolveCanonicalSpeakerName('Angela')).toBe('Angela');
    expect(resolveCanonicalSpeakerName('Sav')).toBe('Sav');
  });

  it('fixes unambiguous Whisper name typos without corrupting normal English words', () => {
    expect(applySafeTranscriptNameFixes('I talked to Kimble and Tupacaba yesterday.')).toBe(
      'I talked to Kimball and Tupa yesterday.'
    );
    expect(applySafeTranscriptNameFixes('That was super cool or a good sign in Hollywood.')).toBe(
      'That was super cool or a good sign in Hollywood.'
    );
  });

  it('builds safe overlap hints including host identity and spelling rules', () => {
    const hints = buildSpeakerHintsForOverlap('txrrxstrxxl', ['Logan', 'Holly', 'Speaker 1']);
    expect(hints.some(h => h.includes('Space host @txrrxstrxxl: Oor'))).toBe(true);
    expect(hints.some(h => h.includes('Holly Wood') && h.includes('British'))).toBe(true);
    expect(hints.some(h => h.includes('Alana and Lana are two different women'))).toBe(true);
    // Never leaks personal documentary allegations
    expect(hints.join('\n').toLowerCase()).not.toContain('doxxing');
    expect(hints.join('\n').toLowerCase()).not.toContain('eviction');
  });
});
