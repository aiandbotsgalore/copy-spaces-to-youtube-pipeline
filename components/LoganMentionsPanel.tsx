import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  UserSearch,
  Search,
  Play,
  ExternalLink,
  Copy,
  Check,
  Star,
  RefreshCw,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Download,
  Sparkles,
  Users,
  EyeOff,
  HelpCircle,
  MessageSquareText,
  List,
  Layers,
  X,
  StickyNote,
  Loader2,
  AlertCircle,
} from 'lucide-react';
import type { PipelineConfig } from '../types';
import { usePlayerControls } from '../contexts/PlayerContext';
import { fetchJsonCandidates } from '../utils/safeFetch';
import { getSpeakerTheme } from '../utils/transcriptData';
import {
  type LoganMentionsManifest,
  type LoganThread,
  type LoganHit,
  type LoganAiTag,
  type LoganAiTagsStore,
  type LoganBookmark,
  type LoganFilterState,
  type RoomStatus,
  type AiRelation,
  type AiTone,
  toStitchedAudioParts,
  buildAiHitLookup,
  resolveThreadAiTag,
  formatSecClock,
  formatShortDate,
  formatCitation,
  isThreadStarred,
  getThreadBookmarkNote,
  detectFilterConflict,
  exportBookmarksMarkdown,
} from '../utils/loganMentions';

interface LoganMentionsPanelProps {
  config: PipelineConfig;
  onOpenTranscript?: (releaseTag: string, startSec?: number) => void;
}

interface ContextSegment {
  idx: number;
  start: number;
  end: number;
  speaker: string;
  text: string;
}

interface FlatLineItem {
  kind: 'line';
  key: string;
  thread: LoganThread;
  hit: LoganHit;
}

interface ThreadCardItem {
  kind: 'thread';
  key: string;
  thread: LoganThread;
}

type DisplayItem = ThreadCardItem | FlatLineItem;

const BOOKMARKS_STORAGE_KEY = 'spacepipe:logan-mentions:bookmarks:v1';

const DEFAULT_FILTERS: LoganFilterState = {
  month: 'ALL',
  room: 'all',
  relation: 'all',
  tone: 'all',
  speaker: 'ALL',
  hideSelf: true,
  hideGreetings: true,
  starredOnly: false,
  search: '',
  dateFrom: '',
  dateTo: '',
  sortOrder: 'oldest',
  viewMode: 'threads',
};

const TONE_BADGE: Record<AiTone, { label: string; cls: string }> = {
  accusation: { label: 'Accusation / Attack', cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30' },
  support: { label: 'Defense / Support', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  gossip: { label: 'Gossip / Behind Scenes', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  claim_or_story: { label: 'Claim / Story', cls: 'bg-violet-500/15 text-violet-300 border-violet-500/30' },
  casual_neutral: { label: 'Casual / Neutral', cls: 'bg-slate-700/60 text-slate-300 border-slate-600/50' },
};

const RELATION_BADGE: Record<AiRelation, { label: string; cls: string }> = {
  about_logan: { label: 'About Logan', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  to_logan: { label: 'To Logan', cls: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' },
  passing_greeting: { label: 'Passing Greeting', cls: 'bg-slate-800 text-slate-400 border-slate-700' },
  self_reference: { label: 'Self Reference', cls: 'bg-slate-800 text-slate-400 border-slate-700' },
};

const ROOM_BADGE: Record<RoomStatus, { label: string; cls: string; tip: string }> = {
  absent_named_roster: {
    label: 'Not in Room',
    cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    tip: 'Other speakers in this Space are identified, and Logan is not in the speaker roster.',
  },
  unidentified_roster: {
    label: 'Unlabeled Room',
    cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    tip: 'No speakers are named in this Space yet (generic Speaker N / un-diarized), so presence is unknown.',
  },
  logan_present: {
    label: 'In Room',
    cls: 'bg-slate-800/80 text-slate-400 border-slate-700',
    tip: 'Logan appears as a labeled speaker in this Space.',
  },
};

function highlightLogan(text: string): React.ReactNode {
  const parts = text.split(/(\blogan(?:'s|s)?\b)/gi);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    /^logan(?:'s|s)?$/i.test(part) ? (
      <mark key={idx} className="bg-sky-500/30 text-sky-100 px-1 rounded font-semibold">
        {part}
      </mark>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

function loadBookmarksFromStorage(): Record<string, LoganBookmark> {
  try {
    const raw = localStorage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export const LoganMentionsPanel: React.FC<LoganMentionsPanelProps> = ({ config, onOpenTranscript }) => {
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const { play } = usePlayerControls();

  const [manifest, setManifest] = useState<LoganMentionsManifest | null>(null);
  const [aiTags, setAiTags] = useState<Record<string, LoganAiTag>>({});
  const [aiUpdatedAt, setAiUpdatedAt] = useState<string>('');
  const [loadingManifest, setLoadingManifest] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Cache of loaded shard files: filename -> LoganThread[]
  const [loadedShards, setLoadedShards] = useState<Record<string, LoganThread[]>>({});
  const [loadingShardsProgress, setLoadingShardsProgress] = useState<{ loaded: number; total: number } | null>(null);
  const loadingShardNamesRef = useRef<Set<string>>(new Set());

  const [filters, setFilters] = useState<LoganFilterState>(DEFAULT_FILTERS);
  const [searchInput, setSearchInput] = useState('');
  const [bookmarks, setBookmarks] = useState<Record<string, LoganBookmark>>(loadBookmarksFromStorage);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [refreshingTags, setRefreshingTags] = useState(false);

  // On-demand +-2 surrounding context state & episode cache
  const [expandedContextKeys, setExpandedContextKeys] = useState<Record<string, boolean>>({});
  const [contextLoadingKeys, setContextLoadingKeys] = useState<Record<string, boolean>>({});
  const episodeSegCacheRef = useRef<Map<string, ContextSegment[]>>(new Map());
  const [, setContextVersion] = useState(0);

  // Inline note editor state
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');

  const listParentRef = useRef<HTMLDivElement | null>(null);

  // Debounce search input
  useEffect(() => {
    const id = window.setTimeout(() => {
      setFilters(prev => (prev.search === searchInput ? prev : { ...prev, search: searchInput }));
    }, 180);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  // Persist bookmarks to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(bookmarks));
    } catch {
      // ignore quota error
    }
  }, [bookmarks]);

  const buildCandidates = useCallback(
    (relPath: string, bustCache = false): string[] => {
      const qs = bustCache ? `?t=${Date.now()}` : '';
      const out = [`./logan_mentions/${relPath}${qs}`, `/logan_mentions/${relPath}${qs}`];
      if (owner && repo) {
        out.push(`https://raw.githubusercontent.com/${owner}/${repo}/master/public/logan_mentions/${relPath}${qs}`);
      }
      return out;
    },
    [owner, repo]
  );

  const loadAiTags = useCallback(
    async (bustCache = false, signal?: AbortSignal) => {
      try {
        const hit = await fetchJsonCandidates<LoganAiTagsStore>(buildCandidates('ai_tags.json', bustCache), {
          signal,
          validate: d => Boolean(d && typeof d === 'object'),
        });
        if (!hit || signal?.aborted) return;
        const tagsObj = hit.data.tags && typeof hit.data.tags === 'object' ? hit.data.tags : {};
        setAiTags(tagsObj);
        setAiUpdatedAt(hit.data.updated_at || '');
      } catch {
        // ai_tags.json is optional before Wave 1 writes it
      }
    },
    [buildCandidates]
  );

  // 1. Load manifest + initial ai_tags.json
  useEffect(() => {
    const controller = new AbortController();
    setLoadingManifest(true);
    setError(null);
    Promise.all([
      fetchJsonCandidates<LoganMentionsManifest>(buildCandidates('manifest.json'), {
        signal: controller.signal,
        validate: d => Boolean(d && Array.isArray((d as LoganMentionsManifest).months)),
      }),
      loadAiTags(false, controller.signal),
    ])
      .then(([manifestHit]) => {
        if (controller.signal.aborted) return;
        if (!manifestHit) {
          setError('Logan Mentions index not found yet. Run scripts/build_logan_mentions.py to build it.');
        } else {
          setManifest(manifestHit.data);
        }
      })
      .catch(err => {
        if (err?.name !== 'AbortError' && !controller.signal.aborted) {
          setError(err?.message || 'Failed to load Logan Mentions manifest');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingManifest(false);
      });
    return () => controller.abort();
  }, [buildCandidates, loadAiTags]);

  // 2. Determine which shard files are needed for current month filter & load them progressively
  const neededShardFiles = useMemo(() => {
    if (!manifest) return [] as string[];
    const months = filters.month === 'ALL'
      ? manifest.months
      : manifest.months.filter(m => m.month === filters.month);
    const files: string[] = [];
    for (const m of months) {
      const mFiles = m.files && m.files.length > 0 ? m.files : [m.file];
      for (const f of mFiles) {
        if (f && !files.includes(f)) files.push(f);
      }
    }
    return filters.sortOrder === 'newest' ? [...files].reverse() : files;
  }, [manifest, filters.month, filters.sortOrder]);

  useEffect(() => {
    if (!neededShardFiles.length) return;
    const missing = neededShardFiles.filter(f => !loadedShards[f] && !loadingShardNamesRef.current.has(f));
    if (missing.length === 0) {
      setLoadingShardsProgress(null);
      return;
    }

    let cancelled = false;
    const totalNeeded = neededShardFiles.length;
    let doneCount = totalNeeded - missing.length;
    setLoadingShardsProgress({ loaded: doneCount, total: totalNeeded });

    const fetchNextBatch = async () => {
      const CONCURRENCY = 3;
      let cursor = 0;
      const worker = async () => {
        while (!cancelled && cursor < missing.length) {
          const fname = missing[cursor++];
          if (loadingShardNamesRef.current.has(fname)) continue;
          loadingShardNamesRef.current.add(fname);
          try {
            const hit = await fetchJsonCandidates<LoganThread[]>(buildCandidates(fname), {
              validate: d => Array.isArray(d),
            });
            if (!cancelled && hit) {
              setLoadedShards(prev => (prev[fname] ? prev : { ...prev, [fname]: hit.data }));
            }
          } catch {
            // keep going on partial failure
          } finally {
            loadingShardNamesRef.current.delete(fname);
            doneCount += 1;
            if (!cancelled) {
              setLoadingShardsProgress(doneCount >= totalNeeded ? null : { loaded: doneCount, total: totalNeeded });
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, () => worker()));
      if (!cancelled) setLoadingShardsProgress(null);
    };

    void fetchNextBatch();
    return () => {
      cancelled = true;
    };
  }, [neededShardFiles, loadedShards, buildCandidates]);

  const aiHitLookup = useMemo(() => buildAiHitLookup(aiTags), [aiTags]);

  // Combine currently loaded threads for active month selection
  const activeThreads = useMemo(() => {
    if (!manifest) return [] as LoganThread[];
    const months = filters.month === 'ALL'
      ? manifest.months
      : manifest.months.filter(m => m.month === filters.month);
    const out: LoganThread[] = [];
    for (const m of months) {
      const mFiles = m.files && m.files.length > 0 ? m.files : [m.file];
      for (const f of mFiles) {
        const chunk = loadedShards[f];
        if (chunk) {
          for (let i = 0; i < chunk.length; i++) out.push(chunk[i]);
        }
      }
    }
    return out;
  }, [manifest, filters.month, loadedShards]);

  // Filter & sort threads or raw lines
  const displayItems = useMemo<DisplayItem[]>(() => {
    if (!manifest || activeThreads.length === 0) return [];
    const q = filters.search.trim().toLowerCase();
    const epMap = manifest.episodes;

    const matchedThreads: LoganThread[] = [];
    for (const th of activeThreads) {
      if (filters.room !== 'all' && th.r !== filters.room) continue;
      if (filters.hideSelf && th.sf) continue;
      if (filters.hideGreetings && th.gr) continue;
      if (filters.speaker !== 'ALL' && !th.sp.includes(filters.speaker)) continue;

      const dayStr = th.p.slice(0, 10);
      if (filters.dateFrom && dayStr < filters.dateFrom) continue;
      if (filters.dateTo && dayStr > filters.dateTo) continue;

      if (filters.starredOnly && !isThreadStarred(th, bookmarks)) continue;

      const tag = resolveThreadAiTag(th, aiTags, aiHitLookup);
      if (filters.relation !== 'all' && tag?.r !== filters.relation) continue;
      if (filters.tone !== 'all' && tag?.t !== filters.tone) continue;

      if (q) {
        const epTitle = (epMap[th.ep]?.t || '').toLowerCase();
        const summary = (tag?.s || '').toLowerCase();
        const hitMatch = th.h.some(
          h => h.tx.toLowerCase().includes(q) || h.sp.toLowerCase().includes(q)
        );
        if (!hitMatch && !epTitle.includes(q) && !summary.includes(q)) continue;
      }

      matchedThreads.push(th);
    }

    if (filters.sortOrder === 'newest') {
      matchedThreads.reverse();
    }

    if (filters.viewMode === 'threads') {
      return matchedThreads.map(thread => ({ kind: 'thread', key: thread.id, thread }));
    }

    // Flat line-by-line mode (every individual verbatim hit)
    const lines: FlatLineItem[] = [];
    for (const thread of matchedThreads) {
      const hits = filters.sortOrder === 'newest' ? [...thread.h].reverse() : thread.h;
      for (const hit of hits) {
        if (filters.hideSelf && hit.sf) continue;
        if (filters.speaker !== 'ALL' && hit.sp !== filters.speaker) continue;
        if (filters.starredOnly && !bookmarks[hit.k]) continue;
        if (q) {
          const epTitle = (epMap[thread.ep]?.t || '').toLowerCase();
          if (!hit.tx.toLowerCase().includes(q) && !hit.sp.toLowerCase().includes(q) && !epTitle.includes(q)) {
            continue;
          }
        }
        lines.push({ kind: 'line', key: `${thread.id}:${hit.k}`, thread, hit });
      }
    }
    return lines;
  }, [manifest, activeThreads, filters, bookmarks, aiTags, aiHitLookup]);

  const rowVirtualizer = useVirtualizer({
    count: displayItems.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => 220,
    overscan: 6,
  });

  // Play exact audio timestamp (with multi-part mapping + 2s lead-in padding)
  const handlePlayAudio = useCallback(
    (epTag: string, startSec: number) => {
      const ep = manifest?.episodes[epTag];
      if (!ep || (!ep.a && (!ep.ap || ep.ap.length === 0))) {
        onOpenTranscript?.(epTag, startSec);
        return;
      }
      const parts = toStitchedAudioParts(ep.ap);
      const audioUrl = ep.a || parts?.[0]?.audioUrl || '';
      play(
        {
          id: epTag,
          title: ep.t || epTag,
          audioUrl,
          parts,
        },
        Math.max(0, startSec - 2)
      );
    },
    [manifest, play, onOpenTranscript]
  );

  // Lazy-load +-2 surrounding lines from /transcripts/episodes/{tag}.json
  const handleToggleContext = useCallback(
    async (cardKey: string, epTag: string) => {
      if (expandedContextKeys[cardKey]) {
        setExpandedContextKeys(prev => ({ ...prev, [cardKey]: false }));
        return;
      }
      setExpandedContextKeys(prev => ({ ...prev, [cardKey]: true }));
      if (episodeSegCacheRef.current.has(epTag)) return;

      setContextLoadingKeys(prev => ({ ...prev, [cardKey]: true }));
      try {
        const candidates = [
          `./transcripts/episodes/${epTag}.json`,
          `/transcripts/episodes/${epTag}.json`,
          ...(owner && repo
            ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/transcripts/episodes/${epTag}.json`]
            : []),
        ];
        const hit = await fetchJsonCandidates<{ segments?: any[] }>(candidates, {
          validate: d => Boolean(d && Array.isArray((d as any).segments)),
        });
        if (hit && Array.isArray(hit.data.segments)) {
          const parsed: ContextSegment[] = hit.data.segments.map((s, idx) => ({
            idx,
            start: Number(s?.start) || 0,
            end: Number(s?.end) || Number(s?.start) || 0,
            speaker: String(s?.speaker || 'Unknown'),
            text: String(s?.text || ''),
          }));
          episodeSegCacheRef.current.set(epTag, parsed);
          setContextVersion(v => v + 1);
        }
      } catch {
        // ignore
      } finally {
        setContextLoadingKeys(prev => ({ ...prev, [cardKey]: false }));
      }
    },
    [expandedContextKeys, owner, repo]
  );

  const handleToggleStar = useCallback((epTag: string, hit: LoganHit) => {
    setBookmarks(prev => {
      const next = { ...prev };
      if (next[hit.k]) {
        delete next[hit.k];
      } else {
        next[hit.k] = {
          hitKey: hit.k,
          episodeTag: epTag,
          startSec: hit.s,
          speaker: hit.sp,
          quote: hit.tx,
          note: '',
          savedAt: new Date().toISOString(),
        };
      }
      return next;
    });
  }, []);

  const handleSaveNote = useCallback((epTag: string, hit: LoganHit, noteText: string) => {
    setBookmarks(prev => {
      const existing = prev[hit.k];
      return {
        ...prev,
        [hit.k]: {
          hitKey: hit.k,
          episodeTag: epTag,
          startSec: hit.s,
          speaker: hit.sp,
          quote: hit.tx,
          note: noteText,
          savedAt: existing?.savedAt || new Date().toISOString(),
        },
      };
    });
    setEditingNoteKey(null);
    setNoteDraft('');
  }, []);

  const handleCopyCitation = useCallback(
    (copyId: string, epTag: string, startSec: number, speaker: string, quote: string) => {
      const ep = manifest?.episodes[epTag];
      const text = formatCitation(ep?.p || epTag, startSec, speaker, ep?.t || epTag, quote);
      navigator.clipboard?.writeText(text).catch(() => {});
      setCopiedKey(copyId);
      window.setTimeout(() => setCopiedKey(cur => (cur === copyId ? null : cur)), 1800);
    },
    [manifest]
  );

  const handleExportBookmarks = useCallback(
    (format: 'md' | 'json') => {
      if (!manifest) return;
      const content =
        format === 'md'
          ? exportBookmarksMarkdown(bookmarks, manifest.episodes)
          : JSON.stringify(Object.values(bookmarks), null, 2);
      const blob = new Blob([content], { type: format === 'md' ? 'text/markdown' : 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `logan_mentions_bookmarks.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    },
    [bookmarks, manifest]
  );

  const handleRefreshAiTags = useCallback(async () => {
    setRefreshingTags(true);
    await loadAiTags(true);
    setRefreshingTags(false);
  }, [loadAiTags]);

  const maxMonthThreads = useMemo(() => {
    if (!manifest?.months.length) return 1;
    return Math.max(1, ...manifest.months.map(m => m.threads));
  }, [manifest]);

  const bookmarkCount = Object.keys(bookmarks).length;
  const aiTaggedCount = Object.keys(aiTags).length;
  const conflictMessage = detectFilterConflict(filters, activeThreads.length, displayItems.length);

  if (loadingManifest) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-slate-950 text-slate-300 gap-3 p-8">
        <Loader2 className="animate-spin text-sky-400" size={28} />
        <p className="text-sm font-medium">Loading Logan Mentions Timeline...</p>
      </div>
    );
  }

  if (error || !manifest) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-slate-950 text-slate-200 p-8 text-center">
        <AlertCircle size={32} className="text-rose-400 mb-3" />
        <h2 className="text-lg font-bold mb-1">Could Not Load Logan Timeline</h2>
        <p className="text-sm text-slate-400 max-w-md">{error || 'Manifest unavailable.'}</p>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col h-full min-h-0 bg-slate-950 text-slate-100 overflow-hidden">
      {/* Top Header & Stats */}
      <div className="shrink-0 border-b border-slate-800/80 bg-slate-950/95 px-5 py-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-400 shrink-0">
              <UserSearch size={18} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg font-bold text-white tracking-tight">Logan — Mentions Timeline</h1>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30 font-semibold">
                  {manifest.total_hits.toLocaleString()} exact mentions
                </span>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700 font-medium">
                  {manifest.total_threads.toLocaleString()} threads across {manifest.episodes_with_mentions} Spaces
                </span>
                {aiTaggedCount > 0 && (
                  <span
                    className="text-[11px] px-2 py-0.5 rounded-full bg-violet-500/15 text-violet-300 border border-violet-500/30 font-medium inline-flex items-center gap-1"
                    title={aiUpdatedAt ? `AI tags updated ${aiUpdatedAt}` : 'Free AI tags loaded'}
                  >
                    <Sparkles size={11} />
                    {aiTaggedCount.toLocaleString()} AI-tagged
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                100% of verbatim mentions of &ldquo;Logan&rdquo; in chronological order (zero false-positive filtering).
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() =>
                setFilters(prev => ({
                  ...prev,
                  sortOrder: prev.sortOrder === 'oldest' ? 'newest' : 'oldest',
                }))
              }
              className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 cursor-pointer"
              title="Flip chronological direction"
            >
              <ArrowUpDown size={13} className="text-sky-400" />
              {filters.sortOrder === 'oldest' ? 'Oldest → Newest' : 'Newest → Oldest'}
            </button>

            <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-xs">
              <button
                onClick={() => setFilters(prev => ({ ...prev, viewMode: 'threads' }))}
                className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1 font-medium cursor-pointer ${
                  filters.viewMode === 'threads' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Layers size={12} /> Threads
              </button>
              <button
                onClick={() => setFilters(prev => ({ ...prev, viewMode: 'lines' }))}
                className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1 font-medium cursor-pointer ${
                  filters.viewMode === 'lines' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <List size={12} /> Every Line
              </button>
            </div>

            <button
              onClick={handleRefreshAiTags}
              disabled={refreshingTags}
              className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-slate-300 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="Pull latest background AI tags without reloading the page"
            >
              <RefreshCw size={13} className={refreshingTags ? 'animate-spin text-violet-400' : 'text-violet-400'} />
              Refresh AI Tags
            </button>

            {bookmarkCount > 0 && (
              <div className="inline-flex items-center gap-1">
                <button
                  onClick={() => handleExportBookmarks('md')}
                  className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5 cursor-pointer"
                  title="Download your starred mentions & notes as Markdown"
                >
                  <Download size={13} /> Export Stars ({bookmarkCount})
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Month-by-Month Activity Bar */}
        <div className="flex items-end gap-1.5 overflow-x-auto pb-1 pt-1">
          <button
            onClick={() => setFilters(prev => ({ ...prev, month: 'ALL' }))}
            className={`shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
              filters.month === 'ALL'
                ? 'bg-sky-500/20 text-sky-200 border-sky-500/50'
                : 'bg-slate-900 text-slate-400 border-slate-800 hover:border-slate-700 hover:text-slate-200'
            }`}
          >
            All Months
          </button>
          {manifest.months.map(m => {
            const pct = Math.max(14, Math.round((m.threads / maxMonthThreads) * 100));
            const active = filters.month === m.month;
            return (
              <button
                key={m.month}
                onClick={() => setFilters(prev => ({ ...prev, month: active ? 'ALL' : m.month }))}
                className={`shrink-0 flex flex-col items-center gap-1 px-2.5 py-1.5 rounded-lg border transition-all cursor-pointer min-w-[74px] ${
                  active
                    ? 'bg-sky-500/20 border-sky-500/60 text-sky-100'
                    : 'bg-slate-900/80 border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                }`}
                title={`${m.month}: ${m.threads.toLocaleString()} threads (${m.hits.toLocaleString()} mentions, ${m.absent_named_threads} not-in-room)`}
              >
                <div className="w-full h-5 flex items-end justify-center">
                  <div
                    className={`w-6 rounded-t ${active ? 'bg-sky-400' : 'bg-sky-500/45'}`}
                    style={{ height: `${pct}%` }}
                  />
                </div>
                <span className="text-[10px] font-mono font-semibold leading-none">{m.month}</span>
                <span className="text-[9px] text-slate-400 leading-none">{m.threads.toLocaleString()}</span>
              </button>
            );
          })}
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {/* Room Status Pills */}
          <div className="inline-flex flex-wrap items-center gap-1 bg-slate-900/90 border border-slate-800 rounded-lg p-1 text-xs">
            {(
              [
                { id: 'all', label: 'All Rooms', icon: <Users size={12} /> },
                {
                  id: 'absent_named_roster',
                  label: `Not in Room (${manifest.room_thread_counts.absent_named_roster.toLocaleString()})`,
                  icon: <EyeOff size={12} />,
                },
                {
                  id: 'unidentified_roster',
                  label: `Unlabeled (${manifest.room_thread_counts.unidentified_roster.toLocaleString()})`,
                  icon: <HelpCircle size={12} />,
                },
                { id: 'logan_present', label: 'In Room', icon: <MessageSquareText size={12} /> },
              ] as const
            ).map(opt => (
              <button
                key={opt.id}
                onClick={() => setFilters(prev => ({ ...prev, room: opt.id }))}
                className={`px-2 py-1 rounded-md inline-flex items-center gap-1 font-medium transition-colors cursor-pointer ${
                  filters.room === opt.id
                    ? opt.id === 'absent_named_roster'
                      ? 'bg-rose-500/25 text-rose-200'
                      : 'bg-sky-500/25 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.icon}
                {opt.label}
              </button>
            ))}
          </div>

          {/* AI Relation Filter */}
          <select
            aria-label="Filter by AI relation"
            value={filters.relation}
            onChange={e => setFilters(prev => ({ ...prev, relation: e.target.value as LoganFilterState['relation'] }))}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
          >
            <option value="all">AI Relation: All</option>
            <option value="about_logan">Talking About Logan</option>
            <option value="to_logan">Talking To Logan</option>
            <option value="passing_greeting">Passing Greeting</option>
          </select>

          {/* AI Tone Filter */}
          <select
            aria-label="Filter by AI tone"
            value={filters.tone}
            onChange={e => setFilters(prev => ({ ...prev, tone: e.target.value as LoganFilterState['tone'] }))}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
          >
            <option value="all">Tone: All</option>
            <option value="accusation">Accusation / Attack</option>
            <option value="gossip">Gossip / Behind Scenes</option>
            <option value="claim_or_story">Claim / Story</option>
            <option value="support">Defense / Support</option>
            <option value="casual_neutral">Casual / Neutral</option>
          </select>

          {/* Speaker Filter */}
          <select
            aria-label="Filter by speaker"
            value={filters.speaker}
            onChange={e => setFilters(prev => ({ ...prev, speaker: e.target.value }))}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 max-w-[200px] focus:outline-none focus:border-sky-500"
          >
            <option value="ALL">Speaker: All ({manifest.speakers.length})</option>
            {manifest.speakers.slice(0, 120).map(sp => (
              <option key={sp.name} value={sp.name}>
                {sp.name} ({sp.threads.toLocaleString()})
              </option>
            ))}
          </select>

          {/* Search Box */}
          <div className="relative flex-1 min-w-[180px] max-w-[300px]">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              placeholder="Search quotes, episodes, summaries..."
              className="w-full pl-8 pr-7 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
            />
            {searchInput && (
              <button
                onClick={() => setSearchInput('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            )}
          </div>

          {/* Toggles */}
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={filters.hideSelf}
              onChange={e => setFilters(prev => ({ ...prev, hideSelf: e.target.checked }))}
              className="accent-sky-500"
            />
            Hide self-mentions
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={filters.hideGreetings}
              onChange={e => setFilters(prev => ({ ...prev, hideGreetings: e.target.checked }))}
              className="accent-sky-500"
            />
            Hide greetings
          </label>

          <button
            onClick={() => setFilters(prev => ({ ...prev, starredOnly: !prev.starredOnly }))}
            className={`px-2.5 py-1 rounded-lg border text-xs font-medium inline-flex items-center gap-1 cursor-pointer ${
              filters.starredOnly
                ? 'bg-amber-500/20 text-amber-200 border-amber-500/50'
                : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200'
            }`}
          >
            <Star size={12} className={filters.starredOnly ? 'fill-amber-400 text-amber-400' : ''} />
            Starred ({bookmarkCount})
          </button>

          {/* Date Range */}
          <input
            type="date"
            aria-label="From date"
            value={filters.dateFrom}
            onChange={e => setFilters(prev => ({ ...prev, dateFrom: e.target.value }))}
            className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-[11px] text-slate-300 focus:outline-none focus:border-sky-500"
          />
          <input
            type="date"
            aria-label="To date"
            value={filters.dateTo}
            onChange={e => setFilters(prev => ({ ...prev, dateTo: e.target.value }))}
            className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-[11px] text-slate-300 focus:outline-none focus:border-sky-500"
          />
        </div>

        {/* Status / Result Count Bar */}
        <div className="flex items-center justify-between text-[11px] text-slate-400">
          <div className="flex items-center gap-3">
            <span>
              Showing <strong className="text-slate-200">{displayItems.length.toLocaleString()}</strong>{' '}
              {filters.viewMode === 'threads' ? 'mention thread(s)' : 'verbatim line(s)'}
            </span>
            {loadingShardsProgress && (
              <span className="inline-flex items-center gap-1.5 text-sky-400">
                <Loader2 size={11} className="animate-spin" />
                Loading monthly shards ({loadingShardsProgress.loaded}/{loadingShardsProgress.total})...
              </span>
            )}
          </div>
          {(filters.month !== 'ALL' ||
            filters.room !== 'all' ||
            filters.relation !== 'all' ||
            filters.tone !== 'all' ||
            filters.speaker !== 'ALL' ||
            filters.starredOnly ||
            filters.search ||
            filters.dateFrom ||
            filters.dateTo) && (
            <button
              onClick={() => {
                setFilters(DEFAULT_FILTERS);
                setSearchInput('');
              }}
              className="text-sky-400 hover:text-sky-300 font-medium cursor-pointer"
            >
              Reset all filters
            </button>
          )}
        </div>
      </div>

      {/* Main Virtualized Feed */}
      <div ref={listParentRef} className="flex-1 overflow-y-auto px-5 pt-4 pb-24 min-h-0">
        {displayItems.length === 0 ? (
          <div className="max-w-lg mx-auto mt-16 p-6 rounded-2xl bg-slate-900/70 border border-slate-800 text-center space-y-3">
            <UserSearch size={28} className="mx-auto text-slate-500" />
            <h3 className="text-sm font-semibold text-white">
              {loadingShardsProgress ? 'Loading mentions...' : 'No mentions match these filters'}
            </h3>
            {conflictMessage && <p className="text-xs text-slate-400">{conflictMessage}</p>}
            {!loadingShardsProgress && (
              <button
                onClick={() => {
                  setFilters(DEFAULT_FILTERS);
                  setSearchInput('');
                }}
                className="px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-semibold text-white cursor-pointer"
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative',
            }}
          >
            {rowVirtualizer.getVirtualItems().map(virtualRow => {
              const item = displayItems[virtualRow.index];
              const thread = item.thread;
              const hitsToRender = item.kind === 'line' ? [item.hit] : thread.h;
              const anchorHit = hitsToRender[0];
              const ep = manifest.episodes[thread.ep];
              const epTitle = ep?.t || thread.ep;
              const aiTag = resolveThreadAiTag(thread, aiTags, aiHitLookup);
              const roomBadge = ROOM_BADGE[thread.r];
              const starred = item.kind === 'line' ? Boolean(bookmarks[item.hit.k]) : isThreadStarred(thread, bookmarks);
              const noteText =
                item.kind === 'line'
                  ? bookmarks[item.hit.k]?.note || ''
                  : getThreadBookmarkNote(thread, bookmarks);
              const ctxExpanded = Boolean(expandedContextKeys[item.key]);
              const ctxLoading = Boolean(contextLoadingKeys[item.key]);
              const epSegs = ctxExpanded ? episodeSegCacheRef.current.get(thread.ep) : undefined;

              const minSegIdx = hitsToRender[0].i;
              const maxSegIdx = hitsToRender[hitsToRender.length - 1].i;
              const beforeSegs = epSegs ? epSegs.slice(Math.max(0, minSegIdx - 2), minSegIdx) : [];
              const afterSegs = epSegs ? epSegs.slice(maxSegIdx + 1, maxSegIdx + 3) : [];
              const isEditingNote = editingNoteKey === item.key;

              return (
                <div
                  key={item.key}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                  className="pb-3"
                >
                  <article className="rounded-xl border border-slate-800/90 bg-slate-900/75 hover:border-slate-700/90 transition-colors p-4 space-y-2.5">
                    {/* Card Meta Row */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-semibold text-sky-300">
                          {formatShortDate(thread.p)}
                        </span>
                        <span className="text-slate-600">•</span>
                        <span className="font-mono text-slate-300">
                          {formatSecClock(anchorHit.s)}
                        </span>
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded-full border font-semibold ${roomBadge.cls}`}
                          title={roomBadge.tip}
                        >
                          {roomBadge.label}
                        </span>
                        {aiTag && (
                          <>
                            <span className={`text-[10px] px-2 py-0.5 rounded-full border font-semibold ${RELATION_BADGE[aiTag.r].cls}`}>
                              {RELATION_BADGE[aiTag.r].label}
                            </span>
                            <span className={`text-[10px] px-2 py-0.5 rounded-full border font-semibold ${TONE_BADGE[aiTag.t].cls}`}>
                              {TONE_BADGE[aiTag.t].label}
                            </span>
                          </>
                        )}
                        {item.kind === 'thread' && thread.h.length > 1 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-medium">
                            {thread.h.length} lines
                          </span>
                        )}
                      </div>

                      {/* Quick Action Buttons */}
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => handlePlayAudio(thread.ep, anchorHit.s)}
                          className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                          title="Play episode audio at this exact timestamp (with 2s lead-in)"
                        >
                          <Play size={11} className="fill-current" /> Play
                        </button>
                        <button
                          onClick={() => handleToggleContext(item.key, thread.ep)}
                          className={`px-2 py-1 rounded-lg border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                            ctxExpanded
                              ? 'bg-slate-800 border-sky-500/50 text-sky-300'
                              : 'bg-slate-900 border-slate-700 text-slate-300 hover:bg-slate-800'
                          }`}
                          title="Show 2 lines before and 2 lines after"
                        >
                          {ctxLoading ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : ctxExpanded ? (
                            <ChevronUp size={11} />
                          ) : (
                            <ChevronDown size={11} />
                          )}
                          ±2 Context
                        </button>
                        <button
                          onClick={() => onOpenTranscript?.(thread.ep, anchorHit.s)}
                          className="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-medium text-slate-300 inline-flex items-center gap-1 cursor-pointer"
                          title="Open this exact timestamp in Transcripts"
                        >
                          <ExternalLink size={11} /> Transcript
                        </button>
                        <button
                          onClick={() =>
                            handleCopyCitation(
                              item.key,
                              thread.ep,
                              anchorHit.s,
                              anchorHit.sp,
                              hitsToRender.map(h => h.tx).join(' ')
                            )
                          }
                          className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
                          title="Copy verbatim quote with date, timestamp & episode"
                        >
                          {copiedKey === item.key ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                        </button>
                        <button
                          onClick={() => handleToggleStar(thread.ep, anchorHit)}
                          className={`p-1.5 rounded-lg border cursor-pointer ${
                            starred
                              ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                              : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-400'
                          }`}
                          title={starred ? 'Remove bookmark' : 'Star / Bookmark this mention'}
                        >
                          <Star size={12} className={starred ? 'fill-amber-400 text-amber-400' : ''} />
                        </button>
                        <button
                          onClick={() => {
                            if (isEditingNote) {
                              setEditingNoteKey(null);
                            } else {
                              setEditingNoteKey(item.key);
                              setNoteDraft(noteText);
                            }
                          }}
                          className={`p-1.5 rounded-lg border cursor-pointer ${
                            noteText
                              ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                              : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-400'
                          }`}
                          title="Add or edit a personal note"
                        >
                          <StickyNote size={12} />
                        </button>
                      </div>
                    </div>

                    {/* Episode Title */}
                    <div className="text-xs text-slate-400 flex items-center gap-2 min-w-0">
                      <span className="truncate font-medium text-slate-300">{epTitle}</span>
                      {ep?.h && <span className="text-[11px] text-slate-500 shrink-0">@{ep.h.replace(/^@/, '')}</span>}
                    </div>

                    {/* AI 1-Line Summary */}
                    {aiTag?.s && (
                      <div className="px-3 py-1.5 rounded-lg bg-violet-500/10 border border-violet-500/20 text-xs text-violet-200 flex items-start gap-2">
                        <Sparkles size={13} className="text-violet-400 shrink-0 mt-0.5" />
                        <span>{aiTag.s}</span>
                      </div>
                    )}

                    {/* Context Before (+-2) */}
                    {ctxExpanded && beforeSegs.length > 0 && (
                      <div className="space-y-1 pl-3 border-l-2 border-slate-800 text-xs text-slate-500">
                        {beforeSegs.map(cs => (
                          <div key={`b-${cs.idx}`}>
                            <span className="font-mono text-[10px] mr-1.5">{formatSecClock(cs.start)}</span>
                            <span className="font-semibold text-slate-400 mr-1">{cs.speaker}:</span>
                            <span>{cs.text}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Exact Verbatim Quotes */}
                    <div className="space-y-1.5">
                      {hitsToRender.map(hit => {
                        const theme = getSpeakerTheme(hit.sp);
                        return (
                          <div
                            key={hit.k}
                            className="pl-3 border-l-2 border-sky-500/60 bg-slate-950/50 rounded-r-lg py-1.5 pr-3 text-sm leading-relaxed"
                          >
                            <span className="font-mono text-[10px] text-slate-500 mr-2">
                              {formatSecClock(hit.s)}
                            </span>
                            <span className={`font-semibold mr-1.5 ${theme.text}`}>
                              {hit.sp}:
                            </span>
                            <span className="text-slate-100">{highlightLogan(hit.tx)}</span>
                          </div>
                        );
                      })}
                    </div>

                    {/* Context After (+-2) */}
                    {ctxExpanded && afterSegs.length > 0 && (
                      <div className="space-y-1 pl-3 border-l-2 border-slate-800 text-xs text-slate-500">
                        {afterSegs.map(cs => (
                          <div key={`a-${cs.idx}`}>
                            <span className="font-mono text-[10px] mr-1.5">{formatSecClock(cs.start)}</span>
                            <span className="font-semibold text-slate-400 mr-1">{cs.speaker}:</span>
                            <span>{cs.text}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Saved Personal Note / Inline Editor */}
                    {isEditingNote ? (
                      <div className="flex items-center gap-2 pt-1">
                        <input
                          type="text"
                          value={noteDraft}
                          onChange={e => setNoteDraft(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') handleSaveNote(thread.ep, anchorHit, noteDraft);
                            if (e.key === 'Escape') setEditingNoteKey(null);
                          }}
                          placeholder="Add a personal note for this mention..."
                          autoFocus
                          className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-emerald-500/40 text-xs text-slate-100 focus:outline-none"
                        />
                        <button
                          onClick={() => handleSaveNote(thread.ep, anchorHit, noteDraft)}
                          className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white cursor-pointer"
                        >
                          Save
                        </button>
                        <button
                          onClick={() => setEditingNoteKey(null)}
                          className="px-2 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      noteText && (
                        <div className="text-xs text-emerald-300/90 bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                          <StickyNote size={12} className="shrink-0" />
                          <span>{noteText}</span>
                        </div>
                      )
                    )}
                  </article>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default LoganMentionsPanel;
