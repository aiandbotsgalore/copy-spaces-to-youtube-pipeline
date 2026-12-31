import { describe, it, expect } from 'vitest';
import { buildCloudSearchUrl } from '../cloudSearch';

describe('buildCloudSearchUrl', () => {
  it('omits ALL defaults and trims @ from host', () => {
    const url = buildCloudSearchUrl('https://spacepipe-search.example.workers.dev/', {
      query: '  "front door"  ',
      host: '@LoganBlack',
      speaker: 'ALL',
      tag: 'ALL',
      category: 'ALL',
      mention: 'ALL',
    });
    expect(url).toBe(
      'https://spacepipe-search.example.workers.dev/search?q=%22front+door%22&host=LoganBlack&limit=200'
    );
  });

  it('includes speaker, tag, category, mention and clamps limit to 300', () => {
    const url = buildCloudSearchUrl('https://spacepipe-search.example.workers.dev', {
      speaker: 'Sav',
      tag: '20261212_1jPXYpMXdnqpVV',
      category: 'DOXXING',
      mention: 'LOGAN',
      limit: 999,
    });
    expect(url).toBe(
      'https://spacepipe-search.example.workers.dev/search?speaker=Sav&tag=20261212_1jPXYpMXdnqpVV&category=DOXXING&mention=LOGAN&limit=300'
    );
  });

  it('falls back to 200 when limit is non-finite (NaN or Infinity)', () => {
    expect(
      buildCloudSearchUrl('https://spacepipe-search.example.workers.dev', {
        query: 'test',
        limit: Number.NaN,
      })
    ).toBe('https://spacepipe-search.example.workers.dev/search?q=test&limit=200');
    expect(
      buildCloudSearchUrl('https://spacepipe-search.example.workers.dev', {
        query: 'test',
        limit: Number.POSITIVE_INFINITY,
      })
    ).toBe('https://spacepipe-search.example.workers.dev/search?q=test&limit=200');
  });
});
