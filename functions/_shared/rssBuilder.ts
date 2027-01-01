/**
 * Dynamic tri-feed RSS XML builder for SpacePipe Public Cloud.
 * Strictly isolates:
 *   - `podcast.xml`: approved, non-cleared, <= 11h 58m YouTube-safe parts (no archive-only, no clips)
 *   - `podcast_archive.xml`: all non-cleared full recordings (no clips)
 *   - `clips.xml`: non-cleared highlight clips only
 *
 * Uses permanent capability URLs (`/media/{part_token}.{ext}`) decoupled from `feed_slug`
 * so renaming a user's podcast slug never breaks YouTube/Apple Podcasts enclosures.
 */
import type { CloudClipRow, CloudSpacePartRow, CloudSpaceRow, CloudUserRow } from './cloudTypes';
import { buildRssDescriptionWithSummary, type CloudEpisodeSummary } from './cloudSummaries';
import { extensionForMime } from './cloudUrlPolicy';

export type FeedKind = 'podcast.xml' | 'podcast_archive.xml' | 'clips.xml';

/** Hard YouTube Podcasts safety ceiling: 11 hours 58 minutes */
export const YOUTUBE_MAX_PART_SECONDS = 43_080;

// Illegal XML 1.0 ASCII control characters (must be stripped, not escaped)
const XML_INVALID_CTRL_RE = new RegExp('[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]', 'g');

export function escapeXml(raw: string): string {
  return String(raw || '')
    .replace(XML_INVALID_CTRL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatItunesDuration(totalSeconds: number): string {
  const secs = Math.max(0, Math.round(totalSeconds || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function toRfc2822(iso: string): string {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toUTCString() : new Date().toUTCString();
}

export interface SpaceWithParts {
  space: CloudSpaceRow;
  parts: CloudSpacePartRow[];
  summary?: CloudEpisodeSummary | null;
}

export interface BuildRssInput {
  origin: string;
  feed: FeedKind;
  user: Pick<CloudUserRow, 'feed_slug' | 'podcast_title' | 'podcast_description' | 'podcast_author' | 'display_name'>;
  spaces: SpaceWithParts[];
  clips: CloudClipRow[];
}

export function buildTriFeedRss(input: BuildRssInput): string {
  const { origin, feed, user } = input;
  const baseTitle = (user.podcast_title || 'My SpacePipe Archive').trim();
  const channelTitle =
    feed === 'clips.xml'
      ? `${baseTitle} — Highlight Clips`
      : feed === 'podcast_archive.xml'
        ? `${baseTitle} — Full Archive`
        : baseTitle;
  const channelDesc = (user.podcast_description || 'Archived Spaces and audio episodes.').trim();
  const author = (user.podcast_author || user.display_name || 'SpacePipe Creator').trim();
  const selfUrl = `${origin}/feeds/${encodeURIComponent(user.feed_slug)}/${feed}`;
  const siteUrl = `${origin}/`;

  const items: string[] = [];

  if (feed === 'clips.xml') {
    const eligibleClips = input.clips
      .filter(c => !c.audio_cleared_at && c.size_bytes > 0)
      .sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));

    for (const clip of eligibleClips) {
      const ext = extensionForMime(clip.mime_type);
      const mediaUrl = `${origin}/media/${encodeURIComponent(clip.part_token)}${ext}`;
      const durationSec = Math.max(0, (clip.end_sec || 0) - (clip.start_sec || 0));
      items.push(
        [
          '    <item>',
          `      <title>${escapeXml(clip.title)}</title>`,
          `      <description>${escapeXml(`Highlight clip (${formatItunesDuration(durationSec)})`)}</description>`,
          `      <guid isPermaLink="false">${escapeXml(clip.part_token)}</guid>`,
          `      <pubDate>${escapeXml(toRfc2822(clip.created_at))}</pubDate>`,
          `      <enclosure url="${escapeXml(mediaUrl)}" length="${Math.max(0, Math.floor(clip.size_bytes))}" type="${escapeXml(clip.mime_type)}" />`,
          `      <itunes:duration>${escapeXml(formatItunesDuration(durationSec))}</itunes:duration>`,
          '      <itunes:episodeType>bonus</itunes:episodeType>',
          '    </item>',
        ].join('\n')
      );
    }
  } else {
    const eligibleSpaces = input.spaces
      .filter(entry => entry.space.status === 'ready' && !entry.space.audio_cleared_at)
      .filter(entry => (feed === 'podcast.xml' ? entry.space.youtube_status === 'approved' : true))
      .sort((a, b) => (Date.parse(b.space.recorded_at) || 0) - (Date.parse(a.space.recorded_at) || 0));

    for (const { space, parts, summary } of eligibleSpaces) {
      const sortedParts = [...parts].sort((a, b) => a.part_number - b.part_number);
      for (const part of sortedParts) {
        if (part.size_bytes <= 0) continue;
        const effectiveDuration =
          part.duration_sec > 0
            ? part.duration_sec
            : sortedParts.length === 1
              ? space.duration_sec
              : 0;
        if (feed === 'podcast.xml') {
          if (part.is_archive_only === 1) continue;
          if (effectiveDuration > YOUTUBE_MAX_PART_SECONDS) continue;
        }
        const ext = extensionForMime(part.mime_type);
        const mediaUrl = `${origin}/media/${encodeURIComponent(part.part_token)}${ext}`;
        const labelSuffix =
          sortedParts.length > 1 || (part.label && part.label.trim().length > 0)
            ? ` ${part.label || `(Part ${part.part_number})`}`
            : '';
        const itemTitle = `${space.title}${labelSuffix}`.trim();
        const desc = buildRssDescriptionWithSummary({
          customDescription: space.description,
          hostHandle: space.host_handle,
          summary: summary || null,
          partStartSec: sortedParts.length > 1 ? part.start_sec : 0,
          partEndSec: sortedParts.length > 1 ? part.end_sec : null,
        });

        items.push(
          [
            '    <item>',
            `      <title>${escapeXml(itemTitle)}</title>`,
            `      <description>${escapeXml(desc)}</description>`,
            `      <guid isPermaLink="false">${escapeXml(part.part_token)}</guid>`,
            `      <pubDate>${escapeXml(toRfc2822(space.recorded_at))}</pubDate>`,
            `      <enclosure url="${escapeXml(mediaUrl)}" length="${Math.max(0, Math.floor(part.size_bytes))}" type="${escapeXml(part.mime_type)}" />`,
            `      <itunes:duration>${escapeXml(formatItunesDuration(part.duration_sec || space.duration_sec))}</itunes:duration>`,
            '      <itunes:explicit>false</itunes:explicit>',
            '    </item>',
          ].join('\n')
        );
      }
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${escapeXml(channelTitle)}</title>`,
    `    <link>${escapeXml(siteUrl)}</link>`,
    `    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml" />`,
    `    <description>${escapeXml(channelDesc)}</description>`,
    '    <language>en-us</language>',
    `    <itunes:author>${escapeXml(author)}</itunes:author>`,
    '    <itunes:explicit>false</itunes:explicit>',
    `    <lastBuildDate>${escapeXml(new Date().toUTCString())}</lastBuildDate>`,
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}
