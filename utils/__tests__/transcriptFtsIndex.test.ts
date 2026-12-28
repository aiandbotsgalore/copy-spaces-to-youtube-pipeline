import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  TranscriptFtsIndex,
  buildFtsQueryPlan,
  foldText,
  isFtsSupported,
  type FtsSource,
} from '../../server/transcriptFtsIndex';
import { pickPreferredTranscriptSource } from '../../server/transcriptSearchService';

describe('foldText', () => {
  it('ignores accents and case', () => {
    expect(foldText('Solís')).toBe('solis');
    expect(foldText('JOSÉ')).toBe('jose');
  });
});

describe('buildFtsQueryPlan', () => {
  it('treats one word as a prefix match and strips quotes', () => {
    expect(buildFtsQueryPlan('solis').primary).toEqual(['"solis"*']);
    expect(buildFtsQueryPlan('"solis"').primary).toEqual(['"solis"']);
    expect(buildFtsQueryPlan('Solís').primary).toEqual(['"solis"*']);
  });

  it('tries the exact phrase first, then all words, then any word', () => {
    const plan = buildFtsQueryPlan('maiden name');
    expect(plan.primary).toEqual(['"maiden name"', '"maiden"* AND "name"*']);
    expect(plan.fallback).toEqual(['"maiden"* OR "name"*']);
  });

  it('keeps quoted phrases exact and has no loose fallback', () => {
    const plan = buildFtsQueryPlan('"my maiden name" solis');
    expect(plan.primary).toEqual(['"my maiden name" AND "solis"*']);
    expect(plan.fallback).toEqual([]);
  });

  it('never lets user input become FTS5 syntax', () => {
    expect(buildFtsQueryPlan('NEAR( OR " ) *').primary.join(' ')).not.toMatch(/NEAR\(/);
    expect(buildFtsQueryPlan('!!! ???')).toEqual({ primary: [], fallback: [] });
  });
});

describe('pickPreferredTranscriptSource', () => {
  const src = (filePath: string, size: number): FtsSource => ({ tag: 't', filePath, size, mtimeMs: 1 });

  it('prefers the full public transcript over a truncated cache copy', () => {
    const pub = src('public.json', 4_000_000);
    expect(pickPreferredTranscriptSource(pub, [src('stub.json', 43_000)])).toBe(pub);
  });

  it('keeps the public file when the cache copy is only bigger because of \\u escapes', () => {
    const pub = src('public.json', 4_000_000);
    expect(pickPreferredTranscriptSource(pub, [src('full_cache.json', 6_700_000)])).toBe(pub);
  });

  it('uses a much bigger cache copy when the public one is the short one', () => {
    const cache = src('cache.json', 9_000_000);
    expect(pickPreferredTranscriptSource(src('public.json', 40_000), [cache])).toBe(cache);
  });

  it('falls back to whichever exists', () => {
    const cache = src('cache.json', 10);
    expect(pickPreferredTranscriptSource(undefined, [cache])).toBe(cache);
    expect(pickPreferredTranscriptSource(undefined, [])).toBeUndefined();
  });
});

describe.skipIf(!isFtsSupported())('TranscriptFtsIndex', () => {
  let dir: string;
  let index: TranscriptFtsIndex;

  const writeEpisode = (tag: string, body: string): FtsSource => {
    const filePath = path.join(dir, `${tag}.json`);
    fs.writeFileSync(filePath, body, 'utf8');
    const st = fs.statSync(filePath);
    return { tag, filePath, size: st.size, mtimeMs: st.mtimeMs };
  };

  // "Solís" stored as a \u00ed escape on purpose: that is how some cached transcripts look on disk.
  const SPACE_A = JSON.stringify({
    segments: [
      { start: 1, end: 2, speaker: 'Rose', text: 'Hello everyone.' },
      { start: 3, end: 9, speaker: 'Sav', text: 'his Solís side is my maiden name, so yes.' },
      { start: 10, end: 12, speaker: 'Lana', text: 'Holy shit, Sav.' },
    ],
  }).replace('Solís', 'Sol\\u00eds');
  const SPACE_B = JSON.stringify({
    segments: [{ start: 0, end: 4, speaker: 'Oor', text: 'Frater Solis is not very open minded.' }],
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-test-'));
    index = TranscriptFtsIndex.open(path.join(dir, 'index.sqlite'))!;
  });

  afterEach(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds Solís however it is typed, with or without quotes', async () => {
    expect(index.isBuilt()).toBe(false);
    await index.sync([writeEpisode('A', SPACE_A), writeEpisode('B', SPACE_B)]);
    expect(index.isBuilt()).toBe(true);

    for (const typed of ['solis', '"solis"', 'Solís', 'SOLIS']) {
      const hits = index.search(buildFtsQueryPlan(typed).primary[0], 20);
      expect(hits.map(h => h.tag).sort(), typed).toEqual(['A', 'B']);
    }
  });

  it('keeps speaker, timing and surrounding turns', async () => {
    await index.sync([writeEpisode('A', SPACE_A)]);
    const [hit] = index.search('"maiden name"', 5);
    expect(hit).toMatchObject({ tag: 'A', idx: 1, speaker: 'Sav', start: 3, end: 9 });
    expect(hit.text).toContain('Solís');
    expect(index.window('A', hit.idx - 2, hit.idx + 2).map(w => w.speaker)).toEqual(['Rose', 'Sav', 'Lana']);
  });

  it('can limit a search to one episode', async () => {
    await index.sync([writeEpisode('A', SPACE_A), writeEpisode('B', SPACE_B)]);
    expect(index.search('"solis"*', 20, 'B').map(h => h.tag)).toEqual(['B']);
  });

  it('re-indexes changed files, skips unchanged ones and drops removed ones', async () => {
    const a = writeEpisode('A', SPACE_A);
    const b = writeEpisode('B', SPACE_B);
    expect(await index.sync([a, b])).toMatchObject({ indexed: 2, unchanged: 0, removed: 0 });
    expect(await index.sync([a, b])).toMatchObject({ indexed: 0, unchanged: 2, removed: 0 });

    const changedB = writeEpisode('B', JSON.stringify({ segments: [{ start: 0, end: 1, speaker: 'Oor', text: 'Something new about tamales.' }] }));
    expect(await index.sync([a, { ...changedB, mtimeMs: b.mtimeMs + 1000 }])).toMatchObject({ indexed: 1, unchanged: 1 });
    expect(index.search('"tamales"*', 5).map(h => h.tag)).toEqual(['B']);
    expect(index.search('"frater"', 5)).toEqual([]);

    expect(await index.sync([a])).toMatchObject({ removed: 1 });
    expect(index.search('"tamales"*', 5)).toEqual([]);
    expect(index.stats().episodes).toBe(1);
  });

  it('survives a broken transcript file without losing the rest', async () => {
    const broken = writeEpisode('BAD', '{not json');
    const result = await index.sync([broken, writeEpisode('A', SPACE_A)]);
    expect(result).toMatchObject({ indexed: 1, failed: 1 });
    expect(index.search('"maiden"*', 5)).toHaveLength(1);
  });
});
