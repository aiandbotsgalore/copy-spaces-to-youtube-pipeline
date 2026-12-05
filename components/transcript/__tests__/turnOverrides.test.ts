import { describe, it, expect } from 'vitest';
import { makeTurnOverrideKey, resolveUtteranceSpeaker } from '../turnOverrides';

describe('turnOverrides', () => {
  it('builds deterministic per-turn keys from raw timestamps and speaker', () => {
    expect(makeTurnOverrideKey(700.123, 701.456, 'Speaker 5')).toBe('700.12_701.46_Speaker 5');
    expect(makeTurnOverrideKey(12, null, 'Speaker 2')).toBe('12.00__Speaker 2');
  });

  it('gives per-turn override precedence over cluster-wide rename and default name', () => {
    expect(
      resolveUtteranceSpeaker({
        turnOverride: { name: 'Min' },
        clusterOverride: 'Danielle',
        defaultName: 'Speaker 5',
      }),
    ).toBe('Min');

    expect(
      resolveUtteranceSpeaker({
        turnOverride: undefined,
        clusterOverride: 'Danielle',
        defaultName: 'Speaker 5',
      }),
    ).toBe('Danielle');

    expect(
      resolveUtteranceSpeaker({
        turnOverride: { name: '   ' },
        clusterOverride: undefined,
        defaultName: 'Speaker 5',
      }),
    ).toBe('Speaker 5');
  });
});
