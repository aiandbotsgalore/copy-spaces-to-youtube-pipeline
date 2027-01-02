import React, { useEffect, useRef, useState } from 'react';
import {
  Play, Pause, SkipBack, SkipForward, RotateCcw,
  Volume2, Keyboard
} from 'lucide-react';
import { formatClock } from '../utils/sequencePlan';

interface Props {
  isPlaying: boolean;
  currentIndex: number;
  totalClips: number;
  currentClipTitle?: string;
  currentClipSpeaker?: string;
  elapsedSec: number;
  totalSec: number;
  onTogglePlay: () => void;
  onAuditionSolo: () => void;
  onPrev: () => void;
  onNext: () => void;
  onReset: () => void;
  normalizeAudio: boolean;
}

export const FloatingTransportBar: React.FC<Props> = ({
  isPlaying,
  currentIndex,
  totalClips,
  currentClipTitle,
  currentClipSpeaker,
  elapsedSec,
  totalSec,
  onTogglePlay,
  onAuditionSolo,
  onPrev,
  onNext,
  onReset,
}) => {
  const [showShortcuts, setShowShortcuts] = useState(false);
  const shortcutsContainerRef = useRef<HTMLDivElement | null>(null);
  const shortcutsButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!showShortcuts) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (shortcutsContainerRef.current && !shortcutsContainerRef.current.contains(event.target as Node)) {
        setShowShortcuts(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowShortcuts(false);
        shortcutsButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showShortcuts]);

  const safeElapsed = Number.isFinite(elapsedSec) && elapsedSec > 0 ? elapsedSec : 0;
  const safeTotal = Number.isFinite(totalSec) && totalSec > 0 ? totalSec : 0;
  const formattedElapsed = formatClock(safeElapsed);
  const formattedTotal = formatClock(safeTotal);
  const remainingSec = Math.max(0, safeTotal - safeElapsed);
  const formattedRemaining = formatClock(remainingSec);
  const displayIndex = totalClips > 0 ? Math.min(totalClips, Math.max(1, currentIndex + 1)) : 0;

  return (
    <div
      role="region"
      aria-label="Montage transport controls"
      className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:bottom-6 left-1/2 -translate-x-1/2 z-40 max-w-xl w-[calc(100%-1rem)] sm:w-auto shadow-2xl animate-in fade-in slide-in-from-bottom-3 duration-200"
    >
      <div className="bg-slate-900/95 backdrop-blur-xl border border-indigo-500/30 rounded-2xl p-2 px-2.5 sm:p-2.5 sm:px-4 shadow-[0_10px_35px_rgba(0,0,0,0.7)] flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-3 text-xs">
        {/* Playback Controls */}
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {/* Reset / Rewind to 0:00 */}
          <button
            type="button"
            onClick={onReset}
            disabled={totalClips === 0}
            aria-label="Rewind to start"
            className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-25 disabled:cursor-not-allowed transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Rewind to start (Home)"
          >
            <RotateCcw size={14} aria-hidden="true" />
          </button>

          {/* J - Previous Clip / Shuttle Back */}
          <button
            type="button"
            onClick={onPrev}
            disabled={totalClips === 0 || currentIndex <= 0}
            aria-label="Previous clip"
            className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-25 disabled:cursor-not-allowed transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Previous Clip / Shuttle Back (J)"
          >
            <SkipBack size={15} aria-hidden="true" />
          </button>

          {/* Space - Master Play / Pause Reel */}
          <button
            type="button"
            onClick={onTogglePlay}
            disabled={totalClips === 0}
            aria-label={isPlaying ? 'Pause reel' : 'Play reel'}
            className={`flex items-center justify-center gap-1.5 sm:gap-2 min-h-[36px] sm:min-h-0 px-3 sm:px-4 py-2 rounded-xl font-black text-xs whitespace-nowrap shadow-md transition-all active:scale-95 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 ${
              isPlaying
                ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-[0_0_15px_rgba(245,158,11,0.5)]'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-[0_0_15px_rgba(16,185,129,0.4)]'
            }`}
            title="Play/Pause Reel (Spacebar)"
          >
            {isPlaying ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
            <span>{isPlaying ? 'PAUSE' : 'PLAY REEL'}</span>
          </button>

          {/* L - Next Clip / Shuttle Forward */}
          <button
            type="button"
            onClick={onNext}
            disabled={totalClips === 0 || currentIndex >= totalClips - 1}
            aria-label="Next clip"
            className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-25 disabled:cursor-not-allowed transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Next Clip / Shuttle Forward (L)"
          >
            <SkipForward size={15} aria-hidden="true" />
          </button>

          {/* Shift+Space - Audition Clip Solo */}
          <button
            type="button"
            onClick={onAuditionSolo}
            disabled={totalClips === 0}
            aria-label="Audition current clip solo"
            className="inline-flex items-center justify-center gap-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 px-2.5 sm:px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-[11px] border border-slate-700/80 transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Audition Current Clip Solo (Shift+Space)"
          >
            <Volume2 size={13} className="text-indigo-400" aria-hidden="true" />
            <span className="hidden sm:inline">Solo</span>
          </button>
        </div>

        <div className="hidden sm:block h-6 w-px bg-slate-800 shrink-0" aria-hidden="true" />

        {/* Live Sequence Timecode & Clip Info */}
        <div className="flex flex-col flex-1 min-w-0 sm:min-w-[140px]">
          <div className="flex items-center gap-1.5 font-mono text-white text-xs font-bold tabular-nums">
            <span className="text-emerald-400">{formattedElapsed}</span>
            <span className="text-slate-500 font-normal">/ {formattedTotal}</span>
            <span className="text-[10px] text-slate-400 font-normal">(-{formattedRemaining})</span>
          </div>
          <div
            className="text-[11px] text-slate-400 truncate max-w-[200px]"
            title={currentClipTitle || undefined}
          >
            {totalClips > 0 ? (
              <span>
                <strong className="text-indigo-300">#{displayIndex}/{totalClips}</strong>
                {currentClipSpeaker ? ` • ${currentClipSpeaker}` : ''}
              </span>
            ) : (
              <span>Empty Sequence</span>
            )}
          </div>
        </div>

        {/* Shortcuts Cheat Sheet Trigger */}
        <div ref={shortcutsContainerRef} className="relative shrink-0">
          <button
            ref={shortcutsButtonRef}
            type="button"
            onClick={() => setShowShortcuts(prev => !prev)}
            aria-label="Toggle keyboard shortcuts"
            aria-expanded={showShortcuts}
            aria-controls="montage-hotkeys-popover"
            aria-haspopup="dialog"
            className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Keyboard shortcuts (Space, Shift+Space, J/K/L)"
          >
            <Keyboard size={15} aria-hidden="true" />
          </button>

          {showShortcuts && (
            <div
              id="montage-hotkeys-popover"
              role="dialog"
              aria-label="Keyboard shortcuts"
              className="absolute bottom-full right-0 mb-3 w-64 max-w-[calc(100vw-2rem)] bg-slate-900 border border-slate-700 rounded-xl p-3 shadow-2xl text-slate-300 text-[11px] space-y-1.5 z-50"
            >
              <div className="font-bold text-white text-xs border-b border-slate-800 pb-1 mb-1 flex items-center justify-between">
                <span>Tactile Hotkeys</span>
                <span className="text-[10px] text-slate-400 font-mono">Montage Studio</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="font-mono text-indigo-300 font-bold bg-slate-800 px-1.5 py-0.5 rounded shrink-0">Space</span>
                <span className="text-right">Play / Pause Reel</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="font-mono text-indigo-300 font-bold bg-slate-800 px-1.5 py-0.5 rounded shrink-0">Shift + Space</span>
                <span className="text-right">Audition Current Clip</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="font-mono text-indigo-300 font-bold bg-slate-800 px-1.5 py-0.5 rounded shrink-0">J / K / L</span>
                <span className="text-right">Shuttle: Prev / Pause / Next</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="font-mono text-indigo-300 font-bold bg-slate-800 px-1.5 py-0.5 rounded shrink-0">← / →</span>
                <span className="text-right">Navigate Timeline Clips</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
