import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Film, Play, Pause, ChevronUp, ChevronDown, Trash2, ArrowUp, ArrowDown,
  Download, FileText, Sparkles, Clock,
  X, SkipForward, SkipBack, Loader2, Wand2, Undo2, GitCompare, UserCheck
} from 'lucide-react';
import { useMontage, MontageClipItem, DIRECTOR_LAST_PROMPT_KEY } from '../contexts/MontageContext';
import { buildSequencePlan } from '../utils/sequencePlan';
import { SORT_MAX_CLIPS, SORT_MIN_CLIPS, applySortOrder, buildSortItems, orderChangesTimeline } from '../utils/aiSort';
import { callSortClips } from '../utils/directorClient';
import { categoryDotClass } from '../utils/uiTokens';
import {
  loadCuratedContradictionClips,
  MONTAGE_ESCALATION_TOOLTIP,
  MONTAGE_IS_PUBLIC_EDITION,
  MONTAGE_SUPPORTS_CONTRADICTION_REEL,
} from '../utils/montageClipSources';
import { appDialog } from '../contexts/DialogContext';

const GENERIC_SPEAKER_RE = /^(?:speaker|caller|guest|host|unknown|unidentified|unassigned)(?:[\s_#-]*\d+)?$/i;
function isGenericSpeaker(speaker?: string): boolean {
  if (!speaker) return true;
  return GENERIC_SPEAKER_RE.test(speaker.trim());
}

export const MontageReelDrawer: React.FC<{ isHidden?: boolean }> = ({ isHidden = false }) => {
  const {
    clips,
    isDrawerOpen,
    openDrawer,
    closeDrawer,
    removeClip,
    moveClip,
    clearClips,
    gapSeconds,
    setGapSeconds,
    normalizeAudio,
    setNormalizeAudio,
    antiClickFades,
    setAntiClickFades,
    sortByEscalation,
    replaceClips,
    undo,
    canUndo,
    isAuditioning,
    currentAuditionIndex,
    startAudition,
    stopAudition,
    skipAudition,
    auditionSoloClip,
    nudgeClipStart,
    nudgeClipEnd,
    exportStitchedWav,
    exportManifestJson,
    exportAudacityLabels,
    isExporting,
    exportProgress,
    updateClip,
  } = useMontage();

  // Dual-deck audio player for seamless cross-episode contradiction playback
  const audioDeckA = useRef<HTMLAudioElement | null>(null);
  const audioDeckB = useRef<HTMLAudioElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const preloadCleanupRef = useRef<{ A?: () => void; B?: () => void }>({});
  const mountedRef = useRef(true);
  const [activeDeck] = useState<'A' | 'B'>('A');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      preloadCleanupRef.current.A?.();
      preloadCleanupRef.current.B?.();
      preloadCleanupRef.current = {};
    };
  }, []);

  useEffect(() => {
    if (!isDrawerOpen) return;
    const deckA = audioDeckA.current;
    const deckB = audioDeckB.current;
    return () => {
      preloadCleanupRef.current.A?.();
      preloadCleanupRef.current.B?.();
      preloadCleanupRef.current = {};
      for (const deck of [deckA, deckB]) {
        if (deck) {
          deck.pause();
          deck.removeAttribute('src');
          deck.load();
        }
      }
    };
  }, [isDrawerOpen]);

  useEffect(() => {
    if (!isDrawerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!drawerRef.current?.contains(document.activeElement)) return;
      event.preventDefault();
      closeDrawer();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isDrawerOpen, closeDrawer]);

  const preloadNextDeck = useCallback((nextClip: MontageClipItem | undefined, targetDeck: 'A' | 'B') => {
    if (!nextClip?.audioUrl) return;
    const deck = targetDeck === 'A' ? audioDeckA.current : audioDeckB.current;
    if (!deck) return;
    preloadCleanupRef.current[targetDeck]?.();
    deck.src = nextClip.audioUrl;
    const startSec = Number.isFinite(nextClip.startSec) ? Math.max(0, nextClip.startSec) : 0;
    const onLoaded = () => {
      try {
        deck.currentTime = startSec;
      } catch {}
      cleanup();
    };
    const cleanup = () => {
      deck.removeEventListener('loadedmetadata', onLoaded);
      if (preloadCleanupRef.current[targetDeck] === cleanup) {
        delete preloadCleanupRef.current[targetDeck];
      }
    };
    preloadCleanupRef.current[targetDeck] = cleanup;
    deck.addEventListener('loadedmetadata', onLoaded);
    deck.load();
  }, []);

  useEffect(() => {
    if (isAuditioning && clips.length > 0) {
      const nextIdx = currentAuditionIndex + 1;
      if (nextIdx < clips.length) {
        const nextDeck = activeDeck === 'A' ? 'B' : 'A';
        preloadNextDeck(clips[nextIdx], nextDeck);
        return;
      }
    }
    preloadCleanupRef.current.A?.();
    preloadCleanupRef.current.B?.();
    preloadCleanupRef.current = {};
  }, [isAuditioning, currentAuditionIndex, clips, activeDeck, preloadNextDeck]);

  const loadCuratedContradictionReel = async () => {
    try {
      const pairClips = await loadCuratedContradictionClips();
      if (!mountedRef.current) return;
      if (!pairClips || pairClips.length === 0) {
        appDialog.toast('Curated comparison reel is unavailable in this environment.', 'warning');
        return;
      }
      replaceClips(pairClips);
      startAudition();
    } catch (err) {
      console.warn('Failed to load curated comparison reel:', err);
    }
  };

  // AI Sort (reorders only; never adds, removes or edits clips; locked clips stay put; undoable)
  const [isSorting, setIsSorting] = useState(false);
  const [sortMsg, setSortMsg] = useState<{ kind: 'ok' | 'info' | 'err'; text: string; canUndo?: boolean } | null>(null);
  const sortAbortRef = useRef<AbortController | null>(null);
  const activeCardRef = useRef<HTMLDivElement | null>(null);
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  useEffect(() => () => sortAbortRef.current?.abort(), []);
  useEffect(() => {
    if (clips.length === 0) setSortMsg(null);
  }, [clips.length]);

  // Auto-scroll the active playing clip into view in the horizontal reel during audition
  useEffect(() => {
    if (isAuditioning && activeCardRef.current) {
      activeCardRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'center',
      });
    }
  }, [isAuditioning, currentAuditionIndex]);

  const runAiSort = async () => {
    if (isSorting) {
      sortAbortRef.current?.abort();
      return;
    }
    const movable = clips.filter(c => !c.locked);
    if (clips.length > SORT_MAX_CLIPS) {
      setSortMsg({ kind: 'err', text: `AI Sort handles up to ${SORT_MAX_CLIPS} clips (you have ${clips.length}).` });
      return;
    }
    if (movable.length < SORT_MIN_CLIPS) {
      setSortMsg({ kind: 'err', text: `AI Sort needs at least ${SORT_MIN_CLIPS} unlocked clips.` });
      return;
    }
    let theme = '';
    try {
      theme = (localStorage.getItem(DIRECTOR_LAST_PROMPT_KEY) || '').trim();
    } catch {}
    const { items, refToId } = buildSortItems(movable);
    const ctl = new AbortController();
    sortAbortRef.current = ctl;
    setIsSorting(true);
    setSortMsg(null);
    try {
      const res = await callSortClips({ items, theme: theme || undefined }, ctl.signal);
      if (!mountedRef.current) return;
      if (res.ok === false) {
        setSortMsg(res.code === 'ABORTED' ? { kind: 'info', text: 'AI Sort cancelled.' } : { kind: 'err', text: res.message });
        return;
      }
      const idOrder = res.order.map(r => refToId[r]).filter((id): id is string => !!id);
      const latest = clipsRef.current; // clips may have changed while the model was thinking
      if (!orderChangesTimeline(latest, idOrder)) {
        setSortMsg({ kind: 'info', text: 'The reel is already in the order the AI would pick.' });
        return;
      }
      replaceClips(applySortOrder(latest, idOrder));
      setSortMsg({ kind: 'ok', text: res.rationale || 'Reel re-ordered by AI.', canUndo: true });
    } finally {
      if (mountedRef.current) {
        setIsSorting(false);
      }
      if (sortAbortRef.current === ctl) sortAbortRef.current = null;
    }
  };

  if (isHidden || (clips.length === 0 && !isDrawerOpen)) {
    return null;
  }

  // Calculate total runtime
  const reelPlan = buildSequencePlan<MontageClipItem>(clips, gapSeconds);
  const totalRuntimeSec = Number.isFinite(reelPlan.totalSec) ? Math.max(0, reelPlan.totalSec) : 0;
  const roundedTotalSec = Math.round(totalRuntimeSec);
  const runtimeMins = Math.floor(roundedTotalSec / 60);
  const runtimeSecs = roundedTotalSec % 60;

  // Floating trigger when collapsed
  if (!isDrawerOpen) {
    return (
      <div
        className={`fixed z-40 animate-bounce-subtle ${
          MONTAGE_IS_PUBLIC_EDITION
            ? 'bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:bottom-20 right-4 sm:right-6'
            : 'bottom-20 right-32 sm:right-36'
        }`}
      >
        <button
          type="button"
          onClick={openDrawer}
          aria-expanded={isDrawerOpen}
          aria-label={`Open Montage Reel (${clips.length} clip${clips.length !== 1 ? 's' : ''}, ${runtimeMins}m ${runtimeSecs}s)`}
          className="flex items-center gap-2.5 max-w-[calc(100vw-2rem)] min-h-[44px] px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg shadow-xl border border-indigo-400/30 text-xs font-bold transition-all hover:scale-105 active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
        >
          <Film size={16} aria-hidden="true" className="shrink-0" />
          <span className="truncate">Montage Reel ({clips.length})</span>
          <span className="px-1.5 py-0.5 rounded-md bg-black/30 font-mono text-[11px] shrink-0">
            {runtimeMins}m {runtimeSecs}s
          </span>
          <ChevronUp size={14} aria-hidden="true" className="shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div
      ref={drawerRef}
      role="region"
      aria-label="Montage Reel and Sequencer"
      className="fixed bottom-0 left-0 right-0 z-50 flex flex-col max-h-[85dvh] bg-slate-950/95 backdrop-blur-xl border-t border-indigo-500/30 shadow-2xl transition-all duration-300"
    >
      {/* Header bar */}
      <div className="px-4 sm:px-6 py-3 border-b border-slate-800/80 flex items-center justify-between gap-3 flex-wrap bg-slate-900/40">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-1.5 bg-indigo-500/20 text-indigo-400 rounded-xl border border-indigo-500/30 shrink-0">
            <Film size={16} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h3 className="font-bold text-white text-sm flex items-center gap-2 flex-wrap">
              <span>Montage Reel &amp; Sequencer</span>
              <span className="px-2 py-0.5 bg-indigo-500/20 text-indigo-300 rounded-full text-[11px] font-mono">
                {clips.length} clip{clips.length !== 1 ? 's' : ''}
              </span>
              <span className="text-slate-400 text-xs font-mono font-normal">
                • Total Runtime: <strong className="text-slate-200">{runtimeMins}m {runtimeSecs}s</strong>
              </span>
            </h3>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Gap pacing selector */}
          <label className="flex items-center gap-1.5 min-h-[36px] sm:min-h-0 bg-slate-900/90 border border-slate-800 rounded-lg px-2.5 py-1 text-xs text-slate-300 focus-within:ring-2 focus-within:ring-indigo-400">
            <Clock size={12} className="text-indigo-400 shrink-0" aria-hidden="true" />
            <span className="text-[11px] text-slate-400">Pacing Gap:</span>
            <select
              aria-label="Pacing gap between clips"
              value={gapSeconds}
              onChange={e => setGapSeconds(parseFloat(e.target.value))}
              className="bg-transparent text-white font-semibold focus:outline-none cursor-pointer text-xs"
            >
              <option value="0.1" className="bg-slate-900">0.1s (Hard cut)</option>
              <option value="0.3" className="bg-slate-900">0.3s (Rapid fire)</option>
              <option value="0.5" className="bg-slate-900">0.5s (Standard)</option>
              <option value="1.0" className="bg-slate-900">1.0s (Breath)</option>
              <option value="1.5" className="bg-slate-900">1.5s (Dramatic)</option>
            </select>
          </label>

          {/* AI Sort: the model picks the best running order */}
          <button
            type="button"
            onClick={runAiSort}
            disabled={!isSorting && clips.length < SORT_MIN_CLIPS}
            className={`flex items-center gap-1 min-h-[36px] sm:min-h-0 px-3 py-1 rounded-xl text-xs font-semibold border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              isSorting
                ? 'bg-amber-950/50 border-amber-500/40 text-amber-300 hover:bg-amber-900/60'
                : 'bg-transparent hover:bg-slate-800 text-slate-200 border-slate-700'
            }`}
            title={isSorting ? 'Cancel AI Sort' : 'Let the AI put the clips in the best running order (locked clips stay put, undo restores the old order)'}
          >
            {isSorting ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Wand2 size={12} aria-hidden="true" />}
            <span>{isSorting ? 'Sorting… (cancel)' : 'AI Sort'}</span>
          </button>

          {MONTAGE_SUPPORTS_CONTRADICTION_REEL && (
            <button
              type="button"
              onClick={loadCuratedContradictionReel}
              className="flex items-center gap-1 min-h-[36px] sm:min-h-0 px-3 py-1 bg-rose-950/40 hover:bg-rose-900/60 text-rose-200 border border-rose-500/30 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Load curated pre-fallout vs. post-fallout contradiction reel for side-by-side listening"
            >
              <GitCompare size={12} className="text-rose-400" aria-hidden="true" />
              <span>Contradiction Reel</span>
            </button>
          )}

          {/* Auto-sort by escalation */}
          <button
            type="button"
            onClick={sortByEscalation}
            className="flex items-center gap-1 min-h-[36px] sm:min-h-0 px-3 py-1 bg-transparent hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title={MONTAGE_ESCALATION_TOOLTIP}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>Sort by Escalation</span>
          </button>

          {/* Clear montage */}
          <button
            type="button"
            onClick={clearClips}
            aria-label="Clear all clips from montage"
            className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 px-2.5 py-1 hover:bg-rose-950/40 text-slate-400 hover:text-rose-400 border border-transparent hover:border-rose-500/30 rounded-lg text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Clear all clips from montage"
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>

          {/* Collapse button */}
          <button
            type="button"
            onClick={closeDrawer}
            aria-label="Minimize Montage Reel drawer"
            className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Minimize drawer"
          >
            <ChevronDown size={18} aria-hidden="true" />
          </button>
        </div>
      </div>

      {sortMsg && (
        <div
          role={sortMsg.kind === 'err' ? 'alert' : 'status'}
          className={`px-4 sm:px-6 py-1.5 border-b border-slate-800/80 flex items-center gap-2 text-xs ${
            sortMsg.kind === 'err'
              ? 'bg-rose-950/40 text-rose-300'
              : sortMsg.kind === 'ok'
                ? 'bg-indigo-950/30 text-indigo-200'
                : 'bg-slate-900/60 text-slate-300'
          }`}
        >
          {sortMsg.kind === 'ok' && <Wand2 size={12} className="shrink-0 text-indigo-400" aria-hidden="true" />}
          <span className="flex-1 min-w-0 truncate" title={sortMsg.text}>
            {sortMsg.kind === 'ok' ? 'AI Sort: ' : ''}
            {sortMsg.text}
          </span>
          {sortMsg.kind === 'ok' && sortMsg.canUndo && canUndo && (
            <button
              type="button"
              onClick={() => {
                undo();
                setSortMsg({ kind: 'info', text: 'Previous order restored.' });
              }}
              className="flex items-center gap-1 min-h-[32px] sm:min-h-0 px-2 py-0.5 rounded-lg border border-indigo-500/30 hover:bg-indigo-900/50 text-indigo-200 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <Undo2 size={11} aria-hidden="true" />
              <span>Undo</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setSortMsg(null)}
            aria-label="Dismiss AI Sort message"
            className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded hover:bg-slate-800 text-slate-400 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Dismiss"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Audition Player & Export Toolbar */}
      <div className="px-4 sm:px-6 py-2.5 bg-slate-900/60 border-b border-slate-800/80 flex items-center justify-between gap-3 flex-wrap text-xs">
        {/* Playback Audition Controls */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={isAuditioning ? stopAudition : startAudition}
            disabled={clips.length === 0}
            className={`flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-4 py-1.5 rounded-lg font-bold transition-all shadow-md cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              isAuditioning
                ? 'bg-amber-500 text-slate-950'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700'
            }`}
          >
            {isAuditioning ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            <span>{isAuditioning ? 'Pause Audition' : 'Audition Reel (Play All)'}</span>
          </button>

          {isAuditioning && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => skipAudition(Math.max(0, currentAuditionIndex - 1))}
                disabled={currentAuditionIndex === 0}
                aria-label="Previous clip"
                className="inline-flex items-center justify-center min-w-[34px] min-h-[34px] sm:min-w-0 sm:min-h-0 p-1 rounded-lg hover:bg-slate-800 text-slate-300 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Previous clip"
              >
                <SkipBack size={13} aria-hidden="true" />
              </button>
              <span className="font-mono text-emerald-400 font-bold px-1.5 text-xs">
                Playing #{currentAuditionIndex + 1}/{clips.length}
              </span>
              <button
                type="button"
                onClick={() => skipAudition(Math.min(clips.length - 1, currentAuditionIndex + 1))}
                disabled={currentAuditionIndex >= clips.length - 1}
                aria-label="Next clip"
                className="inline-flex items-center justify-center min-w-[34px] min-h-[34px] sm:min-w-0 sm:min-h-0 p-1 rounded-lg hover:bg-slate-800 text-slate-300 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Next clip"
              >
                <SkipForward size={13} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {/* Audio Mastering Options */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            aria-pressed={normalizeAudio}
            onClick={() => setNormalizeAudio(!normalizeAudio)}
            className={`flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              normalizeAudio
                ? 'bg-indigo-950/70 border-indigo-500/60 text-indigo-300 shadow-sm'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
            title="Normalize audio peak volume to -1.0 dBFS across all clips to level whisper vs loud mic disparities"
          >
            <span className={`w-1.5 h-1.5 rounded-full ${normalizeAudio ? 'bg-indigo-400 animate-pulse' : 'bg-slate-600'}`} aria-hidden="true" />
            <span>Normalize (-1dB)</span>
          </button>

          <button
            type="button"
            aria-pressed={antiClickFades}
            onClick={() => setAntiClickFades(!antiClickFades)}
            className={`flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              antiClickFades
                ? 'bg-emerald-950/70 border-emerald-500/60 text-emerald-300 shadow-sm'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
            title="Apply 12ms cosine micro-fades to eliminate digital clicks and pops at slice boundaries"
          >
            <span className={`w-1.5 h-1.5 rounded-full ${antiClickFades ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'}`} aria-hidden="true" />
            <span>Anti-Click Fades</span>
          </button>
        </div>

        {/* Master Export Options */}
        <div className="flex items-center gap-2 flex-wrap">
          {isExporting ? (
            <div role="status" className="flex items-center gap-2 text-indigo-400 font-medium text-xs">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              <span>{exportProgress}</span>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={exportStitchedWav}
                disabled={clips.length === 0}
                className="flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold shadow-md cursor-pointer transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
                title="Download seamless stitched master audio file as lossless WAV"
              >
                <Download size={13} aria-hidden="true" />
                <span>Export Stitched WAV</span>
              </button>
              <button
                type="button"
                onClick={exportAudacityLabels}
                disabled={clips.length === 0}
                className="flex items-center gap-1 min-h-[38px] sm:min-h-0 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded-lg border border-slate-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Export track markers for Audacity / DAW"
              >
                <FileText size={12} className="text-amber-400" aria-hidden="true" />
                <span>Audacity Labels</span>
              </button>
              <button
                type="button"
                onClick={exportManifestJson}
                disabled={clips.length === 0}
                className="flex items-center gap-1 min-h-[38px] sm:min-h-0 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded-lg border border-slate-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Export JSON manifest"
              >
                <span>JSON</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Clip Sequence List (Horizontal Reel) */}
      <div className="flex-1 min-h-0 p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] overflow-x-auto overflow-y-auto scrollbar-thin">
        {clips.length === 0 ? (
          <div className="py-8 text-center text-slate-400 text-xs">
            <p>Your montage reel is empty.</p>
            <p className="mt-1">Click <strong>&quot;+ Add to Montage&quot;</strong> on any transcript turn or audio clip above to start assembling your sequence.</p>
          </div>
        ) : (
          <div className="flex items-stretch gap-3 min-w-max pb-2">
            {clips.map((clip, idx) => {
              const isPlayingThis = isAuditioning && currentAuditionIndex === idx;
              const rawSpan = Number.isFinite(clip.endSec) && Number.isFinite(clip.startSec)
                ? clip.endSec - clip.startSec
                : 0;
              const planDur = reelPlan.items[idx]?.effDur;
              const clipDur = Number.isFinite(planDur) && (planDur as number) >= 0
                ? (planDur as number)
                : Math.max(0.2, rawSpan);

              return (
                <div
                  key={clip.id}
                  ref={isPlayingThis ? activeCardRef : undefined}
                  className={`w-76 max-w-[calc(100vw-2.5rem)] p-3 rounded-xl border transition-all flex flex-col justify-between relative ${
                    isPlayingThis
                      ? 'bg-slate-900 border-indigo-500 ring-2 ring-indigo-500/40'
                      : 'bg-slate-900/90 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div>
                    {/* Header: Rank, Solo Audition, Category, Severity */}
                    <div className="flex items-center justify-between gap-1 mb-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="w-5 h-5 rounded-md bg-slate-800 text-slate-200 font-mono text-[11px] font-bold flex items-center justify-center border border-slate-700 shrink-0">
                          {idx + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            if (isAuditioning && currentAuditionIndex === idx) {
                              stopAudition();
                            } else {
                              auditionSoloClip(clip);
                            }
                          }}
                          aria-label={isPlayingThis ? `Pause clip ${idx + 1}` : `Solo preview clip ${idx + 1}`}
                          className={`inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded-md border transition-all cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                            isPlayingThis
                              ? 'bg-amber-500 text-slate-950 border-amber-400 shadow-sm'
                              : 'bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border-slate-700'
                          }`}
                          title={isPlayingThis ? 'Pause clip' : 'Solo preview this clip'}
                        >
                          {isPlayingThis ? <Pause size={10} className="fill-current" aria-hidden="true" /> : <Play size={10} className="fill-current" aria-hidden="true" />}
                        </button>
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-800 text-slate-300 truncate">
                          <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${categoryDotClass(clip.category)}`} aria-hidden="true" />
                          <span className="truncate">{clip.category || 'Quote'}</span>
                        </span>
                        {clip.severity && (
                          <span className="text-[11px] font-mono text-amber-400 font-bold shrink-0">
                            ★{clip.severity}
                          </span>
                        )}
                      </div>

                      {/* Reorder and Delete controls */}
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => moveClip(clip.id, 'up')}
                          disabled={idx === 0}
                          aria-label={`Move clip ${idx + 1} earlier`}
                          className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white disabled:opacity-20 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="Move earlier"
                        >
                          <ArrowUp size={11} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveClip(clip.id, 'down')}
                          disabled={idx === clips.length - 1}
                          aria-label={`Move clip ${idx + 1} later`}
                          className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white disabled:opacity-20 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="Move later"
                        >
                          <ArrowDown size={11} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeClip(clip.id)}
                          aria-label={`Remove clip ${idx + 1}`}
                          className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded hover:bg-rose-950/60 text-slate-400 hover:text-rose-400 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="Remove clip"
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {/* Quote preview */}
                    <p className="text-xs text-slate-200 font-medium italic line-clamp-3 leading-relaxed mb-2">
                      &ldquo;{clip.quote}&rdquo;
                    </p>
                  </div>

                  {/* Footer: Speaker, Duration & In-Place Trim Nudges */}
                  <div className="pt-2 border-t border-slate-800/80 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 font-mono">
                      <div className="flex items-center gap-1.5 truncate max-w-[185px]">
                        <span className="text-slate-300 font-sans font-semibold truncate">
                          {clip.speaker}
                        </span>
                        {isGenericSpeaker(clip.speaker) && (
                          <button
                            type="button"
                            onClick={async (e) => {
                              e.stopPropagation();
                              const newName = await appDialog.prompt({
                                title: 'Relabel Speaker',
                                message: `Relabel speaker "${clip.speaker}" for this clip:`,
                                placeholder: 'Speaker name',
                              });
                              if (!mountedRef.current || !newName || !newName.trim()) return;
                              const trimmed = newName.trim();
                              updateClip(clip.id, { speaker: trimmed });
                              if (!MONTAGE_IS_PUBLIC_EDITION && clip.sourceTag) {
                                try {
                                  await fetch('/api/speakers/relabel', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({
                                      episodeId: clip.sourceTag,
                                      rawSpeaker: clip.speaker,
                                      resolvedName: trimmed,
                                      scope: 'cluster',
                                    }),
                                  });
                                } catch (err) {
                                  console.warn('Failed to persist speaker relabel overlay:', err);
                                }
                              }
                            }}
                            aria-label={`Relabel speaker ${clip.speaker || 'unknown'} on clip ${idx + 1}`}
                            className="flex items-center gap-0.5 min-h-[28px] sm:min-h-0 text-[10px] text-amber-400 hover:text-amber-300 bg-amber-950/60 hover:bg-amber-900/80 px-1.5 py-0.5 rounded border border-amber-600/30 cursor-pointer transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                            title={
                              MONTAGE_IS_PUBLIC_EDITION
                                ? 'Generic speaker label detected. Click to relabel.'
                                : 'Generic speaker label detected. Click to relabel across overlay.'
                            }
                          >
                            <UserCheck size={9} aria-hidden="true" />
                            <span>Relabel</span>
                          </button>
                        )}
                      </div>
                      <span className="text-indigo-300 font-bold shrink-0">{clipDur.toFixed(1)}s</span>
                    </div>

                    {/* Nudge Buttons */}
                    <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400 pt-1 border-t border-slate-800/50">
                      <div className="flex items-center gap-0.5 bg-slate-950/80 px-1 py-0.5 rounded border border-slate-800/80">
                        <span className="text-slate-500 font-mono mr-0.5">In</span>
                        <button
                          type="button"
                          onClick={() => nudgeClipStart(clip.id, -0.5)}
                          aria-label={`Start clip ${idx + 1} earlier by 0.5 seconds`}
                          className="min-h-[28px] sm:min-h-0 px-1.5 py-0.5 hover:bg-slate-800 hover:text-white rounded font-mono text-[10px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="Start earlier (-0.5s)"
                        >-0.5s</button>
                        <button
                          type="button"
                          onClick={() => nudgeClipStart(clip.id, 0.5)}
                          aria-label={`Start clip ${idx + 1} later by 0.5 seconds`}
                          className="min-h-[28px] sm:min-h-0 px-1.5 py-0.5 hover:bg-slate-800 hover:text-white rounded font-mono text-[10px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="Start later (+0.5s)"
                        >+0.5s</button>
                      </div>
                      <div className="flex items-center gap-0.5 bg-slate-950/80 px-1 py-0.5 rounded border border-slate-800/80">
                        <span className="text-slate-500 font-mono mr-0.5">Out</span>
                        <button
                          type="button"
                          onClick={() => nudgeClipEnd(clip.id, -0.5)}
                          aria-label={`End clip ${idx + 1} earlier by 0.5 seconds`}
                          className="min-h-[28px] sm:min-h-0 px-1.5 py-0.5 hover:bg-slate-800 hover:text-white rounded font-mono text-[10px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="End earlier (-0.5s)"
                        >-0.5s</button>
                        <button
                          type="button"
                          onClick={() => nudgeClipEnd(clip.id, 0.5)}
                          aria-label={`End clip ${idx + 1} later by 0.5 seconds`}
                          className="min-h-[28px] sm:min-h-0 px-1.5 py-0.5 hover:bg-slate-800 hover:text-white rounded font-mono text-[10px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title="End later (+0.5s)"
                        >+0.5s</button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Hidden Dual-Deck Audio Players for Seamless Pre-buffering */}
      <audio ref={audioDeckA} className="hidden" preload="auto" />
      <audio ref={audioDeckB} className="hidden" preload="auto" />
    </div>
  );
};
