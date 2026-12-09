import { describe, it, expect, vi, afterEach } from 'vitest';
import { getReleases, clearReleasesCache } from '../github';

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
});
