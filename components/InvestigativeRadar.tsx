import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Scale,
  Search,
  Clock,
  User,
  ArrowRight,
  Play,
  Pause,
  Volume2,
  AlertTriangle,
  Layers,
  Filter,
  CheckCircle2,
  RefreshCw,
  ExternalLink,
  ChevronRight,
  Headphones,
  Check
} from 'lucide-react';
import { PipelineConfig } from '../types';
import { getSpeakerTheme } from '../utils/transcriptData';
import { usePlayerControls } from '../contexts/PlayerContext';
import { toSliceableUrl, toFetchableUrl } from '../utils/audioUrl';
import { fetchJsonCandidates } from '../utils/safeFetch';

type SpeakerVerificationStatus = 'verified' | 'unverified' | 'needs_review';

interface ContradictionSide {
  quote_id?: string;
  date: string;
  episode_tag: string;
  verbatim: string;
  start_sec?: number;
  end_sec?: number;
  audio_url?: string;
  claim_summary?: string;
  speaker_verification?: SpeakerVerificationStatus;
  verification_note?: string;
}

interface ContradictionPairing {
  pairing_id: string;
  number?: number;
  title: string;
  speaker?: string;
  topic_anchor?: string;
  curated?: boolean;
  contradiction_type?: string;
  editorial_notes?: string;
  confidence?: number;
  documentary_severity?: number;
  incomplete_sides?: string[];
  pre_fallout: ContradictionSide;
  post_fallout: ContradictionSide;
}

interface CuratedQuote {
  quote_id: string;
  speaker: string;
  date: string;
  episode_title: string;
  release_tag: string;
  exact_quote: string;
  category: string;
  target?: string;
  why_it_matters?: string;
  pre_or_post_fallout: string;
  contradiction_candidate: boolean;
  time_window?: string;
  speaker_verification?: SpeakerVerificationStatus;
  verification_note?: string;
}

function resolveSpeakerVerification(
  speaker: string,
  explicit?: SpeakerVerificationStatus
): SpeakerVerificationStatus {
  if (explicit === 'unverified' || explicit === 'needs_review') return explicit;
  const low = (speaker || '').trim().toLowerCase();
  if (
    !low ||
    low.startsWith('speaker ') ||
    low.startsWith('unidentified') ||
    low.includes('diarized as speaker') ||
    low.startsWith('host (speaker') ||
    low.startsWith('participant (speaker')
  ) {
    return 'unverified';
  }
  return explicit || 'verified';
}

interface KnowledgeGraphData {
  version: string;
  title: string;
  updated_at: string;
  stats: {
    total_curated_quotes: number;
    total_contradiction_pairs: number;
    total_speakers: number;
    total_categories: number;
  };
  speakers: string[];
  categories: string[];
  contradiction_pairings: ContradictionPairing[];
  quotes: CuratedQuote[];
}

interface InvestigativeRadarProps {
  config: PipelineConfig;
  onOpenTranscript?: (releaseTag: string, startSec?: number) => void;
}

export function parseTimeWindow(tw?: string): { start: number; end: number } | null {
  if (!tw) return null;
  const clean = tw.replace(/[\u2013\u2014]/g, '-').trim();
  const parts = clean.split('-').map(s => s.trim());
  if (parts.length < 2) return null;

  const toSec = (str: string): number => {
    const secMatch = str.match(/^([\d.]+)\s*s?$/i);
    if (secMatch && !str.includes(':')) {
      return parseFloat(secMatch[1]);
    }
    const sub = str.split(':').map(n => parseInt(n, 10));
    if (sub.length === 3) {
      return (sub[0] || 0) * 3600 + (sub[1] || 0) * 60 + (sub[2] || 0);
    } else if (sub.length === 2) {
      return (sub[0] || 0) * 60 + (sub[1] || 0);
    }
    return 0;
  };

  const start = toSec(parts[0]);
  const end = toSec(parts[1]);
  if (isNaN(start) || isNaN(end) || end <= start) {
    if (!isNaN(start) && isNaN(end)) return { start, end: start + 30 };
    return null;
  }
  return { start, end };
}

export function formatSecondsCompact(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatTimeWindowFromSecs(startSec?: number, endSec?: number): string | undefined {
  if (typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec < 0) return undefined;
  const safeEnd = typeof endSec === 'number' && Number.isFinite(endSec) && endSec > startSec
    ? endSec
    : startSec + 12;
  const fmt = (sec: number): string => {
    const total = Math.max(0, Math.floor(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
      : `${m}:${s.toString().padStart(2, '0')}`;
  };
  return `${fmt(startSec)} - ${fmt(safeEnd)}`;
}

export const InvestigativeRadar: React.FC<InvestigativeRadarProps> = ({ config, onOpenTranscript }) => {
  const [data, setData] = useState<KnowledgeGraphData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [audioMap, setAudioMap] = useState<Record<string, string>>({});
  const [masterClipMap, setMasterClipMap] = useState<Record<string, string>>({});

  // Audio snippet playback state
  const [playingQuoteId, setPlayingQuoteId] = useState<string | null>(null);
  const [bufferingQuoteId, setBufferingQuoteId] = useState<string | null>(null);
  const [playProgress, setPlayProgress] = useState<{ current: number; duration: number } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const prefetchedUrlsRef = useRef<Set<string>>(new Set());
  const currentRangeRef = useRef<{
    start: number;
    end: number;
    quoteId: string;
    nextQuote?: { quoteId: string; releaseTag: string; timeWindow?: string; fallbackAudioUrl?: string };
    isSlice?: boolean;
  } | null>(null);

  const globalPlayer = usePlayerControls();

  // Tab state
  const [activeTab, setActiveTab] = useState<'matrix' | 'quotes'>('matrix');

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSpeaker, setSelectedSpeaker] = useState('ALL');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [selectedFallout, setSelectedFallout] = useState<'ALL' | 'PRE-FALLOUT' | 'POST-FALLOUT'>('ALL');

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const [graphRefreshTick, setGraphRefreshTick] = useState(0);

  // Refresh Knowledge Graph when Copilot executes MUTATE_KNOWLEDGE_GRAPH or PURGE_AND_REINDEX
  useEffect(() => {
    const onGraphMutated = () => setGraphRefreshTick(t => t + 1);
    window.addEventListener('spacepipe:graph-mutated', onGraphMutated);
    return () => window.removeEventListener('spacepipe:graph-mutated', onGraphMutated);
  }, []);

  // 1. Load Knowledge Graph
  useEffect(() => {
    const controller = new AbortController();
    async function loadGraph() {
      try {
        setLoading(true);
        setError(null);
        const candidates = [
          './transcripts/investigative_knowledge_graph.json',
          '/transcripts/investigative_knowledge_graph.json',
          ...(owner && repo
            ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/transcripts/investigative_knowledge_graph.json`]
            : []),
        ];
        const hit = await fetchJsonCandidates<KnowledgeGraphData>(candidates, {
          signal: controller.signal,
          validate: d => Boolean(d && Array.isArray(d.quotes)),
        });
        if (!hit) {
          throw new Error('Investigative knowledge graph JSON unavailable (local asset missing or returned HTML).');
        }
        if (!controller.signal.aborted) {
          setData(hit.data);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError' && !controller.signal.aborted) {
          setError(err.message || 'Failed to load knowledge graph data');
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }
    loadGraph();
    return () => controller.abort();
  }, [owner, repo, graphRefreshTick]);

  // 2. Load Episode Audio Index Map
  useEffect(() => {
    const controller = new AbortController();
    const candidates = [
      './transcripts/transcripts_summary_index.json',
      '/transcripts/transcripts_summary_index.json',
      ...(owner && repo
        ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/transcripts/transcripts_summary_index.json`]
        : []),
    ];
    fetchJsonCandidates<any[]>(candidates, {
      signal: controller.signal,
      validate: d => Array.isArray(d),
    })
      .then(hit => {
        if (!hit || controller.signal.aborted) return;
        const map: Record<string, string> = {};
        hit.data.forEach(it => {
          if (it.release_tag && it.audio_url) {
            map[it.release_tag] = it.audio_url;
          }
        });
        setAudioMap(map);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [owner, repo]);

  // 2b. Load Pre-Cut Master Clips Manifest (instant, human-verified audio for curated AQ-* quotes)
  useEffect(() => {
    const controller = new AbortController();
    fetchJsonCandidates<any[]>(
      ['./clips/angela/manifest.json', '/clips/angela/manifest.json'],
      { signal: controller.signal, validate: d => Array.isArray(d) }
    )
      .then(hit => {
        if (!hit || controller.signal.aborted) return;
        const map: Record<string, string> = {};
        hit.data.forEach(item => {
          const fn = String(item?.filename || '');
          const rawUrl = String(item?.url || '').trim();
          const m = fn.match(/^(AQ-\d+)/i);
          if (m && rawUrl) {
            const qid = m[1].toUpperCase();
            map[qid] = rawUrl.startsWith('/') || /^https?:\/\//i.test(rawUrl) ? rawUrl : `/${rawUrl.replace(/^\.?\//, '')}`;
          }
        });
        setMasterClipMap(map);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  // Map of Quote ID -> Curated Quote
  const quotesMap = useMemo(() => {
    const map = new Map<string, CuratedQuote>();
    if (data?.quotes) {
      data.quotes.forEach(q => {
        if (q.quote_id) map.set(q.quote_id, q);
      });
    }
    return map;
  }, [data]);

  // Audio Playback Engine
  const handleTogglePlay = useCallback(
    (
      quoteId: string,
      releaseTag: string,
      timeWindow?: string,
      nextQuote?: { quoteId: string; releaseTag: string; timeWindow?: string; fallbackAudioUrl?: string },
      fallbackAudioUrl?: string
    ) => {
      if (playingQuoteId === quoteId) {
        if (audioRef.current) audioRef.current.pause();
        setPlayingQuoteId(null);
        setBufferingQuoteId(null);
        setPlayProgress(null);
        currentRangeRef.current = null;
        return;
      }

      const masterUrl = masterClipMap[quoteId.toUpperCase()];
      const audioUrl = audioMap[releaseTag] || fallbackAudioUrl;
      const range = parseTimeWindow(timeWindow);
      if (!masterUrl && !audioUrl) {
        onOpenTranscript?.(releaseTag, range?.start);
        return;
      }

      if (!audioRef.current) {
        audioRef.current = new Audio();
      }
      const audio = audioRef.current;

      // Pre-warm the next chained clip (e.g., Post-Fallout during "Play Both") in the background
      // so there is zero pause between Pre-Fallout and Post-Fallout!
      if (nextQuote) {
        const nextMaster = masterClipMap[nextQuote.quoteId.toUpperCase()];
        const nextUrl = audioMap[nextQuote.releaseTag] || nextQuote.fallbackAudioUrl;
        const nextRange = parseTimeWindow(nextQuote.timeWindow);
        if (!nextMaster && nextUrl && nextRange) {
          const prewarmUrl = toSliceableUrl(nextUrl, nextRange.start, nextRange.end);
          if (prewarmUrl && !prefetchedUrlsRef.current.has(prewarmUrl)) {
            prefetchedUrlsRef.current.add(prewarmUrl);
            fetch(prewarmUrl, { method: 'HEAD' }).catch(() => {
              prefetchedUrlsRef.current.delete(prewarmUrl);
            });
          }
        }
      }

      if (masterUrl) {
        const clipDuration = range ? Math.max(1, range.end - range.start) : 15;
        currentRangeRef.current = { start: 0, end: 999999, quoteId, nextQuote, isSlice: true };
        setPlayingQuoteId(quoteId);
        setBufferingQuoteId(quoteId);
        setPlayProgress({ current: 0, duration: clipDuration });
        audio.src = masterUrl;
        audio.currentTime = 0;
        audio.play().catch(console.error);
        return;
      }

      if (!audioUrl) {
        onOpenTranscript?.(releaseTag, range?.start);
        return;
      }

      if (!range) {
        currentRangeRef.current = { start: 0, end: 999999, quoteId, nextQuote, isSlice: false };
        setPlayingQuoteId(quoteId);
        setBufferingQuoteId(quoteId);
        audio.src = toFetchableUrl(audioUrl);
        audio.currentTime = 0;
        audio.play().catch(console.error);
        return;
      }

      currentRangeRef.current = { start: range.start, end: range.end, quoteId, nextQuote, isSlice: true };
      setPlayingQuoteId(quoteId);
      setBufferingQuoteId(quoteId);
      const clipDuration = Math.max(1, range.end - range.start);
      setPlayProgress({ current: 0, duration: clipDuration });

      const slicedUrl = toSliceableUrl(audioUrl, range.start, range.end);
      audio.src = slicedUrl;
      audio.currentTime = 0;
      audio.play().catch(console.error);
    },
    [audioMap, masterClipMap, onOpenTranscript, playingQuoteId]
  );

  // Auto-pause local snippet if global player starts
  useEffect(() => {
    if (globalPlayer?.isPlaying && playingQuoteId) {
      if (audioRef.current) audioRef.current.pause();
      setPlayingQuoteId(null);
      setPlayProgress(null);
      currentRangeRef.current = null;
    }
  }, [globalPlayer?.isPlaying, playingQuoteId]);

  const handleTogglePlayRef = useRef(handleTogglePlay);
  handleTogglePlayRef.current = handleTogglePlay;

  // Audio event listeners for snippet progression and chaining (mount/unmount lifecycle only)
  useEffect(() => {
    const audio = audioRef.current || new Audio();
    audioRef.current = audio;

    const onTimeUpdate = () => {
      if (!currentRangeRef.current) return;
      const { start, end, nextQuote, isSlice } = currentRangeRef.current;
      const curr = audio.currentTime;
      const clipDuration =
        isSlice && end >= 900000 && Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : Math.max(1, end - start);
      const isFinished = isSlice ? (end < 900000 && curr >= clipDuration - 0.05) : (curr >= end);

      if (isFinished) {
        audio.pause();
        if (nextQuote) {
          setTimeout(() => {
            handleTogglePlayRef.current(
              nextQuote.quoteId,
              nextQuote.releaseTag,
              nextQuote.timeWindow,
              undefined,
              nextQuote.fallbackAudioUrl
            );
          }, 600);
        } else {
          setPlayingQuoteId(null);
          setPlayProgress(null);
          currentRangeRef.current = null;
        }
      } else {
        setPlayProgress({
          current: isSlice ? curr : Math.max(0, curr - start),
          duration: clipDuration
        });
      }
    };

    const onEnded = () => {
      const nextQuote = currentRangeRef.current?.nextQuote;
      if (nextQuote) {
        setTimeout(() => {
          handleTogglePlayRef.current(nextQuote.quoteId, nextQuote.releaseTag, nextQuote.timeWindow);
        }, 600);
      } else {
        setPlayingQuoteId(null);
        setPlayProgress(null);
        currentRangeRef.current = null;
      }
    };

    const onPlaying = () => {
      setBufferingQuoteId(null);
    };

    const onError = () => {
      setPlayingQuoteId(null);
      setBufferingQuoteId(null);
      setPlayProgress(null);
      currentRangeRef.current = null;
    };

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.pause();
    };
  }, []);

  // Play both Pre and Post quotes sequentially
  const handlePlayPairing = (pair: ContradictionPairing) => {
    const preId = pair.pre_fallout.quote_id || `${pair.pairing_id}-PRE`;
    const postId = pair.post_fallout.quote_id || `${pair.pairing_id}-POST`;
    const preQ = pair.pre_fallout.quote_id ? quotesMap.get(pair.pre_fallout.quote_id) : undefined;
    const postQ = pair.post_fallout.quote_id ? quotesMap.get(pair.post_fallout.quote_id) : undefined;
    const preTag = preQ?.release_tag || pair.pre_fallout.episode_tag;
    const postTag = postQ?.release_tag || pair.post_fallout.episode_tag;
    const preTW = preQ?.time_window || formatTimeWindowFromSecs(pair.pre_fallout.start_sec, pair.pre_fallout.end_sec);
    const postTW = postQ?.time_window || formatTimeWindowFromSecs(pair.post_fallout.start_sec, pair.post_fallout.end_sec);

    if (playingQuoteId === preId || playingQuoteId === postId) {
      if (audioRef.current) audioRef.current.pause();
      setPlayingQuoteId(null);
      setBufferingQuoteId(null);
      setPlayProgress(null);
      currentRangeRef.current = null;
      return;
    }

    handleTogglePlay(
      preId,
      preTag,
      preTW,
      postTag
        ? { quoteId: postId, releaseTag: postTag, timeWindow: postTW, fallbackAudioUrl: pair.post_fallout.audio_url }
        : undefined,
      pair.pre_fallout.audio_url
    );
  };

  // Filtered quotes for Tab 2
  const filteredQuotes = useMemo(() => {
    if (!data?.quotes) return [];
    return data.quotes.filter(q => {
      if (selectedSpeaker !== 'ALL' && q.speaker !== selectedSpeaker) return false;
      if (selectedCategory !== 'ALL' && q.category !== selectedCategory) return false;
      if (selectedFallout !== 'ALL' && q.pre_or_post_fallout !== selectedFallout) return false;
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        const text = `${q.exact_quote} ${q.why_it_matters || ''} ${q.quote_id} ${q.target || ''}`.toLowerCase();
        if (!text.includes(query)) return false;
      }
      return true;
    });
  }, [data, selectedSpeaker, selectedCategory, selectedFallout, searchQuery]);

  // Helper to render Pre or Post column in Matrix
  const renderQuoteColumn = (
    pair: ContradictionPairing,
    meta: ContradictionSide,
    resolvedQuote: CuratedQuote | undefined,
    type: 'pre' | 'post'
  ) => {
    const isPre = type === 'pre';
    const quoteId = meta.quote_id || resolvedQuote?.quote_id || `${pair.pairing_id}-${isPre ? 'PRE' : 'POST'}`;
    const isIncomplete = !resolvedQuote && !meta.episode_tag && !meta.verbatim;
    const exactQuote = resolvedQuote?.exact_quote || meta.verbatim || '';
    const speaker = resolvedQuote?.speaker || pair.speaker || 'Speaker';
    const verification = resolveSpeakerVerification(
      speaker,
      resolvedQuote?.speaker_verification || meta.speaker_verification
    );
    const verificationNote = resolvedQuote?.verification_note || meta.verification_note || '';
    const date = resolvedQuote?.date || (meta.date ? meta.date.slice(0, 10) : '');
    const timeWindow = resolvedQuote?.time_window || formatTimeWindowFromSecs(meta.start_sec, meta.end_sec);
    const whyItMatters =
      resolvedQuote?.why_it_matters ||
      (isPre ? meta.claim_summary : pair.editorial_notes || meta.claim_summary);
    const category = resolvedQuote?.category || (pair.topic_anchor ? pair.topic_anchor.replace(/_/g, ' ') : undefined);
    const releaseTag = resolvedQuote?.release_tag || meta.episode_tag;
    const episodeTitle = resolvedQuote?.episode_title;
    const audioUrl = audioMap[releaseTag] || meta.audio_url;
    const range = parseTimeWindow(timeWindow);
    const isPlayingThis = playingQuoteId === quoteId;
    const speakerTheme = getSpeakerTheme(speaker);

    if (isIncomplete) {
      return (
        <div className={`p-5 flex flex-col justify-center items-start gap-2.5 ${isPre ? 'bg-emerald-950/5' : 'bg-rose-950/5'}`}>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider px-2.5 py-1 rounded bg-amber-500/15 text-amber-200 border border-amber-400/35">
            <AlertTriangle size={12} />
            {isPre ? 'Pre-Fallout Clip Not Linked Yet' : 'Post-Fallout Clip Not Linked Yet'}
          </span>
          <p className="text-xs text-slate-400 leading-relaxed">
            This side of the pairing is still an empty placeholder ({date || 'date TBD'}) with no linked episode or audio clip yet.
          </p>
        </div>
      );
    }

    return (
      <div className={`p-5 flex flex-col justify-between space-y-4 ${isPre ? 'bg-emerald-950/10' : 'bg-rose-950/10'}`}>
        <div className="space-y-3">
          {/* Row 1: Era Badge + Date */}
          <div className="flex items-center justify-between">
            <span
              className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border ${
                isPre
                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
                  : 'bg-rose-500/20 text-rose-400 border-rose-500/30'
              }`}
            >
              {isPre ? 'Pre-Fallout Commitment' : 'Post-Fallout Reversal'}
            </span>
            <span className="text-xs text-slate-400 font-mono flex items-center gap-1">
              <Clock size={11} /> {date}
            </span>
          </div>

          {/* Row 2: Speaker Badge + Verification Guard + Time Window */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {verification === 'unverified' ? (
                <span
                  title={verificationNote || 'Speaker label in underlying transcript is unlabeled/unverified.'}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-amber-500/15 text-amber-200 border border-amber-400/40"
                >
                  <AlertTriangle size={12} className="text-amber-300 shrink-0" />
                  <span>Speaker Unverified</span>
                  <span className="text-[10px] opacity-80 font-normal">(claimed: {speaker})</span>
                </span>
              ) : (
                <>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold ${speakerTheme.badge} ${speakerTheme.text} border ${speakerTheme.border}`}
                  >
                    <span>{speakerTheme.emoji || '🎙️'}</span>
                    <span>{speaker}</span>
                    {verification === 'verified' && speakerTheme.role && (
                      <span className="text-[9px] opacity-75 font-normal">({speakerTheme.role})</span>
                    )}
                  </span>
                  {verification === 'needs_review' && (
                    <span
                      title={verificationNote || 'Voice check flagged borderline match or possible Sav/Angela overlap—verify by ear.'}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-400/35"
                    >
                      <AlertTriangle size={10} /> Needs Ear Check
                    </span>
                  )}
                </>
              )}
            </div>
            {timeWindow && (
              <span className="text-[11px] font-mono text-slate-400 flex items-center gap-1 bg-slate-900/80 px-2 py-0.5 rounded border border-slate-800">
                <Clock size={11} className="text-slate-500" /> {timeWindow}
              </span>
            )}
          </div>

          {/* Verbatim Blockquote */}
          <blockquote
            className={`text-xs leading-relaxed text-slate-200 italic border-l-2 pl-3 py-1.5 ${
              isPre ? 'border-emerald-500/60' : 'border-rose-500/60'
            }`}
          >
            "{exactQuote}"
          </blockquote>

          {/* Evidentiary Significance Callout */}
          {(whyItMatters || category) && (
            <div
              className={`p-3 rounded-xl border text-xs leading-relaxed ${
                isPre
                  ? 'bg-emerald-950/20 border-emerald-500/20 text-emerald-200/90'
                  : 'bg-rose-950/20 border-rose-500/20 text-rose-200/90'
              }`}
            >
              <div
                className={`flex items-center gap-1.5 font-semibold text-[10px] uppercase tracking-wider mb-1 ${
                  isPre ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {isPre ? <Scale size={11} /> : <AlertTriangle size={11} />} Evidentiary Significance
              </div>
              <p className="text-slate-300 text-[11px] leading-relaxed">{whyItMatters || category}</p>
            </div>
          )}
        </div>

        {/* Footer: Playback Button + ID + View Episode */}
        <div className="pt-3 border-t border-slate-800/60 space-y-2">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <div className="flex items-center gap-2">
              {audioUrl ? (
                <button
                  onClick={() => handleTogglePlay(quoteId, releaseTag, timeWindow, undefined, meta.audio_url)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer shadow-sm ${
                    isPlayingThis
                      ? isPre
                        ? 'bg-emerald-500 text-slate-950 animate-pulse font-bold'
                        : 'bg-rose-500 text-slate-950 animate-pulse font-bold'
                      : isPre
                      ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40'
                      : 'bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40'
                  }`}
                  title={isPlayingThis ? 'Pause audio snippet' : 'Play isolated audio snippet'}
                >
                  {isPlayingThis && bufferingQuoteId === quoteId ? (
                    <RefreshCw size={12} className="animate-spin" />
                  ) : isPlayingThis ? (
                    <Pause size={12} className="fill-current" />
                  ) : (
                    <Play size={12} className="fill-current" />
                  )}
                  <span>
                    {isPlayingThis && bufferingQuoteId === quoteId
                      ? 'Loading clip...'
                      : isPlayingThis && playProgress
                      ? `${formatSecondsCompact(playProgress.current)} / ${formatSecondsCompact(playProgress.duration)}`
                      : `Play Clip ${range ? `(${formatSecondsCompact(range.end - range.start)})` : ''}`}
                  </span>
                </button>
              ) : (
                <button
                  onClick={() => releaseTag && onOpenTranscript?.(releaseTag, range?.start)}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-400 cursor-pointer"
                  title="Episode audio indexing in background"
                >
                  <Headphones size={11} /> <span>Audio Index</span>
                </button>
              )}

              <span className={`font-mono font-semibold ${isPre ? 'text-emerald-400' : 'text-rose-400'}`}>
                ID: {quoteId}
              </span>
            </div>

            {releaseTag && (
              <button
                onClick={() => onOpenTranscript?.(releaseTag, range?.start)}
                className="text-indigo-400 hover:text-indigo-300 hover:underline flex items-center gap-1 cursor-pointer truncate max-w-[160px]"
                title={`View episode: ${episodeTitle || releaseTag}`}
              >
                <span className="truncate">{episodeTitle || 'View Episode'}</span>
                <ChevronRight size={11} className="shrink-0" />
              </button>
            )}
          </div>

          {/* Dynamic progress bar when playing */}
          {isPlayingThis && playProgress && (
            <div className="w-full bg-slate-900 rounded-full h-1 overflow-hidden border border-slate-800">
              <div
                className={`h-full transition-all duration-150 ${isPre ? 'bg-emerald-400' : 'bg-rose-400'}`}
                style={{ width: `${Math.min(100, (playProgress.current / playProgress.duration) * 100)}%` }}
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-slate-950 text-slate-100 overflow-hidden">
      {/* ── Top Header ── */}
      <header className="px-6 py-4 border-b border-slate-800 bg-slate-900/40 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded-lg bg-indigo-500/10 border border-indigo-500/30 text-indigo-400">
              <Scale size={20} />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white flex items-center gap-2">
                Investigative Radar & Contradiction Board
              </h1>
              <p className="text-xs text-slate-400 mt-0.5">
                Relational evidence graph mapping narrative shifts, contradictions, and evidentiary callbacks.
              </p>
            </div>
          </div>
        </div>

        {/* Tab Buttons */}
        <div className="flex items-center gap-1.5 bg-slate-900/80 p-1 rounded-xl border border-slate-800">
          <button
            onClick={() => setActiveTab('matrix')}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === 'matrix' ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <AlertTriangle size={13} className={activeTab === 'matrix' ? 'text-amber-300' : ''} />
            Contradiction Matrix ({data?.stats.total_contradiction_pairs || 0})
          </button>
          <button
            onClick={() => setActiveTab('quotes')}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === 'quotes' ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Layers size={13} />
            Curated Claims ({data?.stats.total_curated_quotes || 0})
          </button>
        </div>
      </header>

      {/* ── Main View ── */}
      <div className="flex-1 min-h-0 overflow-y-auto p-6 md:p-8 pb-24">
        {loading && (
          <div className="h-64 flex flex-col items-center justify-center gap-3">
            <RefreshCw className="w-6 h-6 text-indigo-400 animate-spin" />
            <p className="text-xs text-slate-400">Loading investigative knowledge graph...</p>
          </div>
        )}

        {error && (
          <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-sm">{error}</div>
        )}

        {!loading && !error && data && (
          <>
            {/* ── TAB 1: CONTRADICTION MATRIX ── */}
            {activeTab === 'matrix' && (
              <div className="space-y-6 max-w-6xl mx-auto">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-bold uppercase tracking-wider text-slate-400">
                      Master Analytical Juxtapositions
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Side-by-side verification pairing pre-fallout commitments against post-fallout conduct.
                    </p>
                  </div>
                  <span className="text-xs font-mono text-amber-400 bg-amber-400/10 px-2.5 py-1 rounded-md border border-amber-400/20">
                    {data.contradiction_pairings.length} Master Pairings Identified
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-6">
                  {data.contradiction_pairings.map((pair, idx) => {
                    const preId = pair.pre_fallout?.quote_id || `${pair.pairing_id}-PRE`;
                    const postId = pair.post_fallout?.quote_id || `${pair.pairing_id}-POST`;
                    const preQuote = pair.pre_fallout?.quote_id ? quotesMap.get(pair.pre_fallout.quote_id) : undefined;
                    const postQuote = pair.post_fallout?.quote_id ? quotesMap.get(pair.post_fallout.quote_id) : undefined;
                    const isPairPlaying = playingQuoteId === preId || playingQuoteId === postId;
                    const displayNumber = typeof pair.number === 'number' && Number.isFinite(pair.number) ? pair.number : idx + 1;

                    return (
                      <div
                        key={pair.pairing_id}
                        className="rounded-2xl border border-slate-800 bg-slate-900/60 overflow-hidden shadow-xl"
                      >
                        {/* Pairing Header */}
                        <div className="px-5 py-3 border-b border-slate-800 bg-slate-800/40 flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-3">
                            <span className="px-2 py-0.5 rounded font-mono text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                              #{displayNumber.toString().padStart(2, '0')}
                            </span>
                            <h3 className="text-sm font-bold text-slate-100">{pair.title}</h3>
                            {pair.curated === false && (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                                AI-Discovered
                                {typeof pair.documentary_severity === 'number'
                                  ? ` · Sev ${pair.documentary_severity.toFixed(1)}/4`
                                  : ''}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2">
                            {Array.isArray(pair.incomplete_sides) && pair.incomplete_sides.length > 0 ? (
                              <span className="text-[11px] font-semibold text-amber-300 bg-amber-500/15 border border-amber-400/35 px-2.5 py-1 rounded-lg flex items-center gap-1">
                                <AlertTriangle size={12} /> Incomplete — Missing Clip
                              </span>
                            ) : (
                              <>
                                <button
                                  onClick={() => handlePlayPairing(pair)}
                                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer shadow-sm ${
                                    isPairPlaying
                                      ? 'bg-amber-500 text-slate-950 animate-pulse font-bold shadow-amber-500/20'
                                      : 'bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40'
                                  }`}
                                  title="Play Pre-Fallout commitment followed immediately by Post-Fallout reversal"
                                >
                                  {isPairPlaying ? <Pause size={12} className="fill-current" /> : <Play size={12} className="fill-current" />}
                                  <span>{isPairPlaying ? 'Pause Comparison' : 'Play Both ▶'}</span>
                                </button>
                                <span className="text-[11px] font-semibold text-rose-400 flex items-center gap-1">
                                  <AlertTriangle size={12} /> Direct Contradiction
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        {/* Side-by-Side Dual Card */}
                        <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-800">
                          {renderQuoteColumn(pair, pair.pre_fallout, preQuote, 'pre')}
                          {renderQuoteColumn(pair, pair.post_fallout, postQuote, 'post')}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ── TAB 2: CURATED CLAIMS EXPLORER ── */}
            {activeTab === 'quotes' && (
              <div className="space-y-6 max-w-6xl mx-auto">
                {/* Search & Filter Bar */}
                <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800 flex flex-col md:flex-row items-center gap-3">
                  <div className="relative flex-1 w-full">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" size={15} />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={e => setSearchQuery(e.target.value)}
                      placeholder="Filter claims by quote text, quote ID, why it matters, or target..."
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-4 py-2 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  {/* Speaker Filter */}
                  <select
                    value={selectedSpeaker}
                    onChange={e => setSelectedSpeaker(e.target.value)}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-300 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="ALL">All Speakers ({data.speakers.length})</option>
                    {data.speakers.map(s => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>

                  {/* Category Filter */}
                  <select
                    value={selectedCategory}
                    onChange={e => setSelectedCategory(e.target.value)}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-300 focus:outline-none focus:border-indigo-500 max-w-[200px]"
                  >
                    <option value="ALL">All Categories ({data.categories.length})</option>
                    {data.categories.map(c => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>

                  {/* Fallout Period Filter */}
                  <select
                    value={selectedFallout}
                    onChange={e => setSelectedFallout(e.target.value as any)}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-300 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="ALL">All Eras</option>
                    <option value="PRE-FALLOUT">Pre-Fallout (Alliance)</option>
                    <option value="POST-FALLOUT">Post-Fallout (Conflict)</option>
                  </select>
                </div>

                <div className="flex items-center justify-between text-xs text-slate-400 px-1">
                  <span>
                    Showing {filteredQuotes.length} of {data.quotes.length} curated quotes
                  </span>
                </div>

                {/* Quotes Cards Grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {filteredQuotes.map(q => {
                    const speakerTheme = getSpeakerTheme(q.speaker);
                    const isPre = q.pre_or_post_fallout === 'PRE-FALLOUT';
                    const range = parseTimeWindow(q.time_window);
                    const isPlayingThis = playingQuoteId === q.quote_id;
                    const audioUrl = audioMap[q.release_tag];

                    return (
                      <div
                        key={q.quote_id}
                        className="p-5 rounded-xl border border-slate-800 bg-slate-900/60 flex flex-col justify-between space-y-3 hover:border-slate-700 transition-colors"
                      >
                        <div className="space-y-2.5">
                          {/* Row 1: ID, Speaker & Era Badge */}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-xs font-bold text-indigo-400">{q.quote_id}</span>
                              {(() => {
                                const qVer = resolveSpeakerVerification(q.speaker, q.speaker_verification);
                                if (qVer === 'unverified') {
                                  return (
                                    <span
                                      title={q.verification_note || 'Underlying transcript segment is unlabeled/unverified.'}
                                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-400/40"
                                    >
                                      <AlertTriangle size={11} className="text-amber-300" />
                                      <span>Speaker Unverified</span>
                                      <span className="text-[10px] opacity-80 font-normal">({q.speaker})</span>
                                    </span>
                                  );
                                }
                                return (
                                  <>
                                    <span
                                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold ${speakerTheme.badge} ${speakerTheme.text} border ${speakerTheme.border}`}
                                    >
                                      <span>{speakerTheme.emoji || '🎙️'}</span>
                                      <span>{q.speaker}</span>
                                    </span>
                                    {qVer === 'needs_review' && (
                                      <span
                                        title={q.verification_note || 'Voice check flagged borderline match—verify by ear.'}
                                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-400/35"
                                      >
                                        <AlertTriangle size={10} /> Needs Ear Check
                                      </span>
                                    )}
                                  </>
                                );
                              })()}
                            </div>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded font-mono border ${
                                isPre
                                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                  : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
                              }`}
                            >
                              {q.pre_or_post_fallout}
                            </span>
                          </div>

                          {/* Time window */}
                          {q.time_window && (
                            <div className="text-[11px] font-mono text-slate-400 flex items-center gap-1">
                              <Clock size={11} className="text-slate-500" /> {q.time_window}
                            </div>
                          )}

                          <blockquote className="text-xs text-slate-200 italic border-l-2 border-indigo-500/40 pl-2.5 py-1 leading-relaxed">
                            "{q.exact_quote}"
                          </blockquote>

                          {q.why_it_matters && (
                            <div className="text-[11px] text-slate-300 bg-slate-950/60 p-2.5 rounded-lg border border-slate-800/60 leading-relaxed">
                              <strong className="text-indigo-300 font-semibold block mb-0.5">
                                Evidentiary Significance:
                              </strong>
                              {q.why_it_matters}
                            </div>
                          )}
                        </div>

                        {/* Footer: Play Audio Button + Category + Link */}
                        <div className="pt-2.5 border-t border-slate-800/80 space-y-2 text-[11px] text-slate-400">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              {audioUrl ? (
                                <button
                                  onClick={() => handleTogglePlay(q.quote_id, q.release_tag, q.time_window)}
                                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer shadow-sm ${
                                    isPlayingThis
                                      ? 'bg-indigo-500 text-white animate-pulse font-bold'
                                      : 'bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/40'
                                  }`}
                                  title={isPlayingThis ? 'Pause audio snippet' : 'Play isolated audio snippet'}
                                >
                                  {isPlayingThis ? (
                                    <Pause size={12} className="fill-current" />
                                  ) : (
                                    <Play size={12} className="fill-current" />
                                  )}
                                  <span>
                                    {isPlayingThis && playProgress
                                      ? `${formatSecondsCompact(playProgress.current)} / ${formatSecondsCompact(playProgress.duration)}`
                                      : `Play Clip ${range ? `(${formatSecondsCompact(range.end - range.start)})` : ''}`}
                                  </span>
                                </button>
                              ) : (
                                <span className="font-mono text-slate-500">{q.date}</span>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              <span className="truncate max-w-[180px] text-slate-400" title={q.category}>
                                {q.category}
                              </span>
                              {q.release_tag && (
                                <button
                                  onClick={() => onOpenTranscript?.(q.release_tag, range?.start)}
                                  className="text-indigo-400 hover:text-indigo-300 cursor-pointer"
                                  title="Jump to Episode Transcript"
                                >
                                  <ExternalLink size={12} />
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Dynamic progress bar when playing in Tab 2 */}
                          {isPlayingThis && playProgress && (
                            <div className="w-full bg-slate-900 rounded-full h-1 overflow-hidden border border-slate-800">
                              <div
                                className="h-full bg-indigo-500 transition-all duration-150"
                                style={{
                                  width: `${Math.min(100, (playProgress.current / playProgress.duration) * 100)}%`
                                }}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

          </>
        )}
      </div>
    </div>
  );
};

export default InvestigativeRadar;
