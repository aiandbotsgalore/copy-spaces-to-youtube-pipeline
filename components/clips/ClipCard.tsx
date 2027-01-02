import React from 'react';
import {
  Play,
  Pause,
  Clock,
  User,
  Radio,
  Copy,
  Check,
  Download,
  Video,
  Film,
} from 'lucide-react';
import { ClipItem } from '../../utils/contracts/clipCatalog';
import { getClipRecordedDate } from '../../utils/dates';
import {
  formatClipTimestamp,
  formatEpisodeTitle,
  getAudioUrl,
  getCategoryColor,
  getClipKey,
  normalizeCategory,
} from './clipUtils';

export interface ClipCardProps {
  clip: ClipItem;
  idx: number;
  isThisPlaying: boolean;
  viewMode: 'grouped' | 'grid' | 'list';
  copiedId: string | null;
  onPlay: (clip: ClipItem) => void;
  onCopyQuote: (clipId: string, text: string) => void;
  onOpenAvatarModal?: (clip: ClipItem) => void;
  onOpenShortModal?: (clip: ClipItem) => void;
}

export const ClipCard: React.FC<ClipCardProps> = ({
  clip,
  idx,
  isThisPlaying,
  viewMode,
  copiedId,
  onPlay,
  onCopyQuote,
  onOpenAvatarModal,
  onOpenShortModal,
}) => {
  const catColor = getCategoryColor(clip.category);
  const rawScore = clip.viral_score;
  const hasScore = typeof rawScore === 'number' && Number.isFinite(rawScore);
  const starsCount = Math.min(5, Math.max(1, Math.round((hasScore && rawScore > 0 ? rawScore : 8) / 2)));
  const durationLabel = typeof clip.duration === 'number' && Number.isFinite(clip.duration) && clip.duration > 0
    ? `${clip.duration.toFixed(0)}s`
    : 'Clip';
  const audioUrl = getAudioUrl(clip);
  const clipKey = getClipKey(clip);
  const isCopied = copiedId === clipKey;

  return (
    <div
      key={clipKey || `${clip.title}-${idx}`}
      className={`p-5 rounded-xl border transition-all flex flex-col justify-between relative group ${
        isThisPlaying
          ? 'bg-slate-900/95 border-indigo-500/70 shadow-xl ring-1 ring-indigo-500/50'
          : 'bg-slate-900/70 border-slate-800/90 hover:border-slate-700 hover:bg-slate-800/60'
      }`}
    >
      <div>
        {/* Top Row: Category + Stars */}
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <span className={`px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider rounded-md border ${catColor.badge}`}>
            <span className={`inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle ${catColor.dot}`} aria-hidden="true" />
            {normalizeCategory(clip.category)}
          </span>
          <div
            className="flex items-center gap-1 text-amber-400 text-xs"
            role="img"
            aria-label={`Highlight score: ${hasScore ? rawScore : 'unrated'} out of 10`}
            title={`Highlight Score: ${hasScore ? rawScore : '—'}/10`}
          >
            <span aria-hidden="true">{'⭐'.repeat(starsCount)}</span>
            <span className="text-[11px] font-bold text-slate-400 ml-1" aria-hidden="true">
              {hasScore ? `${rawScore}/10` : '—/10'}
            </span>
          </div>
        </div>

        {/* Space Episode Banner (if not grouped) */}
        {viewMode !== 'grouped' && clip.episode && (
          <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-slate-300 bg-slate-950/40 border border-slate-800/40 px-2.5 py-1 rounded-lg mb-2.5 w-full">
            <div className="flex items-center gap-1.5 truncate">
              <Radio size={12} className="flex-shrink-0 text-slate-300" aria-hidden="true" />
              <span className="truncate" title={formatEpisodeTitle(clip.episode)}>
                {formatEpisodeTitle(clip.episode)}
              </span>
            </div>
            <span className="text-[11px] text-amber-400/90 flex-shrink-0 font-normal">
              <span aria-hidden="true">📅 </span>{getClipRecordedDate(clip).displayDate}
            </span>
          </div>
        )}

        {/* Title */}
        <h3 className="text-sm sm:text-base font-bold text-white mb-1.5 leading-snug group-hover:text-indigo-200 transition-colors">
          {clip.title}
        </h3>

        {/* Reason */}
        <p className="text-xs text-slate-400 mb-3 line-clamp-2 leading-relaxed">
          {clip.reason}
        </p>

        {/* Quote Dialogue Box */}
        <div className="p-3 bg-slate-950/80 border border-slate-800/90 rounded-xl mb-3.5 relative group/quote">
          <p className="text-[11px] text-slate-300 italic line-clamp-3 leading-relaxed pr-8 sm:pr-0">
            "{clip.transcript_snippet}"
          </p>
          <button
            type="button"
            onClick={() => onCopyQuote(clipKey, clip.transcript_snippet)}
            aria-label={isCopied ? `Quote copied for ${clip.title}` : `Copy quote from ${clip.title}`}
            className="absolute right-2 top-2 min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1.5 sm:p-1 bg-slate-800/90 hover:bg-slate-700 text-slate-300 hover:text-white rounded opacity-100 sm:opacity-0 sm:group-hover/quote:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 transition-opacity cursor-pointer shadow-sm"
            title={isCopied ? 'Copied' : 'Copy Quote'}
          >
            {isCopied ? <Check size={12} className="text-emerald-400" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          </button>
        </div>
      </div>

      {/* Bottom Metadata & Playback Controls */}
      <div>
        <div className="flex items-center gap-3 text-[11px] text-slate-400 mb-3.5 flex-wrap">
          <span className="flex items-center gap-1 font-mono text-slate-400" title={`Episode timestamp: ${formatClipTimestamp(clip.start_seconds)}`}>
            <Clock size={11} aria-hidden="true" />
            @{formatClipTimestamp(clip.start_seconds)} • {durationLabel}
          </span>
          {clip.part_index && clip.part_index > 1 && (
            <span className="px-1.5 py-0.5 bg-slate-800 text-indigo-300 rounded text-[10px] font-semibold">
              Part {clip.part_index}
            </span>
          )}
          {clip.speakers && clip.speakers.length > 0 && (
            <span className="flex items-center gap-1 truncate max-w-[220px]">
              <User size={11} className="text-emerald-400 flex-shrink-0" aria-hidden="true" />
              <span className="text-slate-400 truncate">{clip.speakers.join(', ')}</span>
            </span>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-800/70">
          <button
            type="button"
            onClick={() => onPlay(clip)}
            aria-pressed={isThisPlaying}
            aria-label={isThisPlaying ? `Pause ${clip.title}` : `Play ${clip.title}`}
            className={`min-h-[36px] sm:min-h-0 flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
              isThisPlaying
                ? 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                : 'bg-indigo-600 hover:bg-indigo-500 text-white hover:scale-[1.02]'
            }`}
          >
            {isThisPlaying ? <Pause size={14} aria-hidden="true" /> : <Play size={14} className="translate-x-px" aria-hidden="true" />}
            <span>{isThisPlaying ? 'Pause Moment' : 'Play Moment'}</span>
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onCopyQuote(clipKey, clip.transcript_snippet)}
              aria-label={isCopied ? `Quote copied for ${clip.title}` : `Copy quote from ${clip.title}`}
              className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-2 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
              title={isCopied ? 'Copied' : 'Copy Quote'}
            >
              {isCopied ? <Check size={14} className="text-emerald-400" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            </button>
            <a
              href={audioUrl}
              download
              aria-label={`Download ${clip.title} MP3`}
              className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-2 text-slate-400 hover:text-emerald-400 hover:bg-slate-800 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70"
              title="Download MP3"
            >
              <Download size={14} aria-hidden="true" />
            </a>
            {!__PUBLIC_BUILD__ && onOpenAvatarModal && (
              <button
                type="button"
                onClick={() => onOpenAvatarModal(clip)}
                aria-label={`Animate talking avatar for ${clip.title}`}
                className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-2 text-slate-400 hover:text-purple-400 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400/70"
                title="Animate Talking Avatar (EchoMimicV3 Cloud GPU)"
              >
                <Video size={14} aria-hidden="true" />
              </button>
            )}
            {onOpenShortModal && (
              <button
                type="button"
                onClick={() => onOpenShortModal(clip)}
                aria-label={`Create social short for ${clip.title}`}
                className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-2 text-slate-400 hover:text-indigo-400 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                title="Create 9:16 Social Video Short (Audiogram)"
              >
                <Film size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
