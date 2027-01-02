import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  X,
  Music,
  RotateCcw,
  RotateCw,
  Volume2,
  Volume1,
  VolumeX,
  Download,
  Gauge,
  Loader2,
  AlertCircle
} from 'lucide-react';
import { usePlayerControls, usePlayerTime } from '../contexts/PlayerContext';

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

const SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

const PlayerBarClockText: React.FC<{ durationLabel?: string; isBuffering: boolean }> = ({ durationLabel, isBuffering }) => {
  const { currentTime, duration } = usePlayerTime();
  return (
    <p className="text-[11px] text-slate-400 truncate flex items-center gap-1.5 mt-0.5">
      <span>{formatTime(currentTime)}</span>
      <span className="text-slate-500">/</span>
      <span>{formatTime(duration)}</span>
      {durationLabel && (
        <>
          <span className="text-slate-500">•</span>
          <span className="text-indigo-300/80">{durationLabel}</span>
        </>
      )}
      {isBuffering && (
        <>
          <span className="text-slate-500">•</span>
          <span className="text-amber-400 animate-pulse font-medium">Buffering...</span>
        </>
      )}
    </p>
  );
};

const PlayerBarScrubber: React.FC<{ onSeek: (t: number) => void }> = ({ onSeek }) => {
  const { currentTime, duration } = usePlayerTime();
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const safeCurrentTime =
    Number.isFinite(currentTime) && currentTime > 0
      ? Math.min(currentTime, safeDuration)
      : 0;
  return (
    <div className="w-full flex items-center gap-2.5">
      <span className="text-[11px] text-slate-400 w-12 text-right tabular-nums flex-shrink-0">
        {formatTime(safeCurrentTime)}
      </span>
      <input
        type="range"
        min={0}
        max={safeDuration}
        step="any"
        value={safeCurrentTime}
        disabled={safeDuration <= 0}
        onChange={e => onSeek(Number(e.target.value))}
        className="flex-1 h-2 md:h-1.5 accent-indigo-500 hover:accent-indigo-400 bg-slate-800 rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        aria-label="Seek time"
      />
      <span className="text-[11px] text-slate-400 w-12 tabular-nums flex-shrink-0">
        {formatTime(safeDuration)}
      </span>
    </div>
  );
};

const PlayerBar: React.FC = () => {
  const {
    current,
    isPlaying,
    playbackState,
    playerError,
    playbackRate,
    volume,
    isMuted,
    togglePlay,
    seek,
    skip,
    setPlaybackRate,
    setVolume,
    toggleMute,
    close
  } = usePlayerControls();

  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showVolumeSlider, setShowVolumeSlider] = useState(false);
  const speedContainerRef = useRef<HTMLDivElement | null>(null);
  const speedButtonRef = useRef<HTMLButtonElement | null>(null);
  const speedItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const speedFocusTargetRef = useRef<'selected' | 'first' | 'last' | null>(null);

  useEffect(() => {
    if (!current) {
      setShowSpeedMenu(false);
      setShowVolumeSlider(false);
    }
  }, [current]);

  useEffect(() => {
    if (!showSpeedMenu) return;

    const target = speedFocusTargetRef.current;
    speedFocusTargetRef.current = null;
    if (target) {
      const idx =
        target === 'first'
          ? 0
          : target === 'last'
          ? SPEED_OPTIONS.length - 1
          : Math.max(0, SPEED_OPTIONS.indexOf(playbackRate));
      speedItemRefs.current[idx]?.focus();
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (speedContainerRef.current && !speedContainerRef.current.contains(event.target as Node)) {
        setShowSpeedMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowSpeedMenu(false);
        speedButtonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showSpeedMenu, playbackRate]);

  const handleSpeedTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (showSpeedMenu) {
        speedItemRefs.current[0]?.focus();
      } else {
        speedFocusTargetRef.current = 'first';
        setShowSpeedMenu(true);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (showSpeedMenu) {
        speedItemRefs.current[SPEED_OPTIONS.length - 1]?.focus();
      } else {
        speedFocusTargetRef.current = 'last';
        setShowSpeedMenu(true);
      }
    }
  };

  const handleSpeedMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const count = SPEED_OPTIONS.length;
    const focusedIdx = speedItemRefs.current.findIndex(el => el === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = focusedIdx >= 0 ? (focusedIdx + 1) % count : 0;
      speedItemRefs.current[next]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = focusedIdx >= 0 ? (focusedIdx - 1 + count) % count : count - 1;
      speedItemRefs.current[prev]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      speedItemRefs.current[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      speedItemRefs.current[count - 1]?.focus();
    } else if (event.key === 'Tab') {
      setShowSpeedMenu(false);
    }
  };

  if (!current) return null;

  return (
    <div
      role="region"
      aria-label="Audio player"
      data-component="player-bar"
      data-state={playbackState}
      className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom))] md:bottom-0 left-0 right-0 md:left-64 z-40 bg-slate-950/95 backdrop-blur-md border-t border-slate-800/80 px-3 py-2 md:px-4 md:py-2.5 shadow-2xl transition-all"
    >
      <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-2 md:gap-3">
        
        {/* Left: Track Info (+ quick Close on phones) */}
        <div className="flex items-center gap-2.5 md:gap-3 min-w-0 w-full md:w-1/4">
          <div className="flex-shrink-0 w-8 h-8 md:w-9 md:h-9 flex items-center justify-center bg-indigo-600/20 border border-indigo-500/30 rounded-xl text-indigo-400 shadow-inner">
            <Music size={15} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-white truncate" title={current.title}>
              {current.title}
            </p>
            {playbackState === 'error' ? (
              <p
                role="alert"
                className="text-[11px] text-rose-400 truncate flex items-center gap-1 mt-0.5"
                title={playerError || undefined}
              >
                <AlertCircle size={11} className="shrink-0" aria-hidden="true" />
                <span>{playerError || 'Playback error. Click play to retry.'}</span>
              </p>
            ) : (
              <PlayerBarClockText durationLabel={current.durationLabel} isBuffering={playbackState === 'buffering'} />
            )}
          </div>
          <div className="flex md:hidden items-center gap-1 shrink-0">
            {current.audioUrl && (
              <a
                href={current.audioUrl}
                download
                className="inline-flex items-center justify-center min-w-[40px] min-h-[40px] text-slate-400 hover:text-emerald-400 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                aria-label="Download audio"
              >
                <Download size={16} aria-hidden="true" />
              </a>
            )}
            <button
              type="button"
              onClick={close}
              className="inline-flex items-center justify-center min-w-[40px] min-h-[40px] text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              aria-label="Close player"
            >
              <X size={17} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Center: Controls & Scrubber */}
        <div className="flex-1 w-full md:max-w-2xl flex flex-col items-center gap-1.5">
          {/* Controls row */}
          <div className="flex items-center gap-2.5 sm:gap-3">
            {/* Skip Back 15s */}
            <button
              type="button"
              onClick={() => skip(-15)}
              className="group relative inline-flex items-center justify-center min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 p-2 text-slate-400 hover:text-white hover:bg-slate-800/70 rounded-full transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Skip back 15 seconds (Left Arrow)"
              aria-label="Skip back 15 seconds"
            >
              <RotateCcw size={16} aria-hidden="true" />
              <span
                aria-hidden="true"
                className="absolute bottom-0 right-0 text-[10px] leading-none font-bold text-slate-400 group-hover:text-indigo-300"
              >
                15
              </span>
            </button>

            {/* Play / Pause */}
            <button
              type="button"
              onClick={togglePlay}
              data-state={playbackState}
              data-agent-action="toggle-play"
              className={`w-10 h-10 flex items-center justify-center rounded-full text-white shadow-lg transition-all hover:scale-105 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 ${
                playbackState === 'error' ? 'bg-rose-600 hover:bg-rose-500' : 'bg-indigo-600 hover:bg-indigo-500'
              }`}
              aria-label={
                playbackState === 'loading' || playbackState === 'buffering'
                  ? 'Buffering audio'
                  : isPlaying
                  ? 'Pause'
                  : 'Play (Space)'
              }
              title={
                playbackState === 'error'
                  ? (playerError || 'Playback failed. Click to retry.')
                  : playbackState === 'loading' || playbackState === 'buffering'
                  ? 'Buffering audio stream...'
                  : isPlaying
                  ? 'Pause (Space)'
                  : 'Play (Space)'
              }
            >
              {playbackState === 'loading' || playbackState === 'buffering' ? (
                <Loader2 size={18} className="animate-spin text-white" aria-hidden="true" />
              ) : playbackState === 'error' ? (
                <AlertCircle size={18} className="text-white" aria-hidden="true" />
              ) : isPlaying ? (
                <Pause size={18} aria-hidden="true" />
              ) : (
                <Play size={18} className="translate-x-0.5" aria-hidden="true" />
              )}
            </button>

            {/* Skip Ahead 15s */}
            <button
              type="button"
              onClick={() => skip(15)}
              className="group relative inline-flex items-center justify-center min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 p-2 text-slate-400 hover:text-white hover:bg-slate-800/70 rounded-full transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Skip ahead 15 seconds (Right Arrow)"
              aria-label="Skip ahead 15 seconds"
            >
              <RotateCw size={16} aria-hidden="true" />
              <span
                aria-hidden="true"
                className="absolute bottom-0 right-0 text-[10px] leading-none font-bold text-slate-400 group-hover:text-indigo-300"
              >
                15
              </span>
            </button>

            {/* Playback Speed Selector */}
            <div ref={speedContainerRef} className="relative ml-1 sm:ml-2">
              <button
                ref={speedButtonRef}
                type="button"
                onClick={() => {
                  setShowSpeedMenu(prev => {
                    const next = !prev;
                    if (next) speedFocusTargetRef.current = 'selected';
                    return next;
                  });
                }}
                onKeyDown={handleSpeedTriggerKeyDown}
                aria-label={`Playback speed: ${playbackRate}x`}
                aria-haspopup="menu"
                aria-expanded={showSpeedMenu}
                aria-controls="player-speed-menu"
                className="min-h-[36px] md:min-h-0 px-2.5 md:px-2 py-1 text-[11px] font-semibold bg-slate-900 hover:bg-slate-800 text-indigo-300 border border-slate-800 hover:border-slate-700 rounded-lg transition-colors flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Playback Speed"
              >
                <Gauge size={12} aria-hidden="true" />
                <span>{playbackRate}x</span>
              </button>

              {showSpeedMenu && (
                <div
                  id="player-speed-menu"
                  role="menu"
                  aria-label="Playback speed options"
                  onKeyDown={handleSpeedMenuKeyDown}
                  className="absolute bottom-full mb-2 left-1/2 -translate-x-1/2 bg-slate-900 border border-slate-800 rounded-xl p-1 shadow-2xl flex flex-col gap-0.5 z-50 min-w-[84px]"
                >
                  {SPEED_OPTIONS.map((rate, idx) => (
                    <button
                      key={rate}
                      ref={el => {
                        speedItemRefs.current[idx] = el;
                      }}
                      type="button"
                      role="menuitemradio"
                      aria-checked={playbackRate === rate}
                      tabIndex={-1}
                      onClick={() => {
                        setPlaybackRate(rate);
                        setShowSpeedMenu(false);
                        speedButtonRef.current?.focus();
                      }}
                      className={`min-h-[36px] md:min-h-0 px-3 py-1.5 md:py-1 text-xs rounded-lg text-center font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                        playbackRate === rate
                          ? 'bg-indigo-600 text-white font-bold'
                          : 'text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {rate}x
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Time Scrubber */}
          <PlayerBarScrubber onSeek={seek} />
        </div>

        {/* Right: Volume & Actions (Desktop — mobile puts Download & Close inline with title above) */}
        <div className="hidden md:flex items-center justify-end gap-2 w-full md:w-1/4">
          {/* Volume Control */}
          <div
            className="relative flex items-center gap-1.5"
            onMouseEnter={() => setShowVolumeSlider(true)}
            onMouseLeave={() => setShowVolumeSlider(false)}
            onFocus={() => setShowVolumeSlider(true)}
            onBlur={e => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setShowVolumeSlider(false);
              }
            }}
          >
            <button
              type="button"
              onClick={toggleMute}
              className="p-2 text-slate-400 hover:text-white hover:bg-slate-900 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title={isMuted ? 'Unmute (M)' : 'Mute (M)'}
              aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
            >
              {isMuted || volume === 0 ? (
                <VolumeX size={16} className="text-rose-400" aria-hidden="true" />
              ) : volume < 0.5 ? (
                <Volume1 size={16} aria-hidden="true" />
              ) : (
                <Volume2 size={16} aria-hidden="true" />
              )}
            </button>

            {/* Volume slider */}
            <div
              className={`transition-all duration-200 flex items-center ${
                showVolumeSlider ? 'opacity-100 w-16' : 'opacity-0 w-0 pointer-events-none'
              }`}
            >
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={e => setVolume(parseFloat(e.target.value))}
                className="w-16 h-1 accent-indigo-500 bg-slate-800 rounded-lg cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                aria-label="Volume slider"
              />
            </div>
          </div>

          {/* Download Audio */}
          {current.audioUrl && (
            <a
              href={current.audioUrl}
              download
              className="p-2 text-slate-400 hover:text-emerald-400 hover:bg-slate-900 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Download Audio File"
              aria-label="Download audio"
            >
              <Download size={16} aria-hidden="true" />
            </a>
          )}

          {/* Close Player */}
          <button
            type="button"
            onClick={close}
            className="p-2 text-slate-400 hover:text-slate-300 hover:bg-slate-900 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            aria-label="Close player"
            title="Close Player"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

      </div>
    </div>
  );
};

export default PlayerBar;
