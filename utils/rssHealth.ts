/**
 * Pure helpers for SpacePipe's tri-feed RSS distribution panel (`podcast.xml`,
 * `clips.xml`, `podcast_archive.xml`), including live feed health validation,
 * YouTube 12-hour compliance checks, and plain-English platform connection guides.
 */
import type { CloudFeeds } from './cloudApi';

export type FeedKey = 'podcast.xml' | 'clips.xml' | 'podcast_archive.xml';
export type FeedSourceMode = 'cloud' | 'github' | 'demo' | 'unconfigured';
export type PlatformGuideId = 'youtube' | 'spotify' | 'apple';

/** Hard YouTube Podcasts safety ceiling: 11 hours 58 minutes (matches server rssBuilder). */
export const YOUTUBE_MAX_PART_SECONDS = 43_080;

/** Episodes longer than 10 hours are automatically split into (Part 1), (Part 2), ... */
export const YOUTUBE_SPLIT_THRESHOLD_SECONDS = 36_000;

export interface TriFeedSpec {
  file: FeedKey;
  label: string;
  badge: string;
  hint: string;
  accent: 'indigo' | 'amber' | 'slate';
}

export const TRI_FEED_SPECS: TriFeedSpec[] = [
  {
    file: 'podcast.xml',
    label: 'Main Podcast',
    badge: 'YouTube-Safe',
    hint: 'Approved episodes auto-split past 10 hours to stay under YouTube’s 12-hour limit.',
    accent: 'indigo',
  },
  {
    file: 'clips.xml',
    label: 'Highlight Clips',
    badge: 'Clips Only',
    hint: 'Short standout moments only — never mixes full episodes into your clips feed.',
    accent: 'amber',
  },
  {
    file: 'podcast_archive.xml',
    label: 'Full Archive',
    badge: 'Uncut',
    hint: 'Complete unedited recordings, including marathons longer than 12 hours.',
    accent: 'slate',
  },
];

export interface PlatformGuide {
  id: PlatformGuideId;
  name: string;
  shortName: string;
  url: string;
  recommendedFeed: FeedKey;
  secondaryFeedTip?: string;
  steps: [string, string, string];
}

export const PLATFORM_GUIDES: PlatformGuide[] = [
  {
    id: 'youtube',
    name: 'YouTube Studio (Podcasts via RSS)',
    shortName: 'YouTube Studio',
    url: 'https://studio.youtube.com/',
    recommendedFeed: 'podcast.xml',
    secondaryFeedTip: 'You can add clips.xml as a separate podcast if you want short clips published alongside full shows.',
    steps: [
      'Open YouTube Studio and click Create (top right) → New podcast → Submit RSS feed.',
      'Paste your podcast.xml URL below and complete any channel verification prompt.',
      'Choose episode visibility (Unlisted or Public) and publish — new episodes sync automatically.',
    ],
  },
  {
    id: 'spotify',
    name: 'Spotify for Creators',
    shortName: 'Spotify',
    url: 'https://creators.spotify.com/',
    recommendedFeed: 'podcast.xml',
    secondaryFeedTip: 'Want clips in their own Spotify feed? Submit clips.xml as a separate show.',
    steps: [
      'Sign in to Spotify for Creators and pick Add a podcast → Find an existing show.',
      'Paste your podcast.xml URL below so Spotify imports your show title, art, and episodes.',
      'Confirm your language and category, then submit — new Spaces appear automatically.',
    ],
  },
  {
    id: 'apple',
    name: 'Apple Podcasts Connect',
    shortName: 'Apple Podcasts',
    url: 'https://podcastsconnect.apple.com/',
    recommendedFeed: 'podcast.xml',
    secondaryFeedTip: 'Keep podcast_archive.xml for full uncut backups; use podcast.xml for listener distribution.',
    steps: [
      'Sign in to Apple Podcasts Connect and click + next to Shows → New Show → Add a Show with an RSS Feed.',
      'Paste your podcast.xml URL below and click Add so Apple checks your feed and episode audio.',
      'Set availability and content rights, then click Publish to refresh new episodes automatically.',
    ],
  },
];

export interface LiveFeedEpisode {
  title: string;
  duration: string;
  durationSec: number | null;
  pubDate: string;
  url: string;
  size: string;
  sizeBytes: number;
  guid: string;
}

export interface ParsedFeedMeta {
  title: string;
  author: string;
  description: string;
  imageUrl: string;
}

export interface ParsedFeedDetails {
  valid: boolean;
  parseError?: string;
  episodes: LiveFeedEpisode[];
  meta: ParsedFeedMeta;
  overLimitCount: number;
  missingEnclosureCount: number;
  multipartCount: number;
  latestPubDate: string | null;
}

export interface FeedHealthResult {
  status: 'idle' | 'loading' | 'ok' | 'warning' | 'error';
  feed: FeedKey;
  url: string;
  httpStatus: number | null;
  latencyMs: number | null;
  checkedAt: string | null;
  episodes: LiveFeedEpisode[];
  meta: ParsedFeedMeta | null;
  overLimitCount: number;
  missingEnclosureCount: number;
  multipartCount: number;
  latestPubDate: string | null;
  warningMessage: string;
  errorMessage: string;
}

export function createIdleFeedHealth(feed: FeedKey, url = ''): FeedHealthResult {
  return {
    status: 'idle',
    feed,
    url,
    httpStatus: null,
    latencyMs: null,
    checkedAt: null,
    episodes: [],
    meta: null,
    overLimitCount: 0,
    missingEnclosureCount: 0,
    multipartCount: 0,
    latestPubDate: null,
    warningMessage: '',
    errorMessage: '',
  };
}

/**
 * Resolves the active tri-feed URLs for Cloud, GitHub Pages, or Public Demo mode.
 * Keeps Copy buttons and live health checks pointed at the exact same URL.
 */
export function resolveTriFeedUrls(opts: {
  cloudFeeds: CloudFeeds | null | undefined;
  owner: string;
  repo: string;
  isPublicBuild: boolean;
  pageHref?: string;
}): { mode: FeedSourceMode; urls: Record<FeedKey, string> } {
  const { cloudFeeds, isPublicBuild } = opts;
  const owner = (opts.owner || '').trim();
  const repo = (opts.repo || '').trim();

  if (cloudFeeds && (cloudFeeds.podcast || cloudFeeds.clips || cloudFeeds.archive)) {
    return {
      mode: 'cloud',
      urls: {
        'podcast.xml': cloudFeeds.podcast || '',
        'clips.xml': cloudFeeds.clips || '',
        'podcast_archive.xml': cloudFeeds.archive || '',
      },
    };
  }

  if (owner && repo) {
    const base = `https://${encodeURIComponent(owner)}.github.io/${encodeURIComponent(repo)}`;
    return {
      mode: 'github',
      urls: {
        'podcast.xml': `${base}/podcast.xml`,
        'clips.xml': `${base}/clips.xml`,
        'podcast_archive.xml': `${base}/podcast_archive.xml`,
      },
    };
  }

  if (isPublicBuild) {
    const resolveDemo = (file: FeedKey): string => {
      const href = opts.pageHref ?? (typeof window !== 'undefined' ? window.location.href : '');
      if (href) {
        try {
          return new URL(`./${file}`, href).toString();
        } catch {
          return `./${file}`;
        }
      }
      return `./${file}`;
    };
    return {
      mode: 'demo',
      urls: {
        'podcast.xml': resolveDemo('podcast.xml'),
        'clips.xml': resolveDemo('clips.xml'),
        'podcast_archive.xml': resolveDemo('podcast_archive.xml'),
      },
    };
  }

  return {
    mode: 'unconfigured',
    urls: {
      'podcast.xml': '',
      'clips.xml': '',
      'podcast_archive.xml': '',
    },
  };
}

/**
 * Parses `itunes:duration` values in `SS`, `MM:SS`, or `HH:MM:SS` format into whole seconds.
 */
export function parseItunesDurationSeconds(raw: string): number | null {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return null;
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned);
    return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
  }
  const parts = cleaned.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i].trim();
    if (!/^\d+(?:\.\d+)?$/.test(seg)) return null;
    const val = Number(seg);
    if (!Number.isFinite(val) || val < 0) return null;
    if (i > 0 && val >= 60) return null;
    total = total * 60 + val;
  }
  return Math.round(total);
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatPubDateShort(raw: string): string {
  if (!raw) return '';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return raw;
  return new Date(ts).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&')
    .trim();
}

function extractTagText(xml: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i'));
  return match ? decodeXmlEntities(match[1]) : '';
}

function extractAttr(xml: string, tagName: string, attrName: string): string {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagMatch = xml.match(new RegExp(`<${escapedTag}\\b[^>]*>`, 'i'));
  if (!tagMatch) return '';
  const attrMatch = tagMatch[0].match(new RegExp(`${escapedAttr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return attrMatch ? decodeXmlEntities(attrMatch[1] ?? attrMatch[2] ?? '') : '';
}

function finalizeParsedFeed(
  feed: FeedKey,
  meta: ParsedFeedMeta,
  episodes: LiveFeedEpisode[]
): ParsedFeedDetails {
  const sorted = [...episodes].sort((a, b) => (Date.parse(b.pubDate) || 0) - (Date.parse(a.pubDate) || 0));
  const overLimitCount =
    feed === 'podcast.xml'
      ? sorted.filter(ep => ep.durationSec !== null && ep.durationSec > YOUTUBE_MAX_PART_SECONDS).length
      : 0;
  const missingEnclosureCount = sorted.filter(ep => !ep.url).length;
  const multipartCount = sorted.filter(ep => /\(Part\s+\d+\)/i.test(ep.title)).length;
  const latestPubDate = sorted.find(ep => Number.isFinite(Date.parse(ep.pubDate)))?.pubDate || null;

  return {
    valid: true,
    episodes: sorted,
    meta,
    overLimitCount,
    missingEnclosureCount,
    multipartCount,
    latestPubDate,
  };
}

/**
 * Parses RSS XML into structured channel metadata, episode list, and health counters.
 * Uses native `DOMParser` in browsers (catching real XML syntax errors) and a lightweight
 * XML fallback in non-DOM runtimes (Node / Vitest).
 */
export function parseRssXmlDetails(xml: string, feed: FeedKey = 'podcast.xml'): ParsedFeedDetails {
  const raw = String(xml || '').trim();
  const emptyMeta: ParsedFeedMeta = { title: '', author: '', description: '', imageUrl: '' };
  if (!raw || !/<rss\b/i.test(raw)) {
    return {
      valid: false,
      parseError: 'Response is not a valid RSS XML feed.',
      episodes: [],
      meta: emptyMeta,
      overLimitCount: 0,
      missingEnclosureCount: 0,
      multipartCount: 0,
      latestPubDate: null,
    };
  }

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(raw, 'text/xml');
      if (doc.getElementsByTagName('parsererror').length > 0) {
        return {
          valid: false,
          parseError: 'Feed XML contains a formatting error.',
          episodes: [],
          meta: emptyMeta,
          overLimitCount: 0,
          missingEnclosureCount: 0,
          multipartCount: 0,
          latestPubDate: null,
        };
      }
      const channel = doc.querySelector('channel');
      if (!channel) {
        return {
          valid: false,
          parseError: 'Feed XML is missing its <channel> section.',
          episodes: [],
          meta: emptyMeta,
          overLimitCount: 0,
          missingEnclosureCount: 0,
          multipartCount: 0,
          latestPubDate: null,
        };
      }
      const itunesImg = channel.getElementsByTagName('itunes:image')[0]?.getAttribute('href') || '';
      const stdImg = channel.querySelector(':scope > image > url')?.textContent?.trim() || '';
      const meta: ParsedFeedMeta = {
        title: channel.querySelector(':scope > title')?.textContent?.trim() || '',
        description: channel.querySelector(':scope > description')?.textContent?.trim() || '',
        author:
          channel.getElementsByTagName('itunes:author')[0]?.textContent?.trim() ||
          channel.getElementsByTagName('itunes:name')[0]?.textContent?.trim() ||
          '',
        imageUrl: itunesImg || stdImg,
      };
      const items = Array.from(doc.querySelectorAll('item'));
      const episodes: LiveFeedEpisode[] = items.map(item => {
        const enc = item.querySelector('enclosure');
        const durEl = item.getElementsByTagName('itunes:duration')[0] || item.querySelector('duration');
        const duration = durEl?.textContent?.trim() || '';
        const sizeBytes = Math.max(0, Number(enc?.getAttribute('length') || 0) || 0);
        return {
          title: item.querySelector('title')?.textContent?.trim() || 'Untitled',
          duration,
          durationSec: parseItunesDurationSeconds(duration),
          pubDate: item.querySelector('pubDate')?.textContent?.trim() || '',
          url: enc?.getAttribute('url')?.trim() || '',
          size: formatBytesCompact(sizeBytes),
          sizeBytes,
          guid: item.querySelector('guid')?.textContent?.trim() || '',
        };
      });
      return finalizeParsedFeed(feed, meta, episodes);
    } catch {
      return {
        valid: false,
        parseError: 'Could not parse feed XML.',
        episodes: [],
        meta: emptyMeta,
        overLimitCount: 0,
        missingEnclosureCount: 0,
        multipartCount: 0,
        latestPubDate: null,
      };
    }
  }

  // Pure-TS fallback for non-DOM environments (e.g. Vitest Node runtime)
  if (!/<channel\b[^>]*>[\s\S]*<\/channel>/i.test(raw) || !/<\/rss>\s*$/i.test(raw)) {
    return {
      valid: false,
      parseError: 'Feed XML is incomplete or malformed.',
      episodes: [],
      meta: emptyMeta,
      overLimitCount: 0,
      missingEnclosureCount: 0,
      multipartCount: 0,
      latestPubDate: null,
    };
  }
  const channelMatch = raw.match(/<channel\b[^>]*>([\s\S]*?)<\/channel>/i);
  const channelInner = channelMatch ? channelMatch[1] : '';
  const channelHeader = channelInner.replace(/<item\b[\s\S]*?<\/item>/gi, '');
  const stdImageBlock = channelHeader.match(/<image\b[^>]*>([\s\S]*?)<\/image>/i)?.[1] || '';
  const meta: ParsedFeedMeta = {
    title: extractTagText(channelHeader, 'title'),
    description: extractTagText(channelHeader, 'description'),
    author: extractTagText(channelHeader, 'itunes:author') || extractTagText(channelHeader, 'itunes:name'),
    imageUrl: extractAttr(channelHeader, 'itunes:image', 'href') || extractTagText(stdImageBlock, 'url'),
  };
  const itemMatches = channelInner.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];
  const episodes: LiveFeedEpisode[] = itemMatches.map(block => {
    const duration = extractTagText(block, 'itunes:duration') || extractTagText(block, 'duration');
    const sizeBytes = Math.max(0, Number(extractAttr(block, 'enclosure', 'length') || 0) || 0);
    return {
      title: extractTagText(block, 'title') || 'Untitled',
      duration,
      durationSec: parseItunesDurationSeconds(duration),
      pubDate: extractTagText(block, 'pubDate'),
      url: extractAttr(block, 'enclosure', 'url'),
      size: formatBytesCompact(sizeBytes),
      sizeBytes,
      guid: extractTagText(block, 'guid'),
    };
  });
  return finalizeParsedFeed(feed, meta, episodes);
}

function friendlyFeedError(feed: FeedKey, mode: FeedSourceMode, status: number | null, fallback?: string): string {
  if (mode === 'cloud') {
    if (status === 404) return `Could not find your ${feed} feed. Save your feed slug in Feed Settings or try again.`;
    if (status === 503) return 'Feed service is temporarily unavailable. Please try again in a moment.';
    if (status !== null) return `Your ${feed} feed returned HTTP ${status}. Please retry in a moment.`;
    return fallback || `Could not reach your ${feed} feed right now.`;
  }
  if (mode === 'github') {
    if (status === 404) return `${feed} is not published on GitHub Pages yet — it goes live after your first deployed run.`;
    if (status !== null) return `${feed} returned HTTP ${status}. Check your GitHub Pages deployment.`;
    return fallback || `Could not reach ${feed} on GitHub Pages yet.`;
  }
  if (mode === 'demo') {
    if (status !== null) return `Sample ${feed} returned HTTP ${status}.`;
    return fallback || `Could not load sample ${feed}.`;
  }
  return 'Sign in with Google to activate your live podcast feeds.';
}

/**
 * Fetches and validates one RSS feed with timeout protection and accurate plain-English status.
 */
export async function checkRssFeedHealth(
  url: string,
  feed: FeedKey,
  mode: FeedSourceMode,
  timeoutMs = 10_000
): Promise<FeedHealthResult> {
  const checkedAt = new Date().toISOString();
  if (!url) {
    return {
      ...createIdleFeedHealth(feed, ''),
      status: 'error',
      checkedAt,
      errorMessage: friendlyFeedError(feed, mode, null),
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();

  try {
    const res = await fetch(url, {
      cache: 'no-store',
      signal: controller?.signal,
    });
    const latencyMs = Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started)
    );
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ...createIdleFeedHealth(feed, url),
        status: 'error',
        httpStatus: res.status,
        latencyMs,
        checkedAt,
        errorMessage: friendlyFeedError(feed, mode, res.status),
      };
    }
    const xml = await res.text();
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('xml') &&
      !contentType.includes('rss') &&
      !contentType.includes('text') &&
      !xml.includes('<rss')
    ) {
      return {
        ...createIdleFeedHealth(feed, url),
        status: 'error',
        httpStatus: res.status,
        latencyMs,
        checkedAt,
        errorMessage: `Unexpected response format (${contentType}).`,
      };
    }
    const parsed = parseRssXmlDetails(xml, feed);
    if (!parsed.valid) {
      return {
        ...createIdleFeedHealth(feed, url),
        status: 'error',
        httpStatus: res.status,
        latencyMs,
        checkedAt,
        errorMessage: parsed.parseError || 'Feed XML is invalid.',
      };
    }

    const warnings: string[] = [];
    if (parsed.overLimitCount > 0) {
      warnings.push(
        `${parsed.overLimitCount} episode${parsed.overLimitCount === 1 ? '' : 's'} exceed YouTube’s 11h 58m safety cap.`
      );
    }
    if (parsed.missingEnclosureCount > 0) {
      warnings.push(
        `${parsed.missingEnclosureCount} item${parsed.missingEnclosureCount === 1 ? ' is' : 's are'} missing an audio link.`
      );
    }

    return {
      status: warnings.length > 0 ? 'warning' : 'ok',
      feed,
      url,
      httpStatus: res.status,
      latencyMs,
      checkedAt,
      episodes: parsed.episodes,
      meta: parsed.meta,
      overLimitCount: parsed.overLimitCount,
      missingEnclosureCount: parsed.missingEnclosureCount,
      multipartCount: parsed.multipartCount,
      latestPubDate: parsed.latestPubDate,
      warningMessage: warnings.join(' '),
      errorMessage: '',
    };
  } catch (err) {
    const latencyMs = Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started)
    );
    const isAbort = (err as Error)?.name === 'AbortError';
    const msg = isAbort
      ? `Checking ${feed} timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`
      : friendlyFeedError(feed, mode, null);
    return {
      ...createIdleFeedHealth(feed, url),
      status: 'error',
      latencyMs,
      checkedAt,
      errorMessage: msg,
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
