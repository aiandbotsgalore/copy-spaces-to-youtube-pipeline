import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Scissors,
  Sparkles,
  X,
} from 'lucide-react';
import { usePlayerControls } from '../contexts/PlayerContext';
import {
  cutCloudClipFromSpace,
  fetchCloudBestClips,
  findCloudBestClips,
  formatChapterTimestamp,
  type CloudBestClipsData,
  type CloudClipSuggestion,
  type CloudSavedClipRef,
} from '../utils/cloudApi';

export interface CloudAudioPartRef {
  audioUrl: string;
  startSec: number;
  endSec: number | null;
  durationSec: number;
}

interface CloudBestClipsCardProps {
  spaceId: string;
  parts: CloudAudioPartRef[];
  hasAudio?: boolean;
  onJumpToSec?: (sec: number) => void;
  onClose?: () => void;
  onClipSaved?: (clip: CloudSavedClipRef) => void;
  autoFindIfMissing?: boolean;
}

function resolvePartSlice(
  parts: CloudAudioPartRef[],
  globalStartSec: number,
  globalEndSec: number
): { url: string; localStart: number; localEnd: number } | null {
  if (!Number.isFinite(globalStartSec) || !Number.isFinite(globalEndSec)) return null;
  const usable = parts.filter(p => Boolean(p.audioUrl));
  if (usable.length === 0) return null;
  const sorted = [...usable].sort((a, b) => a.startSec - b.startSec);
  let target = sorted[0];
  for (const p of sorted) {
    const pDur = Number.isFinite(p.durationSec) && p.durationSec > 0 ? p.durationSec : Infinity;
    const pEnd = p.endSec !== null && Number.isFinite(p.endSec) && p.endSec > p.startSec ? p.endSec : p.startSec + pDur;
    if (globalStartSec >= p.startSec && globalStartSec < pEnd) {
      target = p;
      break;
    }
  }
  const offset = Number.isFinite(target.startSec) ? Math.max(0, target.startSec) : 0;
  const localStart = Math.max(0, globalStartSec - offset);
  const rawEnd = Math.max(localStart + 1, globalEndSec - offset);
  const localEnd = Number.isFinite(target.durationSec) && target.durationSec > 0
    ? Math.min(target.durationSec, rawEnd)
    : rawEnd;
  return { url: target.audioUrl, localStart, localEnd };
}

function matchesSavedClip(suggestion: CloudClipSuggestion, saved: CloudSavedClipRef): boolean {
  return Math.abs(saved.startSec - suggestion.startSec) <= 2 && Math.abs(saved.endSec - suggestion.endSec) <= 2;
}

export const CloudBestClipsCard: React.FC<CloudBestClipsCardProps> = ({
  spaceId,
  parts,
  hasAudio = true,
  onJumpToSec,
  onClose,
  onClipSaved,
  autoFindIfMissing = false,
}) => {
  const globalPlayer = usePlayerControls();
  const [loading, setLoading] = useState(true);
  const [finding, setFinding] = useState(false);
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null);
  const [serverHasAudio, setServerHasAudio] = useState(hasAudio);
  const [data, setData] = useState<CloudBestClipsData | null>(null);
  const [savedClips, setSavedClips] = useState<CloudSavedClipRef[]>([]);
  const [error, setError] = useState('');
  const [cuttingId, setCuttingId] = useState<string | null>(null);
  const [justSavedMsg, setJustSavedMsg] = useState('');

  // Lightweight scoped audio preview player for exact `[startSec, endSec]` snippet playback
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewEndRef = useRef<number | null>(null);
  const previewSeqRef = useRef(0);
  const previewCleanupRef = useRef<(() => void) | null>(null);
  const savedMsgTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const spaceIdRef = useRef(spaceId);
  const findSeqRef = useRef(0);
  const cutSeqRef = useRef(0);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState('');
  const autoRanForRef = useRef<string | null>(null);

  spaceIdRef.current = spaceId;

  const stopPreview = useCallback(() => {
    previewSeqRef.current += 1;
    previewCleanupRef.current?.();
    previewCleanupRef.current = null;
    const el = audioRef.current;
    if (el) {
      el.pause();
    }
    previewEndRef.current = null;
    if (mountedRef.current) {
      setPreviewingId(null);
      setPreviewLoadingId(null);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      previewCleanupRef.current?.();
      previewCleanupRef.current = null;
      if (savedMsgTimerRef.current !== null) {
        window.clearTimeout(savedMsgTimerRef.current);
        savedMsgTimerRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
      }
    };
  }, []);

  const runFind = useCallback(async (force: boolean) => {
    const reqSpaceId = spaceId;
    const seq = ++findSeqRef.current;
    setFinding(true);
    setError('');
    try {
      const res = await findCloudBestClips(reqSpaceId, { force });
      if (!mountedRef.current || spaceIdRef.current !== reqSpaceId || findSeqRef.current !== seq) return;
      setData(res.bestClips);
      if (Array.isArray(res.savedClips)) setSavedClips(res.savedClips);
    } catch (err) {
      if (!mountedRef.current || spaceIdRef.current !== reqSpaceId || findSeqRef.current !== seq) return;
      setError((err as Error).message || 'Could not find standout clips right now.');
    } finally {
      if (mountedRef.current && spaceIdRef.current === reqSpaceId && findSeqRef.current === seq) {
        setFinding(false);
      }
    }
  }, [spaceId]);

  useEffect(() => {
    let cancelled = false;
    findSeqRef.current += 1;
    cutSeqRef.current += 1;
    stopPreview();
    setLoading(true);
    setFinding(false);
    setCuttingId(null);
    setError('');
    setPreviewError('');
    setJustSavedMsg('');
    void fetchCloudBestClips(spaceId)
      .then(res => {
        if (cancelled || !mountedRef.current) return;
        setAiConfigured(res.aiConfigured);
        setServerHasAudio(res.hasAudio);
        setData(res.bestClips);
        setSavedClips(Array.isArray(res.savedClips) ? res.savedClips : []);
        setLoading(false);
        if (
          autoFindIfMissing &&
          res.aiConfigured &&
          res.hasTranscript &&
          (!res.bestClips || res.bestClips.suggestions.length === 0) &&
          autoRanForRef.current !== spaceId
        ) {
          autoRanForRef.current = spaceId;
          void runFind(false);
        }
      })
      .catch(err => {
        if (cancelled || !mountedRef.current) return;
        setError((err as Error).message || 'Could not load clip suggestions.');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [spaceId, autoFindIfMissing, runFind, stopPreview]);

  const handleTogglePreview = async (suggestion: CloudClipSuggestion) => {
    setPreviewError('');
    if (previewingId === suggestion.id || previewLoadingId === suggestion.id) {
      stopPreview();
      return;
    }
    const slice = resolvePartSlice(parts, suggestion.startSec, suggestion.endSec);
    if (!slice) {
      setPreviewError('No audio stream is available for preview.');
      return;
    }

    stopPreview();
    const seq = ++previewSeqRef.current;
    if (globalPlayer.isPlaying) {
      globalPlayer.togglePlay();
    }

    const el = audioRef.current;
    if (!el) return;

    setPreviewLoadingId(suggestion.id);
    previewEndRef.current = slice.localEnd;

    try {
      const targetSrc = new URL(slice.url, window.location.origin).href;
      if (el.src !== targetSrc) {
        el.src = slice.url;
        await new Promise<void>((resolve, reject) => {
          const onLoaded = () => { cleanup(); resolve(); };
          const onErr = () => { cleanup(); reject(new Error('Audio failed to load.')); };
          const cleanup = () => {
            el.removeEventListener('loadedmetadata', onLoaded);
            el.removeEventListener('error', onErr);
            if (previewCleanupRef.current === cleanup) {
              previewCleanupRef.current = null;
            }
          };
          previewCleanupRef.current = cleanup;
          el.addEventListener('loadedmetadata', onLoaded, { once: true });
          el.addEventListener('error', onErr, { once: true });
          el.load();
        });
      }
      if (!mountedRef.current || previewSeqRef.current !== seq) return;
      if (Number.isFinite(slice.localStart)) {
        el.currentTime = slice.localStart;
      }
      await el.play();
      if (!mountedRef.current || previewSeqRef.current !== seq) {
        el.pause();
        return;
      }
      setPreviewLoadingId(null);
      setPreviewingId(suggestion.id);
    } catch (err) {
      if (!mountedRef.current || previewSeqRef.current !== seq) return;
      previewEndRef.current = null;
      setPreviewLoadingId(null);
      setPreviewingId(null);
      setPreviewError((err as Error)?.name === 'NotAllowedError'
        ? 'Browser blocked playback. Click Preview again.'
        : 'Could not preview this clip moment.');
    }
  };

  const handleCutClip = async (suggestion: CloudClipSuggestion) => {
    if (cuttingId) return;
    const reqSpaceId = spaceId;
    const seq = ++cutSeqRef.current;
    setCuttingId(suggestion.id);
    setError('');
    setJustSavedMsg('');
    try {
      const res = await cutCloudClipFromSpace(reqSpaceId, {
        startSec: suggestion.startSec,
        endSec: suggestion.endSec,
        title: suggestion.title,
      });
      if (!mountedRef.current || spaceIdRef.current !== reqSpaceId || cutSeqRef.current !== seq) return;
      const savedRef: CloudSavedClipRef = {
        id: res.clip.id,
        title: res.clip.title,
        startSec: res.clip.startSec,
        endSec: res.clip.endSec,
        sizeBytes: res.clip.sizeBytes,
        mediaUrl: res.clip.mediaUrl,
        createdAt: res.clip.createdAt,
      };
      setSavedClips(prev => [savedRef, ...prev]);
      setJustSavedMsg(`Saved "${res.clip.title}" to clips.xml.`);
      onClipSaved?.(savedRef);
      if (savedMsgTimerRef.current !== null) window.clearTimeout(savedMsgTimerRef.current);
      savedMsgTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setJustSavedMsg('');
        savedMsgTimerRef.current = null;
      }, 4000);
    } catch (err) {
      if (!mountedRef.current || spaceIdRef.current !== reqSpaceId || cutSeqRef.current !== seq) return;
      setError((err as Error).message || 'Could not cut this clip right now.');
    } finally {
      if (mountedRef.current && spaceIdRef.current === reqSpaceId && cutSeqRef.current === seq) {
        setCuttingId(null);
      }
    }
  };

  const suggestions = data?.suggestions || [];
  const audioAvailable = serverHasAudio && parts.some(p => Boolean(p.audioUrl));

  return (
    <div className="p-3 sm:p-3.5 bg-slate-950/85 border border-slate-800 rounded-xl space-y-3">
      <audio
        ref={audioRef}
        preload="metadata"
        onTimeUpdate={() => {
          const el = audioRef.current;
          if (!el || previewEndRef.current === null) return;
          if (el.currentTime >= previewEndRef.current) {
            stopPreview();
          }
        }}
        onEnded={stopPreview}
        onPause={() => {
          if (audioRef.current && audioRef.current.paused) {
            setPreviewingId(null);
          }
        }}
        onError={() => {
          stopPreview();
          setPreviewError('Could not load audio preview.');
        }}
      />

      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles size={13} aria-hidden="true" className="text-amber-400 flex-shrink-0" />
          <span className="text-xs font-semibold text-slate-100 truncate">
            AI Best Clips{suggestions.length > 0 ? ` (${suggestions.length})` : ''}
          </span>
          {justSavedMsg && (
            <span role="status" className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
              <Check size={11} aria-hidden="true" /> {justSavedMsg}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {(suggestions.length > 0 || aiConfigured) && (
            <button
              type="button"
              disabled={finding || loading}
              onClick={() => void runFind(suggestions.length > 0)}
              className="inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-2.5 py-1 text-[11px] font-medium rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              {finding
                ? <Loader2 size={11} aria-hidden="true" className="animate-spin text-amber-300" />
                : <RefreshCw size={11} aria-hidden="true" />}
              <span>{finding ? 'Scanning…' : suggestions.length > 0 ? 'Refresh' : 'Find Best Clips'}</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={() => { stopPreview(); onClose(); }}
              aria-label="Close Best Clips"
              className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-1.5 text-xs text-rose-400">
          <AlertCircle size={12} aria-hidden="true" className="flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {previewError && (
        <div role="alert" className="flex items-center gap-1.5 text-[11px] text-amber-300">
          <AlertCircle size={11} aria-hidden="true" className="flex-shrink-0" />
          <span>{previewError}</span>
        </div>
      )}

      {loading || (finding && suggestions.length === 0) ? (
        <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
          <Loader2 size={13} aria-hidden="true" className="animate-spin text-amber-400" />
          <span>{finding ? 'Scanning transcript for standout moments…' : 'Loading clip suggestions…'}</span>
        </div>
      ) : aiConfigured === false && suggestions.length === 0 ? (
        <p className="text-xs text-slate-400 py-1">
          AI clip finder is not configured on this server yet.
        </p>
      ) : suggestions.length === 0 ? (
        <div className="flex items-center justify-between gap-3 py-1 flex-wrap">
          <p className="text-xs text-slate-400">
            Scan this transcript to surface shareable moments with timestamps, hooks, and 1-click clip cutting.
          </p>
          <button
            type="button"
            disabled={finding}
            onClick={() => void runFind(false)}
            className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            <Scissors size={12} aria-hidden="true" />
            <span>Find Best Clips</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
          {suggestions.map(s => {
            const dur = Math.max(0, Math.round(s.endSec - s.startSec));
            const savedMatch = savedClips.find(c => matchesSavedClip(s, c)) || null;
            const isPreviewing = previewingId === s.id;
            const isPreviewLoading = previewLoadingId === s.id;
            const isCutting = cuttingId === s.id;
            return (
              <div
                key={s.id}
                className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800/90 flex flex-col gap-2 min-w-0"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h4 className="text-xs font-semibold text-slate-100 leading-snug">{s.title}</h4>
                    <div className="flex items-center gap-2 mt-0.5 text-[11px] text-slate-400 flex-wrap">
                      <span className="font-mono text-indigo-300">
                        {formatChapterTimestamp(s.startSec)} – {formatChapterTimestamp(s.endSec)}
                      </span>
                      <span>{dur}s</span>
                      <span className="text-slate-300 truncate max-w-[140px]">{s.speaker}</span>
                    </div>
                  </div>
                  <span
                    className="flex-shrink-0 font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30"
                    title="Clip strength score"
                  >
                    {s.score}/10
                  </span>
                </div>

                {s.hook && (
                  <p className="text-[11px] text-slate-300 leading-relaxed">{s.hook}</p>
                )}

                {s.quote && (
                  <p className="text-[11px] text-slate-400 italic border-l-2 border-slate-700 pl-2 line-clamp-2">
                    “{s.quote}”
                  </p>
                )}

                <div className="flex items-center gap-1.5 flex-wrap pt-0.5 mt-auto">
                  {audioAvailable && (
                    <button
                      type="button"
                      aria-pressed={isPreviewing}
                      aria-label={isPreviewing ? `Stop previewing ${s.title}` : `Preview ${s.title}`}
                      onClick={() => void handleTogglePreview(s)}
                      className={`inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-[11px] font-medium rounded-md border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                        isPreviewing
                          ? 'bg-amber-500 text-slate-950 border-amber-400'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                      }`}
                    >
                      {isPreviewLoading ? (
                        <Loader2 size={11} aria-hidden="true" className="animate-spin" />
                      ) : isPreviewing ? (
                        <Pause size={11} aria-hidden="true" />
                      ) : (
                        <Play size={11} aria-hidden="true" />
                      )}
                      <span>{isPreviewLoading ? 'Loading…' : isPreviewing ? 'Stop' : 'Preview'}</span>
                    </button>
                  )}

                  {onJumpToSec && (
                    <button
                      type="button"
                      aria-label={`Jump to ${s.title} at ${formatChapterTimestamp(s.startSec)}`}
                      onClick={() => { stopPreview(); onJumpToSec(s.startSec); }}
                      className="inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-[11px] font-medium rounded-md bg-slate-800/70 hover:bg-slate-700 text-slate-300 border border-slate-700/80 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                    >
                      Jump
                    </button>
                  )}

                  {savedMatch ? (
                    <div className="inline-flex items-center gap-1.5 ml-auto">
                      <span className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        <Check size={11} aria-hidden="true" /> In clips.xml
                      </span>
                      <a
                        href={`${savedMatch.mediaUrl}${savedMatch.mediaUrl.includes('?') ? '&' : '?'}download=1`}
                        className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 sm:p-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                        title="Download clip audio"
                        aria-label={`Download ${savedMatch.title}`}
                      >
                        <Download size={11} aria-hidden="true" />
                      </a>
                    </div>
                  ) : audioAvailable ? (
                    <button
                      type="button"
                      disabled={Boolean(cuttingId)}
                      onClick={() => void handleCutClip(s)}
                      className="inline-flex items-center gap-1 ml-auto min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-[11px] font-semibold rounded-md bg-indigo-600 hover:bg-indigo-500 text-white transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                    >
                      {isCutting ? <Loader2 size={11} aria-hidden="true" className="animate-spin" /> : <Scissors size={11} aria-hidden="true" />}
                      <span>{isCutting ? 'Cutting…' : 'Cut to clips.xml'}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
