import React, { useEffect, useRef, useState } from 'react';
import { Check, ExternalLink, Loader } from 'lucide-react';
import {
  EpisodeWorkProgress,
  formatElapsedCompact,
} from '../utils/episodeProgress';

export interface EpisodeProgressBarProps {
  progress: EpisodeWorkProgress;
  episodeTitle?: string;
  variant?: 'card' | 'compact' | 'hero';
  showSteps?: boolean;
  className?: string;
}

interface SmoothState {
  key: string;
  floor: number;
  lastServerPct: number;
  lastAdvanceMs: number;
  mountedAtMs: number;
}

export const EpisodeProgressBar: React.FC<EpisodeProgressBarProps> = ({
  progress,
  episodeTitle,
  variant = 'card',
  showSteps = true,
  className = '',
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const smoothRef = useRef<SmoothState>({
    key: progress.key,
    floor: progress.percent ?? 0,
    lastServerPct: progress.percent ?? 0,
    lastAdvanceMs: Date.now(),
    mountedAtMs: Date.now(),
  });

  // Reset or advance monotonic floor synchronously when phase key or server % updates
  if (smoothRef.current.key !== progress.key) {
    const t = Date.now();
    smoothRef.current = {
      key: progress.key,
      floor: progress.percent ?? 0,
      lastServerPct: progress.percent ?? 0,
      lastAdvanceMs: t,
      mountedAtMs: t,
    };
  } else if (
    typeof progress.percent === 'number' &&
    progress.percent > smoothRef.current.lastServerPct
  ) {
    smoothRef.current.lastServerPct = progress.percent;
    smoothRef.current.floor = Math.max(smoothRef.current.floor, progress.percent);
    smoothRef.current.lastAdvanceMs = Date.now();
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      const t = Date.now();
      const s = smoothRef.current;
      if (typeof progress.percent === 'number' && t - s.lastAdvanceMs >= 3500) {
        const softCeiling = Math.min(95, Math.max(s.lastServerPct + 6, progress.percent));
        if (s.floor < softCeiling) {
          s.floor += 1;
          s.lastAdvanceMs = t;
        }
      }
      setNowMs(t);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [progress.key, progress.percent]);

  const displayPct =
    typeof progress.percent === 'number'
      ? Math.min(99, Math.max(progress.percent, smoothRef.current.floor))
      : null;

  const anchorMs = progress.startedAtMs ?? smoothRef.current.mountedAtMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - anchorMs) / 1000));
  const isDownloading = progress.phase === 'downloading';

  const ariaDescription = `${episodeTitle ? `${episodeTitle}: ` : ''}${progress.stageLabel}${
    displayPct !== null ? ` (${displayPct}%)` : ''
  }`;

  if (variant === 'compact') {
    return (
      <div
        data-testid="episode-progress-bar"
        data-phase={progress.phase}
        className={`mt-2 pt-1.5 border-t border-slate-800/80 space-y-1 ${className}`}
      >
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span
            className={`inline-flex items-center gap-1.5 font-semibold truncate ${
              isDownloading ? 'text-sky-300' : 'text-emerald-300'
            }`}
          >
            <Loader
              size={10}
              className={`animate-spin flex-shrink-0 ${
                isDownloading ? 'text-sky-400' : 'text-emerald-400'
              }`}
            />
            <span className="truncate">
              {isDownloading ? 'Downloading' : 'Transcribing'}
            </span>
          </span>
          <span className="font-mono tabular-nums text-[10.5px] text-slate-300 flex-shrink-0">
            {displayPct !== null ? `${displayPct}%` : 'Live'}
            <span className="text-slate-500"> · {formatElapsedCompact(elapsedSec)}</span>
          </span>
        </div>
        <progress
          className="sp-episode-progress"
          style={{ ['--sp-progress-height' as string]: '0.3125rem' }}
          data-phase={progress.phase}
          max={100}
          value={displayPct ?? undefined}
          aria-label={ariaDescription}
        />
        <p className="text-[10.5px] text-slate-400 truncate leading-tight" role="status" aria-live="polite">
          {progress.stageLabel}
        </p>
      </div>
    );
  }

  if (variant === 'hero') {
    return (
      <div
        data-testid="episode-progress-bar"
        data-phase={progress.phase}
        className={`w-full max-w-md mx-auto p-5 rounded-xl bg-slate-900/95 border ${
          isDownloading ? 'border-sky-500/30' : 'border-emerald-500/30'
        } text-left shadow-xl space-y-3.5 ${className}`}
      >
        <div className="flex items-center justify-between gap-3">
          <span
            className={`inline-flex items-center gap-2 text-xs font-semibold ${
              isDownloading ? 'text-sky-300' : 'text-emerald-300'
            }`}
          >
            <Loader
              size={13}
              className={`animate-spin flex-shrink-0 ${
                isDownloading ? 'text-sky-400' : 'text-emerald-400'
              }`}
            />
            <span>{progress.stepLabel}</span>
          </span>
          <span className="font-mono tabular-nums text-xs font-semibold text-white">
            {displayPct !== null ? `${displayPct}%` : 'Live'}
            <span className="text-slate-400 font-normal"> · {formatElapsedCompact(elapsedSec)}</span>
          </span>
        </div>

        <progress
          className="sp-episode-progress"
          style={{ ['--sp-progress-height' as string]: '0.625rem' }}
          data-phase={progress.phase}
          max={100}
          value={displayPct ?? undefined}
          aria-label={ariaDescription}
        />

        <p className="text-xs text-slate-300 leading-snug" role="status" aria-live="polite">
          {progress.stageLabel}
        </p>

        <div className="pt-2.5 border-t border-slate-800 flex items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                progress.downloadComplete
                  ? 'text-emerald-400'
                  : 'text-sky-300'
              }`}
            >
              {progress.downloadComplete ? (
                <Check size={11} className="text-emerald-400" />
              ) : (
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
              )}
              <span>1. Download Audio</span>
            </span>
            <span className="text-slate-600">→</span>
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                !isDownloading ? 'text-emerald-300' : 'text-slate-500'
              }`}
            >
              {!isDownloading && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              )}
              <span>2. Transcribe &amp; Label Speakers</span>
            </span>
          </div>
          {progress.runUrl && (
            <a
              href={progress.runUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200 transition-colors flex-shrink-0"
            >
              <span>Logs</span>
              <ExternalLink size={10} />
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="episode-progress-bar"
      data-phase={progress.phase}
      className={`mt-2.5 p-2.5 rounded-lg bg-slate-950/85 border ${
        isDownloading ? 'border-sky-500/25' : 'border-emerald-500/25'
      } space-y-2 ${className}`}
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <Loader
            size={12}
            className={`animate-spin flex-shrink-0 ${
              isDownloading ? 'text-sky-400' : 'text-emerald-400'
            }`}
          />
          <span
            className={`font-medium truncate ${
              isDownloading ? 'text-sky-200' : 'text-emerald-200'
            }`}
            role="status"
            aria-live="polite"
          >
            {progress.stageLabel}
          </span>
        </div>
        <div className="flex items-center gap-1.5 font-mono tabular-nums text-[11px] flex-shrink-0">
          {displayPct !== null && (
            <span
              className={`font-semibold ${
                isDownloading ? 'text-sky-300' : 'text-emerald-300'
              }`}
            >
              {displayPct}%
            </span>
          )}
          <span className="text-slate-500">·</span>
          <span className="text-slate-400" title="Elapsed time">
            {formatElapsedCompact(elapsedSec)}
          </span>
          {progress.runUrl && (
            <a
              href={progress.runUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={e => e.stopPropagation()}
              className="ml-1 text-slate-400 hover:text-slate-200 transition-colors"
              title="Open live runner logs"
            >
              <ExternalLink size={11} />
            </a>
          )}
        </div>
      </div>

      <progress
        className="sp-episode-progress"
        data-phase={progress.phase}
        max={100}
        value={displayPct ?? undefined}
        aria-label={ariaDescription}
      />

      {showSteps && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                progress.downloadComplete ? 'text-emerald-400' : 'text-sky-300'
              }`}
            >
              {progress.downloadComplete ? (
                <Check size={11} className="text-emerald-400" />
              ) : (
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
              )}
              <span>{progress.downloadComplete ? '1. Audio Ready' : '1. Downloading Audio'}</span>
            </span>
            <span className="text-slate-600">→</span>
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                !isDownloading ? 'text-emerald-300' : 'text-slate-500'
              }`}
            >
              {!isDownloading && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              )}
              <span>{!isDownloading ? '2. Transcribing & Speakers' : '2. Auto-Transcribe Next'}</span>
            </span>
          </div>
          <span className="text-[10.5px] text-slate-500 hidden sm:inline">Live auto-updating</span>
        </div>
      )}
    </div>
  );
};

export default EpisodeProgressBar;
