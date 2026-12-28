import React, {
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback,
  useSyncExternalStore,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Search,
  Play,
  Pause,
  ExternalLink,
  Copy,
  Check,
  Star,
  RefreshCw,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Download,
  PanelLeft,
  PanelLeftClose,
  MoreHorizontal,
  X,
  StickyNote,
  Loader2,
  AlertCircle,
  Clock,
  SlidersHorizontal,
  BookOpen,
  FastForward,
  Info,
  UserCheck,
  Radio,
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
  type LoganIdAliasesStore,
  type LoganBookmark,
  type LoganFilterState,
  type RoomStatus,
  type AiCategory,
  type AiRefType,
  CATEGORY_LABELS,
  REF_TYPE_LABELS,
  ROOM_LABELS,
  toStitchedAudioParts,
  buildAiHitLookup,
  resolveThreadAiTag,
  getDisplayAiSummary,
  getThreadCategories,
  getContextAwareAudioRange,
  formatSecClock,
  formatShortDate,
  formatCitation,
  findBookmarkForHit,
  isThreadStarred,
  getThreadBookmarkNote,
  filterAndSortThreads,
  detectFilterConflict,
  exportBookmarksMarkdown,
  exportMentionsText,
  buildMentionsExportFilename,
} from '../utils/loganMentions';
import { loganAudioManager, type ClipRequest } from '../utils/loganAudioCache';
import type { WorkerInMessage, WorkerOutMessage } from '../workers/loganMentionsWorker';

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
  month: 'PRIORITY',
  room: 'all',
  relation: 'all',
  tone: 'all',
  category: 'all',
  refType: 'all',
  speaker: 'ALL',
  hideSelf: true,
  hideGreetings: true,
  starredOnly: false,
  search: '',
  searchAllArchive: true,
  dateFrom: '',
  dateTo: '',
  sortOrder: 'oldest',
  viewMode: 'threads',
};

// Module-level session memory so returning from #transcripts restores exact scroll & card state
interface PersistedSessionState {
  filters: LoganFilterState;
  searchInput: string;
  scrollTop: number;
  expandedContextKeys: Record<string, boolean>;
  expandedMentionsKeys: Record<string, boolean>;
  contextWindowRadius: Record<string, number>;
  internalScrollTop: Record<string, number>;
  railOpen: boolean;
}

const persistedSession: PersistedSessionState = {
  filters: { ...DEFAULT_FILTERS },
  searchInput: '',
  scrollTop: 0,
  expandedContextKeys: {},
  expandedMentionsKeys: {},
  contextWindowRadius: {},
  internalScrollTop: {},
  railOpen: true,
};

const CATEGORY_STYLE: Record<AiCategory, string> = {
  allegation_accusation: 'bg-rose-500/15 text-rose-200 border-rose-500/35',
  criticism_attack: 'bg-orange-500/15 text-orange-200 border-orange-500/35',
  defense_support: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35',
  past_events: 'bg-sky-500/15 text-sky-200 border-sky-500/35',
  relationships_people: 'bg-amber-500/15 text-amber-200 border-amber-500/35',
  contradiction_shift: 'bg-fuchsia-500/15 text-fuchsia-200 border-fuchsia-500/35',
  neutral_incidental: 'bg-slate-700/50 text-slate-300 border-slate-600/50',
};

const ROOM_STYLE: Record<RoomStatus, string> = {
  absent_named_roster: 'bg-orange-500/15 text-orange-200 border-orange-400/35',
  unidentified_roster: 'bg-amber-500/15 text-amber-200 border-amber-400/35',
  logan_present: 'bg-slate-800/90 text-slate-300 border-slate-600/60',
};

function highlightLogan(text: string): React.ReactNode {
  const parts = text.split(/(\blogan(?:'s|s)?\b)/gi);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    /^logan(?:'s|s)?$/i.test(part) ? (
      <mark
        key={idx}
        className="bg-orange-500/25 text-orange-100 px-0.5 rounded font-semibold ring-1 ring-orange-400/40"
      >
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

function resolveCandidateSpeakerMap(rawCandidates: any): Map<string, string> {
  const map = new Map<string, string>();
  const list = Array.isArray(rawCandidates?.candidates) ? rawCandidates.candidates : [];
  for (const c of list) {
    if (!c || (c.status !== 'human_verified' && c.status !== 'auto_approved')) continue;
    const ep = String(c.episode_id || '');
    const rawSpk = String(c.raw_speaker || '');
    const name = String(c.resolved_name || '');
    if (ep && rawSpk && name) {
      map.set(`${ep}::${rawSpk}`, name);
    }
  }
  return map;
}

interface ScrollableContextBoxProps {
  cardKey: string;
  segments: ContextSegment[];
  focusStartIdx: number;
  focusEndIdx: number;
  radius: number;
  approxTiming?: boolean;
  onExpandRadius: (nextRadius: number) => void;
  onPlayLine: (seg: ContextSegment) => void;
  activeClipKey: string | null;
  clipStatus: string;
  epTag: string;
}

const ScrollableContextBox: React.FC<ScrollableContextBoxProps> = ({
  cardKey,
  segments,
  focusStartIdx,
  focusEndIdx,
  radius,
  approxTiming,
  onExpandRadius,
  onPlayLine,
  activeClipKey,
  clipStatus,
  epTag,
}) => {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const focusRowRef = useRef<HTMLDivElement | null>(null);
  const restoredRef = useRef(false);

  const sliceStart = Math.max(0, focusStartIdx - radius);
  const sliceEnd = Math.min(segments.length - 1, focusEndIdx + radius);
  const visibleSegs = useMemo(
    () => segments.slice(sliceStart, sliceEnd + 1),
    [segments, sliceStart, sliceEnd]
  );

  // Restore saved internal scrollTop across virtualizer recycles, or center on matched segment first open
  useEffect(() => {
    const el = boxRef.current;
    if (!el || restoredRef.current) return;
    restoredRef.current = true;
    const saved = persistedSession.internalScrollTop[cardKey];
    if (typeof saved === 'number' && saved > 0) {
      el.scrollTop = saved;
    } else if (focusRowRef.current) {
      const targetTop = Math.max(0, focusRowRef.current.offsetTop - 96);
      el.scrollTop = targetTop;
      persistedSession.internalScrollTop[cardKey] = targetTop;
    }
  }, [cardKey]);

  const handleScroll = useCallback(() => {
    const el = boxRef.current;
    if (!el) return;
    persistedSession.internalScrollTop[cardKey] = el.scrollTop;
  }, [cardKey]);

  const hasEarlier = sliceStart > 0;
  const hasLater = sliceEnd < segments.length - 1;

  return (
    <div className="mt-3 rounded-lg border border-slate-700/70 bg-[#121226] overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 bg-[#15152E] text-xs text-slate-300">
        <span className="font-medium">
          Surrounding transcript (lines {sliceStart + 1}–{sliceEnd + 1} of {segments.length.toLocaleString()})
        </span>
        <div className="flex items-center gap-2">
          {approxTiming && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-400/30">
              <Clock className="w-3 h-3" />
              Approximate timing
            </span>
          )}
          <span className="text-[#94A3B8] hidden sm:inline">Click Play on any line to listen from there</span>
        </div>
      </div>

      <div
        ref={boxRef}
        onScroll={handleScroll}
        className="relative max-h-[360px] overflow-y-auto px-3 py-2 space-y-1.5 scroll-smooth"
        role="region"
        aria-label="Scrollable surrounding transcript context"
      >
        {hasEarlier && (
          <button
            type="button"
            onClick={() => onExpandRadius(radius + 60)}
            className="w-full py-1.5 text-xs font-medium text-orange-300 hover:text-orange-200 bg-orange-500/10 hover:bg-orange-500/15 border border-orange-500/25 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            Load 60 earlier lines ({sliceStart.toLocaleString()} earlier available)
          </button>
        )}

        {visibleSegs.map(seg => {
          const isMatchLine = seg.idx >= focusStartIdx && seg.idx <= focusEndIdx;
          const lineClipKey = `line:${epTag}:${seg.idx}`;
          const isLinePlaying = activeClipKey === lineClipKey && clipStatus === 'playing';
          const isLineLoading = activeClipKey === lineClipKey && clipStatus === 'loading';
          return (
            <div
              key={seg.idx}
              ref={seg.idx === focusStartIdx ? focusRowRef : undefined}
              className={`group flex items-start gap-2.5 rounded-md px-2.5 py-2 text-sm leading-relaxed transition-colors ${
                isMatchLine
                  ? 'bg-orange-500/12 border-l-2 border-orange-400 text-slate-100'
                  : 'text-slate-300 hover:bg-slate-800/45'
              }`}
            >
              <button
                type="button"
                onClick={() => onPlayLine(seg)}
                title={`Play audio from ${formatSecClock(seg.start)}`}
                aria-label={`Play audio from ${formatSecClock(seg.start)} by ${seg.speaker}`}
                className={`mt-0.5 shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-[11px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
                  isLinePlaying || isLineLoading
                    ? 'bg-orange-500 text-slate-950 border-orange-400 font-semibold'
                    : 'bg-slate-900/80 text-slate-300 border-slate-700 hover:border-orange-400/60 hover:text-orange-200'
                }`}
              >
                {isLineLoading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : isLinePlaying ? (
                  <Pause className="w-3 h-3" />
                ) : (
                  <Play className="w-3 h-3" />
                )}
                {formatSecClock(seg.start)}
              </button>

              <div className="min-w-0 flex-1">
                <span className="font-semibold text-slate-200 mr-1.5">{seg.speaker}:</span>
                <span className="whitespace-pre-wrap break-words">{highlightLogan(seg.text)}</span>
              </div>
            </div>
          );
        })}

        {hasLater && (
          <button
            type="button"
            onClick={() => onExpandRadius(radius + 60)}
            className="w-full py-1.5 text-xs font-medium text-orange-300 hover:text-orange-200 bg-orange-500/10 hover:bg-orange-500/15 border border-orange-500/25 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            Load 60 later lines ({(segments.length - 1 - sliceEnd).toLocaleString()} later available)
          </button>
        )}
      </div>
    </div>
  );
};

export const LoganMentionsPanel: React.FC<LoganMentionsPanelProps> = ({ config, onOpenTranscript }) => {
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const { play: playGlobal, isPlaying: globalIsPlaying, togglePlay: toggleGlobalPlay } = usePlayerControls();

  // Subscribe to single-active inline clip player
  const clipSnap = useSyncExternalStore(loganAudioManager.subscribe, loganAudioManager.getSnapshot);

  // Stop inline clip whenever the global full-Space player starts playing
  useEffect(() => {
    if (globalIsPlaying && clipSnap.status === 'playing') {
      loganAudioManager.stop();
    }
  }, [globalIsPlaying, clipSnap.status]);

  const [manifest, setManifest] = useState<LoganMentionsManifest | null>(null);
  const [aiTags, setAiTags] = useState<Record<string, LoganAiTag>>({});
  const [aiUpdatedAt, setAiUpdatedAt] = useState<string>('');
  const [idAliases, setIdAliases] = useState<Record<string, string>>({});
  const [loadingManifest, setLoadingManifest] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Loaded shard cache & fast thread-by-ID lookup
  const [loadedShards, setLoadedShards] = useState<Record<string, LoganThread[]>>({});
  const [loadingShardsProgress, setLoadingShardsProgress] = useState<{ loaded: number; total: number } | null>(null);
  const loadingShardNamesRef = useRef<Set<string>>(new Set());
  const threadsByIdRef = useRef<Map<string, LoganThread>>(new Map());

  // Filters & search (initialized from persisted session memory)
  const [filters, setFilters] = useState<LoganFilterState>(() => ({ ...persistedSession.filters }));
  const [searchInput, setSearchInput] = useState<string>(() => persistedSession.searchInput);
  const [bookmarks, setBookmarks] = useState<Record<string, LoganBookmark>>(loadBookmarksFromStorage);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [exportedTxt, setExportedTxt] = useState(false);
  const [refreshingTags, setRefreshingTags] = useState(false);

  // Layout rails & popovers
  const [railOpen, setRailOpen] = useState<boolean>(() => persistedSession.railOpen);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  // Expanded cards & internal context reader state
  const [expandedContextKeys, setExpandedContextKeys] = useState<Record<string, boolean>>(
    () => ({ ...persistedSession.expandedContextKeys })
  );
  const [expandedMentionsKeys, setExpandedMentionsKeys] = useState<Record<string, boolean>>(
    () => ({ ...persistedSession.expandedMentionsKeys })
  );
  const [contextWindowRadius, setContextWindowRadius] = useState<Record<string, number>>(
    () => ({ ...persistedSession.contextWindowRadius })
  );
  const [contextLoadingKeys, setContextLoadingKeys] = useState<Record<string, boolean>>({});
  const episodeSegCacheRef = useRef<Map<string, ContextSegment[]>>(new Map());
  const candidateSpeakerMapRef = useRef<Map<string, string>>(new Map());
  const [, setContextVersion] = useState(0);

  // Inline note editor
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');

  // Inline one-click speaker identification & voiceprint enrollment
  const [localSpeakerOverrides, setLocalSpeakerOverrides] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem('spacepipe_logan_speaker_overrides_v1');
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });
  const [knownSpeakerSuggestions, setKnownSpeakerSuggestions] = useState<string[]>([
    'Angela', 'Shane', 'Oor', 'Sine', 'VC Smart', 'Tupa', 'Kimball', 'Mellow Demon',
    'Sav', 'Holly', 'Alana', 'Lana', 'Rose', 'Mary', 'God Sauce', 'Rick Doty',
    'Eric Hecker', 'Tom', 'Brian', 'Ophelia', 'Logan',
  ]);
  const [identifyingKey, setIdentifyingKey] = useState<string | null>(null);
  const [identifyRawSpeaker, setIdentifyRawSpeaker] = useState<string>('');
  const [identifyNameDraft, setIdentifyNameDraft] = useState<string>('');
  const [identifyScope, setIdentifyScope] = useState<'cluster' | 'segment'>('cluster');
  const [identifyEnrollVoice, setIdentifyEnrollVoice] = useState<boolean>(false);
  const [identifySaving, setIdentifySaving] = useState<boolean>(false);
  const [identifyFeedback, setIdentifyFeedback] = useState<{
    cardKey: string;
    speaker: string;
    enrolled: boolean;
    message: string;
    isError?: boolean;
    scanUrl?: string;
    scanning?: boolean;
  } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem('spacepipe_logan_speaker_overrides_v1', JSON.stringify(localSpeakerOverrides));
    } catch {
      // ignore storage quota errors
    }
  }, [localSpeakerOverrides]);

  useEffect(() => {
    let cancelled = false;
    fetchJsonCandidates<{ profiles?: Record<string, { name?: string }> }>(['voice_profiles.json'])
      .then(hit => {
        if (cancelled || !hit?.data?.profiles) return;
        const enrolled = Object.values(hit.data.profiles)
          .map(p => String(p?.name || '').trim())
          .filter(Boolean);
        setKnownSpeakerSuggestions(prev => Array.from(new Set([...prev, ...enrolled])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const resolveLiveSpeaker = useCallback(
    (epTag: string, rawSpk: string, segIdx?: number): string => {
      if (segIdx !== undefined) {
        const segHit = localSpeakerOverrides[`seg:${epTag}:${segIdx}`];
        if (segHit) return segHit;
      }
      const clHit = localSpeakerOverrides[`cluster:${epTag}:${rawSpk}`];
      return clHit || rawSpk;
    },
    [localSpeakerOverrides]
  );

  const openIdentifyPopover = useCallback((cardKey: string, currentSpk: string) => {
    const isGeneric = /^(?:speaker|caller|guest|unknown|unidentified)\b/i.test(currentSpk);
    setOpenMenuKey(null);
    setIdentifyingKey(prev => (prev === cardKey ? null : cardKey));
    setIdentifyRawSpeaker(currentSpk);
    setIdentifyNameDraft(isGeneric ? '' : currentSpk);
    setIdentifyScope(isGeneric ? 'cluster' : 'segment');
    setIdentifyEnrollVoice(false);
  }, []);

  const handleSaveSpeakerIdentity = useCallback(
    async (
      cardKey: string,
      thread: LoganThread,
      hit: LoganHit | undefined,
      audioUrl: string | undefined,
      overrideName?: string
    ) => {
      const targetName = (overrideName ?? identifyNameDraft).trim();
      if (!targetName || !identifyRawSpeaker) return;
      setIdentifySaving(true);
      const segIdx = hit?.i ?? thread.h[0]?.i;
      const clipRange = getContextAwareAudioRange(thread);
      const startSec = Math.max(0, hit ? Math.max(0, hit.s - 2) : clipRange.startSec);
      const endSec = Math.max(startSec + 4, hit ? hit.e + 2 : clipRange.endSec);

      // 1. Optimistic local UI update
      setLocalSpeakerOverrides(prev => {
        const next = { ...prev };
        if (identifyScope === 'segment' && segIdx !== undefined) {
          next[`seg:${thread.ep}:${segIdx}`] = targetName;
        } else {
          next[`cluster:${thread.ep}:${identifyRawSpeaker}`] = targetName;
        }
        return next;
      });
      const cachedSegs = episodeSegCacheRef.current.get(thread.ep);
      if (cachedSegs) {
        for (const s of cachedSegs) {
          if (identifyScope === 'segment' && segIdx !== undefined) {
            if (s.idx === segIdx) s.speaker = targetName;
          } else if (s.speaker === identifyRawSpeaker) {
            s.speaker = targetName;
          }
        }
        setContextVersion(v => v + 1);
      }

      try {
        // 2. Persist protected human-verified label to disk
        const relabelRes = await fetch('/api/speakers/relabel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            episodeId: thread.ep,
            rawSpeaker: identifyRawSpeaker,
            resolvedName: targetName,
            scope: identifyScope,
            segmentIdx: identifyScope === 'segment' ? segIdx : undefined,
            startSec,
            endSec,
          }),
        });

        let enrolledOk = false;
        let enrollError = '';
        if (identifyEnrollVoice && audioUrl) {
          const enrollRes = await fetch('/api/voice-profiles/auto-enroll', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              speaker: targetName,
              audio_url: audioUrl,
              start_sec: startSec,
              end_sec: endSec,
              role: 'Speaker',
            }),
          });
          const enrollJson = await enrollRes.json().catch(() => ({}));
          if (enrollRes.ok && enrollJson?.ok) {
            enrolledOk = true;
            setKnownSpeakerSuggestions(prev => Array.from(new Set([targetName, ...prev])));
          } else {
            enrollError = enrollJson?.error || 'Voiceprint extraction failed.';
          }
        }

        setIdentifyingKey(null);
        if (enrollError) {
          setIdentifyFeedback({
            cardKey,
            speaker: targetName,
            enrolled: false,
            isError: true,
            message: `Labeled as ${targetName}, but voiceprint failed: ${enrollError}`,
          });
        } else if (enrolledOk) {
          setIdentifyFeedback({
            cardKey,
            speaker: targetName,
            enrolled: true,
            message: `Labeled ${targetName} & saved 192-dim voiceprint.`,
          });
        } else {
          setIdentifyFeedback({
            cardKey,
            speaker: targetName,
            enrolled: false,
            message: relabelRes.ok
              ? `Labeled ${identifyScope === 'cluster' ? `all ${identifyRawSpeaker} turns in this Space` : 'this turn'} as ${targetName}.`
              : `Saved ${targetName} in this browser (start local dev server to persist to disk).`,
          });
        }
      } catch {
        setIdentifyingKey(null);
        setIdentifyFeedback({
          cardKey,
          speaker: targetName,
          enrolled: false,
          message: `Saved ${targetName} in this browser.`,
        });
      } finally {
        setIdentifySaving(false);
      }
    },
    [identifyNameDraft, identifyRawSpeaker, identifyScope, identifyEnrollVoice]
  );

  const handleTriggerFastCloudScan = useCallback(async (cardKey: string, speakerName: string) => {
    setIdentifyFeedback(prev =>
      prev && prev.cardKey === cardKey ? { ...prev, scanning: true, isError: false } : prev
    );
    try {
      const res = await fetch('/api/voice-profiles/fast-rescan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ speaker: speakerName }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (data.mode === 'instant_index') {
        const secs = Math.max(1, Math.round(Number(data.elapsedSec || 0)));
        const eps = Number(data.episodesIndexed || 0);
        const applied = Number(data.appliedEpisodes || 0);
        const turns = Number(data.appliedTurns || 0);
        const message =
          applied > 0
            ? `Done in ${secs}s — labeled ${speakerName} in ${applied} Space${applied === 1 ? '' : 's'} (${turns} turns) across ${eps} Spaces.`
            : `Scanned ${eps} Spaces in ${secs}s — no new unlabeled matches for ${speakerName}.`;
        setIdentifyFeedback({
          cardKey,
          speaker: speakerName,
          enrolled: false,
          scanning: false,
          message,
        });
        return;
      }
      setIdentifyFeedback({
        cardKey,
        speaker: speakerName,
        enrolled: false,
        scanning: false,
        scanUrl: data.runUrl || undefined,
        message: `Cloud scan launched for ${speakerName} (fast index path if available, else ~20 min).`,
      });
    } catch (err: any) {
      setIdentifyFeedback({
        cardKey,
        speaker: speakerName,
        enrolled: true,
        scanning: false,
        isError: true,
        message: `Could not start cloud scan: ${err?.message || 'error'}`,
      });
    }
  }, []);

  // Worker-driven filtered result
  const workerRef = useRef<Worker | null>(null);
  const workerSyncedShardsRef = useRef<Set<string>>(new Set());
  const queryIdRef = useRef(0);
  const [workerResult, setWorkerResult] = useState<{
    threadIds: string[];
    totalConversations: number;
    totalMentions: number;
    totalLoaded: number;
  } | null>(null);

  const listParentRef = useRef<HTMLDivElement | null>(null);
  const scrollRestoredRef = useRef(false);

  // Sync session persistence
  useEffect(() => {
    persistedSession.filters = filters;
  }, [filters]);
  useEffect(() => {
    persistedSession.searchInput = searchInput;
  }, [searchInput]);
  useEffect(() => {
    persistedSession.railOpen = railOpen;
  }, [railOpen]);
  useEffect(() => {
    persistedSession.expandedContextKeys = expandedContextKeys;
  }, [expandedContextKeys]);
  useEffect(() => {
    persistedSession.expandedMentionsKeys = expandedMentionsKeys;
  }, [expandedMentionsKeys]);
  useEffect(() => {
    persistedSession.contextWindowRadius = contextWindowRadius;
  }, [contextWindowRadius]);

  // Close menus/drawers on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenuKey(null);
        setMobileFiltersOpen(false);
        setEditingNoteKey(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Close overflow menu on outside click
  useEffect(() => {
    if (!openMenuKey) return;
    const onClick = () => setOpenMenuKey(null);
    window.addEventListener('click', onClick);
    return () => window.removeEventListener('click', onClick);
  }, [openMenuKey]);

  // Debounce search input
  useEffect(() => {
    const id = window.setTimeout(() => {
      setFilters(prev => (prev.search === searchInput ? prev : { ...prev, search: searchInput }));
    }, 180);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  // Persist bookmarks
  useEffect(() => {
    try {
      localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(bookmarks));
    } catch {
      // ignore quota error
    }
  }, [bookmarks]);

  // Initialize off-main-thread Web Worker
  useEffect(() => {
    let worker: Worker | null = null;
    try {
      worker = new Worker(new URL('../workers/loganMentionsWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => {
        const data = event.data;
        if (!data || data.type !== 'RESULT') return;
        if (data.queryId !== queryIdRef.current) return; // ignore stale query
        setWorkerResult({
          threadIds: data.threadIds,
          totalConversations: data.totalConversations,
          totalMentions: data.totalMentions,
          totalLoaded: data.totalLoaded,
        });
      };
      workerRef.current = worker;
    } catch {
      workerRef.current = null;
    }
    return () => {
      worker?.terminate();
      workerRef.current = null;
      workerSyncedShardsRef.current.clear();
    };
  }, []);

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
        // optional
      }
    },
    [buildCandidates]
  );

  // 1. Load manifest + ai_tags + id_aliases (+ optional speaker_candidates for scrollable reader hydration)
  useEffect(() => {
    const controller = new AbortController();
    setLoadingManifest(true);
    setError(null);

    const candPaths = ['./transcripts/speaker_candidates.json', '/transcripts/speaker_candidates.json'];
    Promise.all([
      fetchJsonCandidates<LoganMentionsManifest>(buildCandidates('manifest.json'), {
        signal: controller.signal,
        validate: d => Boolean(d && Array.isArray((d as LoganMentionsManifest).months)),
      }),
      loadAiTags(false, controller.signal),
      fetchJsonCandidates<LoganIdAliasesStore>(buildCandidates('id_aliases.json'), {
        signal: controller.signal,
        validate: d => Boolean(d && typeof d === 'object'),
      }).catch(() => null),
      fetchJsonCandidates<any>(candPaths, {
        signal: controller.signal,
        validate: d => Boolean(d && typeof d === 'object'),
      }).catch(() => null),
    ])
      .then(([manifestHit, _ai, aliasHit, candHit]) => {
        if (controller.signal.aborted) return;
        if (!manifestHit) {
          setError('Logan Mentions index not found yet. Run scripts/build_logan_mentions.py to build it.');
        } else {
          setManifest(manifestHit.data);
        }
        if (aliasHit?.data?.aliases) {
          setIdAliases(aliasHit.data.aliases);
        }
        if (candHit?.data) {
          candidateSpeakerMapRef.current = resolveCandidateSpeakerMap(candHit.data);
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

  // 2. Decide EXACT shard files needed:
  //    - Default ('PRIORITY') + no global search -> ONLY loads `not_in_room.json` (~1.3 MB, 1 request!)
  //    - Specific month + no global search -> ONLY loads that month's shard(s)
  //    - Active search with searchAllArchive=true OR month='ALL' -> loads all monthly shards progressively
  const isGlobalSearchActive = Boolean(filters.search.trim() && filters.searchAllArchive);

  const neededShardFiles = useMemo(() => {
    if (!manifest) return [] as string[];

    if (!isGlobalSearchActive && filters.month === 'PRIORITY' && manifest.priority_slice_file) {
      if (filters.room === 'all' || filters.room === 'absent_named_roster') {
        return [manifest.priority_slice_file];
      }
    }

    const months =
      isGlobalSearchActive || filters.month === 'ALL' || filters.month === 'PRIORITY'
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
  }, [manifest, filters.month, filters.room, filters.sortOrder, isGlobalSearchActive]);

  // Fetch missing shards cleanly (capped concurrency, cached forever in memory)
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

    const runQueue = async () => {
      const CONCURRENCY = 3;
      let cursor = 0;
      const runWorker = async () => {
        while (!cancelled && cursor < missing.length) {
          const fname = missing[cursor++];
          if (loadingShardNamesRef.current.has(fname)) continue;
          loadingShardNamesRef.current.add(fname);
          try {
            const hit = await fetchJsonCandidates<LoganThread[]>(buildCandidates(fname), {
              validate: d => Array.isArray(d),
            });
            if (!cancelled && hit) {
              for (const th of hit.data) {
                threadsByIdRef.current.set(th.id, th);
              }
              setLoadedShards(prev => (prev[fname] ? prev : { ...prev, [fname]: hit.data }));
            }
          } catch {
            // partial failure resilience
          } finally {
            loadingShardNamesRef.current.delete(fname);
            doneCount += 1;
            if (!cancelled) {
              setLoadingShardsProgress(
                doneCount >= totalNeeded ? null : { loaded: doneCount, total: totalNeeded }
              );
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, runWorker));
    };

    runQueue();
    return () => {
      cancelled = true;
    };
  }, [neededShardFiles, loadedShards, buildCandidates]);

  // Sync metadata, AI tags, bookmarks, and newly loaded shards to Web Worker
  useEffect(() => {
    const w = workerRef.current;
    if (!w || !manifest) return;
    w.postMessage({
      type: 'SET_META',
      episodes: manifest.episodes || {},
      idAliases,
    } satisfies WorkerInMessage);
  }, [manifest, idAliases]);

  useEffect(() => {
    const w = workerRef.current;
    if (!w) return;
    w.postMessage({ type: 'SET_AI_TAGS', aiTags } satisfies WorkerInMessage);
  }, [aiTags]);

  useEffect(() => {
    const w = workerRef.current;
    if (!w) return;
    w.postMessage({ type: 'SET_BOOKMARKS', bookmarks } satisfies WorkerInMessage);
  }, [bookmarks]);

  useEffect(() => {
    const w = workerRef.current;
    if (!w) return;
    for (const [key, list] of Object.entries(loadedShards)) {
      if (workerSyncedShardsRef.current.has(key)) continue;
      workerSyncedShardsRef.current.add(key);
      w.postMessage({ type: 'ADD_SHARD', shardKey: key, threads: list } satisfies WorkerInMessage);
    }
  }, [loadedShards]);

  const activeLoadedShardKeys = useMemo(
    () => neededShardFiles.filter(f => Boolean(loadedShards[f])),
    [neededShardFiles, loadedShards]
  );

  // Trigger off-main-thread filtering & sorting whenever inputs change
  useEffect(() => {
    const w = workerRef.current;
    if (!w || !manifest) return;
    const nextId = ++queryIdRef.current;
    w.postMessage({
      type: 'QUERY',
      queryId: nextId,
      filters,
      activeShardKeys: activeLoadedShardKeys,
    } satisfies WorkerInMessage);
  }, [manifest, filters, activeLoadedShardKeys, aiTags, bookmarks, idAliases]);

  const aiHitLookup = useMemo(() => buildAiHitLookup(aiTags), [aiTags]);

  // Fallback main-thread calculation ONLY if Web Worker failed to initialize (e.g. test env)
  const fallbackResult = useMemo(() => {
    if (workerRef.current || !manifest) return null;
    const seen = new Set<string>();
    const combined: LoganThread[] = [];
    for (const k of activeLoadedShardKeys) {
      for (const th of loadedShards[k] || []) {
        if (seen.has(th.id)) continue;
        seen.add(th.id);
        combined.push(th);
      }
    }
    const res = filterAndSortThreads(
      combined,
      filters,
      manifest.episodes || {},
      aiTags,
      aiHitLookup,
      bookmarks,
      idAliases
    );
    return {
      threads: res.threads,
      totalConversations: res.totalConversations,
      totalMentions: res.totalMentions,
      totalLoaded: combined.length,
    };
  }, [manifest, activeLoadedShardKeys, loadedShards, filters, aiTags, aiHitLookup, bookmarks, idAliases]);

  const matchedThreads: LoganThread[] = useMemo(() => {
    if (fallbackResult) return fallbackResult.threads;
    if (!workerResult) return [];
    const list: LoganThread[] = [];
    for (const id of workerResult.threadIds) {
      const th = threadsByIdRef.current.get(id);
      if (th) list.push(th);
    }
    return list;
  }, [workerResult, fallbackResult]);

  const totalConversations = fallbackResult
    ? fallbackResult.totalConversations
    : workerResult?.totalConversations ?? 0;
  const totalMentions = fallbackResult ? fallbackResult.totalMentions : workerResult?.totalMentions ?? 0;
  const totalLoaded = fallbackResult ? fallbackResult.totalLoaded : workerResult?.totalLoaded ?? 0;

  const displayItems: DisplayItem[] = useMemo(() => {
    if (filters.viewMode === 'threads') {
      return matchedThreads.map(th => ({ kind: 'thread', key: th.id, thread: th }));
    }
    const flat: FlatLineItem[] = [];
    for (const th of matchedThreads) {
      for (const hit of th.h) {
        if (filters.hideSelf && hit.sf) continue;
        flat.push({ kind: 'line', key: hit.k, thread: th, hit });
      }
    }
    return flat;
  }, [matchedThreads, filters.viewMode, filters.hideSelf]);

  const rowVirtualizer = useVirtualizer({
    count: displayItems.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => 235,
    overscan: 6,
  });

  // Restore outer scroll position once items load after returning from #transcripts
  useEffect(() => {
    const el = listParentRef.current;
    if (!el || scrollRestoredRef.current || displayItems.length === 0) return;
    scrollRestoredRef.current = true;
    if (persistedSession.scrollTop > 0) {
      requestAnimationFrame(() => {
        if (listParentRef.current) {
          listParentRef.current.scrollTop = persistedSession.scrollTop;
        }
      });
    }
  }, [displayItems.length]);

  const handleListScroll = useCallback(() => {
    if (listParentRef.current) {
      persistedSession.scrollTop = listParentRef.current.scrollTop;
    }
  }, []);

  // Build clip request helper for a thread/hit
  const buildThreadClipReq = useCallback(
    (item: DisplayItem): ClipRequest | null => {
      const epMeta = manifest?.episodes?.[item.thread.ep];
      if (!epMeta?.a) return null;
      const parts = toStitchedAudioParts(epMeta.ap);
      if (item.kind === 'line') {
        const s = Math.max(0, item.hit.s - 2);
        const e = Math.min(s + 120, Math.max(item.hit.e + 4, s + 10));
        return { clipKey: item.key, audioUrl: epMeta.a, parts, startSec: s, endSec: e };
      }
      const { startSec, endSec } = getContextAwareAudioRange(item.thread);
      return { clipKey: item.key, audioUrl: epMeta.a, parts, startSec, endSec };
    },
    [manifest]
  );

  // Bounded visible prefetch (next 2 visible items) + cancel stale prefetches on scroll
  const virtualItems = rowVirtualizer.getVirtualItems();
  useEffect(() => {
    if (!manifest || virtualItems.length === 0) return;
    const prefetchReqs: ClipRequest[] = [];
    for (const vRow of virtualItems.slice(0, 2)) {
      const item = displayItems[vRow.index];
      if (!item) continue;
      const req = buildThreadClipReq(item);
      if (req) prefetchReqs.push(req);
    }
    loganAudioManager.cancelBackgroundPrefetchesExcept(prefetchReqs);
    for (const req of prefetchReqs) {
      loganAudioManager.prewarm(req, false);
    }
  }, [manifest, virtualItems, displayItems, buildThreadClipReq]);

  const handlePlayItem = useCallback(
    (item: DisplayItem) => {
      const req = buildThreadClipReq(item);
      if (!req) return;
      loganAudioManager.playClip(req, () => {
        if (globalIsPlaying) toggleGlobalPlay();
      });
    },
    [buildThreadClipReq, globalIsPlaying, toggleGlobalPlay]
  );

  const handlePlayFromContextLine = useCallback(
    (epTag: string, seg: ContextSegment) => {
      const epMeta = manifest?.episodes?.[epTag];
      if (!epMeta?.a) return;
      const startSec = Math.max(0, seg.start - 1);
      const endSec = Math.min(startSec + 45, Math.max(seg.end + 12, startSec + 20));
      loganAudioManager.playClip(
        {
          clipKey: `line:${epTag}:${seg.idx}`,
          audioUrl: epMeta.a,
          parts: toStitchedAudioParts(epMeta.ap),
          startSec,
          endSec,
        },
        () => {
          if (globalIsPlaying) toggleGlobalPlay();
        }
      );
    },
    [manifest, globalIsPlaying, toggleGlobalPlay]
  );

  const handleContinueInFullSpace = useCallback(
    (epTag: string, fallbackSec: number) => {
      const epMeta = manifest?.episodes?.[epTag];
      if (!epMeta?.a) return;
      const exactSec =
        clipSnap.activeClipKey !== null
          ? Math.max(0, loganAudioManager.getCurrentEpisodeTimestamp())
          : Math.max(0, fallbackSec);
      loganAudioManager.stop();
      playGlobal(
        {
          id: epTag,
          title: epMeta.t || epTag,
          audioUrl: epMeta.a,
          parts: toStitchedAudioParts(epMeta.ap),
        },
        exactSec
      );
    },
    [manifest, clipSnap.activeClipKey, playGlobal]
  );

  const handleToggleContext = useCallback(
    async (cardKey: string, epTag: string) => {
      const currentlyOpen = Boolean(expandedContextKeys[cardKey]);
      if (currentlyOpen) {
        setExpandedContextKeys(prev => ({ ...prev, [cardKey]: false }));
        return;
      }
      setExpandedContextKeys(prev => ({ ...prev, [cardKey]: true }));
      if (!contextWindowRadius[cardKey]) {
        setContextWindowRadius(prev => ({ ...prev, [cardKey]: 40 }));
      }
      if (episodeSegCacheRef.current.has(epTag)) return;

      setContextLoadingKeys(prev => ({ ...prev, [cardKey]: true }));
      try {
        const candidates = [
          `./transcripts/episodes/${epTag}.json`,
          `/transcripts/episodes/${epTag}.json`,
        ];
        if (owner && repo) {
          candidates.push(
            `https://raw.githubusercontent.com/${owner}/${repo}/master/public/transcripts/episodes/${epTag}.json`
          );
        }
        const hit = await fetchJsonCandidates<{ segments?: any[] }>(candidates, {
          validate: d => Boolean(d && Array.isArray((d as any).segments)),
        });
        if (hit && Array.isArray(hit.data.segments)) {
          const cMap = candidateSpeakerMapRef.current;
          const mapped: ContextSegment[] = hit.data.segments.map((s, idx) => {
            const rawSpk = String(s.raw_speaker || s.speaker || 'Unknown');
            const baseSpk = String(s.speaker || rawSpk);
            const hydrated =
              s.speaker_verified === true
                ? baseSpk
                : cMap.get(`${epTag}::${rawSpk}`) || cMap.get(`${epTag}::${baseSpk}`) || baseSpk;
            return {
              idx,
              start: Number.isFinite(Number(s.start)) ? Math.max(0, Number(s.start)) : 0,
              end: Number.isFinite(Number(s.end)) ? Math.max(0, Number(s.end)) : 0,
              speaker: hydrated,
              text: String(s.text || ''),
            };
          });
          episodeSegCacheRef.current.set(epTag, mapped);
          setContextVersion(v => v + 1);
        }
      } catch {
        // leave empty gracefully
      } finally {
        setContextLoadingKeys(prev => ({ ...prev, [cardKey]: false }));
      }
    },
    [expandedContextKeys, contextWindowRadius, owner, repo]
  );

  const handleToggleStar = useCallback(
    (thread: LoganThread, hit?: LoganHit) => {
      const targetHit = hit || thread.h[0];
      if (!targetHit) return;
      const existing = findBookmarkForHit(targetHit, bookmarks, idAliases);
      const storageKey = existing?.hitKey || targetHit.pk || targetHit.k;
      setBookmarks(prev => {
        const next = { ...prev };
        if (next[storageKey]) {
          delete next[storageKey];
        } else {
          next[storageKey] = {
            hitKey: storageKey,
            episodeTag: thread.ep,
            startSec: targetHit.s,
            speaker: targetHit.sp,
            quote: targetHit.tx,
            note: '',
            savedAt: new Date().toISOString(),
          };
        }
        return next;
      });
    },
    [bookmarks, idAliases]
  );

  const handleSaveNote = useCallback(
    (thread: LoganThread, hit?: LoganHit) => {
      const targetHit = hit || thread.h[0];
      if (!targetHit) return;
      const existing = findBookmarkForHit(targetHit, bookmarks, idAliases);
      const storageKey = existing?.hitKey || targetHit.pk || targetHit.k;
      setBookmarks(prev => ({
        ...prev,
        [storageKey]: {
          hitKey: storageKey,
          episodeTag: thread.ep,
          startSec: targetHit.s,
          speaker: targetHit.sp,
          quote: targetHit.tx,
          note: noteDraft.trim(),
          savedAt: prev[storageKey]?.savedAt || new Date().toISOString(),
        },
      }));
      setEditingNoteKey(null);
      setNoteDraft('');
    },
    [bookmarks, idAliases, noteDraft]
  );

  const handleCopyCitation = useCallback(
    (itemKey: string, thread: LoganThread, hit?: LoganHit) => {
      const epTitle = manifest?.episodes?.[thread.ep]?.t || thread.ep;
      const target = hit || thread.h[0];
      const text = target
        ? formatCitation(thread.p, target.s, target.sp, epTitle, target.tx)
        : formatCitation(thread.p, thread.s, thread.sp.join(', '), epTitle, '');
      navigator.clipboard?.writeText(text).catch(() => {});
      setCopiedKey(itemKey);
      window.setTimeout(() => setCopiedKey(cur => (cur === itemKey ? null : cur)), 1500);
    },
    [manifest]
  );

  const handleExportBookmarks = useCallback(() => {
    if (!manifest) return;
    const md = exportBookmarksMarkdown(bookmarks, manifest.episodes || {});
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `logan-mentions-bookmarks-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [manifest, bookmarks]);

  const handleExportVisibleText = useCallback(() => {
    if (!manifest || displayItems.length === 0) return;
    const exportedAt = new Date();
    const txt = exportMentionsText({
      threads: matchedThreads,
      filters,
      episodes: manifest.episodes || {},
      aiTags,
      aiHitLookup,
      bookmarks,
      idAliases,
      resolveSpeaker: resolveLiveSpeaker,
      exportedAt,
      loadingProgress: loadingShardsProgress,
    });
    const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildMentionsExportFilename(filters, exportedAt);
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setExportedTxt(true);
    window.setTimeout(() => setExportedTxt(false), 1800);
  }, [
    manifest,
    displayItems.length,
    matchedThreads,
    filters,
    aiTags,
    aiHitLookup,
    bookmarks,
    idAliases,
    resolveLiveSpeaker,
    loadingShardsProgress,
  ]);

  const handleRefreshAiTags = useCallback(async () => {
    setRefreshingTags(true);
    await loadAiTags(true);
    setRefreshingTags(false);
  }, [loadAiTags]);

  const resetFilters = useCallback(() => {
    setFilters({ ...DEFAULT_FILTERS });
    setSearchInput('');
  }, []);

  const activeFilterChips = useMemo(() => {
    const chips: Array<{ id: string; label: string; onClear: () => void }> = [];
    if (filters.room !== 'all') {
      chips.push({
        id: 'room',
        label: ROOM_LABELS[filters.room].label,
        onClear: () => setFilters(p => ({ ...p, room: 'all' })),
      });
    }
    if (filters.category !== 'all') {
      chips.push({
        id: 'category',
        label: CATEGORY_LABELS[filters.category],
        onClear: () => setFilters(p => ({ ...p, category: 'all' })),
      });
    }
    if (filters.refType !== 'all') {
      chips.push({
        id: 'refType',
        label: REF_TYPE_LABELS[filters.refType],
        onClear: () => setFilters(p => ({ ...p, refType: 'all' })),
      });
    }
    if (filters.speaker !== 'ALL') {
      chips.push({
        id: 'speaker',
        label: `Speaker: ${filters.speaker}`,
        onClear: () => setFilters(p => ({ ...p, speaker: 'ALL' })),
      });
    }
    if (filters.dateFrom || filters.dateTo) {
      chips.push({
        id: 'date',
        label: `${filters.dateFrom || 'Start'} → ${filters.dateTo || 'End'}`,
        onClear: () => setFilters(p => ({ ...p, dateFrom: '', dateTo: '' })),
      });
    }
    if (filters.starredOnly) {
      chips.push({
        id: 'starred',
        label: 'Starred only',
        onClear: () => setFilters(p => ({ ...p, starredOnly: false })),
      });
    }
    if (!filters.hideSelf) {
      chips.push({
        id: 'self',
        label: 'Including self-mentions',
        onClear: () => setFilters(p => ({ ...p, hideSelf: true })),
      });
    }
    if (!filters.hideGreetings) {
      chips.push({
        id: 'greetings',
        label: 'Including short greetings',
        onClear: () => setFilters(p => ({ ...p, hideGreetings: true })),
      });
    }
    return chips;
  }, [filters]);

  const filterConflictMsg = useMemo(
    () => detectFilterConflict(filters, totalLoaded, displayItems.length),
    [filters, totalLoaded, displayItems.length]
  );

  const bookmarkCount = Object.keys(bookmarks).length;

  // Shared filter rail content (used on desktop sidebar and mobile drawer)
  const renderFilterRailContent = () => (
    <div className="flex flex-col gap-5 p-4 text-sm">
      {/* Scope / Month Jump */}
      <section aria-label="Archive slice and months">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8] mb-2">
          Slice / Month
        </div>
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => {
              setFilters(p => ({ ...p, month: 'PRIORITY', room: 'all' }));
              setMobileFiltersOpen(false);
            }}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-md text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
              filters.month === 'PRIORITY'
                ? 'bg-orange-500/18 text-orange-100 border border-orange-400/40 font-medium'
                : 'text-slate-300 hover:bg-slate-800/70 border border-transparent'
            }`}
          >
            <span className="truncate">Not in Speaker List</span>
            <span className="text-xs font-mono text-[#94A3B8]">
              {(manifest?.room_thread_counts?.absent_named_roster || 0).toLocaleString()}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setFilters(p => ({ ...p, month: 'ALL' }));
              setMobileFiltersOpen(false);
            }}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-md text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
              filters.month === 'ALL'
                ? 'bg-orange-500/18 text-orange-100 border border-orange-400/40 font-medium'
                : 'text-slate-300 hover:bg-slate-800/70 border border-transparent'
            }`}
          >
            <span>All Months</span>
            <span className="text-xs font-mono text-[#94A3B8]">
              {(manifest?.total_threads || 0).toLocaleString()}
            </span>
          </button>

          <div className="pt-1 max-h-48 overflow-y-auto space-y-0.5 pr-0.5">
            {[...(manifest?.months || [])].reverse().map(m => (
              <button
                key={m.month}
                type="button"
                onClick={() => {
                  setFilters(p => ({ ...p, month: m.month }));
                  setMobileFiltersOpen(false);
                }}
                className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
                  filters.month === m.month
                    ? 'bg-orange-500/18 text-orange-100 border border-orange-400/40 font-medium'
                    : 'text-slate-300 hover:bg-slate-800/60 border border-transparent'
                }`}
              >
                <span className="font-mono">{m.month}</span>
                <span className="text-[#94A3B8] font-mono">{m.threads.toLocaleString()}</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Room Presence (Independent of global search) */}
      <section aria-label="Room presence filter">
        <label htmlFor="logan-room-select" className="block text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8] mb-1.5">
          Speaker Presence
        </label>
        <select
          id="logan-room-select"
          value={filters.room}
          onChange={e => setFilters(p => ({ ...p, room: e.target.value as any }))}
          className="w-full rounded-md bg-[#0F0F23] border border-slate-700/80 px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-400"
        >
          <option value="all">All Spaces</option>
          <option value="absent_named_roster">Not in Speaker List</option>
          <option value="unidentified_roster">Unlabeled Room</option>
          <option value="logan_present">In Speaker List</option>
        </select>
      </section>

      {/* Investigative Category */}
      <section aria-label="Investigation category filter">
        <label htmlFor="logan-cat-select" className="block text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8] mb-1.5">
          Topic / Nature
        </label>
        <select
          id="logan-cat-select"
          value={filters.category}
          onChange={e => setFilters(p => ({ ...p, category: e.target.value as any }))}
          className="w-full rounded-md bg-[#0F0F23] border border-slate-700/80 px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-400"
        >
          <option value="all">All topics</option>
          {(Object.keys(CATEGORY_LABELS) as AiCategory[]).map(cat => (
            <option key={cat} value={cat}>
              {CATEGORY_LABELS[cat]}
            </option>
          ))}
        </select>
      </section>

      {/* Reference Type */}
      <section aria-label="Reference type filter">
        <label htmlFor="logan-ref-select" className="block text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8] mb-1.5">
          Reference Type
        </label>
        <select
          id="logan-ref-select"
          value={filters.refType}
          onChange={e => setFilters(p => ({ ...p, refType: e.target.value as any }))}
          className="w-full rounded-md bg-[#0F0F23] border border-slate-700/80 px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-400"
        >
          <option value="all">All references</option>
          {(Object.keys(REF_TYPE_LABELS) as AiRefType[]).map(rt => (
            <option key={rt} value={rt}>
              {REF_TYPE_LABELS[rt]}
            </option>
          ))}
        </select>
      </section>

      {/* Speaker Filter */}
      <section aria-label="Speaker filter">
        <label htmlFor="logan-speaker-select" className="block text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8] mb-1.5">
          Speaker
        </label>
        <select
          id="logan-speaker-select"
          value={filters.speaker}
          onChange={e => setFilters(p => ({ ...p, speaker: e.target.value }))}
          className="w-full rounded-md bg-[#0F0F23] border border-slate-700/80 px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-400"
        >
          <option value="ALL">All speakers</option>
          {(manifest?.speakers || []).slice(0, 120).map(sp => (
            <option key={sp.name} value={sp.name}>
              {sp.name} ({sp.threads.toLocaleString()})
            </option>
          ))}
        </select>
      </section>

      {/* Date Range */}
      <section aria-label="Date range filter">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8] mb-1.5">
          Date Range
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <input
            type="date"
            aria-label="Start date"
            value={filters.dateFrom}
            onChange={e => setFilters(p => ({ ...p, dateFrom: e.target.value }))}
            className="w-full rounded-md bg-[#0F0F23] border border-slate-700/80 px-2 py-1.5 text-[11px] text-slate-200 focus:outline-none focus:ring-2 focus:ring-orange-400"
          />
          <input
            type="date"
            aria-label="End date"
            value={filters.dateTo}
            onChange={e => setFilters(p => ({ ...p, dateTo: e.target.value }))}
            className="w-full rounded-md bg-[#0F0F23] border border-slate-700/80 px-2 py-1.5 text-[11px] text-slate-200 focus:outline-none focus:ring-2 focus:ring-orange-400"
          />
        </div>
      </section>

      {/* Clean boolean toggles */}
      <section aria-label="Visibility toggles" className="space-y-2 pt-1 border-t border-slate-800/80">
        <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={filters.hideSelf}
            onChange={e => setFilters(p => ({ ...p, hideSelf: e.target.checked }))}
            className="rounded border-slate-600 bg-[#0F0F23] text-orange-500 focus:ring-orange-400"
          />
          Hide Logan self-mentions
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={filters.hideGreetings}
            onChange={e => setFilters(p => ({ ...p, hideGreetings: e.target.checked }))}
            className="rounded border-slate-600 bg-[#0F0F23] text-orange-500 focus:ring-orange-400"
          />
          Hide short greetings
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={filters.starredOnly}
            onChange={e => setFilters(p => ({ ...p, starredOnly: e.target.checked }))}
            className="rounded border-slate-600 bg-[#0F0F23] text-orange-500 focus:ring-orange-400"
          />
          Starred only ({bookmarkCount})
        </label>
      </section>

      {/* Quiet status footer */}
      <div className="pt-2 border-t border-slate-800/80 text-[11px] text-[#94A3B8] space-y-1">
        <div>
          AI tagged: <span className="font-mono text-slate-200">{Object.keys(aiTags).length.toLocaleString()}</span>
        </div>
        {aiUpdatedAt && <div>Updated {formatShortDate(aiUpdatedAt)}</div>}
      </div>
    </div>
  );

  if (loadingManifest) {
    return (
      <div className="h-full flex items-center justify-center bg-[#0F0F23] text-slate-300">
        <div className="flex items-center gap-3 text-sm">
          <Loader2 className="w-5 h-5 animate-spin text-orange-400" />
          Loading Logan Mentions index…
        </div>
      </div>
    );
  }

  if (error || !manifest) {
    return (
      <div className="h-full flex items-center justify-center bg-[#0F0F23] p-6">
        <div className="max-w-md rounded-xl border border-rose-500/35 bg-[#181834] p-5 text-slate-200 space-y-2">
          <div className="flex items-center gap-2 font-semibold text-rose-300">
            <AlertCircle className="w-5 h-5" />
            Unable to load Logan Mentions
          </div>
          <p className="text-sm text-slate-300">{error || 'Manifest is missing.'}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-[#0F0F23] text-slate-100 overflow-hidden">
      {/* Top Toolbar */}
      <header className="shrink-0 border-b border-slate-800/90 bg-[#14142B] px-3 sm:px-5 py-2.5 flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-2">
          {/* Desktop rail toggle */}
          <button
            type="button"
            onClick={() => setRailOpen(o => !o)}
            aria-label={railOpen ? 'Collapse filters' : 'Expand filters'}
            aria-expanded={railOpen}
            className="hidden lg:inline-flex items-center justify-center p-2 rounded-md text-slate-300 hover:text-white hover:bg-slate-800/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            {railOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeft className="w-4 h-4" />}
          </button>

          {/* Mobile filter drawer button */}
          <button
            type="button"
            onClick={() => setMobileFiltersOpen(true)}
            aria-label="Open filters"
            className="lg:hidden inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-[#181834] border border-slate-700 text-slate-200 hover:border-orange-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-orange-400" />
            Filters
            {activeFilterChips.length > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-orange-500/25 text-orange-200 font-mono text-[10px]">
                {activeFilterChips.length}
              </span>
            )}
          </button>

          <div className="flex items-baseline gap-2.5">
            <h1 className="text-base font-semibold tracking-tight text-slate-50">Logan Mentions</h1>
            <span className="hidden sm:inline text-xs font-mono text-[#94A3B8]">
              {totalConversations.toLocaleString()} conversations · {totalMentions.toLocaleString()} mentions
            </span>
          </div>
        </div>

        {/* Search Input + Archive Scope */}
        <div className="flex-1 min-w-[220px] max-w-xl flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              placeholder="Search quotes, context, summaries, notes…"
              aria-label="Search Logan Mentions"
              className="w-full rounded-lg bg-[#0F0F23] border border-slate-700/80 pl-9 pr-8 py-1.5 text-sm text-slate-100 placeholder:text-[#94A3B8] focus:outline-none focus:ring-2 focus:ring-orange-400 focus:border-orange-400/60"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-100 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setFilters(p => ({ ...p, searchAllArchive: !p.searchAllArchive }))}
            title={
              filters.searchAllArchive
                ? 'Searching across all months (other filters still apply)'
                : 'Searching only the active slice/month'
            }
            className={`shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
              filters.searchAllArchive
                ? 'bg-orange-500/15 text-orange-200 border-orange-400/40'
                : 'bg-[#0F0F23] text-slate-300 border-slate-700 hover:text-white'
            }`}
          >
            {filters.searchAllArchive ? 'All archive' : 'This slice'}
          </button>
        </div>

        {/* Right Controls */}
        <div className="flex items-center gap-1.5 ml-auto">
          <button
            type="button"
            onClick={() =>
              setFilters(p => ({ ...p, sortOrder: p.sortOrder === 'oldest' ? 'newest' : 'oldest' }))
            }
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-[#181834] border border-slate-700/80 text-slate-200 hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            <ArrowUpDown className="w-3.5 h-3.5 text-orange-400" />
            {filters.sortOrder === 'oldest' ? 'Oldest first' : 'Newest first'}
          </button>

          <button
            type="button"
            onClick={() =>
              setFilters(p => ({ ...p, viewMode: p.viewMode === 'threads' ? 'lines' : 'threads' }))
            }
            title="Switch between grouped conversations and individual mention lines"
            className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-[#181834] border border-slate-700/80 text-slate-200 hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            {filters.viewMode === 'threads' ? 'Conversations' : 'All lines'}
          </button>

          <button
            type="button"
            onClick={handleRefreshAiTags}
            disabled={refreshingTags}
            title="Reload latest AI tags"
            aria-label="Reload latest AI tags"
            className="p-2 rounded-md text-slate-300 hover:text-white hover:bg-slate-800/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            <RefreshCw className={`w-4 h-4 ${refreshingTags ? 'animate-spin text-orange-400' : ''}`} />
          </button>

          <button
            type="button"
            onClick={handleExportVisibleText}
            disabled={displayItems.length === 0}
            data-testid="logan-export-txt-btn"
            title={
              displayItems.length === 0
                ? 'No visible results to download'
                : `Download all ${displayItems.length.toLocaleString()} shown ${
                    filters.viewMode === 'threads' ? 'conversations' : 'mentions'
                  } as .txt`
            }
            aria-label="Download all shown Logan mentions as .txt"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-orange-500/15 border border-orange-400/40 text-orange-200 hover:bg-orange-500/25 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            {exportedTxt ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span className="hidden md:inline">{exportedTxt ? 'Saved .txt' : 'Download .txt'}</span>
          </button>

          {bookmarkCount > 0 && (
            <button
              type="button"
              onClick={handleExportBookmarks}
              title={`Export ${bookmarkCount} starred bookmark${bookmarkCount === 1 ? '' : 's'} as Markdown (.md)`}
              aria-label={`Export ${bookmarkCount} starred bookmarks as Markdown`}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-amber-500/12 border border-amber-400/35 text-amber-200 hover:bg-amber-500/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
              <span className="hidden md:inline">Starred ({bookmarkCount})</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Desktop Collapsible Filter Rail */}
        {railOpen && (
          <aside
            aria-label="Logan Mentions filters"
            className="hidden lg:block w-64 shrink-0 border-r border-slate-800/90 bg-[#14142B] overflow-y-auto"
          >
            {renderFilterRailContent()}
          </aside>
        )}

        {/* Mobile Slide-Over Filter Drawer */}
        {mobileFiltersOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div
              className="fixed inset-0 bg-black/70"
              onClick={() => setMobileFiltersOpen(false)}
              aria-hidden="true"
            />
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="Filters"
              className="relative z-10 w-72 max-w-[85vw] h-full bg-[#14142B] border-r border-slate-700 overflow-y-auto shadow-2xl"
            >
              <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
                <span className="font-semibold text-sm text-slate-100">Filters</span>
                <button
                  type="button"
                  onClick={() => setMobileFiltersOpen(false)}
                  aria-label="Close filters"
                  className="p-1.5 rounded text-slate-300 hover:text-white hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {renderFilterRailContent()}
            </aside>
          </div>
        )}

        {/* Spacious Reading Pane */}
        <section aria-label="Logan Mentions feed" className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {/* Sub-bar: Background shard progress + Active filter chips (only renders when needed) */}
          {(loadingShardsProgress || activeFilterChips.length > 0) && (
            <div className="shrink-0 px-4 sm:px-6 py-2 border-b border-slate-800/70 bg-[#111126] flex flex-wrap items-center gap-2 text-xs">
              {loadingShardsProgress && (
                <span className="inline-flex items-center gap-1.5 text-orange-300 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {isGlobalSearchActive
                    ? `Searching full archive (${loadingShardsProgress.loaded}/${loadingShardsProgress.total} slices)…`
                    : `Loading slice (${loadingShardsProgress.loaded}/${loadingShardsProgress.total})…`}
                </span>
              )}

              {activeFilterChips.map(chip => (
                <span
                  key={chip.id}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#181834] border border-slate-700 text-slate-200"
                >
                  {chip.label}
                  <button
                    type="button"
                    onClick={chip.onClear}
                    aria-label={`Remove ${chip.label} filter`}
                    className="text-slate-400 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-orange-400 rounded"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}

              {activeFilterChips.length > 0 && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="text-orange-300 hover:text-orange-200 font-medium underline underline-offset-2 ml-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded"
                >
                  Reset
                </button>
              )}
            </div>
          )}

          {/* Mobile compact counts strip */}
          <div className="sm:hidden shrink-0 px-4 py-1.5 border-b border-slate-800/60 bg-[#111126] text-[11px] font-mono text-[#94A3B8]">
            {totalConversations.toLocaleString()} conversations · {totalMentions.toLocaleString()} mentions
          </div>

          {/* Virtualized Feed */}
          <div
            ref={listParentRef}
            onScroll={handleListScroll}
            className="flex-1 overflow-y-auto px-3 sm:px-6 pt-4 pb-20"
          >
            {displayItems.length === 0 ? (
              <div className="max-w-lg mx-auto mt-16 rounded-xl border border-slate-800 bg-[#181834] p-6 text-center space-y-3">
                <p className="text-sm text-slate-200">
                  {loadingShardsProgress
                    ? 'Loading conversations…'
                    : filterConflictMsg || 'No mentions match your current filters.'}
                </p>
                {!loadingShardsProgress && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="px-3.5 py-1.5 rounded-md text-xs font-medium bg-orange-500 text-slate-950 hover:bg-orange-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300"
                  >
                    Reset filters
                  </button>
                )}
              </div>
            ) : (
              <div
                className="max-w-4xl mx-auto relative"
                style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
              >
                {virtualItems.map(vRow => {
                  const item = displayItems[vRow.index];
                  if (!item) return null;
                  const thread = item.thread;
                  const epMeta = manifest.episodes?.[thread.ep];
                  const epTitle = epMeta?.t || thread.ep;
                  const aiTag = resolveThreadAiTag(thread, aiTags, aiHitLookup, idAliases);
                  const cleanSummary = getDisplayAiSummary(aiTag);
                  const aiCategories = aiTag ? getThreadCategories(aiTag) : [];
                  const primaryHit = item.kind === 'line' ? item.hit : thread.h[0];
                  const rawPrimarySpeaker = primaryHit?.sp || thread.sp[0] || 'Unknown';
                  const primarySpeaker = resolveLiveSpeaker(thread.ep, rawPrimarySpeaker, primaryHit?.i);
                  const isGenericPrimary = /^(?:speaker|caller|guest|unknown|unidentified)\b/i.test(primarySpeaker);
                  const speakerTheme = getSpeakerTheme(primarySpeaker);
                  const starred = isThreadStarred(thread, bookmarks, idAliases);
                  const savedNote = getThreadBookmarkNote(thread, bookmarks, idAliases);
                  const isContextOpen = Boolean(expandedContextKeys[item.key]);
                  const isContextLoading = Boolean(contextLoadingKeys[item.key]);
                  const epSegments = episodeSegCacheRef.current.get(thread.ep);
                  const isMentionsExpanded = Boolean(expandedMentionsKeys[item.key]);
                  const hasMultipleMentions = item.kind === 'thread' && thread.h.length > 1;
                  const isApprox = Boolean(item.kind === 'line' ? item.hit.apx : thread.apx);

                  const isCardActiveClip = clipSnap.activeClipKey === item.key;
                  const isCardPlaying = isCardActiveClip && clipSnap.status === 'playing';
                  const isCardLoading = isCardActiveClip && clipSnap.status === 'loading';
                  const isAnyLineInCardPlaying =
                    clipSnap.activeClipKey !== null &&
                    clipSnap.activeClipKey.startsWith(`line:${thread.ep}:`);

                  const focusStartIdx =
                    item.kind === 'line' ? item.hit.i : Math.min(...thread.h.map(h => h.i));
                  const focusEndIdx =
                    item.kind === 'line' ? item.hit.i : Math.max(...thread.h.map(h => h.i));

                  return (
                    <div
                      key={vRow.key}
                      data-index={vRow.index}
                      ref={rowVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className="pb-3.5"
                    >
                      <article
                        onMouseEnter={() => {
                          const req = buildThreadClipReq(item);
                          if (req) loganAudioManager.prewarm(req, true);
                        }}
                        className="rounded-xl border border-slate-700/60 bg-[#181834] hover:border-slate-600/80 transition-colors p-4 sm:p-5 shadow-sm"
                      >
                        {/* 1. Compact Header Row */}
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 mb-3">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${speakerTheme.dot || 'bg-orange-400'}`}
                              aria-hidden="true"
                            />
                            <button
                              type="button"
                              onClick={() => openIdentifyPopover(item.key, rawPrimarySpeaker)}
                              title="Click to identify or rename this speaker"
                              className={`inline-flex items-center gap-1.5 font-semibold text-sm truncate max-w-[220px] rounded px-1 -mx-1 py-0.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
                                isGenericPrimary
                                  ? 'text-slate-100 hover:text-orange-300 hover:bg-orange-500/10 decoration-dotted underline underline-offset-4 decoration-slate-500'
                                  : 'text-slate-50 hover:text-orange-300 hover:bg-slate-800/70'
                              }`}
                            >
                              <span className="truncate">{primarySpeaker}</span>
                              <UserCheck className="w-3 h-3 text-orange-400/80 shrink-0 opacity-75" />
                            </button>
                            {item.kind === 'thread' && thread.sp.length > 1 && (
                              <span className="text-xs text-[#94A3B8]">
                                +{thread.sp.length - 1} other{thread.sp.length > 2 ? 's' : ''}
                              </span>
                            )}
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <span className="font-mono text-xs text-slate-300">
                              {formatSecClock(primaryHit?.s ?? thread.s)}
                            </span>
                            {isApprox && (
                              <span
                                title="This older transcript block has only one start/end timestamp for a long passage."
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] bg-amber-500/15 text-amber-200 border border-amber-400/35"
                              >
                                <Clock className="w-3 h-3" />
                                Approximate timing
                              </span>
                            )}
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <time className="text-xs text-[#94A3B8]">{formatShortDate(thread.p)}</time>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              title={ROOM_LABELS[thread.r].tip}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium border ${ROOM_STYLE[thread.r]}`}
                            >
                              {ROOM_LABELS[thread.r].label}
                              <Info className="w-3 h-3 opacity-75" />
                            </span>
                          </div>
                        </div>

                        {/* Episode Title Line */}
                        <div className="text-xs text-[#94A3B8] mb-3 truncate" title={epTitle}>
                          {epTitle}
                        </div>

                        {/* Inline One-Click Speaker Identifier */}
                        {identifyingKey === item.key && (
                          <div className="mb-3 rounded-lg bg-[#0F0F23] border border-orange-400/45 p-3 space-y-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="text"
                                value={identifyNameDraft}
                                onChange={e => setIdentifyNameDraft(e.target.value)}
                                onKeyDown={e => {
                                  if (e.key === 'Enter' && identifyNameDraft.trim()) {
                                    void handleSaveSpeakerIdentity(
                                      item.key,
                                      thread,
                                      item.kind === 'line' ? item.hit : primaryHit,
                                      epMeta?.a
                                    );
                                  } else if (e.key === 'Escape') {
                                    setIdentifyingKey(null);
                                  }
                                }}
                                placeholder={`Who is ${identifyRawSpeaker}?`}
                                autoFocus
                                className="flex-1 min-w-[140px] rounded-md bg-[#14142B] border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-400"
                              />
                              <div className="inline-flex rounded-md border border-slate-700 bg-[#14142B] p-0.5 text-[11px]">
                                <button
                                  type="button"
                                  onClick={() => setIdentifyScope('cluster')}
                                  className={`px-2 py-1 rounded cursor-pointer transition-colors ${
                                    identifyScope === 'cluster'
                                      ? 'bg-orange-500 text-slate-950 font-semibold'
                                      : 'text-slate-300 hover:text-white'
                                  }`}
                                >
                                  Whole Space
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setIdentifyScope('segment')}
                                  className={`px-2 py-1 rounded cursor-pointer transition-colors ${
                                    identifyScope === 'segment'
                                      ? 'bg-orange-500 text-slate-950 font-semibold'
                                      : 'text-slate-300 hover:text-white'
                                  }`}
                                >
                                  This line
                                </button>
                              </div>
                              <button
                                type="button"
                                disabled={identifySaving || !identifyNameDraft.trim()}
                                onClick={() =>
                                  void handleSaveSpeakerIdentity(
                                    item.key,
                                    thread,
                                    item.kind === 'line' ? item.hit : primaryHit,
                                    epMeta?.a
                                  )
                                }
                                className="px-3 py-1.5 rounded-md text-xs font-semibold bg-orange-500 text-slate-950 hover:bg-orange-400 disabled:opacity-40 cursor-pointer transition-colors"
                              >
                                {identifySaving ? 'Saving…' : 'Save'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setIdentifyingKey(null)}
                                aria-label="Close speaker identifier"
                                className="p-1.5 rounded-md text-slate-400 hover:text-white cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>

                            <div className="flex flex-wrap gap-1.5">
                              {knownSpeakerSuggestions
                                .filter(name =>
                                  !identifyNameDraft.trim() ||
                                  name.toLowerCase().includes(identifyNameDraft.trim().toLowerCase())
                                )
                                .slice(0, 18)
                                .map(name => (
                                  <button
                                    key={name}
                                    type="button"
                                    disabled={identifySaving}
                                    onClick={() => {
                                      setIdentifyNameDraft(name);
                                      if (!identifyEnrollVoice) {
                                        void handleSaveSpeakerIdentity(
                                          item.key,
                                          thread,
                                          item.kind === 'line' ? item.hit : primaryHit,
                                          epMeta?.a,
                                          name
                                        );
                                      }
                                    }}
                                    className={`px-2 py-0.5 rounded text-[11px] font-medium border cursor-pointer transition-colors ${
                                      identifyNameDraft.trim().toLowerCase() === name.toLowerCase()
                                        ? 'bg-orange-500/20 text-orange-200 border-orange-400/60'
                                        : 'bg-[#14142B] text-slate-300 border-slate-700 hover:border-orange-400/50 hover:text-orange-200'
                                    }`}
                                  >
                                    {name}
                                  </button>
                                ))}
                            </div>

                            {epMeta?.a && (
                              <label className="inline-flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={identifyEnrollVoice}
                                  onChange={e => setIdentifyEnrollVoice(e.target.checked)}
                                  className="accent-orange-500 rounded cursor-pointer"
                                />
                                Save this clip as {identifyNameDraft.trim() || 'their'} voiceprint sample
                              </label>
                            )}
                          </div>
                        )}

                        {identifyFeedback?.cardKey === item.key && (
                          <div
                            role="status"
                            className={`mb-3 rounded-md px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2 border ${
                              identifyFeedback.isError
                                ? 'bg-rose-500/10 border-rose-400/35 text-rose-200'
                                : 'bg-emerald-500/10 border-emerald-400/30 text-emerald-200'
                            }`}
                          >
                            <span>{identifyFeedback.message}</span>
                            <div className="flex items-center gap-2">
                              {identifyFeedback.enrolled && (
                                <button
                                  type="button"
                                  disabled={identifyFeedback.scanning}
                                  onClick={() => void handleTriggerFastCloudScan(item.key, identifyFeedback.speaker)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-orange-500 text-slate-950 font-semibold hover:bg-orange-400 disabled:opacity-50 cursor-pointer transition-colors"
                                >
                                  <Radio className="w-3 h-3" />
                                  {identifyFeedback.scanning ? 'Starting…' : 'Scan all 940 Spaces'}
                                </button>
                              )}
                              {identifyFeedback.scanUrl && (
                                <a
                                  href={identifyFeedback.scanUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 underline text-orange-200 hover:text-white"
                                >
                                  View live scan
                                  <ExternalLink className="w-3 h-3" />
                                </a>
                              )}
                              <button
                                type="button"
                                onClick={() => setIdentifyFeedback(null)}
                                aria-label="Dismiss notice"
                                className="text-slate-400 hover:text-white cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        )}

                        {/* 2. VERBATIM TRANSCRIPT FIRST (Primary visual hierarchy) */}
                        <div className="space-y-2">
                          {/* Immediate preceding line(s) for effortless comprehension */}
                          {thread.px && thread.px.length > 0 && !isContextOpen && (
                            <div className="pl-3 border-l border-slate-700/80 space-y-1 text-[13px] leading-relaxed text-[#94A3B8]">
                              {thread.px.slice(-1).map(ln => (
                                <p key={`px-${ln.i}`} className="break-words">
                                  <span className="font-medium text-slate-300 mr-1.5">{resolveLiveSpeaker(thread.ep, ln.sp, ln.i)}:</span>
                                  {ln.tx}
                                </p>
                              ))}
                            </div>
                          )}

                          {/* Primary Verbatim Quote */}
                          {primaryHit && (
                            <blockquote className="pl-3.5 border-l-2 border-orange-400/80 text-[15px] leading-[1.65] text-slate-50 whitespace-pre-wrap break-words">
                              {highlightLogan(primaryHit.tx)}
                            </blockquote>
                          )}

                          {/* Immediate follow-up line */}
                          {thread.nx && thread.nx.length > 0 && !isContextOpen && (
                            <div className="pl-3 border-l border-slate-700/80 space-y-1 text-[13px] leading-relaxed text-[#94A3B8]">
                              {thread.nx.slice(0, 1).map(ln => (
                                <p key={`nx-${ln.i}`} className="break-words">
                                  <span className="font-medium text-slate-300 mr-1.5">{resolveLiveSpeaker(thread.ep, ln.sp, ln.i)}:</span>
                                  {ln.tx}
                                </p>
                              ))}
                            </div>
                          )}

                          {/* Conversation-level expandable sub-mentions drawer */}
                          {hasMultipleMentions && (
                            <div className="pt-1">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedMentionsKeys(prev => ({ ...prev, [item.key]: !prev[item.key] }))
                                }
                                aria-expanded={isMentionsExpanded}
                                className="inline-flex items-center gap-1.5 text-xs font-medium text-orange-300 hover:text-orange-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded"
                              >
                                {isMentionsExpanded ? (
                                  <ChevronUp className="w-3.5 h-3.5" />
                                ) : (
                                  <ChevronDown className="w-3.5 h-3.5" />
                                )}
                                {isMentionsExpanded
                                  ? `Hide ${thread.h.length - 1} more mention${thread.h.length - 1 > 1 ? 's' : ''} in this conversation`
                                  : `Show all ${thread.h.length} mentions in this conversation`}
                              </button>

                              {isMentionsExpanded && (
                                <div className="mt-2 space-y-2 pl-3 border-l border-slate-700/70">
                                  {thread.h.slice(1).map(subHit => (
                                    <div key={subHit.k} className="text-sm leading-relaxed text-slate-200">
                                      <span className="font-mono text-[11px] text-[#94A3B8] mr-2">
                                        {formatSecClock(subHit.s)}
                                      </span>
                                      <span className="font-semibold text-slate-100 mr-1.5">{subHit.sp}:</span>
                                      <span>{highlightLogan(subHit.tx)}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        {/* 3. Quiet AI Helper Row (Subordinate to actual words) */}
                        {(cleanSummary || aiCategories.length > 0 || (aiTag?.ref && aiTag.ref !== 'direct_logan')) && (
                          <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex flex-col gap-1.5">
                            {cleanSummary && (
                              <p className="text-[13px] leading-snug text-slate-300">
                                <span className="text-[#94A3B8] font-medium mr-1.5">Summary:</span>
                                {cleanSummary}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-1.5">
                              {aiCategories.map(cat => (
                                <span
                                  key={cat}
                                  className={`px-2 py-0.5 rounded text-[11px] font-medium border ${CATEGORY_STYLE[cat]}`}
                                >
                                  {CATEGORY_LABELS[cat]}
                                </span>
                              ))}
                              {aiTag?.ref && aiTag.ref !== 'direct_logan' && (
                                <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-slate-800 text-slate-300 border border-slate-600/70">
                                  {REF_TYPE_LABELS[aiTag.ref]}
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Saved Note Display / Editor */}
                        {savedNote && editingNoteKey !== item.key && (
                          <div className="mt-2.5 rounded-md bg-amber-500/10 border border-amber-400/25 px-3 py-1.5 text-xs text-amber-100 flex items-start gap-2">
                            <StickyNote className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                            <span className="break-words">{savedNote}</span>
                          </div>
                        )}

                        {editingNoteKey === item.key && (
                          <div className="mt-3 flex items-center gap-2">
                            <input
                              type="text"
                              value={noteDraft}
                              onChange={e => setNoteDraft(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === 'Enter') handleSaveNote(thread, item.kind === 'line' ? item.hit : undefined);
                              }}
                              placeholder="Add your investigative note…"
                              autoFocus
                              className="flex-1 rounded-md bg-[#0F0F23] border border-orange-400/60 px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-400"
                            />
                            <button
                              type="button"
                              onClick={() => handleSaveNote(thread, item.kind === 'line' ? item.hit : undefined)}
                              className="px-3 py-1.5 rounded-md text-xs font-medium bg-orange-500 text-slate-950 hover:bg-orange-400"
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingNoteKey(null)}
                              className="px-2.5 py-1.5 rounded-md text-xs text-slate-300 hover:text-white"
                            >
                              Cancel
                            </button>
                          </div>
                        )}

                        {/* 4. Active Inline Audio Bar + Seamless Full-Space Handoff */}
                        {(isCardActiveClip || isAnyLineInCardPlaying) && (
                          <div className="mt-3 rounded-lg bg-[#121226] border border-orange-400/35 px-3 py-2 flex flex-wrap items-center gap-3 text-xs">
                            <span className="font-mono text-orange-200 shrink-0">
                              {formatSecClock(clipSnap.clipStartSec + clipSnap.currentOffsetSec)} /{' '}
                              {formatSecClock(clipSnap.clipStartSec + clipSnap.durationSec)}
                            </span>

                            <input
                              type="range"
                              min={0}
                              max={Math.max(1, clipSnap.durationSec)}
                              step={0.25}
                              value={Math.min(clipSnap.durationSec || 1, clipSnap.currentOffsetSec)}
                              onChange={e => loganAudioManager.seekRelative(Number(e.target.value))}
                              aria-label="Seek within clip"
                              className="flex-1 min-w-[100px] accent-orange-500 cursor-pointer"
                            />

                            {clipSnap.error && (
                              <span className="text-rose-300">{clipSnap.error}</span>
                            )}

                            <button
                              type="button"
                              onClick={() => handleContinueInFullSpace(thread.ep, primaryHit?.s ?? thread.s)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-orange-500/20 hover:bg-orange-500/30 text-orange-200 border border-orange-400/40 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
                            >
                              <FastForward className="w-3.5 h-3.5" />
                              Continue in Full Space
                            </button>
                          </div>
                        )}

                        {/* 5. Minimal Primary Action Row + Overflow Menu */}
                        <div className="mt-3.5 pt-2.5 border-t border-slate-800/70 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handlePlayItem(item)}
                              disabled={!epMeta?.a}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 disabled:opacity-40 ${
                                isCardPlaying || isCardLoading
                                  ? 'bg-orange-500 text-slate-950 font-semibold'
                                  : 'bg-[#0F0F23] text-slate-100 border border-slate-700 hover:border-orange-400/60 hover:text-orange-200'
                              }`}
                            >
                              {isCardLoading ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : isCardPlaying ? (
                                <Pause className="w-3.5 h-3.5" />
                              ) : (
                                <Play className="w-3.5 h-3.5 text-orange-400" />
                              )}
                              {isCardLoading ? 'Loading…' : isCardPlaying ? 'Pause' : 'Play'}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleToggleContext(item.key, thread.ep)}
                              aria-expanded={isContextOpen}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
                                isContextOpen
                                  ? 'bg-orange-500/15 text-orange-200 border-orange-400/40'
                                  : 'bg-[#0F0F23] text-slate-200 border-slate-700 hover:border-slate-500'
                              }`}
                            >
                              <BookOpen className="w-3.5 h-3.5" />
                              {isContextOpen ? 'Hide context' : 'More context'}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleToggleStar(thread, item.kind === 'line' ? item.hit : undefined)}
                              aria-pressed={starred}
                              aria-label={starred ? 'Remove star' : 'Star this conversation'}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
                                starred
                                  ? 'bg-amber-500/20 text-amber-200 border-amber-400/45'
                                  : 'bg-[#0F0F23] text-slate-300 border-slate-700 hover:text-amber-200 hover:border-amber-400/40'
                              }`}
                            >
                              <Star className={`w-3.5 h-3.5 ${starred ? 'fill-amber-400 text-amber-400' : ''}`} />
                              <span className="hidden sm:inline">{starred ? 'Starred' : 'Star'}</span>
                            </button>
                          </div>

                          {/* Secondary Actions Overflow Menu */}
                          <div className="relative" onClick={e => e.stopPropagation()}>
                            <button
                              type="button"
                              onClick={() => setOpenMenuKey(cur => (cur === item.key ? null : item.key))}
                              aria-haspopup="menu"
                              aria-expanded={openMenuKey === item.key}
                              aria-label="More actions"
                              className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-slate-800/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
                            >
                              <MoreHorizontal className="w-4 h-4" />
                            </button>

                            {openMenuKey === item.key && (
                              <div
                                role="menu"
                                className="absolute right-0 bottom-full mb-1.5 z-30 w-48 rounded-lg border border-slate-700 bg-[#14142B] py-1 shadow-xl text-xs"
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => openIdentifyPopover(item.key, rawPrimarySpeaker)}
                                  className="w-full px-3 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2 cursor-pointer"
                                >
                                  <UserCheck className="w-3.5 h-3.5 text-orange-400" />
                                  Identify speaker
                                </button>
                                {onOpenTranscript && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenMenuKey(null);
                                      onOpenTranscript(thread.ep, primaryHit?.s ?? thread.s);
                                    }}
                                    className="w-full px-3 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2"
                                  >
                                    <ExternalLink className="w-3.5 h-3.5 text-orange-400" />
                                    Open in Transcripts
                                  </button>
                                )}

                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuKey(null);
                                    handleCopyCitation(item.key, thread, item.kind === 'line' ? item.hit : undefined);
                                  }}
                                  className="w-full px-3 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2"
                                >
                                  {copiedKey === item.key ? (
                                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5 text-slate-400" />
                                  )}
                                  {copiedKey === item.key ? 'Copied citation' : 'Copy citation'}
                                </button>

                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuKey(null);
                                    setNoteDraft(savedNote);
                                    setEditingNoteKey(item.key);
                                  }}
                                  className="w-full px-3 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2"
                                >
                                  <StickyNote className="w-3.5 h-3.5 text-amber-400" />
                                  {savedNote ? 'Edit note' : 'Add note'}
                                </button>

                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuKey(null);
                                    handleContinueInFullSpace(thread.ep, primaryHit?.s ?? thread.s);
                                  }}
                                  className="w-full px-3 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2"
                                >
                                  <FastForward className="w-3.5 h-3.5 text-sky-400" />
                                  Play full Space from here
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        {/* 6. Continuous Scrollable In-Card Context Reader */}
                        {isContextOpen && (
                          isContextLoading ? (
                            <div className="mt-3 py-5 text-center text-xs text-[#94A3B8] flex items-center justify-center gap-2">
                              <Loader2 className="w-4 h-4 animate-spin text-orange-400" />
                              Loading full surrounding transcript…
                            </div>
                          ) : epSegments && epSegments.length > 0 ? (
                            <ScrollableContextBox
                              cardKey={item.key}
                              segments={epSegments}
                              focusStartIdx={focusStartIdx}
                              focusEndIdx={focusEndIdx}
                              radius={contextWindowRadius[item.key] || 40}
                              approxTiming={isApprox}
                              onExpandRadius={nextR =>
                                setContextWindowRadius(prev => ({ ...prev, [item.key]: nextR }))
                              }
                              onPlayLine={seg => handlePlayFromContextLine(thread.ep, seg)}
                              activeClipKey={clipSnap.activeClipKey}
                              clipStatus={clipSnap.status}
                              epTag={thread.ep}
                            />
                          ) : (
                            <div className="mt-3 rounded-md bg-[#121226] border border-slate-800 px-3 py-3 text-xs text-[#94A3B8]">
                              Full episode transcript could not be loaded for this Space.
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
        </section>
      </div>
    </div>
  );
};
