import { describe, it, expect } from 'vitest';
import {
  buildAttributionSafeEmbeddingText,
  isMisattributedContextMatch,
  dotProduct,
  invalidateEpisodeEmbeddings,
} from '../../server/transcriptSearchService';

describe('SpacePipe v2.1 Attribution-Safe Context Search', () => {
  it('separates preceding context from target speaker in embedded text', () => {
    const segs = [
      { speaker: 'Speaker A', text: 'I threatened to release the documents.' },
      { speaker: 'Speaker B', text: 'Why would you do that?' },
    ];
    const formatted = buildAttributionSafeEmbeddingText(segs, 1, 1, 280);
    expect(formatted).toContain('[Context Only: Speaker A: I threatened to release the documents.]');
    expect(formatted).toContain('[Target Speaker: Speaker B] Why would you do that?');
  });

  it('prevents contextual search from misattributing Speaker A statements to Speaker B', () => {
    const prev = [{ speaker: 'Speaker A', text: 'I threatened to release the documents.' }];
    const targetB = { speaker: 'Speaker B', text: 'Why would you do that?' };
    const targetC = { speaker: 'Speaker C', text: "That doesn't surprise me." };
    const targetA = { speaker: 'Speaker A', text: 'I threatened to release the documents.' };

    expect(isMisattributedContextMatch('threatened to release documents', targetB, prev)).toBe(true);
    expect(isMisattributedContextMatch('threatened to release documents', targetC, prev)).toBe(true);
    // Same speaker continuing their own thought or directly containing the matched terms is NOT rejected
    expect(isMisattributedContextMatch('threatened to release documents', targetA, [])).toBe(false);
  });

  it('computes dynamic dotProduct for both 384-dim MiniLM and 768-dim Snowflake Arctic vectors', () => {
    const a384 = new Float32Array(768).fill(0);
    const b384 = new Float32Array(384).fill(0);
    a384[384 + 5] = 0.5;
    b384[5] = 0.5;
    expect(dotProduct(a384, 384, b384)).toBeCloseTo(0.25, 5);

    const a768 = new Float32Array(1536).fill(0);
    const b768 = new Float32Array(768).fill(0);
    a768[768 + 700] = 0.8;
    b768[700] = 0.5;
    expect(dotProduct(a768, 768, b768)).toBeCloseTo(0.4, 5);
  });

  it('invalidates episode cache cleanly without throwing on missing tags', () => {
    expect(() => invalidateEpisodeEmbeddings('nonexistent_test_tag_v21', false)).not.toThrow();
  });
});
