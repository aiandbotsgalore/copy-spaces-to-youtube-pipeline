import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkRssFeedHealth,
  formatBytesCompact,
  formatPubDateShort,
  parseItunesDurationSeconds,
  parseRssXmlDetails,
  PLATFORM_GUIDES,
  resolveTriFeedUrls,
  TRI_FEED_SPECS,
  YOUTUBE_MAX_PART_SECONDS,
} from '../rssHealth';

afterEach(() => {
  vi.restoreAllMocks();
});

const SAMPLE_XML = (itemsXml: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>SpacePipe Test Show</title>
    <description>Hosted test archive</description>
    <itunes:author>Host Name</itunes:author>
    <itunes:image href="https://spacepipe.app/app-icon.png" />
    ${itemsXml}
  </channel>
</rss>`;

describe('rssHealth helpers', () => {
  it('parses iTunes durations across SS, MM:SS, HH:MM:SS, and rejects invalid inputs', () => {
    expect(parseItunesDurationSeconds('90')).toBe(90);
    expect(parseItunesDurationSeconds('12:34')).toBe(754);
    expect(parseItunesDurationSeconds('10:00:05')).toBe(36005);
    expect(parseItunesDurationSeconds('12:65')).toBeNull();
    expect(parseItunesDurationSeconds('-5')).toBeNull();
    expect(parseItunesDurationSeconds('')).toBeNull();
    expect(parseItunesDurationSeconds('abc')).toBeNull();
  });

  it('formats byte sizes and publication dates safely', () => {
    expect(formatBytesCompact(0)).toBe('');
    expect(formatBytesCompact(Number.NaN)).toBe('');
    expect(formatBytesCompact(512)).toBe('1 KB');
    expect(formatBytesCompact(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytesCompact(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');
    expect(formatPubDateShort('not-a-date')).toBe('not-a-date');
    expect(formatPubDateShort('Mon, 14 Dec 2026 19:30:00 GMT')).toMatch(/Dec 14, 2026/);
  });

  it('resolves Cloud, GitHub Pages, Demo, and unconfigured tri-feed URLs consistently', () => {
    expect(
      resolveTriFeedUrls({
        cloudFeeds: {
          podcast: 'https://spacepipe.app/feeds/my-show/podcast.xml',
          clips: 'https://spacepipe.app/feeds/my-show/clips.xml',
          archive: 'https://spacepipe.app/feeds/my-show/podcast_archive.xml',
        },
        owner: 'ignored',
        repo: 'ignored',
        isPublicBuild: true,
      })
    ).toEqual({
      mode: 'cloud',
      urls: {
        'podcast.xml': 'https://spacepipe.app/feeds/my-show/podcast.xml',
        'clips.xml': 'https://spacepipe.app/feeds/my-show/clips.xml',
        'podcast_archive.xml': 'https://spacepipe.app/feeds/my-show/podcast_archive.xml',
      },
    });

    expect(
      resolveTriFeedUrls({
        cloudFeeds: null,
        owner: 'octocat',
        repo: 'my-spaces',
        isPublicBuild: false,
      })
    ).toEqual({
      mode: 'github',
      urls: {
        'podcast.xml': 'https://octocat.github.io/my-spaces/podcast.xml',
        'clips.xml': 'https://octocat.github.io/my-spaces/clips.xml',
        'podcast_archive.xml': 'https://octocat.github.io/my-spaces/podcast_archive.xml',
      },
    });

    const demo = resolveTriFeedUrls({
      cloudFeeds: null,
      owner: '',
      repo: '',
      isPublicBuild: true,
      pageHref: 'https://spacepipe.app/#rss-preview',
    });
    expect(demo.mode).toBe('demo');
    expect(demo.urls['podcast.xml']).toBe('https://spacepipe.app/podcast.xml');
    expect(demo.urls['clips.xml']).toBe('https://spacepipe.app/clips.xml');
    expect(demo.urls['podcast_archive.xml']).toBe('https://spacepipe.app/podcast_archive.xml');

    expect(
      resolveTriFeedUrls({
        cloudFeeds: null,
        owner: '',
        repo: '',
        isPublicBuild: false,
      }).mode
    ).toBe('unconfigured');
  });

  it('flags >11h58m items only in podcast.xml while allowing them in podcast_archive.xml', () => {
    const xml = SAMPLE_XML(`
      <item>
        <title>Marathon Show (Part 1)</title>
        <pubDate>Mon, 14 Dec 2026 19:30:00 GMT</pubDate>
        <guid>g1</guid>
        <enclosure url="https://spacepipe.app/media/a.m4a" length="10240" type="audio/mp4" />
        <itunes:duration>10:00:00</itunes:duration>
      </item>
      <item>
        <title>Overlong Unsplit Show</title>
        <pubDate>Tue, 15 Dec 2026 19:30:00 GMT</pubDate>
        <guid>g2</guid>
        <enclosure url="https://spacepipe.app/media/b.m4a" length="20480" type="audio/mp4" />
        <itunes:duration>${YOUTUBE_MAX_PART_SECONDS + 120}</itunes:duration>
      </item>
      <item>
        <title>No Audio Item</title>
        <pubDate>not-a-date</pubDate>
        <guid>g3</guid>
        <itunes:duration>05:00</itunes:duration>
      </item>
    `);

    const podcastParsed = parseRssXmlDetails(xml, 'podcast.xml');
    expect(podcastParsed.valid).toBe(true);
    expect(podcastParsed.meta.title).toBe('SpacePipe Test Show');
    expect(podcastParsed.meta.author).toBe('Host Name');
    expect(podcastParsed.meta.imageUrl).toBe('https://spacepipe.app/app-icon.png');
    expect(podcastParsed.episodes[0].title).toBe('Overlong Unsplit Show');
    expect(podcastParsed.overLimitCount).toBe(1);
    expect(podcastParsed.missingEnclosureCount).toBe(1);
    expect(podcastParsed.multipartCount).toBe(1);

    const archiveParsed = parseRssXmlDetails(xml, 'podcast_archive.xml');
    expect(archiveParsed.valid).toBe(true);
    expect(archiveParsed.overLimitCount).toBe(0);
  });

  it('rejects non-RSS and malformed XML payloads', () => {
    expect(parseRssXmlDetails('<html>not rss</html>').valid).toBe(false);
    expect(parseRssXmlDetails('<rss><channel><title>Unclosed').valid).toBe(false);
  });

  it('checks live feed health with Cloud-aware error messages and warning detection', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        SAMPLE_XML(`
          <item>
            <title>Episode 1</title>
            <pubDate>Mon, 14 Dec 2026 19:30:00 GMT</pubDate>
            <guid>ep1</guid>
            <enclosure url="https://spacepipe.app/media/ep1.m4a" length="4096" type="audio/mp4" />
            <itunes:duration>01:02:03</itunes:duration>
          </item>
        `),
        { status: 200, headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } }
      )
    );
    const okRes = await checkRssFeedHealth(
      'https://spacepipe.app/feeds/my-show/podcast.xml',
      'podcast.xml',
      'cloud'
    );
    expect(okRes.status).toBe('ok');
    expect(okRes.episodes).toHaveLength(1);
    expect(okRes.overLimitCount).toBe(0);

    // Cloud 404 must NOT tell the user to deploy GitHub Pages
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    const cloud404 = await checkRssFeedHealth(
      'https://spacepipe.app/feeds/missing/podcast.xml',
      'podcast.xml',
      'cloud'
    );
    expect(cloud404.status).toBe('error');
    expect(cloud404.errorMessage).not.toMatch(/GitHub Pages/i);
    expect(cloud404.errorMessage).toMatch(/podcast\.xml/);

    // GitHub 404 mentions GitHub Pages accurately
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    const gh404 = await checkRssFeedHealth(
      'https://octocat.github.io/demo/podcast.xml',
      'podcast.xml',
      'github'
    );
    expect(gh404.status).toBe('error');
    expect(gh404.errorMessage).toMatch(/GitHub Pages/i);

    // Over-12h item in podcast.xml surfaces warning status
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        SAMPLE_XML(`
          <item>
            <title>Unsplit 13h</title>
            <pubDate>Mon, 14 Dec 2026 19:30:00 GMT</pubDate>
            <guid>ep13h</guid>
            <enclosure url="https://spacepipe.app/media/long.m4a" length="99999" type="audio/mp4" />
            <itunes:duration>13:00:00</itunes:duration>
          </item>
        `),
        { status: 200, headers: { 'Content-Type': 'application/rss+xml' } }
      )
    );
    const warnRes = await checkRssFeedHealth(
      'https://spacepipe.app/feeds/my-show/podcast.xml',
      'podcast.xml',
      'cloud'
    );
    expect(warnRes.status).toBe('warning');
    expect(warnRes.overLimitCount).toBe(1);
    expect(warnRes.warningMessage).toMatch(/11h 58m/);
  });

  it('keeps all three feeds and 3-step platform guides defined', () => {
    expect(TRI_FEED_SPECS.map(s => s.file)).toEqual([
      'podcast.xml',
      'clips.xml',
      'podcast_archive.xml',
    ]);
    expect(PLATFORM_GUIDES.map(g => g.id)).toEqual(['youtube', 'spotify', 'apple']);
    for (const guide of PLATFORM_GUIDES) {
      expect(guide.steps).toHaveLength(3);
      expect(guide.url).toMatch(/^https:\/\//);
    }
  });
});
