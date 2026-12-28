import type { StitchedAudioPart } from '../contexts/PlayerContext';

export type RoomStatus = 'absent_named_roster' | 'unidentified_roster' | 'logan_present';
export type AiRelation = 'about_logan' | 'to_logan' | 'passing_greeting' | 'self_reference';
export type AiTone = 'accusation' | 'support' | 'gossip' | 'claim_or_story' | 'casual_neutral';
export type AiRefType =
  | 'direct_logan'
  | 'another_logan'
  | 'quote_readback'
  | 'ambiguous'
  | 'possible_asr_error';
export type AiCategory =
  | 'allegation_accusation'
  | 'criticism_attack'
  | 'defense_support'
  | 'past_events'
  | 'relationships_people'
  | 'contradiction_shift'
  | 'neutral_incidental';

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
  priority_slice_file?: string;
  id_aliases_file?: string;
  total_episodes_scanned: number;
  episodes_with_mentions: number;
  total_hits: number;
  total_threads: number;
  non_self_threads: number;
  greeting_only_threads: number;
  approx_timing_threads?: number;
  ai_tagged_threads: number;
  room_thread_counts: Record<RoomStatus, number>;
  room_episode_counts: Record<RoomStatus, number>;
  months: LoganMonthSummary[];
  speakers: LoganSpeakerRank[];
  episodes: Record<string, LoganEpisodeMeta>;
}

export interface LoganContextLine {
  i: number;
  s: number;
  e: number;
  sp: string;
  tx: string;
}

export interface LoganHit {
  k: string; // stable individual hit key: "{tag}:{start_ms}" (or ":mN" for sub-mentions)
  i: number; // segment index in episode JSON
  s: number; // start_sec
  e: number; // end_sec
  sp: string; // effective speaker name
  tx: string; // verbatim (or centered excerpt on giant blocks)
  sf: boolean; // spoken by Logan himself
  co?: number; // char offset of match inside original segment
  fl?: number; // full segment char length when tx was trimmed
  apx?: boolean; // true when source block lacks granular timestamps
  pk?: string; // parent hit key when split from a giant block
}

export interface LoganThread {
  id: string; // "{tag}:{first_hit_start_ms}"
  ep: string; // release_tag
  m: string; // YYYY-MM
  p: string; // published_at ISO
  r: RoomStatus;
  s: number; // thread start_sec
  e: number; // thread end_sec
  as?: number; // context-aware audio clip start_sec
  ae?: number; // context-aware audio clip end_sec
  sp: string[]; // unique speakers in thread
  sf: boolean; // all hits by Logan himself
  gr: boolean; // all hits are short greetings
  apx?: boolean; // true if any hit has approximate timing
  px?: LoganContextLine[]; // 1-2 lines right before
  nx?: LoganContextLine[]; // 1-2 lines right after
  h: LoganHit[];
}

export interface LoganAiTag {
  v?: number;
  r: AiRelation;
  t: AiTone;
  ref?: AiRefType;
  c?: AiCategory[];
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

export interface LoganIdAliasesStore {
  version: number;
  aliases: Record<string, string>;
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
  month: string; // 'PRIORITY' (Not in Speaker List fast-lane), 'ALL', or 'YYYY-MM'
  room: 'all' | RoomStatus;
  relation: 'all' | AiRelation;
  tone: 'all' | AiTone;
  category: 'all' | AiCategory;
  refType: 'all' | AiRefType;
  speaker: string; // 'ALL' or speaker name
  hideSelf: boolean;
  hideGreetings: boolean;
  starredOnly: boolean;
  search: string;
  searchAllArchive: boolean; // true = search entire archive regardless of active slice/month
  dateFrom: string; // YYYY-MM-DD or ''
  dateTo: string; // YYYY-MM-DD or ''
  sortOrder: 'oldest' | 'newest';
  viewMode: 'threads' | 'lines';
}

export const CATEGORY_LABELS: Record<AiCategory, string> = {
  allegation_accusation: 'Allegation / Accusation',
  criticism_attack: 'Criticism / Attack',
  defense_support: 'Defense / Support',
  past_events: 'Past Events',
  relationships_people: 'Relationships / People',
  contradiction_shift: 'Contradiction / Shift',
  neutral_incidental: 'Neutral / Incidental',
};

export const REF_TYPE_LABELS: Record<AiRefType, string> = {
  direct_logan: 'Direct (Logan)',
  another_logan: 'Another Logan',
  quote_readback: 'Quote / Reading',
  ambiguous: 'Unclear Reference',
  possible_asr_error: 'Possible ASR Error',
};

export const ROOM_LABELS: Record<RoomStatus, { label: string; tip: string }> = {
  absent_named_roster: {
    label: 'Not in Speaker List',
    tip: 'You were not detected in the available named speaker records for this Space. This reflects speaker attribution records only—not proof someone was deliberately speaking behind your back.',
  },
  unidentified_roster: {
    label: 'Unlabeled Room',
    tip: 'Speakers in this Space are still unlabeled (Speaker 1, Speaker 2, etc.), so room presence is unknown.',
  },
  logan_present: {
    label: 'In Speaker List',
    tip: 'Logan appears as an identified speaker in this Space.',
  },
};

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
  hitLookup: Map<string, LoganAiTag>,
  idAliases?: Record<string, string>
): LoganAiTag | undefined {
  if (tags[thread.id]) return tags[thread.id];
  const aliasTid = idAliases?.[thread.id];
  if (aliasTid && tags[aliasTid]) return tags[aliasTid];
  for (const hit of thread.h) {
    const found = hitLookup.get(hit.k);
    if (found) return found;
    const parentKey = hit.pk || idAliases?.[hit.k];
    if (parentKey) {
      const parentFound = hitLookup.get(parentKey) || tags[parentKey];
      if (parentFound) return parentFound;
    }
  }
  return undefined;
}

export function isInvalidAiSummary(summary?: string): boolean {
  const low = (summary || '').trim().toLowerCase();
  if (!low) return true;
  return (
    low.includes('no mention of logan') ||
    low.includes('does not mention logan') ||
    low.includes("doesn't mention logan") ||
    low.includes('logan is not mentioned') ||
    low.includes('not mentioned in this excerpt') ||
    low.includes('does not refer to logan')
  );
}

export function getDisplayAiSummary(tag?: LoganAiTag): string {
  if (!tag || !tag.s) return '';
  if (isInvalidAiSummary(tag.s)) return '';
  return tag.s.trim();
}

export function getThreadCategories(tag?: LoganAiTag): AiCategory[] {
  if (!tag) return [];
  if (Array.isArray(tag.c) && tag.c.length > 0) return tag.c;
  // Graceful fallback for v1 tags not yet upgraded to v2
  switch (tag.t) {
    case 'accusation':
      return ['allegation_accusation'];
    case 'support':
      return ['defense_support'];
    case 'gossip':
      return ['relationships_people'];
    case 'claim_or_story':
      return ['past_events'];
    default:
      return ['neutral_incidental'];
  }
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

export function findBookmarkForHit(
  hit: LoganHit,
  bookmarks: Record<string, LoganBookmark>,
  idAliases?: Record<string, string>
): LoganBookmark | undefined {
  if (bookmarks[hit.k]) return bookmarks[hit.k];
  const parentKey = hit.pk || idAliases?.[hit.k];
  if (parentKey && bookmarks[parentKey]) return bookmarks[parentKey];
  return undefined;
}

export function isThreadStarred(
  thread: LoganThread,
  bookmarks: Record<string, LoganBookmark>,
  idAliases?: Record<string, string>
): boolean {
  return thread.h.some(hit => Boolean(findBookmarkForHit(hit, bookmarks, idAliases)));
}

export function getThreadBookmarkNote(
  thread: LoganThread,
  bookmarks: Record<string, LoganBookmark>,
  idAliases?: Record<string, string>
): string {
  for (const hit of thread.h) {
    const bm = findBookmarkForHit(hit, bookmarks, idAliases);
    if (bm && bm.note) return bm.note;
  }
  return '';
}

export function getContextAwareAudioRange(thread: LoganThread): { startSec: number; endSec: number } {
  if (
    typeof thread.as === 'number' &&
    typeof thread.ae === 'number' &&
    Number.isFinite(thread.as) &&
    Number.isFinite(thread.ae) &&
    thread.ae > thread.as
  ) {
    return { startSec: Math.max(0, thread.as), endSec: thread.ae };
  }
  const startSec = Math.max(0, thread.s - 2);
  const endSec = Math.min(startSec + 120, Math.max(thread.e + 4, startSec + 10));
  return { startSec, endSec };
}

export function threadMatchesSearch(
  thread: LoganThread,
  queryLower: string,
  epMeta: LoganEpisodeMeta | undefined,
  aiTag: LoganAiTag | undefined,
  bookmarks: Record<string, LoganBookmark>,
  idAliases?: Record<string, string>
): boolean {
  if (!queryLower) return true;
  // Support multi-word AND matching across all fields
  const terms = queryLower.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;

  const parts: string[] = [
    thread.ep,
    epMeta?.t || '',
    epMeta?.h || '',
    ...thread.sp,
  ];
  for (const h of thread.h) {
    parts.push(h.sp, h.tx);
    const bm = findBookmarkForHit(h, bookmarks, idAliases);
    if (bm?.note) parts.push(bm.note);
  }
  if (thread.px) {
    for (const ln of thread.px) parts.push(ln.sp, ln.tx);
  }
  if (thread.nx) {
    for (const ln of thread.nx) parts.push(ln.sp, ln.tx);
  }
  if (aiTag) {
    const cleanSummary = getDisplayAiSummary(aiTag);
    if (cleanSummary) parts.push(cleanSummary);
    parts.push(aiTag.r, aiTag.t);
    if (aiTag.ref) parts.push(aiTag.ref, REF_TYPE_LABELS[aiTag.ref] || '');
    for (const cat of getThreadCategories(aiTag)) {
      parts.push(cat, CATEGORY_LABELS[cat] || '');
    }
  }

  const haystack = parts.join(' ').toLowerCase();
  return terms.every(term => haystack.includes(term));
}

export interface FilterSortResult {
  threads: LoganThread[];
  totalConversations: number;
  totalMentions: number;
}

export function filterAndSortThreads(
  threads: LoganThread[],
  filters: LoganFilterState,
  episodes: Record<string, LoganEpisodeMeta>,
  aiTags: Record<string, LoganAiTag>,
  aiHitLookup: Map<string, LoganAiTag>,
  bookmarks: Record<string, LoganBookmark>,
  idAliases?: Record<string, string>
): FilterSortResult {
  const q = filters.search.trim().toLowerCase();
  const isGlobalSearch = Boolean(q && filters.searchAllArchive);
  const out: LoganThread[] = [];
  let totalMentions = 0;

  for (const th of threads) {
    // Scope filter: bypassed ONLY for month when doing global search across the archive.
    // Room presence, date range, speaker, category, etc. ALWAYS stay independent!
    if (!isGlobalSearch) {
      if (filters.month !== 'ALL' && filters.month !== 'PRIORITY' && th.m !== filters.month) {
        continue;
      }
      if (filters.month === 'PRIORITY' && filters.room === 'all' && th.r !== 'absent_named_roster') {
        continue;
      }
    }

    if (filters.room !== 'all' && th.r !== filters.room) continue;
    if (filters.hideSelf && th.sf) continue;
    if (filters.hideGreetings && th.gr) continue;
    if (filters.speaker !== 'ALL' && !th.sp.includes(filters.speaker)) continue;

    const dateStr = (th.p || '').slice(0, 10);
    if (filters.dateFrom && dateStr && dateStr < filters.dateFrom) continue;
    if (filters.dateTo && dateStr && dateStr > filters.dateTo) continue;

    if (filters.starredOnly && !isThreadStarred(th, bookmarks, idAliases)) continue;

    const ai = resolveThreadAiTag(th, aiTags, aiHitLookup, idAliases);
    if (filters.relation !== 'all' && ai?.r !== filters.relation) continue;
    if (filters.tone !== 'all' && ai?.t !== filters.tone) continue;
    if (filters.category !== 'all') {
      const cats = getThreadCategories(ai);
      if (!cats.includes(filters.category)) continue;
    }
    if (filters.refType !== 'all') {
      const refVal = ai?.ref || 'direct_logan';
      if (!ai || refVal !== filters.refType) continue;
    }

    if (q && !threadMatchesSearch(th, q, episodes[th.ep], ai, bookmarks, idAliases)) {
      continue;
    }

    out.push(th);
    totalMentions += th.h.length;
  }

  out.sort((a, b) => {
    const cmp =
      a.p !== b.p
        ? a.p.localeCompare(b.p)
        : a.ep !== b.ep
          ? a.ep.localeCompare(b.ep)
          : a.s !== b.s
            ? a.s - b.s
            : (a.h[0]?.co || 0) - (b.h[0]?.co || 0);
    return filters.sortOrder === 'newest' ? -cmp : cmp;
  });

  return {
    threads: out,
    totalConversations: out.length,
    totalMentions,
  };
}

export function detectFilterConflict(
  filters: LoganFilterState,
  totalLoaded: number,
  matchedCount: number
): string | null {
  if (matchedCount > 0 || totalLoaded === 0) return null;
  if (
    (filters.room === 'absent_named_roster' || (filters.month === 'PRIORITY' && filters.room === 'all')) &&
    !filters.hideSelf &&
    filters.speaker.toLowerCase().includes('logan')
  ) {
    return 'You filtered for "Not in Speaker List" and selected Logan as the speaker at the same time.';
  }
  if (filters.starredOnly) {
    return 'No starred mentions match your active filters.';
  }
  if (
    filters.relation !== 'all' ||
    filters.tone !== 'all' ||
    filters.category !== 'all' ||
    filters.refType !== 'all'
  ) {
    return 'No AI-tagged conversations in the current view match that exact filter combination.';
  }
  return 'No conversations match your current filters.';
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

export interface ExportMentionsOptions {
  threads: LoganThread[];
  filters: LoganFilterState;
  episodes: Record<string, LoganEpisodeMeta>;
  aiTags: Record<string, LoganAiTag>;
  aiHitLookup: Map<string, LoganAiTag>;
  bookmarks: Record<string, LoganBookmark>;
  idAliases?: Record<string, string>;
  resolveSpeaker?: (epTag: string, rawSpeaker: string, segIdx?: number) => string;
  exportedAt?: Date;
  loadingProgress?: { loaded: number; total: number } | null;
}

function sanitizeFilenameSlug(value: string, maxLen = 36): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
}

export function buildMentionsExportFilename(
  filters: LoganFilterState,
  exportedAt: Date = new Date()
): string {
  const dateStamp = exportedAt.toISOString().slice(0, 10);
  const parts = ['logan-timeline'];

  if (filters.search.trim()) {
    const slug = sanitizeFilenameSlug(filters.search.trim(), 28);
    if (slug) parts.push(slug);
  } else if (filters.month === 'PRIORITY') {
    parts.push('not-in-speaker-list');
  } else if (filters.month === 'ALL') {
    parts.push('all-months');
  } else {
    const slug = sanitizeFilenameSlug(filters.month, 20);
    if (slug) parts.push(slug);
  }

  if (filters.speaker !== 'ALL') {
    const slug = sanitizeFilenameSlug(filters.speaker, 24);
    if (slug) parts.push(slug);
  }

  parts.push(dateStamp);
  return `${parts.join('-')}.txt`;
}

function describeActiveFilters(filters: LoganFilterState): string[] {
  const summary: string[] = [];
  const isGlobalSearch = Boolean(filters.search.trim() && filters.searchAllArchive);

  if (isGlobalSearch) {
    summary.push('Scope: All Archive (global search)');
  } else if (filters.month === 'PRIORITY') {
    summary.push('Slice: Not in Speaker List');
  } else if (filters.month === 'ALL') {
    summary.push('Slice: All Months');
  } else {
    summary.push(`Month: ${filters.month}`);
  }

  if (filters.room !== 'all') {
    summary.push(`Speaker Presence: ${ROOM_LABELS[filters.room].label}`);
  }
  if (filters.category !== 'all') {
    summary.push(`Topic: ${CATEGORY_LABELS[filters.category]}`);
  }
  if (filters.refType !== 'all') {
    summary.push(`Reference Type: ${REF_TYPE_LABELS[filters.refType]}`);
  }
  if (filters.speaker !== 'ALL') {
    summary.push(`Speaker: ${filters.speaker}`);
  }
  if (filters.dateFrom || filters.dateTo) {
    summary.push(`Date Range: ${filters.dateFrom || 'Start'} to ${filters.dateTo || 'End'}`);
  }
  if (filters.search.trim()) {
    summary.push(`Search: "${filters.search.trim()}"`);
  }
  summary.push(`View: ${filters.viewMode === 'threads' ? 'Conversations' : 'All lines'}`);
  summary.push(`Sort: ${filters.sortOrder === 'oldest' ? 'Oldest first' : 'Newest first'}`);

  const toggles: string[] = [];
  if (filters.hideSelf) toggles.push('Hide self-mentions');
  if (filters.hideGreetings) toggles.push('Hide short greetings');
  if (filters.starredOnly) toggles.push('Starred only');
  if (toggles.length > 0) {
    summary.push(`Options: ${toggles.join(', ')}`);
  }

  return summary;
}

export function exportMentionsText(opts: ExportMentionsOptions): string {
  const {
    threads,
    filters,
    episodes,
    aiTags,
    aiHitLookup,
    bookmarks,
    idAliases,
    resolveSpeaker,
    exportedAt = new Date(),
    loadingProgress,
  } = opts;

  const getSpeaker = (epTag: string, rawSpk: string, segIdx?: number): string =>
    resolveSpeaker ? resolveSpeaker(epTag, rawSpk, segIdx) : rawSpk;

  const divider = '='.repeat(80);
  const itemDivider = '-'.repeat(80);

  if (filters.viewMode === 'lines') {
    const flatItems: Array<{ thread: LoganThread; hit: LoganHit }> = [];
    for (const th of threads) {
      for (const hit of th.h) {
        if (filters.hideSelf && hit.sf) continue;
        flatItems.push({ thread: th, hit });
      }
    }

    const lines: string[] = [
      'LOGAN TIMELINE — EXPORTED MENTIONS (ALL LINES)',
      `Exported: ${exportedAt.toISOString()}`,
      `Results: ${flatItems.length.toLocaleString()} mention lines across ${threads.length.toLocaleString()} conversations`,
      ...describeActiveFilters(filters),
    ];
    if (loadingProgress) {
      lines.push(
        `Note: ${loadingProgress.loaded}/${loadingProgress.total} archive slices were loaded at export time.`
      );
    }
    lines.push(divider, '');

    flatItems.forEach(({ thread, hit }, index) => {
      const epMeta = episodes[thread.ep];
      const epTitle = epMeta?.t || thread.ep;
      const dateStr = (thread.p || '').slice(0, 10) || 'Unknown-Date';
      const speaker = getSpeaker(thread.ep, hit.sp, hit.i);
      const roomLabel = ROOM_LABELS[thread.r]?.label || thread.r;
      const approxTag = hit.apx ? ' [Approximate timing]' : '';
      const aiTag = resolveThreadAiTag(thread, aiTags, aiHitLookup, idAliases);
      const cleanSummary = getDisplayAiSummary(aiTag);
      const aiCategories = aiTag ? getThreadCategories(aiTag) : [];
      const savedNote =
        findBookmarkForHit(hit, bookmarks, idAliases)?.note?.trim() ||
        getThreadBookmarkNote(thread, bookmarks, idAliases).trim();

      lines.push(`[${index + 1}] ${dateStr} | ${formatSecClock(hit.s)}${approxTag} | ${speaker} | ${roomLabel}`);
      lines.push(`Episode: ${epTitle} (${thread.ep})`);

      if (thread.px && thread.px.length > 0) {
        for (const px of thread.px) {
          lines.push(`  Before — ${getSpeaker(thread.ep, px.sp, px.i)}: ${px.tx}`);
        }
      }

      lines.push(`> [${formatSecClock(hit.s)}] ${speaker}: ${hit.tx}`);

      if (thread.nx && thread.nx.length > 0) {
        for (const nx of thread.nx) {
          lines.push(`  After — ${getSpeaker(thread.ep, nx.sp, nx.i)}: ${nx.tx}`);
        }
      }

      if (cleanSummary) {
        lines.push(`Summary: ${cleanSummary}`);
      }
      if (aiCategories.length > 0) {
        lines.push(`Topics: ${aiCategories.map(c => CATEGORY_LABELS[c]).join(', ')}`);
      }
      if (aiTag?.ref && aiTag.ref !== 'direct_logan') {
        lines.push(`Reference: ${REF_TYPE_LABELS[aiTag.ref]}`);
      }
      if (savedNote) {
        lines.push(`Note: ${savedNote}`);
      }

      lines.push('', itemDivider, '');
    });

    return lines.join('\n');
  }

  const totalMentions = threads.reduce((sum, th) => sum + th.h.length, 0);
  const lines: string[] = [
    'LOGAN TIMELINE — EXPORTED MENTIONS',
    `Exported: ${exportedAt.toISOString()}`,
    `Results: ${threads.length.toLocaleString()} conversations · ${totalMentions.toLocaleString()} mentions`,
    ...describeActiveFilters(filters),
  ];
  if (loadingProgress) {
    lines.push(
      `Note: ${loadingProgress.loaded}/${loadingProgress.total} archive slices were loaded at export time.`
    );
  }
  lines.push(divider, '');

  threads.forEach((thread, index) => {
    const epMeta = episodes[thread.ep];
    const epTitle = epMeta?.t || thread.ep;
    const dateStr = (thread.p || '').slice(0, 10) || 'Unknown-Date';
    const primaryHit = thread.h[0];
    const startClock = formatSecClock(primaryHit?.s ?? thread.s);
    const roomLabel = ROOM_LABELS[thread.r]?.label || thread.r;
    const approxTag = thread.apx ? ' [Approximate timing]' : '';

    const resolvedSpeakers = Array.from(
      new Set(
        thread.h.length > 0
          ? thread.h.map(h => getSpeaker(thread.ep, h.sp, h.i))
          : thread.sp.map(sp => getSpeaker(thread.ep, sp))
      )
    );
    const speakerSummary = resolvedSpeakers.join(', ') || 'Unknown';

    const aiTag = resolveThreadAiTag(thread, aiTags, aiHitLookup, idAliases);
    const cleanSummary = getDisplayAiSummary(aiTag);
    const aiCategories = aiTag ? getThreadCategories(aiTag) : [];
    const savedNote = getThreadBookmarkNote(thread, bookmarks, idAliases).trim();

    lines.push(`[${index + 1}] ${dateStr} | ${startClock}${approxTag} | ${speakerSummary} | ${roomLabel}`);
    lines.push(`Episode: ${epTitle} (${thread.ep})`);

    if (thread.px && thread.px.length > 0) {
      for (const px of thread.px) {
        lines.push(`  Before — ${getSpeaker(thread.ep, px.sp, px.i)}: ${px.tx}`);
      }
    }

    for (const hit of thread.h) {
      const hitSpeaker = getSpeaker(thread.ep, hit.sp, hit.i);
      lines.push(`> [${formatSecClock(hit.s)}] ${hitSpeaker}: ${hit.tx}`);
    }

    if (thread.nx && thread.nx.length > 0) {
      for (const nx of thread.nx) {
        lines.push(`  After — ${getSpeaker(thread.ep, nx.sp, nx.i)}: ${nx.tx}`);
      }
    }

    if (cleanSummary) {
      lines.push(`Summary: ${cleanSummary}`);
    }
    if (aiCategories.length > 0) {
      lines.push(`Topics: ${aiCategories.map(c => CATEGORY_LABELS[c]).join(', ')}`);
    }
    if (aiTag?.ref && aiTag.ref !== 'direct_logan') {
      lines.push(`Reference: ${REF_TYPE_LABELS[aiTag.ref]}`);
    }
    if (savedNote) {
      lines.push(`Note: ${savedNote}`);
    }

    lines.push('', itemDivider, '');
  });

  return lines.join('\n');
}
