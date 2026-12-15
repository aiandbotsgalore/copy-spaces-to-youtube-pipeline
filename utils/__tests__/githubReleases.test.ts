import { describe, it, expect, vi, afterEach } from 'vitest';
import { getReleases, clearReleasesCache, mergeReleasesWithSummaryIndex } from '../github';
import { buildLocalAndRemoteCandidateUrls } from '../transcriptData';

function makeRelease(idx: number) {
  return {
    id: idx,
    tag_name: `20261201_ep_${idx}`,
    name: `Episode ${idx}`,
    body: '',
    html_url: `https://github.com/o/r/releases/tag/20261201_ep_${idx}`,
    created_at: '2026-12-01T00:00:00Z',
    published_at: '2026-12-01T00:00:00Z',
    draft: false,
    prerelease: false,
    assets: [],
  };
}

describe('getReleases 1,000-item GitHub REST ceiling protection', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    clearReleasesCache('owner', 'repo');
  });

  it('caps pagination at page 10 when Link header reports page=11+ (no HTTP 422 crash)', async () => {
    const requestedPages: number[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      const match = url.match(/[?&]page=(\d+)/);
      const page = match ? Number(match[1]) : 1;
      requestedPages.push(page);
      if (page > 10) {
        return new Response(JSON.stringify({ message: 'Only the first 1000 results are available.' }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      }
      const batch = Array.from({ length: 100 }, (_, i) => makeRelease((page - 1) * 100 + i + 1));
      const headers = new Headers({ 'content-type': 'application/json' });
      if (page === 1) {
        headers.set(
          'Link',
          '<https://api.github.com/repos/owner/repo/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repos/owner/repo/releases?per_page=100&page=12>; rel="last"'
        );
      }
      return new Response(JSON.stringify(batch), { status: 200, headers });
    }) as any;

    const releases = await getReleases('', 'owner', 'repo', true);
    expect(releases).toHaveLength(1000);
    expect(requestedPages).not.toContain(11);
    expect(requestedPages).not.toContain(12);
    expect(Math.max(...requestedPages)).toBe(10);
  });

  it('keeps previously fetched pages if GitHub returns HTTP 422 on a later page', async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      const match = url.match(/[?&]page=(\d+)/);
      const page = match ? Number(match[1]) : 1;
      if (page >= 3) {
        return new Response(JSON.stringify({ message: 'Pagination limit' }), { status: 422 });
      }
      const batch = Array.from({ length: 100 }, (_, i) => makeRelease((page - 1) * 100 + i + 1));
      return new Response(JSON.stringify(batch), { status: 200 });
    }) as any;

    const releases = await getReleases('', 'owner', 'repo', true);
    expect(releases).toHaveLength(200);
  });

  it('uses GraphQL cursor pagination to exceed 1,000 releases when authenticated', async () => {
    globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const cursor = body.variables?.cursor ?? null;
        if (!cursor) {
          return new Response(JSON.stringify({
            data: {
              repository: {
                releases: {
                  pageInfo: { hasNextPage: true, endCursor: 'c1' },
                  nodes: Array.from({ length: 2 }, (_, i) => ({
                    databaseId: 2000 + i,
                    tagName: `20260101_older_${i}`,
                    name: `Older Episode ${i}`,
                    description: '',
                    url: `https://github.com/o/r/releases/tag/20260101_older_${i}`,
                    publishedAt: '2026-01-01T00:00:00Z',
                    createdAt: '2026-01-01T00:00:00Z',
                    isDraft: false,
                    isPrerelease: false,
                    releaseAssets: { nodes: [] },
                  })),
                },
              },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          data: {
            repository: {
              releases: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: Array.from({ length: 1005 }, (_, i) => ({
                  databaseId: i + 1,
                  tagName: `20261201_ep_${i + 1}`,
                  name: `Episode ${i + 1}`,
                  description: '',
                  url: `https://github.com/o/r/releases/tag/20261201_ep_${i + 1}`,
                  publishedAt: '2026-12-01T00:00:00Z',
                  createdAt: '2026-12-01T00:00:00Z',
                  isDraft: false,
                  isPrerelease: false,
                  releaseAssets: { nodes: [] },
                })),
              },
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const match = url.match(/[?&]page=(\d+)/);
      const page = match ? Number(match[1]) : 1;
      const batch = Array.from({ length: 100 }, (_, i) => makeRelease((page - 1) * 100 + i + 1));
      const headers = new Headers({ 'content-type': 'application/json' });
      if (page === 1) {
        headers.set('Link', '<https://api.github.com/repos/owner/repo/releases?per_page=100&page=12>; rel="last"');
      }
      return new Response(JSON.stringify(batch), { status: 200, headers });
    }) as any;

    const releases = await getReleases('ghp_testtoken', 'owner', 'repo', true);
    expect(releases.length).toBeGreaterThan(1000);
    expect(releases.some(r => r.tag_name === '20260101_older_0')).toBe(true);
  });

  it('merges live releases with full summaryIndex so older episodes past 1,000 stay visible', () => {
    const live = [makeRelease(1), makeRelease(2)];
    const summary = [
      {
        release_id: 2,
        release_tag: '20261201_ep_2',
        title: 'Episode 2 (summary)',
        published_at: '2026-12-01T00:00:00Z',
        audio_url: 'https://example.com/2.mp3',
        segment_count: 10,
      },
      {
        release_id: 1050,
        release_tag: '20250115_older_archive',
        title: 'Older Archive Episode',
        published_at: '2025-01-15T00:00:00Z',
        audio_url: 'https://example.com/1050.mp3',
        segment_count: 250,
      },
    ];
    const merged = mergeReleasesWithSummaryIndex(live, summary, 'owner', 'repo');
    expect(merged).toHaveLength(3);
    // Live release wins over duplicate summary tag
    expect(merged.find(r => r.tag_name === '20261201_ep_2')?.name).toBe('Episode 2');
    // Older episode beyond 1,000 is synthesized cleanly with audio asset & GitHub URL
    const older = merged.find(r => r.tag_name === '20250115_older_archive');
    expect(older?.name).toBe('Older Archive Episode');
    expect(older?.assets[0]?.browser_download_url).toBe('https://example.com/1050.mp3');
    expect(older?.html_url).toBe('https://github.com/owner/repo/releases/tag/20250115_older_archive');
  });

  it('routes production episode transcript fetches to Cloudflare R2 CDN before GitHub raw fallback', () => {
    const urls = buildLocalAndRemoteCandidateUrls('transcripts/episodes/20261212_demo.json', 'owner', 'repo');
    expect(urls[0]).toMatch(/^https:\/\/pub-[a-z0-9]+\.r2\.dev\/transcripts\/episodes\/20261212_demo\.json$/);
    expect(urls[urls.length - 1]).toBe('https://raw.githubusercontent.com/owner/repo/master/public/transcripts/episodes/20261212_demo.json');
  });
});
