import React from 'react';
import {
  AlertTriangle, Play, Pause, Check, Plus
} from 'lucide-react';
import { MontageClipItem } from '../../contexts/MontageContext';
import { categoryDotClass } from '../../utils/uiTokens';

export interface CandidateClipCardProps {
  clip: MontageClipItem;
  isHardExcluded: boolean;
  isExcluded: boolean;
  isAlreadyInTimeline: boolean;
  isSoloPlaying: boolean;
  hasFailed?: boolean;
  onPlaySolo: (clip: MontageClipItem) => void;
  onToggleBlacklist: (quoteIdOrId: string) => void;
  onAddClip: (clip: MontageClipItem) => void;
}

export const CandidateClipCard: React.FC<CandidateClipCardProps> = ({
  clip,
  isHardExcluded,
  isExcluded,
  isAlreadyInTimeline,
  isSoloPlaying,
  hasFailed,
  onPlaySolo,
  onToggleBlacklist,
  onAddClip,
}) => {
  return (
    <div
      draggable={!isHardExcluded}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/spacepipe-clip', JSON.stringify(clip));
        e.dataTransfer.effectAllowed = 'copy';
      }}
      className={`p-4 rounded-xl border transition-all ${
        !isHardExcluded ? 'cursor-grab active:cursor-grabbing' : ''
      } ${
        isExcluded
          ? 'bg-rose-950/20 border-rose-500/30'
          : isAlreadyInTimeline
          ? 'bg-slate-900/60 border-indigo-500/30'
          : 'bg-slate-900/90 border-slate-800/90 hover:border-slate-700'
      }`}
    >
      {/* Hard Exclude Editorial Alert if present */}
      {isHardExcluded && (
        <div role="alert" className="mb-2.5 px-3 py-1.5 rounded-lg bg-rose-500/15 border border-rose-500/30 flex items-center gap-2 text-rose-300 text-xs font-semibold">
          <AlertTriangle size={14} className="flex-shrink-0" aria-hidden="true" />
          <span>
            {__PUBLIC_BUILD__
              ? 'Excluded from automatic reel sequences.'
              : 'MANDATORY EXCLUSION: Strictly excluded from montage sequences by Editorial Charter.'}
          </span>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          {clip.quoteId && (
            <span className="font-mono text-[11px] text-slate-400">
              {clip.quoteId}
            </span>
          )}
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-800 text-slate-300">
            <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${categoryDotClass(clip.category)}`} aria-hidden="true" />
            {clip.category || 'Excerpt'}
          </span>
          <span className="text-xs text-slate-400 truncate max-w-[180px]">
            {clip.speaker}
          </span>
        </div>

        {/* Status Badges */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {clip.status === 'EXISTS' && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400" title="Asset exists in cloud release library">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
              In library
            </span>
          )}
          {clip.status === 'READY_FOR_EXTRACTION' && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400" title="Timecode boundaries aligned for cloud slicing">
              <span className="w-1.5 h-1.5 rounded-full bg-slate-500" aria-hidden="true" />
              Ready to extract
            </span>
          )}
          {clip.status === 'SOURCE_NOT_AVAILABLE' && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400" title="Source recording outside available archive pool">
              <span className="w-1.5 h-1.5 rounded-full bg-rose-400" aria-hidden="true" />
              Source not available
            </span>
          )}
          {isExcluded && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
              <span className="w-1.5 h-1.5 rounded-full bg-rose-400" aria-hidden="true" />
              Excluded
            </span>
          )}
        </div>
      </div>

      {/* Quote Text */}
      <p className="text-sm text-slate-100 leading-relaxed mb-3 break-words">
        &ldquo;{clip.quote}&rdquo;
      </p>

      {/* Footer: Source Space, Duration, Actions */}
      <div className="pt-2.5 border-t border-slate-800/80 flex items-center justify-between gap-3 flex-wrap text-xs">
        <div className="text-[11px] text-slate-400 truncate max-w-full sm:max-w-[240px]" title={clip.sourceTitle}>
          <span className="text-slate-400">Source:</span> {clip.sourceTitle}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Instant streaming playback button */}
          {clip.audioUrl ? (
            <button
              type="button"
              onClick={() => onPlaySolo(clip)}
              aria-pressed={isSoloPlaying}
              aria-label={isSoloPlaying ? `Pause preview of ${clip.speaker}` : `Stream preview of ${clip.speaker}`}
              className={`flex items-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-lg text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 ${
                isSoloPlaying
                  ? 'bg-indigo-600 text-white border-indigo-500'
                  : 'bg-transparent hover:bg-slate-800 text-slate-300 border-transparent'
              }`}
              title="Stream preview directly from cloud storage"
            >
              {isSoloPlaying ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
              <span>{isSoloPlaying ? 'Pause' : 'Stream'}</span>
            </button>
          ) : hasFailed ? (
            <span className="px-2 py-1 rounded-lg bg-amber-500/15 text-amber-400 border border-amber-500/30 text-[11px] font-semibold">
              Stream Offline
            </span>
          ) : null}

          {/* Exclude toggle button */}
          {!isHardExcluded && (
            <button
              type="button"
              onClick={() => onToggleBlacklist(clip.quoteId || clip.id)}
              aria-pressed={isExcluded}
              aria-label={isExcluded ? `Include ${clip.speaker} clip in reel` : `Exclude ${clip.speaker} clip from reel`}
              className={`px-2.5 py-2 sm:py-1.5 rounded-lg text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 ${
                isExcluded
                  ? 'bg-transparent text-rose-300 border-rose-500/40 hover:bg-rose-500/10'
                  : 'bg-transparent hover:bg-slate-800 text-slate-300 hover:text-rose-300 border-transparent'
              }`}
              title={__PUBLIC_BUILD__ ? 'Exclude clip from automatic reels' : 'Exclude quote from automatic montage sequences'}
            >
              {isExcluded ? 'Include' : 'Exclude'}
            </button>
          )}

          {/* Add to timeline button */}
          <button
            type="button"
            onClick={() => onAddClip(clip)}
            disabled={isHardExcluded || isAlreadyInTimeline}
            aria-label={isAlreadyInTimeline ? `${clip.speaker} clip already in reel` : `Add ${clip.speaker} clip to reel`}
            className={`flex items-center gap-1.5 px-3.5 py-2 sm:py-1.5 rounded-lg text-xs font-bold transition-all shadow-sm cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 ${
              isAlreadyInTimeline
                ? 'bg-transparent text-emerald-400 border border-slate-800'
                : isHardExcluded
                ? 'bg-rose-950/40 text-slate-400 border border-rose-900/30'
                : 'bg-indigo-600 hover:bg-indigo-500 text-white'
            }`}
          >
            {isAlreadyInTimeline ? (
              <>
                <Check size={12} aria-hidden="true" />
                <span>In reel</span>
              </>
            ) : (
              <>
                <Plus size={12} aria-hidden="true" />
                <span>Add to reel</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CandidateClipCard;
