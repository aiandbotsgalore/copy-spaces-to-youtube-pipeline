import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FileSearch,
  Headphones,
  Loader2,
  Mic2,
  Pause,
  Play,
  Radio,
  Rss,
  Scissors,
  Search,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { LegalTab } from './LegalModal';
import {
  type DemoClipItem,
  type DemoSpaceSummary,
  type LandingRssKey,
  LANDING_RSS_FEEDS,
  filterDemoTranscriptTurns,
  formatLandingTimestamp,
  getShortDemoTitle,
  splitHighlightChunks,
} from '../utils/publicLanding';

interface PublicLandingPageProps {
  cloudAuthConfigured: boolean;
  onOpenAuthModal: () => void;
  onEnterWorkspace: (panel: 'dashboard' | 'transcripts' | 'rss-preview' | 'clips') => void;
  onOpenSelfHost: () => void;
  onOpenLegal: (tab: LegalTab) => void;
}

type PreviewTab = 'transcript' | 'clips' | 'rss';

const SPEAKER_BADGE_STYLES = [
  'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
  'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  'bg-amber-500/15 text-amber-300 border-amber-500/30',
  'bg-sky-500/15 text-sky-300 border-sky-500/30',
];

const QUICK_SEARCH_TERMS = ['Whisper', 'RSS', 'timestamps', 'YouTube'];

const WAVEFORM_BARS = [28, 52, 74, 42, 86, 62, 34, 78, 54, 92, 46, 68, 38, 82, 58, 44, 70, 32];

const GoogleMark: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" className="shrink-0">
    <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
    <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
    <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
    <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
  </svg>
);

const PublicLandingPage: React.FC<PublicLandingPageProps> = ({
  cloudAuthConfigured,
  onOpenAuthModal,
  onEnterWorkspace,
  onOpenSelfHost,
  onOpenLegal,
}) => {
  const [redirecting, setRedirecting] = useState(false);
  const [loadingDemo, setLoadingDemo] = useState(true);
  const [demoSpaces, setDemoSpaces] = useState<DemoSpaceSummary[]>([]);
  const [demoClips, setDemoClips] = useState<DemoClipItem[]>([]);
  const [rssXmlMap, setRssXmlMap] = useState<Partial<Record<LandingRssKey, string>>>({});
  const [rssErrorMap, setRssErrorMap] = useState<Partial<Record<LandingRssKey, boolean>>>({});
  const [rssRetryNonce, setRssRetryNonce] = useState(0);
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [previewTab, setPreviewTab] = useState<PreviewTab>('transcript');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRssKey, setSelectedRssKey] = useState<LandingRssKey>('podcast');
  const [copiedRssKey, setCopiedRssKey] = useState<LandingRssKey | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);

  // Self-contained preview audio player state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const tabButtonRefs = useRef<Partial<Record<PreviewTab, HTMLButtonElement | null>>>({});
  const [activeAudioSrc, setActiveAudioSrc] = useState<string>('');
  const [activeClipId, setActiveClipId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [audioError, setAudioError] = useState(false);

  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setRedirecting(false);
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadDemoPack = async () => {
      try {
        const [spacesRes, clipsRes] = await Promise.all([
          fetch('./transcripts/transcripts_summary_index.json'),
          fetch('./clips/clips_catalog.json'),
        ]);
        if (!cancelled && spacesRes.ok) {
          const parsed = (await spacesRes.json()) as DemoSpaceSummary[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            setDemoSpaces(parsed);
            setSelectedTag(parsed[0].release_tag);
            setActiveAudioSrc(parsed[0].audio_url);
            setDuration(parsed[0].duration_sec || 0);
          }
        }
        if (!cancelled && clipsRes.ok) {
          const parsedClips = (await clipsRes.json()) as DemoClipItem[];
          if (Array.isArray(parsedClips)) {
            setDemoClips(parsedClips);
          }
        }
      } catch {
        // Leave sample console in clean graceful fallback state.
      } finally {
        if (!cancelled) setLoadingDemo(false);
      }
    };
    void loadDemoPack();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load RSS XML lazily when the RSS tab is opened (surfaces errors + Retry instead of hanging)
  useEffect(() => {
    if (previewTab !== 'rss') return;
    if (rssXmlMap[selectedRssKey]) return;
    const meta = LANDING_RSS_FEEDS.find(f => f.key === selectedRssKey);
    if (!meta) return;
    let cancelled = false;
    setRssErrorMap(prev => (prev[selectedRssKey] ? { ...prev, [selectedRssKey]: false } : prev));
    fetch(meta.path)
      .then(res => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then(text => {
        if (cancelled) return;
        if (text) {
          setRssXmlMap(prev => ({ ...prev, [selectedRssKey]: text }));
        } else {
          setRssErrorMap(prev => ({ ...prev, [selectedRssKey]: true }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRssErrorMap(prev => ({ ...prev, [selectedRssKey]: true }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [previewTab, selectedRssKey, rssXmlMap, rssRetryNonce]);

  // Stop audio and clear copy timer cleanly on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const activeSpace = useMemo(
    () => demoSpaces.find(s => s.release_tag === selectedTag) || demoSpaces[0] || null,
    [demoSpaces, selectedTag],
  );

  const speakerColorMap = useMemo(() => {
    const map = new Map<string, string>();
    const names = activeSpace?.speakers || [];
    names.forEach((name, idx) => {
      map.set(name, SPEAKER_BADGE_STYLES[idx % SPEAKER_BADGE_STYLES.length]);
    });
    return map;
  }, [activeSpace]);

  const filteredTurns = useMemo(
    () => filterDemoTranscriptTurns(activeSpace?.segments || [], searchQuery),
    [activeSpace, searchQuery],
  );

  const spaceClips = useMemo(() => {
    if (!activeSpace) return [];
    return demoClips.filter(c => c.release_tag === activeSpace.release_tag);
  }, [demoClips, activeSpace]);

  const activeSpeaker = useMemo(() => {
    if (activeClipId) {
      const clip = demoClips.find(c => c.id === activeClipId);
      if (clip?.speakers?.[0]) return clip.speakers[0];
    }
    if (!activeSpace) return '';
    const turn = activeSpace.segments.find(
      seg => currentTime >= seg.start && currentTime <= seg.end,
    );
    return turn?.speaker || activeSpace.speakers[0] || '';
  }, [activeClipId, activeSpace, currentTime, demoClips]);

  const selectedRssMeta = useMemo(
    () => LANDING_RSS_FEEDS.find(f => f.key === selectedRssKey) || LANDING_RSS_FEEDS[0],
    [selectedRssKey],
  );

  const handleStartGoogleSignIn = useCallback(() => {
    if (cloudAuthConfigured) {
      if (redirecting) return;
      setRedirecting(true);
      window.location.href = '/api/auth/google/login';
      return;
    }
    onOpenAuthModal();
  }, [cloudAuthConfigured, onOpenAuthModal, redirecting]);

  const handleSelectSpace = useCallback((space: DemoSpaceSummary) => {
    setSelectedTag(space.release_tag);
    setActiveClipId(null);
    setAudioError(false);
    setCurrentTime(0);
    setDuration(space.duration_sec || 0);
    pendingSeekRef.current = null;
    setActiveAudioSrc(space.audio_url);
    setIsPlaying(false);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
  }, []);

  const handleTogglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !activeAudioSrc) return;
    if (audio.paused) {
      setAudioError(false);
      void audio.play().catch(() => {
        setAudioError(true);
        setIsPlaying(false);
      });
    } else {
      audio.pause();
    }
  }, [activeAudioSrc]);

  const handleSeekTo = useCallback(
    (seconds: number) => {
      if (!activeSpace || !Number.isFinite(seconds)) return;
      const safeTarget = Math.max(0, seconds);
      setAudioError(false);
      const needsSwitch = activeClipId !== null || activeAudioSrc !== activeSpace.audio_url;
      if (needsSwitch) {
        setActiveClipId(null);
        setActiveAudioSrc(activeSpace.audio_url);
        setDuration(activeSpace.duration_sec || 0);
        pendingSeekRef.current = safeTarget;
        setCurrentTime(safeTarget);
        return;
      }
      const audio = audioRef.current;
      if (!audio) return;
      const maxDur =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : Number.isFinite(activeSpace.duration_sec) && activeSpace.duration_sec > 0
          ? activeSpace.duration_sec
          : safeTarget;
      const clamped = Math.max(0, Math.min(safeTarget, maxDur));
      try {
        audio.currentTime = clamped;
      } catch {}
      setCurrentTime(clamped);
      if (audio.paused) {
        void audio.play().catch(() => {
          setAudioError(true);
          setIsPlaying(false);
        });
      }
    },
    [activeClipId, activeAudioSrc, activeSpace],
  );

  const handleToggleClip = useCallback(
    (clip: DemoClipItem) => {
      const audio = audioRef.current;
      if (activeClipId === clip.id && audio) {
        if (audio.paused) {
          setAudioError(false);
          void audio.play().catch(() => {
            setAudioError(true);
            setIsPlaying(false);
          });
        } else {
          audio.pause();
        }
        return;
      }
      setAudioError(false);
      setActiveClipId(clip.id);
      setCurrentTime(0);
      setDuration(clip.duration || 0);
      pendingSeekRef.current = 0;
      setActiveAudioSrc(clip.file_path);
    },
    [activeClipId],
  );

  // Trigger autoplay after switching audio source for a timestamp jump or clip click
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !activeAudioSrc) return;
    audio.load();
    if (pendingSeekRef.current !== null) {
      const target = pendingSeekRef.current;
      pendingSeekRef.current = null;
      const playAtTarget = () => {
        try {
          audio.currentTime = Math.max(0, Math.min(target, audio.duration || target));
        } catch {}
        void audio.play().catch(() => {
          setAudioError(true);
          setIsPlaying(false);
        });
      };
      if (audio.readyState >= 1) {
        playAtTarget();
      } else {
        audio.addEventListener('loadedmetadata', playAtTarget, { once: true });
        return () => audio.removeEventListener('loadedmetadata', playAtTarget);
      }
    }
  }, [activeAudioSrc]);

  const handleCopyRss = useCallback(async (meta: typeof selectedRssMeta) => {
    const url = typeof window !== 'undefined'
      ? new URL(meta.path, window.location.href).toString()
      : meta.filename;
    setCopyFailed(false);
    try {
      if (!navigator.clipboard?.writeText) {
        setCopyFailed(true);
        return;
      }
      await navigator.clipboard.writeText(url);
      if (!mountedRef.current) return;
      setCopiedRssKey(meta.key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedRssKey(prev => (prev === meta.key ? null : prev));
        }
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      if (mountedRef.current) setCopyFailed(true);
    }
  }, []);

  const handlePreviewTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    const tabOrder: PreviewTab[] = ['transcript', 'clips', 'rss'];
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabOrder.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabOrder.length) % tabOrder.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabOrder.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = tabOrder[nextIndex];
    setPreviewTab(nextTab);
    tabButtonRefs.current[nextTab]?.focus();
  }, []);

  const safeCurrentTime = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;
  const displayDuration =
    Number.isFinite(duration) && duration > 0
      ? duration
      : Number.isFinite(activeSpace?.duration_sec) && (activeSpace?.duration_sec || 0) > 0
      ? activeSpace!.duration_sec
      : 0;
  const progressPct = displayDuration > 0 ? Math.min(100, (safeCurrentTime / displayDuration) * 100) : 0;

  return (
    <div className="min-h-screen bg-[#020617] text-slate-100 overflow-x-hidden selection:bg-indigo-500 selection:text-white">
      {/* Subtle ambient broadcast-studio glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 -z-10"
        style={{
          backgroundImage:
            'radial-gradient(60rem 36rem at 78% -6%, rgba(99,102,241,0.16), transparent 62%), radial-gradient(42rem 28rem at 12% 18%, rgba(16,185,129,0.06), transparent 60%), radial-gradient(36rem 24rem at 52% 92%, rgba(249,115,22,0.05), transparent 60%)',
        }}
      />

      {/* Hidden shared audio element for the interactive sample Space preview */}
      <audio
        ref={audioRef}
        src={activeAudioSrc || undefined}
        muted={muted}
        preload="metadata"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={() => {
          setIsPlaying(false);
          setCurrentTime(0);
        }}
        onTimeUpdate={e => {
          const t = e.currentTarget.currentTime;
          if (Number.isFinite(t) && t >= 0) setCurrentTime(t);
        }}
        onLoadedMetadata={e => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onError={() => {
          setAudioError(true);
          setIsPlaying(false);
        }}
      />

      {/* ── Top Bar ── */}
      <header className="sticky top-0 z-40 border-b border-slate-800/80 bg-[#020617]/85 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
            className="flex items-center gap-2.5 min-w-0 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 rounded-lg"
          >
            <span className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 shrink-0">
              <Mic2 size={18} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex flex-col leading-tight">
              <span className="font-bold text-base tracking-tight text-white">SpacePipe</span>
              <span className="hidden sm:block text-[11px] text-slate-400">X Spaces to Podcasts</span>
            </span>
          </button>

          <nav aria-label="Landing sections" className="hidden lg:flex items-center gap-6 text-sm text-slate-400">
            <button
              type="button"
              onClick={() => document.getElementById('demo')?.scrollIntoView({ behavior: 'smooth' })}
              className="rounded-md px-1.5 py-1 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Live Demo
            </button>
            <button
              type="button"
              onClick={() => document.getElementById('workflow')?.scrollIntoView({ behavior: 'smooth' })}
              className="rounded-md px-1.5 py-1 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              How It Works
            </button>
            <button
              type="button"
              onClick={() => document.getElementById('beta')?.scrollIntoView({ behavior: 'smooth' })}
              className="rounded-md px-1.5 py-1 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Free Beta
            </button>
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onEnterWorkspace('dashboard')}
              className="hidden sm:inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-lg text-sm font-medium text-slate-300 hover:text-white hover:bg-slate-900 border border-transparent hover:border-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Explore Demo
            </button>
            <button
              type="button"
              onClick={handleStartGoogleSignIn}
              disabled={redirecting}
              aria-busy={redirecting}
              className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-2 min-h-[40px] rounded-lg bg-white hover:bg-slate-100 disabled:bg-slate-700 disabled:text-slate-300 text-slate-950 text-sm font-semibold shadow-sm transition-colors cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#020617]"
            >
              <GoogleMark />
              <span>{redirecting ? 'Opening…' : 'Sign in'}</span>
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* ── Hero + Interactive Studio Console ── */}
        <section className="max-w-6xl mx-auto px-4 sm:px-6 pt-10 pb-14 lg:pt-16 lg:pb-20">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-10 xl:gap-8 items-start">
            {/* Left column: Value prop & CTAs */}
            <div className="xl:col-span-5 xl:pt-4">
              <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-300 text-xs font-medium mb-6">
                <span className="w-2 h-2 rounded-full bg-emerald-400 motion-safe:animate-pulse" aria-hidden="true" />
                <span>Free &amp; uncapped beta · Open now</span>
              </div>

              <h1 className="text-4xl sm:text-5xl font-bold tracking-tight text-white leading-[1.08] mb-5">
                Turn X Spaces into Searchable Podcasts
              </h1>

              <p className="text-base sm:text-lg text-slate-300 leading-relaxed mb-7 max-w-xl">
                Paste a Space link or auto-watch any <span className="font-mono text-indigo-300">@username</span>. Get speaker-labeled transcripts, AI chapters, highlight clips, and YouTube-ready RSS feeds automatically.
              </p>

              <div className="flex flex-col sm:flex-row sm:items-center gap-3 mb-5">
                <button
                  type="button"
                  onClick={handleStartGoogleSignIn}
                  disabled={redirecting}
                  aria-busy={redirecting}
                  className="inline-flex items-center justify-center gap-2.5 px-5 py-3 min-h-[48px] rounded-xl bg-white hover:bg-slate-100 disabled:bg-slate-700 disabled:text-slate-300 text-slate-950 text-sm font-semibold shadow-lg shadow-indigo-950/40 transition-colors cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#020617]"
                >
                  <GoogleMark />
                  <span>{redirecting ? 'Redirecting to Google…' : 'Start Free with Google'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onEnterWorkspace('dashboard')}
                  className="inline-flex items-center justify-center gap-2 px-5 py-3 min-h-[48px] rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700/90 text-slate-100 text-sm font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  <span>Explore Full Demo</span>
                  <ArrowRight size={16} className="text-indigo-400" aria-hidden="true" />
                </button>
              </div>

              <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">
                No credit card required. No X login or cookies. Works for hosts, podcasters, and clip creators.
              </p>
            </div>

            {/* Right column: Interactive Live Demo Preview Console */}
            <div id="demo" className="xl:col-span-7 scroll-mt-24">
              <div className="rounded-2xl bg-[#0a1020] border border-slate-800 shadow-2xl shadow-black/50 overflow-hidden">
                {/* Console chrome & Space selector */}
                <div className="px-4 py-3 border-b border-slate-800 bg-[#070d1b] flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Radio size={14} className="text-emerald-400 shrink-0" aria-hidden="true" />
                      <span className="text-xs font-semibold uppercase tracking-wider text-slate-300 truncate">
                        <span className="sm:hidden">Sample Space</span>
                        <span className="hidden sm:inline">Interactive Sample Space</span>
                      </span>
                    </div>
                    <span className="text-[11px] font-mono text-slate-400 shrink-0">
                      <span className="sm:hidden">Demo audio</span>
                      <span className="hidden sm:inline">Demo audio · No login</span>
                    </span>
                  </div>

                  {demoSpaces.length > 0 && (
                    <div
                      role="group"
                      aria-label="Sample Spaces"
                      className="flex items-center gap-1.5 overflow-x-auto pb-0.5 snap-x"
                    >
                      {demoSpaces.map(space => {
                        const selected = space.release_tag === activeSpace?.release_tag;
                        return (
                          <button
                            key={space.release_tag}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => handleSelectSpace(space)}
                            className={`px-3 py-2 sm:py-1.5 min-h-[40px] sm:min-h-[34px] rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0 snap-start border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                              selected
                                ? 'bg-indigo-500/20 text-indigo-200 border-indigo-500/40'
                                : 'bg-slate-900/70 text-slate-400 border-slate-800 hover:text-slate-200 hover:border-slate-700'
                            }`}
                          >
                            {getShortDemoTitle(space.title)}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {loadingDemo ? (
                  <div role="status" className="py-20 flex flex-col items-center justify-center gap-3 text-slate-400">
                    <Loader2 size={22} className="animate-spin text-indigo-400" aria-hidden="true" />
                    <span className="text-xs font-medium">Loading interactive sample Space…</span>
                  </div>
                ) : !activeSpace ? (
                  <div className="p-8 text-center space-y-3">
                    <p className="text-sm text-slate-300">Sample preview unavailable offline.</p>
                    <button
                      type="button"
                      onClick={() => onEnterWorkspace('dashboard')}
                      className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                    >
                      Open Demo Workspace <ArrowRight size={14} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Active episode title + Broadcast Audio Bar */}
                    <div className="px-4 py-4 border-b border-slate-800/80 bg-[#0c1426]/80 space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h2 className="text-sm sm:text-base font-semibold text-white leading-snug">
                            {activeSpace.title}
                          </h2>
                          <p className="text-xs text-slate-400 mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-mono text-indigo-300">@{activeSpace.host_handle}</span>
                            <span aria-hidden="true">·</span>
                            <span>{activeSpace.speakers.length} speakers</span>
                            {activeSpeaker && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-slate-300">Speaking: {activeSpeaker}</span>
                              </>
                            )}
                          </p>
                        </div>
                        {activeClipId && (
                          <button
                            type="button"
                            onClick={() => handleSelectSpace(activeSpace)}
                            className="text-[11px] font-medium text-amber-300 hover:text-amber-200 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 rounded-md bg-amber-500/10 border border-amber-500/25 whitespace-nowrap cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                          >
                            Back to full Space
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-3 p-2.5 rounded-xl bg-slate-950/90 border border-slate-800">
                        <button
                          type="button"
                          onClick={handleTogglePlay}
                          aria-label={isPlaying ? 'Pause sample audio' : 'Play sample audio'}
                          className="w-11 h-11 rounded-full bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                        >
                          {isPlaying ? <Pause size={18} aria-hidden="true" /> : <Play size={18} className="translate-x-0.5" aria-hidden="true" />}
                        </button>

                        <div className="flex-1 min-w-0 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-end gap-[3px] h-4" aria-hidden="true">
                              {WAVEFORM_BARS.map((height, idx) => {
                                const filled = (idx / WAVEFORM_BARS.length) * 100 <= progressPct;
                                return (
                                  <span
                                    key={idx}
                                    className={`w-[3px] rounded-full transition-colors ${
                                      filled ? 'bg-indigo-400' : 'bg-slate-700'
                                    } ${isPlaying ? 'motion-safe:animate-pulse' : ''}`}
                                    style={{
                                      height: `${Math.max(25, height)}%`,
                                      animationDelay: isPlaying ? `${(idx % 6) * 110}ms` : undefined,
                                    }}
                                  />
                                );
                              })}
                            </div>
                            <span className="font-mono text-[11px] text-slate-300 shrink-0 tabular-nums">
                              {formatLandingTimestamp(safeCurrentTime)} / {formatLandingTimestamp(displayDuration)}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={displayDuration > 0 ? displayDuration : 1}
                            step={0.1}
                            value={Math.min(safeCurrentTime, displayDuration || 1)}
                            disabled={displayDuration <= 0}
                            onChange={e => {
                              const next = Number(e.target.value);
                              if (!Number.isFinite(next)) return;
                              const clamped = Math.max(0, Math.min(next, displayDuration || next));
                              setCurrentTime(clamped);
                              if (audioRef.current) {
                                try {
                                  audioRef.current.currentTime = clamped;
                                } catch {}
                              }
                            }}
                            aria-label="Seek sample audio"
                            className="w-full h-1.5 accent-indigo-500 bg-slate-800 rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          />
                        </div>

                        <button
                          type="button"
                          onClick={() => setMuted(m => !m)}
                          aria-label={muted ? 'Unmute sample audio' : 'Mute sample audio'}
                          aria-pressed={muted}
                          className="w-10 h-10 sm:w-9 sm:h-9 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                        >
                          {muted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
                        </button>
                      </div>

                      {audioError && (
                        <p role="alert" className="text-xs text-amber-300">
                          Browser blocked playback or sample audio failed to load. Press play again to retry.
                        </p>
                      )}
                    </div>

                    {/* Preview Tabs */}
                    <div
                      role="tablist"
                      aria-label="Demo preview views"
                      className="grid grid-cols-3 border-b border-slate-800 bg-[#070d1b]"
                    >
                      {([
                        { id: 'transcript', label: 'Transcript', icon: FileSearch },
                        { id: 'clips', label: `Clips (${spaceClips.length})`, icon: Scissors },
                        { id: 'rss', label: 'RSS Feeds', icon: Rss },
                      ] as const).map((tab, tabIdx) => {
                        const Icon = tab.icon;
                        const active = previewTab === tab.id;
                        return (
                          <button
                            key={tab.id}
                            ref={el => { tabButtonRefs.current[tab.id] = el; }}
                            id={`landing-tab-${tab.id}`}
                            role="tab"
                            type="button"
                            tabIndex={active ? 0 : -1}
                            aria-selected={active}
                            aria-controls="landing-preview-tabpanel"
                            onClick={() => setPreviewTab(tab.id)}
                            onKeyDown={e => handlePreviewTabKeyDown(e, tabIdx)}
                            className={`flex items-center justify-center gap-1.5 py-3 min-h-[44px] text-xs font-semibold border-b-2 -mb-px transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400 ${
                              active
                                ? 'text-indigo-300 border-indigo-400 bg-indigo-500/5'
                                : 'text-slate-400 border-transparent hover:text-slate-200'
                            }`}
                          >
                            <Icon size={14} className="shrink-0" aria-hidden="true" />
                            <span className="truncate">{tab.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Tab Panel Body */}
                    <div
                      id="landing-preview-tabpanel"
                      role="tabpanel"
                      aria-labelledby={`landing-tab-${previewTab}`}
                      className="p-4 h-[332px] overflow-y-auto bg-[#0a1020]"
                    >
                      {previewTab === 'transcript' && (
                        <div className="space-y-3">
                          <div className="relative">
                            <Search
                              size={14}
                              aria-hidden="true"
                              className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none"
                            />
                            <input
                              type="search"
                              value={searchQuery}
                              onChange={e => setSearchQuery(e.target.value)}
                              placeholder="Search quotes or speakers…"
                              aria-label="Search sample transcript"
                              className="w-full pl-9 pr-9 py-2.5 rounded-lg bg-slate-950 border border-slate-700/90 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                            />
                            {searchQuery && (
                              <button
                                type="button"
                                onClick={() => setSearchQuery('')}
                                aria-label="Clear transcript search"
                                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 rounded text-slate-400 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                              >
                                <X size={14} aria-hidden="true" />
                              </button>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Quick search examples">
                            <span className="text-[11px] text-slate-500 mr-1">Try:</span>
                            {QUICK_SEARCH_TERMS.map(term => {
                              const isTermActive = searchQuery.trim().toLowerCase() === term.toLowerCase();
                              return (
                                <button
                                  key={term}
                                  type="button"
                                  aria-pressed={isTermActive}
                                  onClick={() => setSearchQuery(term)}
                                  className={`px-2.5 py-1.5 sm:px-2 sm:py-0.5 min-h-[34px] sm:min-h-0 rounded-md border text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                                    isTermActive
                                      ? 'bg-indigo-500/20 border-indigo-500/40 text-indigo-200'
                                      : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-slate-300 hover:text-indigo-300'
                                  }`}
                                >
                                  {term}
                                </button>
                              );
                            })}
                          </div>

                          {filteredTurns.length === 0 ? (
                            <p className="text-xs text-slate-400 py-8 text-center">
                              No matches for &ldquo;{searchQuery}&rdquo; in this sample Space. Try another keyword or switch Spaces above.
                            </p>
                          ) : (
                            <div className="space-y-2.5">
                              {filteredTurns.map((turn, idx) => {
                                const badgeClass =
                                  speakerColorMap.get(turn.speaker) || SPEAKER_BADGE_STYLES[0];
                                const isCurrent =
                                  !activeClipId && currentTime >= turn.start && currentTime <= turn.end;
                                return (
                                  <button
                                    key={`${turn.start}-${idx}`}
                                    type="button"
                                    onClick={() => handleSeekTo(turn.start)}
                                    className={`w-full text-left p-3 rounded-xl border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                                      isCurrent
                                        ? 'bg-indigo-500/10 border-indigo-500/40'
                                        : 'bg-slate-950/60 border-slate-800/80 hover:border-slate-700 hover:bg-slate-900/70'
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-2 mb-1.5">
                                      <span className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-medium ${badgeClass}`}>
                                        {turn.speaker}
                                      </span>
                                      <span className="font-mono text-[11px] text-indigo-300 tabular-nums">
                                        {formatLandingTimestamp(turn.start)}
                                      </span>
                                    </div>
                                    <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">
                                      {splitHighlightChunks(turn.text, searchQuery).map((chunk, cIdx) =>
                                        chunk.match ? (
                                          <mark
                                            key={cIdx}
                                            className="bg-amber-400/30 text-amber-200 rounded px-0.5"
                                          >
                                            {chunk.text}
                                          </mark>
                                        ) : (
                                          <React.Fragment key={cIdx}>{chunk.text}</React.Fragment>
                                        ),
                                      )}
                                    </p>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {previewTab === 'clips' && (
                        <div className="space-y-3">
                          <p className="text-xs text-slate-400">
                            Standout moments pulled straight from speaker-labeled transcripts and published to <span className="font-mono text-indigo-300">clips.xml</span>.
                          </p>
                          {spaceClips.map(clip => {
                            const clipActive = activeClipId === clip.id && isPlaying;
                            return (
                              <div
                                key={clip.id}
                                className={`p-3.5 rounded-xl border transition-colors ${
                                  activeClipId === clip.id
                                    ? 'bg-indigo-500/10 border-indigo-500/40'
                                    : 'bg-slate-950/60 border-slate-800/80'
                                }`}
                              >
                                <div className="flex items-start justify-between gap-3">
                                  <div className="min-w-0">
                                    <p className="text-xs sm:text-sm font-semibold text-white leading-snug">
                                      {clip.title}
                                    </p>
                                    <p className="text-[11px] text-slate-400 mt-1 flex flex-wrap items-center gap-x-2">
                                      <span>{clip.speakers.join(', ')}</span>
                                      <span aria-hidden="true">·</span>
                                      <span className="font-mono tabular-nums">
                                        {formatLandingTimestamp(clip.start_seconds)}–{formatLandingTimestamp(clip.end_seconds)}
                                      </span>
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => handleToggleClip(clip)}
                                    aria-label={clipActive ? `Pause clip ${clip.title}` : `Play clip ${clip.title}`}
                                    aria-pressed={clipActive}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                                  >
                                    {clipActive ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                                    <span>{clipActive ? 'Pause' : 'Play'}</span>
                                  </button>
                                </div>
                                <p className="text-xs text-slate-300 leading-relaxed mt-2.5 border-l-2 border-indigo-500/50 pl-3">
                                  &ldquo;{clip.transcript_snippet}&rdquo;
                                </p>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {previewTab === 'rss' && (
                        <div className="space-y-3">
                          <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Sample RSS feeds">
                            {LANDING_RSS_FEEDS.map(feed => {
                              const selected = feed.key === selectedRssKey;
                              return (
                                <button
                                  key={feed.key}
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => setSelectedRssKey(feed.key)}
                                  className={`px-3 py-1.5 min-h-[34px] rounded-lg text-xs font-mono border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
                                    selected
                                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                                      : 'bg-slate-950/70 text-slate-400 border-slate-800 hover:text-slate-200'
                                  }`}
                                >
                                  {feed.filename}
                                </button>
                              );
                            })}
                          </div>

                          <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-slate-950/80 border border-slate-800">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-xs font-semibold text-white">{selectedRssMeta.label}</span>
                                <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/25">
                                  {selectedRssMeta.badge}
                                </span>
                              </div>
                              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                                {selectedRssMeta.description}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleCopyRss(selectedRssMeta)}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-lg text-xs font-semibold border transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                                copiedRssKey === selectedRssMeta.key
                                  ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/40'
                                  : 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700'
                              }`}
                            >
                              {copiedRssKey === selectedRssMeta.key ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                              <span>{copiedRssKey === selectedRssMeta.key ? 'Copied' : 'Copy'}</span>
                            </button>
                          </div>

                          {copyFailed && (
                            <p role="alert" className="text-xs text-amber-300">
                              Could not copy automatically. Select the XML URL from the Podcast Feeds view in the workspace.
                            </p>
                          )}

                          {rssErrorMap[selectedRssKey] && !rssXmlMap[selectedRssKey] ? (
                            <div
                              role="alert"
                              className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/25 flex items-center justify-between gap-3 flex-wrap text-xs text-amber-200"
                            >
                              <span>Could not load sample RSS XML right now.</span>
                              <button
                                type="button"
                                onClick={() => setRssRetryNonce(n => n + 1)}
                                className="px-3 py-1.5 min-h-[34px] rounded-lg bg-slate-900 hover:bg-slate-800 border border-amber-500/35 text-amber-100 font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                              >
                                Retry
                              </button>
                            </div>
                          ) : (
                            <pre className="p-3 rounded-xl bg-[#050914] border border-slate-800 text-[11px] font-mono text-slate-300 overflow-x-auto leading-relaxed whitespace-pre">
                              {rssXmlMap[selectedRssKey] || 'Loading sample RSS XML…'}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Console Footer CTA */}
                    <div className="px-4 py-2.5 border-t border-slate-800 bg-[#070d1b] flex items-center justify-between gap-2 text-xs">
                      <span className="text-slate-400 truncate">
                        <span className="sm:hidden">3 sample Spaces</span>
                        <span className="hidden sm:inline">3 sample Spaces (synthesized audio tones)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onEnterWorkspace(previewTab === 'rss' ? 'rss-preview' : previewTab === 'clips' ? 'clips' : 'transcripts')}
                        className="inline-flex items-center gap-1 font-semibold text-indigo-300 hover:text-indigo-200 whitespace-nowrap cursor-pointer shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                      >
                        <span>Open in workspace</span>
                        <ArrowRight size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* ── 3-Step Workflow Strip ── */}
        <section id="workflow" className="border-t border-slate-800/80 bg-[#040918]/70 scroll-mt-16">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 py-16">
            <div className="max-w-2xl mb-10">
              <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
                Built for hosts, podcasters, and clip creators
              </h2>
              <p className="text-sm sm:text-base text-slate-400 mt-2 leading-relaxed">
                Three quiet automated steps turn any finished X Space replay into a permanent, searchable show.
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="p-6 rounded-2xl bg-slate-900/50 border border-slate-800/90">
                <div className="flex items-center gap-3 mb-4">
                  <span className="w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 flex items-center justify-center shrink-0">
                    <Headphones size={18} aria-hidden="true" />
                  </span>
                  <span className="font-mono text-xs text-slate-400 uppercase tracking-wider">Step 01</span>
                </div>
                <h3 className="text-lg font-semibold text-white mb-2">Paste or auto-watch</h3>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Drop in any finished Space link or track <span className="font-mono text-slate-200">@usernames</span> directly. SpacePipe catches finished replays without needing your X login or cookies.
                </p>
              </div>

              <div className="p-6 rounded-2xl bg-slate-900/50 border border-slate-800/90">
                <div className="flex items-center gap-3 mb-4">
                  <span className="w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 flex items-center justify-center shrink-0">
                    <Sparkles size={18} aria-hidden="true" />
                  </span>
                  <span className="font-mono text-xs text-slate-400 uppercase tracking-wider">Step 02</span>
                </div>
                <h3 className="text-lg font-semibold text-white mb-2">Transcribe, summarize &amp; clip</h3>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Search speaker-labeled transcripts across your whole library, export <span className="font-mono text-slate-200">.txt/.srt/.vtt/.md</span>, generate AI chapters, and cut standout clips in one click.
                </p>
              </div>

              <div className="p-6 rounded-2xl bg-slate-900/50 border border-slate-800/90">
                <div className="flex items-center gap-3 mb-4">
                  <span className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 flex items-center justify-center shrink-0">
                    <Rss size={18} aria-hidden="true" />
                  </span>
                  <span className="font-mono text-xs text-slate-400 uppercase tracking-wider">Step 03</span>
                </div>
                <h3 className="text-lg font-semibold text-white mb-2">Publish to every podcast app</h3>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Copy isolated <span className="font-mono text-slate-200">podcast.xml</span>, <span className="font-mono text-slate-200">clips.xml</span>, and <span className="font-mono text-slate-200">podcast_archive.xml</span> links. Episodes over 10 hours split cleanly under YouTube&apos;s 12-hour cap.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* ── Free & Uncapped Beta Card ── */}
        <section id="beta" className="border-t border-slate-800/80 scroll-mt-16">
          <div className="max-w-4xl mx-auto px-4 sm:px-6 py-16">
            <div className="rounded-3xl bg-gradient-to-br from-[#0e172c] via-[#0b1224] to-indigo-950/45 border border-indigo-500/30 p-6 sm:p-10 shadow-2xl shadow-indigo-950/30">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-7 border-b border-slate-800/80">
                <div>
                  <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
                    Free &amp; Uncapped Beta
                  </h2>
                  <p className="text-sm sm:text-base text-slate-300 mt-2 max-w-lg leading-relaxed">
                    Every hosted feature is open while we build out SpacePipe. No credit card required, no audio-hour caps, and no <span className="font-mono text-indigo-300">@username</span> caps during beta.
                  </p>
                </div>
                <div className="shrink-0 sm:text-right">
                  <div className="flex items-baseline gap-1 sm:justify-end">
                    <span className="text-4xl sm:text-5xl font-bold text-white tabular-nums">$0</span>
                    <span className="text-sm font-medium text-slate-400">/ beta</span>
                  </div>
                  <p className="text-xs text-emerald-300 mt-1">Unlimited usage right now</p>
                </div>
              </div>

              <ul className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 py-7 text-sm text-slate-200">
                {[
                  'Paste X Space replays & auto-watch @usernames',
                  'Speaker-labeled transcripts & cross-space search',
                  '1-click .txt, .srt, .vtt, and .md exports',
                  'AI summaries, suggested titles & chapter markers',
                  'One-click AI Best Clips auto-finder & R2 cutter',
                  'Tri-feed RSS with 10-hour YouTube-safe splitting',
                ].map(item => (
                  <li key={item} className="flex items-start gap-2.5">
                    <CheckCircle2 size={17} className="text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <span className="leading-snug">{item}</span>
                  </li>
                ))}
              </ul>

              <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                <button
                  type="button"
                  onClick={handleStartGoogleSignIn}
                  disabled={redirecting}
                  aria-busy={redirecting}
                  className="inline-flex items-center justify-center gap-2.5 px-6 py-3.5 min-h-[48px] rounded-xl bg-white hover:bg-slate-100 disabled:bg-slate-700 disabled:text-slate-300 text-slate-950 text-sm font-semibold shadow-lg transition-colors cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0b1224]"
                >
                  <GoogleMark />
                  <span>{redirecting ? 'Redirecting to Google…' : 'Start Free with Google'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onEnterWorkspace('dashboard')}
                  className="inline-flex items-center justify-center gap-1.5 px-5 py-3.5 min-h-[48px] rounded-xl bg-slate-900/90 hover:bg-slate-800 border border-slate-700 text-slate-200 text-sm font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  <span>Explore demo workspace</span>
                  <ArrowRight size={15} className="text-indigo-400" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* ── Minimal Footer ── */}
      <footer className="border-t border-slate-800/80 bg-[#020617]">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-400">
          <div className="flex items-center gap-2">
            <Mic2 size={15} className="text-indigo-400" aria-hidden="true" />
            <span className="font-semibold text-slate-200">SpacePipe</span>
            <span aria-hidden="true">·</span>
            <span>X Spaces to Podcasts</span>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
            <button
              type="button"
              onClick={() => onOpenLegal('terms')}
              className="inline-flex items-center min-h-[36px] sm:min-h-0 px-1.5 rounded hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Terms
            </button>
            <button
              type="button"
              onClick={() => onOpenLegal('privacy')}
              className="inline-flex items-center min-h-[36px] sm:min-h-0 px-1.5 rounded hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Privacy
            </button>
            <button
              type="button"
              onClick={() => onOpenLegal('takedown')}
              className="inline-flex items-center min-h-[36px] sm:min-h-0 px-1.5 rounded hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Takedown
            </button>
            <span aria-hidden="true" className="text-slate-700">|</span>
            <button
              type="button"
              onClick={onOpenSelfHost}
              className="inline-flex items-center min-h-[36px] sm:min-h-0 px-1.5 rounded hover:text-indigo-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Self-Host (Advanced)
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
};

export default PublicLandingPage;
