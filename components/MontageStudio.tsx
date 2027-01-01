import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Film,
  Trash2,
  Sparkles,
  Clock,
  Search,
  X,
  Loader2,
  ShieldAlert,
  Layers,
  Radio,
  Wand2,
  Undo2,
  Redo2,
  Bot,
} from 'lucide-react';
import { useMontage, MontageClipItem, HARD_EXCLUDE_PHRASE, DIRECTOR_LAST_PROMPT_KEY } from '../contexts/MontageContext';
import { useCopilot } from '../contexts/CopilotContext';
import { useOptionalCloudAuth } from '../contexts/AuthContext';
import { EnhancedConfig } from '../types';
import { PromptDirector } from './PromptDirector';
import { TensionArc } from './TensionArc';
import { Splitter } from './Splitter';
import { TargetWindowGauge } from './TargetWindowGauge';
import { SilenceGapBlock } from './SilenceGapBlock';
import { FloatingTransportBar } from './FloatingTransportBar';
import { buildSequencePlan } from '../utils/sequencePlan';
import { TimelineClipCard } from './montage/TimelineClipCard';
import { CandidateClipCard } from './montage/CandidateClipCard';
import { StudioExportBar } from './montage/StudioExportBar';
import { probeFileDuration, reconcileWindow } from '../utils/clipProbe';
import { toSliceableUrl } from '../utils/audioUrl';
import { isStandaloneClipUrl } from './clips/clipUtils';
import { SORT_MAX_CLIPS, SORT_MIN_CLIPS, applySortOrder, buildSortItems, orderChangesTimeline } from '../utils/aiSort';
import { callSortClips } from '../utils/directorClient';
import {
  loadMontageAvailableClips,
  MONTAGE_CATEGORY_PRESETS,
  MONTAGE_ESCALATION_TOOLTIP,
  MONTAGE_IS_PUBLIC_EDITION,
  MONTAGE_SEARCH_PLACEHOLDER,
} from '../utils/montageClipSources';
import { appDialog } from '../contexts/DialogContext';

const STUDIO_LAYOUT_KEY = 'spacepipe_studio_layout_v1';
const DIRECTOR_MIN_PX = 44;
interface StudioLayout {
  leftPct: number;
  directorPx: number;
}
const DEFAULT_LAYOUT: StudioLayout = { leftPct: 48, directorPx: 200 };
function loadStudioLayout(): StudioLayout {
  try {
    const p = JSON.parse(localStorage.getItem(STUDIO_LAYOUT_KEY) || 'null');
    const left = Number(p?.leftPct);
    const dir = Number(p?.directorPx);
    return {
      leftPct: Number.isFinite(left) ? Math.min(75, Math.max(25, left)) : DEFAULT_LAYOUT.leftPct,
      directorPx: Number.isFinite(dir) ? Math.max(DIRECTOR_MIN_PX, dir) : DEFAULT_LAYOUT.directorPx,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export const MontageStudio: React.FC<{ config?: EnhancedConfig }> = ({ config }) => {
  const {
    clips: timelineClips,
    addClip,
    removeClip,
    moveClip,
    reorderClips,
    clearClips,
    setClipGap,
    toggleClipLock,
    resetClipTrim,
    updateClip,
    undo,
    redo,
    canUndo,
    canRedo,
    insertClipAt,
    unverifiableClipIds,
    auditionStatus,
    gapSeconds,
    setGapSeconds,
    targetDurationSec,
    setTargetDurationSec,
    normalizeAudio,
    setNormalizeAudio,
    antiClickFades,
    setAntiClickFades,
    blacklistedQuoteIds,
    toggleBlacklist,
    isBlacklisted,
    autoCurate,
    auditionState,
    exportState,
    isAuditioning,
    currentAuditionIndex,
    auditionProgress,
    startAudition,
    stopAudition,
    skipAudition,
    replaceClips,
    exportStitchedWav,
    exportManifestJson,
    exportAudacityLabels,
    isExporting,
    exportProgress,
    exportNotice,
    clearExportNotice,
  } = useMontage();

  const copilot = useCopilot();
  const auth = useOptionalCloudAuth();
  const cloudUser = auth?.cloudUser ?? null;
  const [useDemoClipsWhileSignedIn, setUseDemoClipsWhileSignedIn] = useState(false);
  const [clipSourceKind, setClipSourceKind] = useState<'local' | 'cloud' | 'demo'>('local');

  // Resizable layout (persisted): left/right pane split and the Director panel height
  const [layout, setLayout] = useState<StudioLayout>(loadStudioLayout);
  const [isDesktop, setIsDesktop] = useState(() => (typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true));
  const splitRowRef = useRef<HTMLDivElement | null>(null);
  const leftPaneRef = useRef<HTMLElement | null>(null);
  const directorRegionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const on = () => setIsDesktop(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STUDIO_LAYOUT_KEY, JSON.stringify(layout));
    } catch {
      /* storage unavailable or full: layout simply is not remembered */
    }
  }, [layout]);

  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
  /** Largest Director height that still leaves room for the arc, at least one card and the action bar. */
  const maxDirectorPx = () => {
    const left = leftPaneRef.current?.getBoundingClientRect();
    const region = directorRegionRef.current?.getBoundingClientRect();
    if (!left || !region) return 900;
    return Math.max(DIRECTOR_MIN_PX, left.bottom - region.top - 320);
  };
  const setDirectorPx = (px: number) => setLayout(l => ({ ...l, directorPx: Math.round(clamp(px, DIRECTOR_MIN_PX, maxDirectorPx())) }));
  const setLeftPct = (pct: number) => setLayout(l => ({ ...l, leftPct: Math.round(clamp(pct, 25, 75) * 10) / 10 }));

  // Keep the Director height valid when the window shrinks.
  useEffect(() => {
    const on = () => setLayout(l => (l.directorPx > maxDirectorPx() ? { ...l, directorPx: Math.round(maxDirectorPx()) } : l));
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);

  // All available clips from cloud catalog and local manifests
  const [availableClips, setAvailableClips] = useState<MontageClipItem[]>([]);
  const [loadingClips, setLoadingClips] = useState(true);

  // Search & Filtering
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedStatusFilter, setSelectedStatusFilter] = useState<string>('ALL');
  const [hideBlacklisted, setHideBlacklisted] = useState(false);
  // DOM memory safeguard (ARCHITECTURE.md §4): render clip cards in chunks, never all hundreds at once.
  const CLIP_PAGE_SIZE = 60;
  const [visibleClipCount, setVisibleClipCount] = useState(CLIP_PAGE_SIZE);
  useEffect(() => {
    setVisibleClipCount(CLIP_PAGE_SIZE);
  }, [searchQuery, selectedCategory, selectedStatusFilter, hideBlacklisted]);

  // Solo clip preview player state
  const [previewClipId, setPreviewClipId] = useState<string | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [failedAudioUrls, setFailedAudioUrls] = useState<Record<string, boolean>>({});
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const soloTimeUpdateRef = useRef<(() => void) | null>(null);
  const soloPlaySeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      soloPlaySeqRef.current += 1;
      sortAbortRef.current?.abort();
      const audio = previewAudioRef.current;
      if (audio) {
        if (soloTimeUpdateRef.current) {
          audio.removeEventListener('timeupdate', soloTimeUpdateRef.current);
          soloTimeUpdateRef.current = null;
        }
        audio.oncanplay = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    };
  }, []);

  // Drag and drop state for timeline reordering
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // Reset solo playback and demo toggle when the active cloud account changes
  useEffect(() => {
    soloPlaySeqRef.current += 1;
    setUseDemoClipsWhileSignedIn(false);
    setFailedAudioUrls({});
    setPreviewClipId(null);
    setIsPreviewPlaying(false);
    const audio = previewAudioRef.current;
    if (audio) {
      if (soloTimeUpdateRef.current) {
        audio.removeEventListener('timeupdate', soloTimeUpdateRef.current);
        soloTimeUpdateRef.current = null;
      }
      audio.oncanplay = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
  }, [cloudUser?.id]);

  // Load clips dynamically from the environment-appropriate clip source module
  useEffect(() => {
    let isMounted = true;
    const controller = new AbortController();
    const owner = (config?.ownerName || '').trim();
    const repo = (config?.repoName || '').trim();

    const fetchAllClips = async () => {
      setLoadingClips(true);
      try {
        const result = await loadMontageAvailableClips({
          owner,
          repo,
          signal: controller.signal,
          cloudUserId: cloudUser?.id || null,
          useDemoFallback: useDemoClipsWhileSignedIn,
        });
        if (isMounted && !controller.signal.aborted) {
          setAvailableClips(result.clips);
          setClipSourceKind(result.sourceKind);
          setLoadingClips(false);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        console.warn('Notice: Montage clip library fetch skipped:', err);
        if (isMounted && !controller.signal.aborted) {
          setAvailableClips([]);
          setLoadingClips(false);
        }
      }
    };

    void fetchAllClips();
    return () => {
      isMounted = false;
      controller.abort();
    };
  }, [config?.ownerName, config?.repoName, cloudUser?.id, useDemoClipsWhileSignedIn]);

  // Auto-reconcile timeline clips if newly extracted master audio assets became available
  useEffect(() => {
    if (availableClips.length === 0 || timelineClips.length === 0) return;
    const availMap = new Map<string, MontageClipItem>(availableClips.map(c => [c.id, c]));
    let changed = false;
    const updated = timelineClips.map(tc => {
      const avail = availMap.get(tc.id);
      if (avail && avail.audioUrl && (avail.audioUrl !== tc.audioUrl || tc.status === 'READY_FOR_EXTRACTION')) {
        changed = true;
        return {
          ...tc,
          audioUrl: avail.audioUrl,
          startSec: avail.startSec,
          endSec: avail.endSec,
          status: avail.status,
          windowPlaceholder: avail.windowPlaceholder,
        };
      }
      return tc;
    });
    if (changed) {
      replaceClips(updated);
    }
  }, [availableClips, timelineClips, replaceClips]);

  // Filter available clips
  const filteredClips = useMemo(() => {
    const activePreset = MONTAGE_CATEGORY_PRESETS.find(p => p.id === selectedCategory);
    return availableClips.filter(c => {
      // Exclude hard blacklisted quote or editor-blacklisted
      const isHard =
        Boolean(HARD_EXCLUDE_PHRASE) &&
        Boolean(c.quote) &&
        c.quote.toLowerCase().includes(HARD_EXCLUDE_PHRASE.toLowerCase());
      const isBl = isHard || isBlacklisted(c.quoteId || '') || isBlacklisted(c.id) || isBlacklisted(c.quote);
      if (hideBlacklisted && isBl) return false;

      // Category filter
      if (selectedCategory !== 'ALL' && activePreset) {
        const cat = (c.category || '').toLowerCase();
        if (!activePreset.match(cat)) return false;
      }

      // Status filter
      if (selectedStatusFilter !== 'ALL' && c.status !== selectedStatusFilter) {
        return false;
      }

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchTitle = (c.title || '').toLowerCase().includes(q);
        const matchQuote = (c.quote || '').toLowerCase().includes(q);
        const matchSpeaker = (c.speaker || '').toLowerCase().includes(q);
        const matchEp = (c.sourceTitle || '').toLowerCase().includes(q);
        const matchCat = (c.category || '').toLowerCase().includes(q);
        const matchQuoteId = (c.quoteId || '').toLowerCase().includes(q);
        if (!matchTitle && !matchQuote && !matchSpeaker && !matchEp && !matchCat && !matchQuoteId) {
          return false;
        }
      }

      return true;
    });
  }, [availableClips, searchQuery, selectedCategory, selectedStatusFilter, hideBlacklisted, isBlacklisted]);

  // Timeline runtime calculations
  const plan = useMemo(() => buildSequencePlan<MontageClipItem>(timelineClips, gapSeconds), [timelineClips, gapSeconds]);
  const cumulativeSec = Number.isFinite(plan.totalSec) ? plan.totalSec : 0;

  const { timelineIdSet, timelineQuoteSet } = useMemo(() => {
    const ids = new Set<string>();
    const quotes = new Set<string>();
    for (const c of timelineClips) {
      ids.add(c.id);
      if (c.quote) quotes.add(c.quote);
    }
    return { timelineIdSet: ids, timelineQuoteSet: quotes };
  }, [timelineClips]);

  // Playback handler for solo clip auditioning in browser
  const playSoloPreview = useCallback(async (rawClip: MontageClipItem) => {
    const reqSeq = ++soloPlaySeqRef.current;
    let clip = rawClip;
    if (clip.audioUrl && !clip.windowVerified) {
      const dur = await probeFileDuration(clip.audioUrl);
      if (!mountedRef.current || reqSeq !== soloPlaySeqRef.current) return;
      if (dur) clip = reconcileWindow(clip, dur);
    }
    if (!mountedRef.current || reqSeq !== soloPlaySeqRef.current) return;
    if (previewClipId === clip.id && isPreviewPlaying) {
      if (previewAudioRef.current) previewAudioRef.current.pause();
      setIsPreviewPlaying(false);
      return;
    }

    if (!clip.audioUrl) {
      appDialog.toast('Audio stream URL is not available for this excerpt.', 'warning');
      return;
    }

    if (!previewAudioRef.current) {
      previewAudioRef.current = new Audio();
    }

    const audio = previewAudioRef.current;
    if (soloTimeUpdateRef.current) {
      audio.removeEventListener('timeupdate', soloTimeUpdateRef.current);
      soloTimeUpdateRef.current = null;
    }
    audio.oncanplay = null;
    audio.onerror = null;

    const safeStart = Number.isFinite(clip.startSec) && clip.startSec > 0 ? clip.startSec : 0;
    const safeEnd = Number.isFinite(clip.endSec) && clip.endSec > 0 ? clip.endSec : 0;
    const skipSlicing = isStandaloneClipUrl(clip.audioUrl) && safeStart <= 0;
    const playUrl = skipSlicing
      ? clip.audioUrl
      : toSliceableUrl(clip.audioUrl, safeStart, safeEnd, clip.sourceDurationSec);
    const isSliced = playUrl !== clip.audioUrl && (playUrl.includes('/slice?') || playUrl.includes('/api/montage/audio?'));
    audio.src = playUrl;
    const desiredStart = isSliced ? 0 : safeStart;
    if (desiredStart > 0) {
      try {
        audio.currentTime = desiredStart;
      } catch {
        // Browser may require loadedmetadata before seeking; handled in oncanplay below.
      }
    }

    let didSeek = desiredStart <= 0;
    audio.oncanplay = () => {
      if (!mountedRef.current || reqSeq !== soloPlaySeqRef.current) return;
      if (!didSeek) {
        didSeek = true;
        try {
          audio.currentTime = desiredStart;
        } catch {
          /* ignore unsupported initial seek */
        }
      }
      audio.play().catch(e => {
        console.warn('Playback error:', e);
        if (!mountedRef.current || reqSeq !== soloPlaySeqRef.current) return;
        setFailedAudioUrls(prev => ({ ...prev, [clip.id]: true }));
        setIsPreviewPlaying(false);
      });
    };

    const handleTimeUpdate = () => {
      const current = isSliced ? (safeStart + audio.currentTime) : audio.currentTime;
      if (safeEnd > 0 && current >= safeEnd) {
        audio.pause();
        audio.removeEventListener('timeupdate', handleTimeUpdate);
        if (soloTimeUpdateRef.current === handleTimeUpdate) {
          soloTimeUpdateRef.current = null;
        }
        if (mountedRef.current && reqSeq === soloPlaySeqRef.current) {
          setIsPreviewPlaying(false);
        }
      }
    };
    soloTimeUpdateRef.current = handleTimeUpdate;
    audio.addEventListener('timeupdate', handleTimeUpdate);

    audio.onerror = () => {
      if (!mountedRef.current || reqSeq !== soloPlaySeqRef.current) return;
      setFailedAudioUrls(prev => ({ ...prev, [clip.id]: true }));
      setIsPreviewPlaying(false);
    };

    setPreviewClipId(clip.id);
    setIsPreviewPlaying(true);
  }, [previewClipId, isPreviewPlaying]);

  const playSoloPreviewRef = useRef(playSoloPreview);
  playSoloPreviewRef.current = playSoloPreview;

  // Drag and drop timeline handlers (both reordering and library clip insertion)
  const handleDragStart = (idx: number) => {
    setDraggedIdx(idx);
  };

  const handleTimelineDragOver = (e: React.DragEvent, idx: number) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes('application/spacepipe-clip')) {
      e.dataTransfer.dropEffect = 'copy';
    } else {
      e.dataTransfer.dropEffect = 'move';
    }
    setDragOverIdx(idx);
  };

  const handleTimelineDrop = (e: React.DragEvent, targetIdx: number) => {
    e.preventDefault();
    const clipData = e.dataTransfer.getData('application/spacepipe-clip');
    if (clipData) {
      try {
        const parsed = JSON.parse(clipData) as MontageClipItem;
        insertClipAt(parsed, targetIdx);
      } catch (err) {
        console.warn('Failed to parse dropped clip data:', err);
      }
    } else if (draggedIdx !== null && draggedIdx !== targetIdx) {
      reorderClips(draggedIdx, targetIdx);
    }
    setDraggedIdx(null);
    setDragOverIdx(null);
  };

  const handleContainerDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes('application/spacepipe-clip')) {
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleContainerDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const clipData = e.dataTransfer.getData('application/spacepipe-clip');
    if (clipData) {
      try {
        const parsed = JSON.parse(clipData) as MontageClipItem;
        addClip(parsed);
      } catch (err) {
        console.warn('Failed to parse dropped clip data:', err);
      }
    }
    setDraggedIdx(null);
    setDragOverIdx(null);
  };

  // AI Sort state and execution
  const [isSorting, setIsSorting] = useState(false);
  const [sortMsg, setSortMsg] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const sortAbortRef = useRef<AbortController | null>(null);
  const clipsRef = useRef(timelineClips);
  clipsRef.current = timelineClips;

  const runAiSort = async () => {
    const movable = timelineClips.filter(c => !c.locked);
    if (movable.length < SORT_MIN_CLIPS) {
      setSortMsg({ kind: 'info', text: `Add at least ${SORT_MIN_CLIPS} unlocked clips to let the AI arrange them.` });
      return;
    }
    if (movable.length > SORT_MAX_CLIPS) {
      setSortMsg({ kind: 'info', text: `AI Sort works on up to ${SORT_MAX_CLIPS} unlocked clips at a time.` });
      return;
    }
    let theme = '';
    try {
      theme = localStorage.getItem(DIRECTOR_LAST_PROMPT_KEY) || '';
    } catch {}
    const { items, refToId } = buildSortItems(movable);
    sortAbortRef.current?.abort();
    const ctl = new AbortController();
    sortAbortRef.current = ctl;
    setIsSorting(true);
    setSortMsg(null);
    try {
      const res = await callSortClips({ items, theme: theme || undefined }, ctl.signal);
      if (!mountedRef.current || sortAbortRef.current !== ctl) return;
      if (res.ok === false) {
        setSortMsg(res.code === 'ABORTED' ? { kind: 'info', text: 'AI Sort cancelled.' } : { kind: 'err', text: res.message });
        return;
      }
      const idOrder = res.order.map(r => refToId[r]).filter((id): id is string => !!id);
      const latest = clipsRef.current;
      if (!orderChangesTimeline(latest, idOrder)) {
        setSortMsg({ kind: 'info', text: 'The reel is already in the order the AI would pick.' });
        return;
      }
      replaceClips(applySortOrder(latest, idOrder));
      setSortMsg({ kind: 'ok', text: res.rationale || 'Timeline sequence re-ordered by AI narrative flow.' });
    } finally {
      if (sortAbortRef.current === ctl) {
        sortAbortRef.current = null;
        if (mountedRef.current) setIsSorting(false);
      }
    }
  };

  // Keyboard navigation & transport hotkeys (Space, Shift+Space, J/K/L, Arrows)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space') {
        if (
          target &&
          (target.tagName === 'BUTTON' ||
            target.tagName === 'A' ||
            target.tagName === 'SUMMARY' ||
            target.getAttribute('role') === 'button' ||
            target.getAttribute('role') === 'slider')
        ) {
          return;
        }
        e.preventDefault();
        if (e.shiftKey) {
          const targetClip = timelineClips[currentAuditionIndex >= 0 ? currentAuditionIndex : 0];
          if (targetClip) {
            void playSoloPreviewRef.current(targetClip);
          }
        } else {
          if (isAuditioning) {
            stopAudition();
          } else if (timelineClips.length > 0) {
            startAudition();
          }
        }
      } else if (e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        if (isAuditioning) {
          stopAudition();
        } else if (timelineClips.length > 0) {
          startAudition();
        }
      } else if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowLeft') {
        e.preventDefault();
        if (timelineClips.length > 0) {
          const prevIdx = Math.max(0, currentAuditionIndex - 1);
          skipAudition(prevIdx);
        }
      } else if (e.key === 'l' || e.key === 'L' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (timelineClips.length > 0) {
          const nextIdx = Math.min(timelineClips.length - 1, currentAuditionIndex + 1);
          skipAudition(nextIdx);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isAuditioning,
    currentAuditionIndex,
    timelineClips,
    startAudition,
    stopAudition,
    skipAudition,
  ]);

  return (
    <div
      data-component="montage-studio"
      data-state={isExporting ? exportState : isAuditioning ? auditionState : 'idle'}
      className="flex-1 flex flex-col h-full bg-slate-950 text-slate-200 overflow-hidden font-sans"
    >
      {/* ── STUDIO HEADER / TOP METRICS BAR ── */}
      <header className="px-4 sm:px-6 py-3 sm:py-4 bg-slate-900/80 border-b border-indigo-500/20 backdrop-blur-md flex flex-wrap items-center justify-between gap-3 sm:gap-4 flex-shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-indigo-500/15 text-indigo-400 rounded-xl border border-indigo-500/30 shadow-lg flex-shrink-0">
            <Film size={22} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg sm:text-xl font-bold text-white tracking-tight flex items-center gap-2">
                {MONTAGE_IS_PUBLIC_EDITION ? 'Montage Studio & Highlight Curator' : 'Montage Studio & Audio Documentary Curator'}
              </h1>
              <span className="px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 font-mono text-[11px] uppercase font-bold border border-indigo-500/30">
                Studio Edition
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Cloud-native clip discovery, micro-trimming, auto-curation, and lossless master WAV export.
            </p>
          </div>
        </div>

        {/* Dynamic Target Window Fill Bar & Sequence Gauge */}
        <TargetWindowGauge
          currentDurationSec={cumulativeSec}
          targetDurationSec={targetDurationSec}
          clipCount={timelineClips.length}
          onSelectTarget={setTargetDurationSec}
        />
      </header>

      {/* ── MAIN STUDIO WORKSPACE (DUAL-PANE LAYOUT) ── */}
      <div ref={splitRowRef} className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* ── LEFT PANE: INTERACTIVE TIMELINE STUDIO ── */}
        <section
          ref={leftPaneRef}
          style={isDesktop ? { width: `${layout.leftPct}%` } : undefined}
          className="w-full lg:flex-none flex flex-col bg-slate-950 min-h-0 min-w-0"
        >
          {/* Timeline Toolbar */}
          <div className="px-4 sm:px-5 py-3 border-b border-slate-800 bg-slate-900/60 flex items-center justify-between gap-2 flex-wrap text-xs">
            <div className="flex items-center gap-2">
              <Layers size={15} className="text-indigo-400" aria-hidden="true" />
              <h2 className="font-bold text-white text-sm">Sequence Timeline</h2>
              <span className="px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 font-mono text-[11px]">
                {timelineClips.length}
              </span>
            </div>

            {/* Toolbar Actions: Undo, Redo, AI Sort, Auto-Curator dropdown / triggers */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {/* Undo & Redo */}
              <div className="flex items-center gap-0.5 border-r border-slate-800 pr-1.5 mr-1">
                <button
                  type="button"
                  onClick={undo}
                  disabled={!canUndo}
                  aria-label="Undo last timeline change"
                  className="p-1.5 sm:p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white disabled:opacity-20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                  title="Undo last change"
                >
                  <Undo2 size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={redo}
                  disabled={!canRedo}
                  aria-label="Redo timeline change"
                  className="p-1.5 sm:p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white disabled:opacity-20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                  title="Redo change"
                >
                  <Redo2 size={13} aria-hidden="true" />
                </button>
              </div>

              {/* AI Narrative Sort */}
              <button
                type="button"
                onClick={runAiSort}
                disabled={isSorting || timelineClips.length < SORT_MIN_CLIPS}
                className="flex items-center gap-1.5 min-h-[34px] sm:min-h-0 px-2.5 py-1 bg-gradient-to-r from-indigo-900/60 to-purple-900/60 hover:from-indigo-800 hover:to-purple-800 text-indigo-200 hover:text-white border border-indigo-500/40 rounded-lg text-[11px] font-semibold transition-all disabled:opacity-30 cursor-pointer shadow-sm mr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                title={`AI Sort: Order ${timelineClips.length} clips into dramatic tension flow`}
              >
                {isSorting ? <Loader2 size={11} className="animate-spin text-indigo-400" aria-hidden="true" /> : <Wand2 size={11} className="text-amber-400" aria-hidden="true" />}
                <span>AI Sort</span>
              </button>

              {!MONTAGE_IS_PUBLIC_EDITION && (
                <button
                  type="button"
                  onClick={() => {
                    if (copilot.activePanelNavHandler) {
                      copilot.activePanelNavHandler('ai-copilot');
                    }
                  }}
                  className="flex items-center gap-1.5 min-h-[34px] sm:min-h-0 px-2.5 py-1 bg-gradient-to-r from-violet-900/60 to-indigo-900/60 hover:from-violet-800 hover:to-indigo-800 text-violet-200 hover:text-white border border-violet-500/40 rounded-lg text-[11px] font-semibold transition-all cursor-pointer shadow-sm mr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/70"
                  title="Open AI Studio Copilot for this montage reel"
                >
                  <Bot size={11} className="text-violet-400" aria-hidden="true" />
                  <span>AI Producer</span>
                </button>
              )}

              <span className="text-[11px] text-slate-400 flex items-center gap-1 ml-1">
                <Sparkles size={12} className="text-amber-400" aria-hidden="true" /> Auto-Curate:
              </span>
              <button
                type="button"
                onClick={() => autoCurate('escalation', availableClips)}
                className="min-h-[34px] sm:min-h-0 px-2.5 py-1 bg-indigo-950/60 hover:bg-indigo-900/80 text-indigo-300 hover:text-white border border-indigo-500/30 rounded-lg text-[11px] font-semibold transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                title={MONTAGE_ESCALATION_TOOLTIP}
              >
                Escalation Arc
              </button>
              <button
                type="button"
                onClick={() => autoCurate('target_fit', availableClips)}
                className="min-h-[34px] sm:min-h-0 px-2.5 py-1 bg-indigo-950/60 hover:bg-indigo-900/80 text-indigo-300 hover:text-white border border-indigo-500/30 rounded-lg text-[11px] font-semibold transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                title="Automatically fits highest-priority non-excluded clips into selected target length"
              >
                Fit {targetDurationSec}s
              </button>
              <button
                type="button"
                onClick={() => autoCurate('chronological', availableClips)}
                className="min-h-[34px] sm:min-h-0 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 rounded-lg text-[11px] font-semibold transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                title="Sort sequence in chronological order of recording date and timestamp"
              >
                Chronological
              </button>

              <button
                type="button"
                onClick={() => setLayout(DEFAULT_LAYOUT)}
                className="min-h-[34px] sm:min-h-0 px-2 py-1 text-[11px] text-slate-400 hover:text-white border border-transparent hover:border-slate-700 rounded-lg cursor-pointer ml-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                title="Reset pane sizes"
              >
                Reset layout
              </button>
              {timelineClips.length > 0 && (
                <button
                  type="button"
                  onClick={clearClips}
                  aria-label="Clear timeline"
                  className="p-1.5 sm:p-1 hover:bg-rose-950/40 text-slate-400 hover:text-rose-400 border border-transparent hover:border-rose-500/30 rounded-lg text-xs transition-colors cursor-pointer ml-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                  title="Clear timeline"
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {/* AI Sort Feedback Banner */}
          {sortMsg && (
            <div
              role={sortMsg.kind === 'err' ? 'alert' : 'status'}
              className={`px-4 py-2 text-xs border-b flex items-center justify-between gap-2 animate-in fade-in duration-150 ${
                sortMsg.kind === 'ok'
                  ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-300'
                  : sortMsg.kind === 'err'
                  ? 'bg-rose-950/40 border-rose-500/30 text-rose-300'
                  : 'bg-indigo-950/40 border-indigo-500/30 text-indigo-300'
              }`}
            >
              <span className="leading-snug">{sortMsg.text}</span>
              <button
                type="button"
                aria-label="Dismiss AI Sort message"
                onClick={() => setSortMsg(null)}
                className="text-slate-400 hover:text-white p-1 rounded cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/70"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          )}

          {/* Master Sequence Controls: Silence Gap, Normalization, Micro-fades */}
          <div className="px-4 sm:px-5 py-2.5 bg-slate-900/40 border-b border-slate-800/80 flex items-center justify-between gap-3 flex-wrap text-xs">
            {/* Silence gap slider */}
            <div className="flex items-center gap-2 bg-slate-900/90 border border-slate-800 rounded-lg px-3 py-1">
              <Clock size={13} className="text-indigo-400" aria-hidden="true" />
              <span className="text-[11px] text-slate-400">Inter-Clip Silence:</span>
              <input
                type="range"
                aria-label="Inter-clip silence duration in seconds"
                min="0.0"
                max="1.5"
                step="0.05"
                value={gapSeconds}
                onChange={e => setGapSeconds(parseFloat(e.target.value))}
                className="w-20 accent-indigo-500 cursor-pointer"
              />
              <span className="font-mono text-white text-[11px] font-bold w-10 text-right">
                {gapSeconds.toFixed(2)}s
              </span>
            </div>

            {/* Loudness & Micro-fades toggles */}
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                aria-pressed={normalizeAudio}
                onClick={() => setNormalizeAudio(!normalizeAudio)}
                className={`flex items-center gap-1.5 min-h-[34px] sm:min-h-0 px-2.5 py-1 rounded-lg text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                  normalizeAudio
                    ? 'bg-indigo-950/70 border-indigo-500/60 text-indigo-300 shadow-sm'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
                title="Level all clips with broadcast gain matching (~-16 LUFS / -1.0 dB True Peak)"
              >
                <span className={`w-1.5 h-1.5 rounded-full ${normalizeAudio ? 'bg-indigo-400 animate-pulse' : 'bg-slate-600'}`} aria-hidden="true" />
                <span>Norm (~-16 LUFS)</span>
              </button>

              <button
                type="button"
                aria-pressed={antiClickFades}
                onClick={() => setAntiClickFades(!antiClickFades)}
                className={`flex items-center gap-1.5 min-h-[34px] sm:min-h-0 px-2.5 py-1 rounded-lg text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
                  antiClickFades
                    ? 'bg-emerald-950/70 border-emerald-500/60 text-emerald-300 shadow-sm'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
                title="Eliminate digital pops with 18ms raised-cosine boundary micro-fades"
              >
                <span className={`w-1.5 h-1.5 rounded-full ${antiClickFades ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'}`} aria-hidden="true" />
                <span>18ms Micro-Fades</span>
              </button>
            </div>
          </div>

          {/* Director: fixed, user-resizable height with its own scroll, so it can never push the timeline out of view */}
          <div
            ref={directorRegionRef}
            className="flex-shrink-0 overflow-y-auto overscroll-contain"
            style={{ height: layout.directorPx }}
          >
            <PromptDirector pool={availableClips} filteredPool={filteredClips} />
          </div>
          <Splitter
            orientation="horizontal"
            label="Resize Director panel"
            valueNow={layout.directorPx}
            onMove={y => {
              const top = directorRegionRef.current?.getBoundingClientRect().top ?? 0;
              setDirectorPx(y - top);
            }}
            onStep={d => setDirectorPx(layout.directorPx + d)}
            onReset={() => setDirectorPx(DEFAULT_LAYOUT.directorPx)}
          />
          <div className="flex-shrink-0">
            <TensionArc
              clips={timelineClips}
              defaultGapSec={gapSeconds}
              currentIndex={currentAuditionIndex}
              isPlaying={isAuditioning}
              onSelect={i => skipAudition(i)}
            />
          </div>

          {/* Timeline Cards List (Scrollable & Drop Target) */}
          <div
            onDragOver={handleContainerDragOver}
            onDrop={handleContainerDrop}
            className="flex-1 overflow-y-auto min-h-0 p-4 pb-24 space-y-3"
          >
            {timelineClips.length === 0 ? (
              <div
                onDragOver={handleContainerDragOver}
                onDrop={handleContainerDrop}
                className="min-h-[240px] flex flex-col items-center justify-center text-center p-8 text-slate-400 border-2 border-dashed border-slate-800/80 rounded-2xl"
              >
                <div className="w-12 h-12 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 mb-3">
                  <Film size={22} />
                </div>
                <h3 className="font-bold text-slate-300 text-sm mb-1">Your Sequence Timeline is Empty</h3>
                <p className="text-xs text-slate-400 max-w-sm mb-4">
                  {MONTAGE_IS_PUBLIC_EDITION
                    ? 'Drag and drop clips from the Cloud Clip Library on the right, or click an Auto-Curate preset above to assemble a highlight montage.'
                    : 'Drag and drop clips from the Cloud Library on the right, or click an Auto-Curate preset above to assemble an opening documentary montage.'}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={availableClips.length === 0}
                    onClick={() => autoCurate('escalation', availableClips)}
                    className="min-h-[40px] sm:min-h-0 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white rounded-lg text-xs font-bold transition-all shadow-md cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                  >
                    Auto-Generate Opening Montage
                  </button>
                </div>
              </div>
            ) : (
              timelineClips.map((clip, idx) => {
                const isPlayingThis = isAuditioning && currentAuditionIndex === idx;
                const isSoloPlaying = previewClipId === clip.id && isPreviewPlaying;
                const isUnverifiable = unverifiableClipIds.includes(clip.id);
                const isDraggingThis = draggedIdx === idx;
                const isDragOverThis = dragOverIdx === idx;

                return (
                  <React.Fragment key={clip.id}>
                    <TimelineClipCard
                      clip={clip}
                      idx={idx}
                      timelineClipsLength={timelineClips.length}
                      isDraggingThis={isDraggingThis}
                      isDragOverThis={isDragOverThis}
                      isPlayingThis={isPlayingThis}
                      isSoloPlaying={isSoloPlaying}
                      isUnverifiable={isUnverifiable}
                      isBlacklisted={isBlacklisted(clip.quoteId || clip.id)}
                      auditionProgress={auditionProgress}
                      previewAudioRef={previewAudioRef}
                      previewClipId={previewClipId}
                      onDragStart={handleDragStart}
                      onDragOver={handleTimelineDragOver}
                      onDrop={handleTimelineDrop}
                      onPlaySolo={playSoloPreview}
                      onMoveClip={moveClip}
                      onToggleBlacklist={toggleBlacklist}
                      onToggleLock={toggleClipLock}
                      onRemoveClip={removeClip}
                      onUpdateClip={updateClip}
                      onResetTrim={resetClipTrim}
                    />
                    {idx < timelineClips.length - 1 && (
                      <SilenceGapBlock
                        gapSec={plan.items[idx]?.gapAfter ?? gapSeconds}
                        isCustom={clip.gapAfterSec !== undefined}
                        defaultGapSec={gapSeconds}
                        onSetGap={(g) => setClipGap(clip.id, g)}
                      />
                    )}
                  </React.Fragment>
                );
              })
            )}
          </div>

          {/* Master Audition & Export Action Bar */}
          <StudioExportBar
            isAuditioning={isAuditioning}
            onToggleAudition={isAuditioning ? stopAudition : startAudition}
            timelineClipsLength={timelineClips.length}
            auditionStatus={auditionStatus}
            currentAuditionIndex={currentAuditionIndex}
            onSkipAudition={skipAudition}
            isExporting={isExporting}
            exportProgress={exportProgress}
            exportNotice={exportNotice}
            onClearExportNotice={clearExportNotice}
            onExportStitchedWav={exportStitchedWav}
            onExportAudacityLabels={exportAudacityLabels}
            onExportManifestJson={exportManifestJson}
          />
        </section>

        {isDesktop && (
          <Splitter
            orientation="vertical"
            label="Resize timeline and library panes"
            valueNow={layout.leftPct}
            onMove={x => {
              const r = splitRowRef.current?.getBoundingClientRect();
              if (r && r.width > 0) setLeftPct(((x - r.left) / r.width) * 100);
            }}
            onStep={d => {
              const r = splitRowRef.current?.getBoundingClientRect();
              if (r && r.width > 0) setLeftPct(layout.leftPct + (d / r.width) * 100);
            }}
            onReset={() => setLeftPct(DEFAULT_LAYOUT.leftPct)}
          />
        )}

        {/* ── RIGHT PANE: CLOUD CLIP BROWSER & PLAYER ── */}
        <section className="w-full lg:flex-1 lg:min-w-0 flex flex-col bg-slate-950/80 min-h-0">
          {/* Browser Header & Search */}
          <div className="p-4 border-b border-slate-800 bg-slate-900/40 space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <Radio size={16} className="text-indigo-400" />
                <h2 className="font-bold text-white text-sm">
                  {MONTAGE_IS_PUBLIC_EDITION && cloudUser && !useDemoClipsWhileSignedIn ? 'My Cloud Clips' : 'Cloud Clip Library'}
                </h2>
                <span className="px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 font-mono text-[11px]">
                  {filteredClips.length} available
                </span>
                {MONTAGE_IS_PUBLIC_EDITION && cloudUser && useDemoClipsWhileSignedIn && (
                  <button
                    type="button"
                    onClick={() => setUseDemoClipsWhileSignedIn(false)}
                    className="px-2 py-0.5 rounded-full bg-indigo-950/70 border border-indigo-500/40 text-indigo-300 hover:text-white text-[11px] font-semibold cursor-pointer"
                  >
                    Back to My Clips
                  </button>
                )}
              </div>

              {/* Status filter tabs */}
              <div role="group" aria-label="Clip availability filter" className="flex items-center gap-1 bg-slate-900 p-1 rounded-xl border border-slate-800 text-[11px]">
                <button
                  type="button"
                  aria-pressed={selectedStatusFilter === 'ALL'}
                  onClick={() => setSelectedStatusFilter('ALL')}
                  className={`min-h-[32px] sm:min-h-0 px-2.5 py-0.5 rounded-lg font-medium cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                    selectedStatusFilter === 'ALL' ? 'bg-indigo-600 text-white font-bold' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  All Status
                </button>
                <button
                  type="button"
                  aria-pressed={selectedStatusFilter === 'EXISTS'}
                  onClick={() => setSelectedStatusFilter('EXISTS')}
                  className={`min-h-[32px] sm:min-h-0 px-2 py-0.5 rounded-lg font-medium cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
                    selectedStatusFilter === 'EXISTS' ? 'bg-emerald-600/30 text-emerald-300 font-bold' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  EXISTS
                </button>
                <button
                  type="button"
                  aria-pressed={selectedStatusFilter === 'READY_FOR_EXTRACTION'}
                  onClick={() => setSelectedStatusFilter('READY_FOR_EXTRACTION')}
                  className={`min-h-[32px] sm:min-h-0 px-2 py-0.5 rounded-lg font-medium cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/70 ${
                    selectedStatusFilter === 'READY_FOR_EXTRACTION' ? 'bg-slate-600/30 text-slate-300 font-bold' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  READY
                </button>
              </div>
            </div>

            {/* Search Bar */}
            <div className="relative">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={14} aria-hidden="true" />
              <input
                type="text"
                aria-label="Search clips"
                placeholder={MONTAGE_SEARCH_PLACEHOLDER}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-8 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white rounded cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>

            {/* Category Filter Pills & Blacklist Toggle */}
            <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
              <div className="flex items-center gap-1.5 flex-wrap">
                {MONTAGE_CATEGORY_PRESETS.map(c => (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={selectedCategory === c.id}
                    onClick={() => setSelectedCategory(c.id)}
                    className={`min-h-[34px] sm:min-h-0 px-2.5 py-1 rounded-xl text-[11px] font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                      selectedCategory === c.id
                        ? 'bg-indigo-600 text-white border-indigo-500 shadow-sm'
                        : 'bg-slate-900 text-slate-400 hover:text-slate-200 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>

              {/* Hide blacklisted toggle */}
              <button
                type="button"
                aria-pressed={hideBlacklisted}
                onClick={() => setHideBlacklisted(!hideBlacklisted)}
                className={`flex items-center gap-1.5 min-h-[34px] sm:min-h-0 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70 ${
                  hideBlacklisted
                    ? 'bg-rose-950/60 border-rose-500/50 text-rose-300'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <ShieldAlert size={12} aria-hidden="true" />
                <span>Hide Excluded ({blacklistedQuoteIds.length})</span>
              </button>
            </div>
          </div>

          {/* Cloud Clips Grid / List (Scrollable) */}
          <div className="flex-1 overflow-y-auto p-4 pb-24 space-y-3.5">
            {loadingClips ? (
              <div className="h-64 flex flex-col items-center justify-center text-slate-400">
                <Loader2 className="w-7 h-7 text-indigo-400 animate-spin mb-2" />
                <span className="text-xs">Loading cloud clips catalog…</span>
              </div>
            ) : filteredClips.length === 0 ? (
              <div className="h-64 flex flex-col items-center justify-center text-center p-8 text-slate-400 space-y-3">
                <Search size={24} className="text-slate-500" />
                {MONTAGE_IS_PUBLIC_EDITION && cloudUser && clipSourceKind === 'cloud' && availableClips.length === 0 ? (
                  <>
                    <p className="text-xs text-slate-300 font-semibold">No saved cloud clips yet</p>
                    <p className="text-xs text-slate-400 max-w-xs">
                      Slice highlight clips from any Space in your Library or Transcripts, and they will appear here automatically.
                    </p>
                    <button
                      type="button"
                      onClick={() => setUseDemoClipsWhileSignedIn(true)}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                    >
                      Load Demo Clips to Try Studio
                    </button>
                  </>
                ) : (
                  <p className="text-xs">No clips match your search query and filters.</p>
                )}
              </div>
            ) : (
              filteredClips.slice(0, visibleClipCount).map(clip => {
                const isHardExcluded =
                  Boolean(HARD_EXCLUDE_PHRASE) &&
                  Boolean(clip.quote) &&
                  clip.quote.toLowerCase().includes(HARD_EXCLUDE_PHRASE.toLowerCase());
                const isExcluded = isHardExcluded || isBlacklisted(clip.quoteId || '') || isBlacklisted(clip.id) || isBlacklisted(clip.quote);
                const isAlreadyInTimeline = timelineIdSet.has(clip.id) || Boolean(clip.quote && timelineQuoteSet.has(clip.quote));
                const isSoloPlaying = previewClipId === clip.id && isPreviewPlaying;
                const hasFailed = failedAudioUrls[clip.id];

                return (
                  <CandidateClipCard
                    key={clip.id}
                    clip={clip}
                    isHardExcluded={!!isHardExcluded}
                    isExcluded={!!isExcluded}
                    isAlreadyInTimeline={isAlreadyInTimeline}
                    isSoloPlaying={isSoloPlaying}
                    hasFailed={hasFailed}
                    onPlaySolo={playSoloPreview}
                    onToggleBlacklist={toggleBlacklist}
                    onAddClip={addClip}
                  />
                );
              })
            )}
            {!loadingClips && filteredClips.length > visibleClipCount && (
              <button
                type="button"
                onClick={() => setVisibleClipCount(n => n + CLIP_PAGE_SIZE)}
                className="w-full py-2.5 rounded-xl text-xs font-semibold border border-slate-700 bg-slate-900 text-slate-300 hover:text-white hover:border-indigo-500 transition-colors cursor-pointer"
              >
                Show {Math.min(CLIP_PAGE_SIZE, filteredClips.length - visibleClipCount)} more ({filteredClips.length - visibleClipCount} remaining)
              </button>
            )}
          </div>
        </section>
      </div>

      {/* ── FLOATING TRANSPORT BAR & PLAYHEAD CONTROLS ── */}
      {timelineClips.length > 0 && (
        <FloatingTransportBar
          isPlaying={isAuditioning}
          currentIndex={currentAuditionIndex}
          totalClips={timelineClips.length}
          currentClipTitle={timelineClips[currentAuditionIndex]?.title || timelineClips[currentAuditionIndex]?.speaker}
          currentClipSpeaker={timelineClips[currentAuditionIndex]?.speaker}
          elapsedSec={auditionProgress?.elapsedSec ?? 0}
          totalSec={cumulativeSec}
          onTogglePlay={isAuditioning ? stopAudition : startAudition}
          onAuditionSolo={() => {
            const clip = timelineClips[currentAuditionIndex >= 0 ? currentAuditionIndex : 0];
            if (clip) playSoloPreview(clip);
          }}
          onPrev={() => skipAudition(Math.max(0, currentAuditionIndex - 1))}
          onNext={() => skipAudition(Math.min(timelineClips.length - 1, currentAuditionIndex + 1))}
          onReset={() => skipAudition(0)}
          normalizeAudio={normalizeAudio}
        />
      )}
    </div>
  );
};

export default MontageStudio;
