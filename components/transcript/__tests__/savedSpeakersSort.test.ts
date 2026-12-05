import { describe, it, expect } from 'vitest';
import { sortSavedSpeakersAlphabetically, type SavedSpeaker } from '../SavedSpeakersModal';

describe('sortSavedSpeakersAlphabetically', () => {
  it('sorts saved speakers case-insensitively without mutating the input array', () => {
    const input: SavedSpeaker[] = [
      { id: 'logan', name: 'Logan', role: 'Host' },
      { id: 'rose', name: 'Rose', role: 'Speaker' },
      { id: 'angela', name: 'Angela', role: 'Speaker' },
      { id: 'teejay', name: 'teejay', role: 'Speaker' },
      { id: 'tom', name: 'Tom', role: 'Speaker' },
      { id: 'lana', name: 'Lana', role: 'Community Contributor' },
    ];
    const snapshot = [...input];

    const sorted = sortSavedSpeakersAlphabetically(input);

    expect(sorted.map((s) => s.name)).toEqual([
      'Angela',
      'Lana',
      'Logan',
      'Rose',
      'teejay',
      'Tom',
    ]);
    expect(input).toEqual(snapshot);
  });
});
