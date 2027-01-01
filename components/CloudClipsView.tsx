import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Scissors,
  Trash2,
} from 'lucide-react';
import { useCloudAuth } from '../contexts/AuthContext';
import { usePlayerControls } from '../contexts/PlayerContext';
import {
  deleteCloudClip,
  formatChapterTimestamp,
  formatStorageBytes,
  listCloudClips,
  type CloudClip,
} from '../utils/cloudApi';

export const CloudClipsView: React.FC = () => {
  const { cloudFeeds, refreshSession } = useCloudAuth();
  const globalPlayer = usePlayerControls();
  const [clips, setClips] = useState<CloudClip[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedRss, setCopiedRss] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const loadReqIdRef = useRef(0);
  const playReqIdRef = useRef(0);
  const deletingRef = useRef<string | null>(null);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);
  const [playError, setPlayError] = useState('');

  const load = useCallback(async () => {
    const reqId = ++loadReqIdRef.current;
    setLoading(true);
    setError('');
    setPlayError('');
    try {
      const list = await listCloudClips();
      if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
      setClips(list);
    } catch (err) {
      if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
      setError((err as Error).message || 'Could not load your saved clips.');
    } finally {
      if (mountedRef.current && reqId === loadReqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      loadReqIdRef.current += 1;
      playReqIdRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
      }
    };
  }, [load]);

  useEffect(() => {
    if (globalPlayer.isPlaying && playingClipId && audioRef.current) {
      audioRef.current.pause();
      setPlayingClipId(null);
    }
  }, [globalPlayer.isPlaying, playingClipId]);

  const handleTogglePlay = async (clip: CloudClip) => {
    setPlayError('');
    const el = audioRef.current;
    if (!el) return;
    const reqId = ++playReqIdRef.current;
    if (playingClipId === clip.id) {
      el.pause();
      setPlayingClipId(null);
      return;
    }
    if (globalPlayer.isPlaying) {
      globalPlayer.togglePlay();
    }
    try {
      const targetSrc = new URL(clip.mediaUrl, window.location.origin).href;
      if (el.src !== targetSrc) {
        el.src = clip.mediaUrl;
        el.load();
      }
      await el.play();
      if (!mountedRef.current || reqId !== playReqIdRef.current) {
        if (!mountedRef.current) el.pause();
        return;
      }
      setPlayingClipId(clip.id);
    } catch {
      if (!mountedRef.current || reqId !== playReqIdRef.current) return;
      setPlayingClipId(null);
      setPlayError('Could not play this clip audio right now.');
    }
  };

  const handleDelete = async (clipId: string) => {
    if (deletingRef.current) return;
    deletingRef.current = clipId;
    setDeletingId(clipId);
    setError('');
    try {
      if (playingClipId === clipId && audioRef.current) {
        playReqIdRef.current += 1;
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
        setPlayingClipId(null);
      }
      await deleteCloudClip(clipId);
      if (!mountedRef.current) return;
      setClips(prev => prev.filter(c => c.id !== clipId));
      setConfirmDeleteId(null);
      void refreshSession();
    } catch (err) {
      if (!mountedRef.current) return;
      setError((err as Error).message || 'Could not delete clip.');
    } finally {
      deletingRef.current = null;
      if (mountedRef.current) {
        setDeletingId(null);
      }
    }
  };

  const handleCopyRss = async () => {
    const url = cloudFeeds?.clips;
    if (!url) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(url);
      if (!mountedRef.current) return;
      setCopiedRss(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedRss(false);
      }, 2500);
    } catch {
      if (!mountedRef.current) return;
      setError('Could not copy feed URL. Please copy it from Podcast Feeds.');
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-8 pb-48 md:pb-32 max-w-6xl mx-auto w-full space-y-5">
      <audio
        ref={audioRef}
        preload="none"
        onEnded={() => setPlayingClipId(null)}
        onPause={() => {
          if (audioRef.current?.paused) setPlayingClipId(null);
        }}
        onError={() => {
          setPlayingClipId(null);
          setPlayError('Could not load clip audio.');
        }}
      />

      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-slate-900/70 p-4 sm:p-5 rounded-xl border border-slate-800">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="p-2 bg-amber-500/15 border border-amber-500/30 rounded-xl text-amber-400">
              <Scissors size={18} aria-hidden="true" />
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight">Highlight Clips</h1>
            <span className="px-2 py-0.5 text-xs font-mono font-semibold bg-slate-800 text-slate-300 border border-slate-700 rounded-full">
              {clips.length} saved
            </span>
          </div>
          <p className="text-xs sm:text-sm text-slate-400 mt-1.5">
            Every clip cut with AI Best Clips appears automatically in your dedicated <code className="text-amber-300 font-mono text-[12px]">clips.xml</code> podcast feed.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
          {cloudFeeds?.clips && (
            <button
              type="button"
              onClick={() => void handleCopyRss()}
              className="inline-flex items-center gap-2 min-h-[40px] sm:min-h-0 px-3.5 py-2 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-300 text-xs font-semibold rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
            >
              {copiedRss ? <Check size={14} className="text-emerald-400" aria-hidden="true" /> : <Radio size={14} aria-hidden="true" />}
              <span>{copiedRss ? 'Copied clips.xml' : 'Copy clips.xml'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-3 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium rounded-lg transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs">
          <AlertCircle size={14} className="flex-shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {playError && (
        <div role="alert" className="flex items-center gap-2 p-2.5 bg-amber-500/10 border border-amber-500/30 rounded-lg text-amber-300 text-xs">
          <AlertCircle size={13} className="flex-shrink-0" aria-hidden="true" />
          <span>{playError}</span>
        </div>
      )}

      {loading ? (
        <div role="status" className="flex items-center gap-2 py-12 justify-center text-sm text-slate-400">
          <Loader2 size={16} className="animate-spin text-amber-400" aria-hidden="true" />
          <span>Loading your highlight clips…</span>
        </div>
      ) : clips.length === 0 ? (
        <div className="bg-slate-900/50 border border-slate-800 rounded-xl p-8 text-center space-y-2">
          <Scissors size={28} className="mx-auto text-slate-600" aria-hidden="true" />
          <p className="text-sm font-semibold text-slate-200">No saved clips yet</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Open any transcribed Space in Library or Transcripts and click <span className="text-amber-300 font-medium">Best Clips</span> to find standout moments and cut them straight into <code className="font-mono text-slate-300">clips.xml</code>.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {clips.map(clip => {
            const rawStart = Number.isFinite(clip.startSec) ? clip.startSec : 0;
            const rawEnd = Number.isFinite(clip.endSec) ? clip.endSec : rawStart;
            const durSec = Math.max(0, Math.round(rawEnd - rawStart));
            const isPlayingThis = playingClipId === clip.id;
            const isConfirming = confirmDeleteId === clip.id;
            const isDeleting = deletingId === clip.id;
            return (
              <div
                key={clip.id}
                className="p-4 bg-slate-900 border border-slate-800 hover:border-slate-700 rounded-xl flex flex-col gap-3 transition-colors"
              >
                <div className="flex items-start gap-3">
                  <button
                    type="button"
                    onClick={() => void handleTogglePlay(clip)}
                    aria-pressed={isPlayingThis}
                    aria-label={isPlayingThis ? `Pause ${clip.title}` : `Play ${clip.title}`}
                    className={`w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 ${
                      isPlayingThis
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white border-slate-700'
                    }`}
                  >
                    {isPlayingThis ? <Pause size={15} aria-hidden="true" /> : <Play size={15} className="translate-x-0.5" aria-hidden="true" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-semibold text-white leading-snug break-words">{clip.title}</h3>
                    <div className="flex items-center gap-2 mt-1 text-[11px] text-slate-400 font-mono flex-wrap">
                      <span className="text-indigo-300">
                        {formatChapterTimestamp(rawStart)} – {formatChapterTimestamp(rawEnd)}
                      </span>
                      <span>· {durSec}s</span>
                      <span>· {formatStorageBytes(Number.isFinite(clip.sizeBytes) ? clip.sizeBytes : 0)}</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80 flex-wrap">
                  <a
                    href={`${clip.mediaUrl}${clip.mediaUrl.includes('?') ? '&' : '?'}download=1`}
                    aria-label={`Download ${clip.title}`}
                    className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                  >
                    <Download size={12} aria-hidden="true" />
                    <span>Download</span>
                  </a>

                  {isConfirming ? (
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isDeleting}
                        aria-label={`Confirm delete ${clip.title}`}
                        onClick={() => void handleDelete(clip.id)}
                        className="min-h-[40px] sm:min-h-0 px-2.5 py-1.5 text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white rounded-lg transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                      >
                        {isDeleting ? 'Deleting…' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        disabled={isDeleting}
                        aria-label={`Cancel delete ${clip.title}`}
                        onClick={() => setConfirmDeleteId(null)}
                        className="min-h-[40px] sm:min-h-0 px-2 py-1.5 text-xs text-slate-400 hover:text-white rounded-lg cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/70"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(clip.id)}
                      aria-label={`Delete ${clip.title}`}
                      className="inline-flex items-center gap-1 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 text-xs text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      <span>Delete</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
