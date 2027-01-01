/**
 * Pure helpers and types for SpacePipe's signed-out public landing page.
 */

export interface DemoTranscriptTurn {
  start: number;
  end: number;
  speaker: string;
  text: string;
}

export interface DemoSpaceSummary {
  release_id: number;
  release_tag: string;
  title: string;
  published_at: string;
  episode_date: string;
  audio_url: string;
  duration_sec: number;
  host_handle: string;
  speakers: string[];
  segments: DemoTranscriptTurn[];
}

export interface DemoClipItem {
  id: string;
  release_tag: string;
  title: string;
  category: string;
  start_seconds: number;
  end_seconds: number;
  duration: number;
  speakers: string[];
  transcript_snippet: string;
  file_path: string;
}

export type LandingRssKey = 'podcast' | 'clips' | 'archive';

export interface LandingRssMeta {
  key: LandingRssKey;
  filename: string;
  path: string;
  badge: string;
  label: string;
  description: string;
}

export const LANDING_RSS_FEEDS: LandingRssMeta[] = [
  {
    key: 'podcast',
    filename: 'podcast.xml',
    path: './podcast.xml',
    badge: 'YouTube-Safe',
    label: 'Main Podcast Feed',
    description: 'Standard episodes automatically split under 12h (Part 1, Part 2) for YouTube Studio, Spotify, and Apple Podcasts.',
  },
  {
    key: 'clips',
    filename: 'clips.xml',
    path: './clips.xml',
    badge: 'Clips Only',
    label: 'Highlight Clips Feed',
    description: 'Standalone short clips cut from transcripts, kept strictly separate from full-length episodes.',
  },
  {
    key: 'archive',
    filename: 'podcast_archive.xml',
    path: './podcast_archive.xml',
    badge: 'Uncut Archive',
    label: 'Full Marathon Archive',
    description: 'Unedited full-length recordings preserved intact, including 10+ hour marathon Spaces.',
  },
];

export interface PublicLandingVisibilityInput {
  demoMode: boolean;
  hasCloudUser: boolean;
  hasGitHubUser: boolean;
  hash: string;
  landingDismissed: boolean;
}

/**
 * Shows the standalone signed-out landing page only on the public root URL
 * (or `#landing` / `#welcome`). Deep links like `#transcripts`, `#library`,
 * and `#dashboard` enter the workspace directly so bookmarks and mobile tabs work.
 */
export function shouldShowPublicLanding({
  demoMode,
  hasCloudUser,
  hasGitHubUser,
  hash,
  landingDismissed,
}: PublicLandingVisibilityInput): boolean {
  if (!demoMode) return false;
  if (hasCloudUser || hasGitHubUser) return false;
  if (landingDismissed) return false;
  const cleaned = String(hash || '').replace(/^#\/?/, '').trim().toLowerCase();
  return (
    cleaned === '' ||
    cleaned === 'landing' ||
    cleaned === 'welcome' ||
    cleaned === 'top' ||
    cleaned === 'demo' ||
    cleaned === 'workflow' ||
    cleaned === 'beta'
  );
}

export function formatLandingTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function filterDemoTranscriptTurns(
  turns: DemoTranscriptTurn[],
  query: string,
): DemoTranscriptTurn[] {
  const trimmed = String(query || '').trim().toLowerCase();
  if (!trimmed) return turns;
  return turns.filter(
    turn =>
      turn.text.toLowerCase().includes(trimmed) ||
      turn.speaker.toLowerCase().includes(trimmed),
  );
}

export interface HighlightChunk {
  text: string;
  match: boolean;
}

/**
 * Splits text into plain/matched pieces without regex escaping risks or raw HTML.
 */
export function splitHighlightChunks(text: string, query: string): HighlightChunk[] {
  const source = String(text ?? '');
  const needle = String(query || '').trim();
  if (!needle) return [{ text: source, match: false }];

  const lowerSource = source.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const chunks: HighlightChunk[] = [];
  let cursor = 0;

  while (cursor < source.length) {
    const idx = lowerSource.indexOf(lowerNeedle, cursor);
    if (idx === -1) {
      chunks.push({ text: source.slice(cursor), match: false });
      break;
    }
    if (idx > cursor) {
      chunks.push({ text: source.slice(cursor, idx), match: false });
    }
    chunks.push({ text: source.slice(idx, idx + needle.length), match: true });
    cursor = idx + needle.length;
  }

  return chunks.length > 0 ? chunks : [{ text: source, match: false }];
}

export function getShortDemoTitle(title: string, maxLen = 28): string {
  const clean = String(title || '').trim();
  if (/Real-Time Whisper v3/i.test(clean)) return 'Whisper v3 & Speakers';
  if (/Owning Your Audio Archive/i.test(clean)) return 'Open Podcast RSS';
  if (/Zero-Server Search/i.test(clean)) return 'Zero-Server Search';
  const colonIdx = clean.indexOf(':');
  const head = colonIdx > 8 ? clean.slice(0, colonIdx).trim() : clean;
  if (head.length <= maxLen) return head;
  return `${head.slice(0, Math.max(1, maxLen - 1)).trim()}…`;
}
