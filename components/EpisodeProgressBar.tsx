import React, { useEffect, useRef, useState } from 'react';
import { Check, ExternalLink, Loader } from 'lucide-react';
import {
  CloudPipelineStage,
  EpisodeWorkProgress,
  formatElapsedCompact,
} from '../utils/episodeProgress';

const CLOUD_PIPELINE_STEPS: Array<{ key: CloudPipelineStage; label: string }> = [
  { key: 'queued', label: 'Queued' },
  { key: 'downloading', label: 'Downloading' },
  { key: 'splitting', label: 'Splitting' },
  { key: 'transcribing', label: 'Transcribing' },
  { key: 'ready', label: 'Ready' },
];

function cloudStageIndex(stage: CloudPipelineStage): number {
  if (stage === 'live_wait') return 0;
  return CLOUD_PIPELINE_STEPS.findIndex(s => s.key === stage);
}

const CloudStageTrail: React.FC<{ stage: CloudPipelineStage; isLiveWait: boolean }> = ({
  stage,
  isLiveWait,
}) => {
  const activeIdx = cloudStageIndex(stage);
  return (
    <ol className="flex items-center gap-1.5 flex-wrap text-[11px]" aria-label="Pipeline stage progress">
      {CLOUD_PIPELINE_STEPS.map((step, idx) => {
        const done = idx < activeIdx;
        const active = idx === activeIdx;
        return (
          <li
            key={step.key}
            aria-current={active ? 'step' : undefined}
            className="inline-flex items-center gap-1.5"
          >
            {idx > 0 && <span className="text-slate-600" aria-hidden="true">→</span>}
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                done
                  ? 'text-emerald-400'
                  : active
                    ? isLiveWait
                      ? 'text-amber-300'
                      : step.key === 'transcribing'
                        ? 'text-emerald-300'
                        : 'text-sky-300'
                    : 'text-slate-500'
              }`}
            >
              {done ? (
                <Check size={10} className="text-emerald-400" aria-hidden="true" />
              ) : active ? (
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full animate-pulse ${
                    isLiveWait
                      ? 'bg-amber-400'
                      : step.key === 'transcribing'
                        ? 'bg-emerald-400'
                        : 'bg-sky-400'
                  }`}
                />
              ) : null}
              <span>{active && isLiveWait ? 'Live Wait' : step.label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
};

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
  const serverPercent =
    typeof progress.percent === 'number' && Number.isFinite(progress.percent)
      ? Math.max(0, Math.min(99, progress.percent))
      : null;

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const smoothRef = useRef<SmoothState>({
    key: progress.key,
    floor: serverPercent ?? 0,
    lastServerPct: serverPercent ?? 0,
    lastAdvanceMs: Date.now(),
    mountedAtMs: Date.now(),
  });

  // Reset or advance monotonic floor synchronously when phase key or server % updates
  if (smoothRef.current.key !== progress.key) {
    const t = Date.now();
    smoothRef.current = {
      key: progress.key,
      floor: serverPercent ?? 0,
      lastServerPct: serverPercent ?? 0,
      lastAdvanceMs: t,
      mountedAtMs: t,
    };
  } else if (serverPercent !== null && serverPercent > smoothRef.current.lastServerPct) {
    smoothRef.current.lastServerPct = serverPercent;
    smoothRef.current.floor = Math.max(smoothRef.current.floor, serverPercent);
    smoothRef.current.lastAdvanceMs = Date.now();
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      const t = Date.now();
      const s = smoothRef.current;
      if (serverPercent !== null && t - s.lastAdvanceMs >= 3500) {
        const softCeiling = Math.min(95, Math.max(s.lastServerPct + 6, serverPercent));
        if (s.floor < softCeiling) {
          s.floor += 1;
          s.lastAdvanceMs = t;
        }
      }
      setNowMs(t);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [progress.key, serverPercent]);

  const displayPct =
    serverPercent !== null
      ? Math.min(99, Math.max(serverPercent, smoothRef.current.floor))
      : null;

  const anchorMs =
    typeof progress.startedAtMs === 'number' && Number.isFinite(progress.startedAtMs)
      ? progress.startedAtMs
      : smoothRef.current.mountedAtMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - anchorMs) / 1000));
  const isDownloading = progress.phase === 'downloading';
  const isLiveWait = Boolean(progress.liveWait);
  const visualPhase = isLiveWait ? 'live_wait' : progress.phase;
  const accentText = isLiveWait
    ? 'text-amber-300'
    : isDownloading
      ? 'text-sky-300'
      : 'text-emerald-300';
  const accentIcon = isLiveWait
    ? 'text-amber-400'
    : isDownloading
      ? 'text-sky-400'
      : 'text-emerald-400';
  const accentBorder = isLiveWait
    ? 'border-amber-500/30'
    : isDownloading
      ? 'border-sky-500/25'
      : 'border-emerald-500/25';
  const compactLabel = isLiveWait
    ? 'Waiting (Live)'
    : progress.cloudStage === 'queued'
      ? 'Queued'
      : progress.cloudStage === 'splitting'
        ? 'Splitting'
        : isDownloading
          ? 'Downloading'
          : 'Transcribing';

  const ariaDescription = `${episodeTitle ? `${episodeTitle}: ` : ''}${progress.stageLabel}${
    displayPct !== null ? ` (${displayPct}%)` : ''
  }`;

  if (variant === 'compact') {
    return (
      <div
        data-testid="episode-progress-bar"
        data-phase={visualPhase}
        className={`mt-2 pt-1.5 border-t border-slate-800/80 space-y-1 ${className}`}
      >
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className={`inline-flex items-center gap-1.5 font-semibold truncate ${accentText}`}>
            <Loader size={10} className={`animate-spin flex-shrink-0 ${accentIcon}`} aria-hidden="true" />
            <span className="truncate">{compactLabel}</span>
          </span>
          <span className="font-mono tabular-nums text-[10.5px] text-slate-300 flex-shrink-0">
            {displayPct !== null ? `${displayPct}%` : isLiveWait ? 'Waiting' : 'Live'}
            <span className="text-slate-500"> · {formatElapsedCompact(elapsedSec)}</span>
          </span>
        </div>
        <progress
          className="sp-episode-progress"
          style={{ ['--sp-progress-height' as string]: '0.3125rem' }}
          data-phase={visualPhase}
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
        data-phase={visualPhase}
        className={`w-full max-w-md mx-auto p-5 rounded-xl bg-slate-900/95 border ${accentBorder} text-left shadow-xl space-y-3.5 ${className}`}
      >
        <div className="flex items-center justify-between gap-3">
          <span className={`inline-flex items-center gap-2 text-xs font-semibold ${accentText}`}>
            <Loader size={13} className={`animate-spin flex-shrink-0 ${accentIcon}`} aria-hidden="true" />
            <span>{progress.stepLabel}</span>
          </span>
          <span className="font-mono tabular-nums text-xs font-semibold text-white">
            {displayPct !== null ? `${displayPct}%` : isLiveWait ? 'Waiting' : 'Live'}
            <span className="text-slate-400 font-normal"> · {formatElapsedCompact(elapsedSec)}</span>
          </span>
        </div>

        <progress
          className="sp-episode-progress"
          style={{ ['--sp-progress-height' as string]: '0.625rem' }}
          data-phase={visualPhase}
          max={100}
          value={displayPct ?? undefined}
          aria-label={ariaDescription}
        />

        <p className="text-xs text-slate-300 leading-snug" role="status" aria-live="polite">
          {progress.stageLabel}
        </p>

        <div className="pt-2.5 border-t border-slate-800 flex items-center justify-between gap-2 flex-wrap text-[11px]">
          {progress.cloudStage ? (
            <CloudStageTrail stage={progress.cloudStage} isLiveWait={isLiveWait} />
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  progress.downloadComplete
                    ? 'text-emerald-400'
                    : 'text-sky-300'
                }`}
              >
                {progress.downloadComplete ? (
                  <Check size={11} className="text-emerald-400" aria-hidden="true" />
                ) : (
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" aria-hidden="true" />
                )}
                <span>1. Download Audio</span>
              </span>
              <span className="text-slate-600" aria-hidden="true">→</span>
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  !isDownloading ? 'text-emerald-300' : 'text-slate-500'
                }`}
              >
                {!isDownloading && (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
                )}
                <span>2. Transcribe &amp; Label Speakers</span>
              </span>
            </div>
          )}
          {progress.runUrl && (
            <a
              href={progress.runUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open live runner logs"
              className="inline-flex items-center gap-1 min-h-[32px] sm:min-h-0 px-1.5 sm:px-0 -mr-1.5 sm:mr-0 text-slate-400 hover:text-slate-200 transition-colors flex-shrink-0"
            >
              <span>Logs</span>
              <ExternalLink size={10} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="episode-progress-bar"
      data-phase={visualPhase}
      className={`mt-2.5 p-2.5 rounded-lg bg-slate-950/85 border ${accentBorder} space-y-2 ${className}`}
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <Loader size={12} className={`animate-spin flex-shrink-0 ${accentIcon}`} aria-hidden="true" />
          <span
            className={`font-medium truncate ${
              isLiveWait ? 'text-amber-200' : isDownloading ? 'text-sky-200' : 'text-emerald-200'
            }`}
            role="status"
            aria-live="polite"
          >
            {progress.stageLabel}
          </span>
        </div>
        <div className="flex items-center gap-1.5 font-mono tabular-nums text-[11px] flex-shrink-0">
          {displayPct !== null && (
            <span className={`font-semibold ${accentText}`}>{displayPct}%</span>
          )}
          <span className="text-slate-500" aria-hidden="true">·</span>
          <span className="text-slate-400" title="Elapsed time">
            {formatElapsedCompact(elapsedSec)}
          </span>
          {progress.runUrl && (
            <a
              href={progress.runUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={e => e.stopPropagation()}
              aria-label="Open live runner logs"
              className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 -my-1.5 -mr-1.5 sm:my-0 sm:mr-0 sm:ml-1 rounded text-slate-400 hover:text-slate-200 transition-colors"
              title="Open live runner logs"
            >
              <ExternalLink size={11} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>

      <progress
        className="sp-episode-progress"
        data-phase={visualPhase}
        max={100}
        value={displayPct ?? undefined}
        aria-label={ariaDescription}
      />

      {showSteps && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
          {progress.cloudStage ? (
            <CloudStageTrail stage={progress.cloudStage} isLiveWait={isLiveWait} />
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  progress.downloadComplete ? 'text-emerald-400' : 'text-sky-300'
                }`}
              >
                {progress.downloadComplete ? (
                  <Check size={11} className="text-emerald-400" aria-hidden="true" />
                ) : (
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" aria-hidden="true" />
                )}
                <span>{progress.downloadComplete ? '1. Audio Ready' : '1. Downloading Audio'}</span>
              </span>
              <span className="text-slate-600" aria-hidden="true">→</span>
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  !isDownloading ? 'text-emerald-300' : 'text-slate-500'
                }`}
              >
                {!isDownloading && (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
                )}
                <span>{!isDownloading ? '2. Transcribing & Speakers' : '2. Auto-Transcribe Next'}</span>
              </span>
            </div>
          )}
          <span className="text-[10.5px] text-slate-500 hidden sm:inline">
            {isLiveWait ? 'Checks every 5m' : 'Live auto-updating'}
          </span>
        </div>
      )}
    </div>
  );
};

export default EpisodeProgressBar;
