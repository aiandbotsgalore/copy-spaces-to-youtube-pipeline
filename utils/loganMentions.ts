import type { StitchedAudioPart } from '../contexts/PlayerContext';

export type RoomStatus = 'absent_named_roster' | 'unidentified_roster' | 'logan_present';
export type AiRelation = 'about_logan' | 'to_logan' | 'passing_greeting' | 'self_reference';
export type AiTone = 'accusation' | 'support' | 'gossip' | 'claim_or_story' | 'casual_neutral';

export interface RawAudioPart {
  part: number;
  label?: string;
  audio_url: string;
  name?: string;
  size?: number;
  start_sec: number;
  end_sec?: number | null;
  duration_sec?: number;
}

export interface LoganEpisodeMeta {
  t: string; // title
  p: string; // published_at ISO
  a: string; // audio_url
  r: RoomStatus;
  n: number; // total segments in episode
  h?: string; // host_handle
  ap?: RawAudioPart[]; // optional multi-part audio_parts
}

export interface LoganMonthSummary {
  month: string;
  file: string;
  files?: string[];
  threads: number;
  hits: number;
  non_self_threads: number;
  absent_named_threads: number;
  unidentified_threads: number;
}

export interface LoganSpeakerRank {
  name: string;
  threads: number;
  hits: number;
  is_generic: boolean;
  is_self: boolean;
}

export interface LoganMentionsManifest {
  version: number;
  generated_at: string;
  pattern: string;
  thread_gap_sec: number;
  total_episodes_scanned: number;
  episodes_with_mentions: number;
  total_hits: number;
  total_threads: number;
  non_self_threads: number;
  greeting_only_threads: number;
  ai_tagged_threads: number;
  room_thread_counts: Record<RoomStatus, number>;
  room_episode_counts: Record<RoomStatus, number>;
  months: LoganMonthSummary[];
  speakers: LoganSpeakerRank[];
  episodes: Record<string, LoganEpisodeMeta>;
}

export interface LoganHit {
  k: string; // stable individual hit key: "{tag}:{start_ms}"
  i: number; // segment index in episode JSON
  s: number; // start_sec
  e: number; // end_sec
  sp: string; // effective speaker name
  tx: string; // exact verbatim text
  sf: boolean; // spoken by Logan himself
}

export interface LoganThread {
  id: string; // "{tag}:{first_hit_start_ms}"
  ep: string; // release_tag
  m: string; // YYYY-MM
  p: string; // published_at ISO
  r: RoomStatus;
  s: number; // thread start_sec
  e: number; // thread end_sec
  sp: string[]; // unique speakers in thread
  sf: boolean; // all hits by Logan himself
  gr: boolean; // all hits are short greetings
  h: LoganHit[];
}

export interface LoganAiTag {
  r: AiRelation;
  t: AiTone;
  s: string; // 1-line summary
  hk?: string[];
  m?: string;
  at?: string;
}

export interface LoganAiTagsStore {
  version: number;
  updated_at: string;
  tags: Record<string, LoganAiTag>;
}

export interface LoganBookmark {
  hitKey: string;
  episodeTag: string;
  startSec: number;
  speaker: string;
  quote: string;
  note: string;
  savedAt: string;
}

export interface LoganFilterState {
  month: string; // 'ALL' or 'YYYY-MM'
  room: 'all' | RoomStatus;
  relation: 'all' | AiRelation;
  tone: 'all' | AiTone;
  speaker: string; // 'ALL' or speaker name
  hideSelf: boolean;
  hideGreetings: boolean;
  starredOnly: boolean;
  search: string;
  dateFrom: string; // YYYY-MM-DD or ''
  dateTo: string; // YYYY-MM-DD or ''
  sortOrder: 'oldest' | 'newest';
  viewMode: 'threads' | 'lines';
}

export function toStitchedAudioParts(rawParts?: RawAudioPart[]): StitchedAudioPart[] | undefined {
  if (!Array.isArray(rawParts) || rawParts.length === 0) return undefined;
  return rawParts
    .filter(p => p && typeof p.audio_url === 'string' && p.audio_url.trim().length > 0)
    .map((p, idx) => ({
      partNumber: Number.isFinite(p.part) ? p.part : idx + 1,
      label: p.label || `Part ${Number.isFinite(p.part) ? p.part : idx + 1}`,
      audioUrl: p.audio_url,
      startSec: Number.isFinite(p.start_sec) ? Math.max(0, p.start_sec) : 0,
      endSec: typeof p.end_sec === 'number' && Number.isFinite(p.end_sec) ? p.end_sec : null,
      durationSec: typeof p.duration_sec === 'number' && Number.isFinite(p.duration_sec) ? p.duration_sec : undefined,
    }));
}

export function buildAiHitLookup(tags: Record<string, LoganAiTag>): Map<string, LoganAiTag> {
  const map = new Map<string, LoganAiTag>();
  for (const entry of Object.values(tags)) {
    if (!entry || !Array.isArray(entry.hk)) continue;
    for (const hk of entry.hk) {
      map.set(hk, entry);
    }
  }
  return map;
}

export function resolveThreadAiTag(
  thread: LoganThread,
  tags: Record<string, LoganAiTag>,
  hitLookup: Map<string, LoganAiTag>
): LoganAiTag | undefined {
  if (tags[thread.id]) return tags[thread.id];
  for (const hit of thread.h) {
    const found = hitLookup.get(hit.k);
    if (found) return found;
  }
  return undefined;
}

export function formatSecClock(sec: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatShortDate(iso: string): string {
  if (!iso) return 'Unknown Date';
  const datePart = iso.slice(0, 10);
  const [y, m, d] = datePart.split('-').map(Number);
  if (!y || !m || !d) return datePart;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function formatCitation(
  publishedAt: string,
  startSec: number,
  speaker: string,
  episodeTitle: string,
  quote: string
): string {
  const d = (publishedAt || '').slice(0, 10) || 'Unknown-Date';
  return `[${d} ${formatSecClock(startSec)}] ${speaker} (${episodeTitle}): "${quote.trim()}"`;
}

export function isThreadStarred(thread: LoganThread, bookmarks: Record<string, LoganBookmark>): boolean {
  return thread.h.some(hit => Boolean(bookmarks[hit.k]));
}

export function getThreadBookmarkNote(thread: LoganThread, bookmarks: Record<string, LoganBookmark>): string {
  for (const hit of thread.h) {
    const bm = bookmarks[hit.k];
    if (bm && bm.note) return bm.note;
  }
  return '';
}

export function detectFilterConflict(
  filters: LoganFilterState,
  totalLoaded: number,
  matchedCount: number
): string | null {
  if (matchedCount > 0 || totalLoaded === 0) return null;
  if (filters.room === 'absent_named_roster' && !filters.hideSelf && filters.speaker.toLowerCase().includes('logan')) {
    return 'You filtered for "Rooms Without Logan" and selected Logan as the speaker at the same time.';
  }
  if (filters.starredOnly) {
    return 'No starred mentions match the rest of your active filters.';
  }
  if (filters.relation !== 'all' || filters.tone !== 'all') {
    return 'AI tags are still populating or no tagged threads in this month match that exact combination.';
  }
  return 'Your current filter combination returned 0 mentions.';
}

export function exportBookmarksMarkdown(
  bookmarks: Record<string, LoganBookmark>,
  episodes: Record<string, LoganEpisodeMeta>
): string {
  const list = Object.values(bookmarks).sort((a, b) => {
    const pa = episodes[a.episodeTag]?.p || a.episodeTag;
    const pb = episodes[b.episodeTag]?.p || b.episodeTag;
    if (pa !== pb) return pa.localeCompare(pb);
    return a.startSec - b.startSec;
  });
  const lines: string[] = [
    '# Logan Mentions — Saved Bookmarks',
    `_Exported ${new Date().toISOString()} (${list.length} saved moments)_`,
    '',
  ];
  for (const bm of list) {
    const ep = episodes[bm.episodeTag];
    const dateStr = (ep?.p || bm.episodeTag).slice(0, 10);
    const title = ep?.t || bm.episodeTag;
    lines.push(`### ${dateStr} • ${formatSecClock(bm.startSec)} — ${bm.speaker}`);
    lines.push(`**Episode:** ${title} (\`${bm.episodeTag}\`)`);
    lines.push(`> "${bm.quote}"`);
    if (bm.note.trim()) {
      lines.push(`- **Note:** ${bm.note.trim()}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
