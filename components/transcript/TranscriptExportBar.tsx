import React from 'react';
import { Loader, CheckCircle2, AlertCircle, X } from 'lucide-react';

export interface ZipProgress {
  current: number;
  total: number;
  currentTitle: string;
  percent: number;
}

export interface TranscriptExportBarProps {
  speakerZipProgress: ZipProgress | null;
  speakerZipSuccess: string | null;
  setSpeakerZipSuccess: (msg: string | null) => void;
  speakerZipError: string | null;
  setSpeakerZipError: (msg: string | null) => void;
  audioZipProgress: ZipProgress | null;
  audioZipSuccess: string | null;
  setAudioZipSuccess: (msg: string | null) => void;
  audioZipError: string | null;
  setAudioZipError: (msg: string | null) => void;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export const TranscriptExportBar: React.FC<TranscriptExportBarProps> = ({
  speakerZipProgress,
  speakerZipSuccess,
  setSpeakerZipSuccess,
  speakerZipError,
  setSpeakerZipError,
  audioZipProgress,
  audioZipSuccess,
  setAudioZipSuccess,
  audioZipError,
  setAudioZipError,
}) => {
  if (!speakerZipProgress && !speakerZipSuccess && !speakerZipError && !audioZipProgress && !audioZipSuccess && !audioZipError) {
    return null;
  }

  const speakerPct = speakerZipProgress ? clampPercent(speakerZipProgress.percent) : 0;
  const audioPct = audioZipProgress ? clampPercent(audioZipProgress.percent) : 0;

  return (
    <div className="space-y-2 flex-shrink-0 px-4 md:px-8 py-2">
      {/* Speaker Zip Progress Status Bar */}
      {speakerZipProgress && (
        <div
          role="status"
          aria-live="polite"
          className="p-3 bg-emerald-950/70 border border-emerald-500/40 rounded-xl text-xs text-emerald-200 shadow-lg space-y-2"
        >
          <div className="flex items-center justify-between gap-2 font-semibold">
            <span className="flex items-center gap-2 min-w-0">
              <Loader size={13} aria-hidden="true" className="animate-spin text-emerald-400 flex-shrink-0" />
              <span className="truncate">{speakerZipProgress.currentTitle}</span>
            </span>
            <span className="text-emerald-400 font-mono flex-shrink-0">{speakerPct}%</span>
          </div>
          <div
            role="progressbar"
            aria-label={speakerZipProgress.currentTitle || 'Transcript ZIP export progress'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={speakerPct}
            className="w-full bg-slate-900 rounded-full h-1.5 overflow-hidden"
          >
            <div
              className="bg-emerald-500 h-full transition-all duration-200"
              style={{ width: `${speakerPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Speaker Zip Success Banner */}
      {speakerZipSuccess && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-2 p-3 bg-emerald-950/60 border border-emerald-500/30 rounded-xl text-xs text-emerald-200 shadow-md"
        >
          <span className="flex items-center gap-2 font-medium min-w-0">
            <CheckCircle2 size={14} aria-hidden="true" className="text-emerald-400 flex-shrink-0" />
            <span>{speakerZipSuccess}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss transcript export notice"
            onClick={() => setSpeakerZipSuccess(null)}
            className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 text-emerald-400 hover:text-white p-1.5 sm:p-1 rounded cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Speaker Zip Error Banner */}
      {speakerZipError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 p-3 bg-rose-950/60 border border-rose-500/30 rounded-xl text-xs text-rose-200 shadow-md"
        >
          <span className="flex items-center gap-2 font-medium min-w-0">
            <AlertCircle size={14} aria-hidden="true" className="text-rose-400 flex-shrink-0" />
            <span>{speakerZipError}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss transcript export error"
            onClick={() => setSpeakerZipError(null)}
            className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 text-rose-400 hover:text-white p-1.5 sm:p-1 rounded cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Audio Zip Progress Status Bar */}
      {audioZipProgress && (
        <div
          role="status"
          aria-live="polite"
          className="p-3 bg-emerald-950/70 border border-emerald-500/40 rounded-xl text-xs text-emerald-200 shadow-lg space-y-2"
        >
          <div className="flex items-center justify-between gap-2 font-semibold">
            <span className="flex items-center gap-2 min-w-0">
              <Loader size={13} aria-hidden="true" className="animate-spin text-emerald-400 flex-shrink-0" />
              <span className="truncate">{audioZipProgress.currentTitle}</span>
            </span>
            <span className="text-emerald-400 font-mono flex-shrink-0">{audioPct}%</span>
          </div>
          <div
            role="progressbar"
            aria-label={audioZipProgress.currentTitle || 'Audio ZIP export progress'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={audioPct}
            className="w-full bg-slate-900 rounded-full h-1.5 overflow-hidden"
          >
            <div
              className="bg-emerald-500 h-full transition-all duration-300"
              style={{ width: `${audioPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Audio Zip Success Banner */}
      {audioZipSuccess && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-2 p-3 bg-emerald-950/60 border border-emerald-500/30 rounded-xl text-xs text-emerald-200 shadow-md"
        >
          <span className="flex items-center gap-2 font-medium min-w-0">
            <CheckCircle2 size={14} aria-hidden="true" className="text-emerald-400 flex-shrink-0" />
            <span>{audioZipSuccess}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss audio export notice"
            onClick={() => setAudioZipSuccess(null)}
            className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 text-emerald-400 hover:text-white p-1.5 sm:p-1 rounded cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Audio Zip Error Banner */}
      {audioZipError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 p-3 bg-rose-950/60 border border-rose-500/30 rounded-xl text-xs text-rose-200 shadow-md"
        >
          <span className="flex items-center gap-2 font-medium min-w-0">
            <AlertCircle size={14} aria-hidden="true" className="text-rose-400 flex-shrink-0" />
            <span>{audioZipError}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss audio export error"
            onClick={() => setAudioZipError(null)}
            className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 text-rose-400 hover:text-white p-1.5 sm:p-1 rounded cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
};
