import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Rss,
  Copy,
  Check,
  Play,
  ExternalLink,
  Music,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Loader2,
  Scissors,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import { EnhancedConfig } from '../types';
import { usePlayerControls } from '../contexts/PlayerContext';
import { useCloudAuth } from '../contexts/AuthContext';
import { updateCloudSettings } from '../utils/cloudApi';
import {
  TRI_FEED_SPECS,
  PLATFORM_GUIDES,
  type FeedKey,
  type FeedHealthResult,
  type PlatformGuideId,
  createIdleFeedHealth,
  resolveTriFeedUrls,
  checkRssFeedHealth,
  formatPubDateShort,
} from '../utils/rssHealth';

interface Props {
  config: EnhancedConfig;
}

const SAMPLE_EPISODES = [
  {
    title: 'Your archived Spaces appear here automatically',
    duration: '1:12:34',
    durationSec: 4354,
    pubDate: 'Dec 15, 2026',
    url: '',
    size: '98.2 MB',
    sizeBytes: 0,
    guid: 'sample-1',
  },
  {
    title: 'Long Spaces over 10 hours auto-split into (Part 1) / (Part 2)',
    duration: '9:58:10',
    durationSec: 35890,
    pubDate: 'Dec 14, 2026',
    url: '',
    size: '412.0 MB',
    sizeBytes: 0,
    guid: 'sample-2',
  },
];

const PAGE_SIZE = 20;

const ACCENT_STYLES = {
  indigo: {
    active: 'border-indigo-500/60 bg-indigo-500/5 ring-1 ring-indigo-500/30',
    icon: 'text-indigo-400',
    badge: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
    copyBtn: 'bg-indigo-600 hover:bg-indigo-500 text-white border-indigo-500/40',
  },
  amber: {
    active: 'border-amber-500/60 bg-amber-500/5 ring-1 ring-amber-500/30',
    icon: 'text-amber-400',
    badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    copyBtn: 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-500/30',
  },
  slate: {
    active: 'border-sky-500/60 bg-sky-500/5 ring-1 ring-sky-500/30',
    icon: 'text-sky-400',
    badge: 'bg-slate-800 text-slate-300 border-slate-700',
    copyBtn: 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700',
  },
} as const;

const RSSPreview: React.FC<Props> = ({ config }) => {
  const { play } = usePlayerControls();
  const { cloudUser, cloudFeeds, refreshSession, openAuthModal } = useCloudAuth();

  const [selectedFeed, setSelectedFeed] = useState<FeedKey>('podcast.xml');
  const [activeGuide, setActiveGuide] = useState<PlatformGuideId>('youtube');
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);
  const [copyError, setCopyError] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const [healthByFeed, setHealthByFeed] = useState<Record<FeedKey, FeedHealthResult>>(() => ({
    'podcast.xml': createIdleFeedHealth('podcast.xml'),
    'clips.xml': createIdleFeedHealth('clips.xml'),
    'podcast_archive.xml': createIdleFeedHealth('podcast_archive.xml'),
  }));

  // Optional inline Cloud feed metadata editor (collapsed by default)
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftAuthor, setDraftAuthor] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftSlug, setDraftSlug] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const savingSettingsRef = useRef(false);
  const userEpochRef = useRef(0);
  const prevCloudUserIdRef = useRef<string | null>(cloudUser?.id ?? null);
  const feedCheckSeqRef = useRef<Record<FeedKey, number>>({
    'podcast.xml': 0,
    'clips.xml': 0,
    'podcast_archive.xml': 0,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      userEpochRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const nextId = cloudUser?.id ?? null;
    if (prevCloudUserIdRef.current !== nextId) {
      prevCloudUserIdRef.current = nextId;
      userEpochRef.current += 1;
      savingSettingsRef.current = false;
      setSettingsOpen(false);
      setSavingSettings(false);
      setSettingsNotice(null);
      setDraftTitle('');
      setDraftAuthor('');
      setDraftDesc('');
      setDraftSlug('');
      setCopiedTarget(null);
      setCopyError('');
      setVisibleCount(PAGE_SIZE);
    }
  }, [cloudUser?.id]);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();

  const resolved = useMemo(
    () =>
      resolveTriFeedUrls({
        cloudFeeds,
        owner,
        repo,
        isPublicBuild: __PUBLIC_BUILD__,
      }),
    [cloudFeeds, owner, repo]
  );

  const { mode, urls } = resolved;

  const syncSettingsDraft = useCallback(() => {
    if (!cloudUser) return;
    setDraftTitle(cloudUser.podcastTitle || '');
    setDraftAuthor(cloudUser.podcastAuthor || cloudUser.displayName || '');
    setDraftDesc(cloudUser.podcastDescription || '');
    setDraftSlug(cloudUser.feedSlug || '');
    setSettingsNotice(null);
  }, [cloudUser]);

  const checkAllFeeds = useCallback(async () => {
    if (mode === 'unconfigured') return;
    const keys: FeedKey[] = ['podcast.xml', 'clips.xml', 'podcast_archive.xml'];
    const seqs: Record<FeedKey, number> = {
      'podcast.xml': ++feedCheckSeqRef.current['podcast.xml'],
      'clips.xml': ++feedCheckSeqRef.current['clips.xml'],
      'podcast_archive.xml': ++feedCheckSeqRef.current['podcast_archive.xml'],
    };

    setHealthByFeed(prev => ({
      'podcast.xml': { ...prev['podcast.xml'], url: urls['podcast.xml'], status: 'loading', errorMessage: '', warningMessage: '' },
      'clips.xml': { ...prev['clips.xml'], url: urls['clips.xml'], status: 'loading', errorMessage: '', warningMessage: '' },
      'podcast_archive.xml': { ...prev['podcast_archive.xml'], url: urls['podcast_archive.xml'], status: 'loading', errorMessage: '', warningMessage: '' },
    }));

    const results = await Promise.all(
      keys.map(key => checkRssFeedHealth(urls[key], key, mode))
    );

    if (!mountedRef.current) return;
    setHealthByFeed(prev => ({
      'podcast.xml': seqs['podcast.xml'] === feedCheckSeqRef.current['podcast.xml'] ? results[0] : prev['podcast.xml'],
      'clips.xml': seqs['clips.xml'] === feedCheckSeqRef.current['clips.xml'] ? results[1] : prev['clips.xml'],
      'podcast_archive.xml': seqs['podcast_archive.xml'] === feedCheckSeqRef.current['podcast_archive.xml'] ? results[2] : prev['podcast_archive.xml'],
    }));
  }, [mode, urls]);

  const checkSingleFeed = useCallback(
    async (feed: FeedKey) => {
      const targetUrl = urls[feed];
      if (!targetUrl || mode === 'unconfigured') return;
      const seq = ++feedCheckSeqRef.current[feed];
      setHealthByFeed(prev => ({
        ...prev,
        [feed]: { ...prev[feed], url: targetUrl, status: 'loading', errorMessage: '', warningMessage: '' },
      }));
      const result = await checkRssFeedHealth(targetUrl, feed, mode);
      if (!mountedRef.current || seq !== feedCheckSeqRef.current[feed]) return;
      setHealthByFeed(prev => ({ ...prev, [feed]: result }));
    },
    [mode, urls]
  );

  // Automatically check all three feeds whenever URLs change (Cloud, GitHub, or Demo)
  useEffect(() => {
    if (mode === 'unconfigured') {
      feedCheckSeqRef.current['podcast.xml'] += 1;
      feedCheckSeqRef.current['clips.xml'] += 1;
      feedCheckSeqRef.current['podcast_archive.xml'] += 1;
      setHealthByFeed({
        'podcast.xml': createIdleFeedHealth('podcast.xml'),
        'clips.xml': createIdleFeedHealth('clips.xml'),
        'podcast_archive.xml': createIdleFeedHealth('podcast_archive.xml'),
      });
      return;
    }
    void checkAllFeeds();
  }, [mode, checkAllFeeds]);

  const copyUrl = useCallback(async (url: string, targetKey: string) => {
    if (!url) return;
    setCopyError('');
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(url);
      if (!mountedRef.current) return;
      setCopiedTarget(targetKey);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedTarget(prev => (prev === targetKey ? null : prev));
        }
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      if (mountedRef.current) {
        setCopyError('Clipboard access was blocked — copy the link directly from the URL box.');
      }
    }
  }, []);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudUser || savingSettings || savingSettingsRef.current) return;
    const slugClean = draftSlug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slugClean)) {
      setSettingsNotice({
        kind: 'err',
        text: 'Feed link name must be 3–40 lowercase letters, numbers, or hyphens.',
      });
      return;
    }
    const epoch = userEpochRef.current;
    savingSettingsRef.current = true;
    setSavingSettings(true);
    setSettingsNotice(null);
    try {
      await updateCloudSettings({
        podcastTitle: draftTitle.trim(),
        podcastAuthor: draftAuthor.trim(),
        podcastDescription: draftDesc.trim(),
        feedSlug: slugClean,
      });
      await refreshSession();
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setSettingsNotice({
        kind: 'ok',
        text: 'Saved. Existing audio links keep working even when you rename your feed link.',
      });
    } catch (err) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setSettingsNotice({
        kind: 'err',
        text: (err as Error)?.message || 'Could not save feed settings right now.',
      });
    } finally {
      if (epoch === userEpochRef.current) {
        savingSettingsRef.current = false;
        if (mountedRef.current) setSavingSettings(false);
      }
    }
  };

  const handleGuideTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex = -1;
    if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % PLATFORM_GUIDES.length;
    else if (e.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + PLATFORM_GUIDES.length) % PLATFORM_GUIDES.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = PLATFORM_GUIDES.length - 1;
    if (nextIndex === -1) return;
    e.preventDefault();
    const nextGuide = PLATFORM_GUIDES[nextIndex];
    setActiveGuide(nextGuide.id);
    const btn = document.getElementById(`rss-guide-tab-${nextGuide.id}`);
    btn?.focus();
  };

  const anyChecking = TRI_FEED_SPECS.some(s => healthByFeed[s.file].status === 'loading');
  const activeSpec = TRI_FEED_SPECS.find(s => s.file === selectedFeed) || TRI_FEED_SPECS[0];
  const activeHealth = healthByFeed[selectedFeed];
  const activeMeta = activeHealth.meta;
  const activeFeedValid = activeHealth.status === 'ok' || activeHealth.status === 'warning';
  const showSampleFallback = mode === 'unconfigured';
  const allEpisodes = activeFeedValid ? activeHealth.episodes : showSampleFallback ? SAMPLE_EPISODES : [];
  const visibleEpisodes = allEpisodes.slice(0, visibleCount);

  const activeGuideData = PLATFORM_GUIDES.find(g => g.id === activeGuide) || PLATFORM_GUIDES[0];
  const guideFeedUrl = urls[activeGuideData.recommendedFeed];

  const artwork = config.artworkDataUrl || activeMeta?.imageUrl || config.imageUrl || null;
  const displayTitle =
    activeMeta?.title ||
    cloudUser?.podcastTitle ||
    config.podcastTitle ||
    'Your Podcast Title';
  const displayAuthor =
    activeMeta?.author ||
    cloudUser?.podcastAuthor ||
    cloudUser?.displayName ||
    config.authorName ||
    (__PUBLIC_BUILD__ ? 'SpacePipe Demo' : 'Logan Black');
  const displayDescription =
    activeMeta?.description ||
    cloudUser?.podcastDescription ||
    config.podcastDescription ||
    'Your podcast description will appear here.';

  const renderHealthStatus = (h: FeedHealthResult, feed: FeedKey) => {
    if (h.status === 'loading') {
      return (
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
          <Loader2 size={12} className="animate-spin text-indigo-400 shrink-0" />
          Checking…
        </span>
      );
    }
    if (h.status === 'ok') {
      const count = h.episodes.length;
      return (
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-400 flex-wrap">
          <CheckCircle2 size={12} className="shrink-0" />
          <span>
            {count === 0 ? 'Valid · Empty' : `Healthy · ${count.toLocaleString()} item${count === 1 ? '' : 's'}`}
          </span>
          {feed === 'podcast.xml' && count > 0 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-emerald-300 font-semibold">
              &le;12h OK
            </span>
          )}
        </span>
      );
    }
    if (h.status === 'warning') {
      return (
        <span
          className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-300"
          title={h.warningMessage}
        >
          <AlertTriangle size={12} className="shrink-0" />
          <span>
            {h.overLimitCount > 0
              ? `${h.overLimitCount} over 12h cap`
              : `${h.missingEnclosureCount} missing audio`}
          </span>
        </span>
      );
    }
    if (h.status === 'error') {
      return (
        <span
          className="inline-flex items-center gap-1.5 text-[11px] font-medium text-rose-300"
          title={h.errorMessage}
        >
          <AlertCircle size={12} className="shrink-0" />
          <span>Unavailable</span>
        </span>
      );
    }
    return <span className="text-[11px] text-slate-500">Not connected</span>;
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-10 pb-48 md:pb-28 max-w-5xl mx-auto w-full space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-2xl font-bold text-white tracking-tight">Podcast &amp; RSS Feeds</h1>
            {mode === 'demo' && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-300 font-medium">
                Sample Preview
              </span>
            )}
          </div>
          <p className="text-sm text-slate-400 mt-1">
            Three separate feeds so full episodes, highlight clips, and uncut marathons never mix.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          {cloudUser && (
            <button
              type="button"
              onClick={() => {
                if (!settingsOpen) syncSettingsDraft();
                setSettingsOpen(v => !v);
              }}
              aria-expanded={settingsOpen}
              aria-controls="rss-feed-details-form"
              className="inline-flex items-center gap-1.5 min-h-[38px] px-3 py-1.5 text-xs font-medium bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
            >
              <Settings2 size={13} aria-hidden="true" />
              <span>Feed Details</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void checkAllFeeds()}
            disabled={anyChecking || mode === 'unconfigured'}
            className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-1.5 text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
          >
            {anyChecking ? <Loader2 size={13} aria-hidden="true" className="animate-spin" /> : <RefreshCw size={13} aria-hidden="true" />}
            <span>{anyChecking ? 'Checking…' : 'Check All Feeds'}</span>
          </button>
        </div>
      </div>

      {/* Signed-out demo callout (no caps or paywall) */}
      {mode === 'demo' && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 rounded-xl bg-slate-900/80 border border-slate-800">
          <p className="text-xs text-slate-300 leading-relaxed">
            Sample feeds shown — sign in for your own private{' '}
            <code className="font-mono text-indigo-300">podcast.xml</code>,{' '}
            <code className="font-mono text-amber-300">clips.xml</code>, and{' '}
            <code className="font-mono text-sky-300">podcast_archive.xml</code> (free beta).
          </p>
          <button
            type="button"
            onClick={openAuthModal}
            className="shrink-0 inline-flex items-center justify-center min-h-[36px] px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
          >
            Sign in with Google
          </button>
        </div>
      )}

      {/* Optional inline Cloud Feed Details editor */}
      {cloudUser && settingsOpen && (
        <form
          id="rss-feed-details-form"
          onSubmit={handleSaveSettings}
          className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 sm:p-5 space-y-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">Feed Details</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Renaming your feed link name never breaks audio URLs already imported by YouTube or Apple.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-400">Show Title</span>
              <input
                type="text"
                maxLength={120}
                value={draftTitle}
                onChange={e => setDraftTitle(e.target.value)}
                placeholder="My SpacePipe Archive"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/30"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-400">Author</span>
              <input
                type="text"
                maxLength={80}
                value={draftAuthor}
                onChange={e => setDraftAuthor(e.target.value)}
                placeholder="Your name or show"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/30"
              />
            </label>
            <label className="block space-y-1 sm:col-span-2">
              <span className="text-[11px] font-medium text-slate-400">Description</span>
              <input
                type="text"
                maxLength={500}
                value={draftDesc}
                onChange={e => setDraftDesc(e.target.value)}
                placeholder="Archived Spaces and audio episodes."
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/30"
              />
            </label>
            <label className="block space-y-1 sm:col-span-2">
              <span className="text-[11px] font-medium text-slate-400">Custom Feed Link Name</span>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <input
                  type="text"
                  maxLength={40}
                  autoComplete="off"
                  spellCheck={false}
                  value={draftSlug}
                  onChange={e => setDraftSlug(e.target.value.toLowerCase())}
                  placeholder="my-spaces-show"
                  className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/30"
                />
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:min-h-[36px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  {savingSettings && <Loader2 size={12} aria-hidden="true" className="animate-spin" />}
                  {savingSettings ? 'Saving…' : 'Save Details'}
                </button>
              </div>
            </label>
          </div>

          {settingsNotice && (
            <p
              role={settingsNotice.kind === 'err' ? 'alert' : 'status'}
              className={`text-xs ${settingsNotice.kind === 'err' ? 'text-rose-300' : 'text-emerald-400'}`}
            >
              {settingsNotice.text}
            </p>
          )}
        </form>
      )}

      {copyError && (
        <p role="alert" className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2">
          {copyError}
        </p>
      )}

      {/* Tri-Feed Distribution Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5">
        {TRI_FEED_SPECS.map(spec => {
          const url = urls[spec.file];
          const health = healthByFeed[spec.file];
          const isActive = selectedFeed === spec.file;
          const isCopied = copiedTarget === spec.file;
          const accent = ACCENT_STYLES[spec.accent];

          return (
            <article
              key={spec.file}
              onClick={() => {
                setSelectedFeed(spec.file);
                setVisibleCount(PAGE_SIZE);
              }}
              className={`flex flex-col rounded-xl border p-4 transition-colors cursor-pointer ${
                isActive
                  ? accent.active
                  : 'bg-slate-900/70 border-slate-800 hover:border-slate-700'
              }`}
            >
              <div className="flex items-start justify-between gap-2 mb-2">
                <button
                  type="button"
                  aria-pressed={isActive}
                  onClick={e => {
                    e.stopPropagation();
                    setSelectedFeed(spec.file);
                    setVisibleCount(PAGE_SIZE);
                  }}
                  className="flex items-center gap-2 min-w-0 text-left rounded cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
                >
                  <Rss size={14} aria-hidden="true" className={`${accent.icon} shrink-0`} />
                  <h2 className="text-sm font-semibold text-white truncate">{spec.label}</h2>
                </button>
                <span className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-full border ${accent.badge}`}>
                  {spec.badge}
                </span>
              </div>

              <p className="text-xs text-slate-400 leading-relaxed mb-3 flex-1">
                {spec.hint}
              </p>

              {/* Health status row */}
              <div className="flex items-center justify-between gap-2 mb-2.5 min-h-[20px]">
                {renderHealthStatus(health, spec.file)}
                {url && (
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation();
                      void checkSingleFeed(spec.file);
                    }}
                    disabled={health.status === 'loading'}
                    title={`Recheck ${spec.file}`}
                    aria-label={`Recheck ${spec.file}`}
                    className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 text-slate-500 hover:text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
                  >
                    <RefreshCw size={12} aria-hidden="true" className={health.status === 'loading' ? 'animate-spin' : ''} />
                  </button>
                )}
              </div>

              {/* URL box */}
              <code
                title={url || 'Not configured yet'}
                className="block w-full min-w-0 text-[11px] font-mono text-slate-300 bg-slate-950 px-2.5 py-2 rounded-lg border border-slate-800 truncate mb-2.5"
              >
                {url || 'Connect an account to generate URL'}
              </code>

              {/* Card actions */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!url}
                  onClick={e => {
                    e.stopPropagation();
                    void copyUrl(url, spec.file);
                  }}
                  aria-label={`Copy ${spec.file} URL`}
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 min-h-[38px] px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                    isCopied
                      ? 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500/60'
                      : accent.copyBtn
                  }`}
                >
                  {isCopied ? <Check size={13} aria-hidden="true" className="text-white" /> : <Copy size={13} aria-hidden="true" />}
                  <span>{isCopied ? 'Copied' : `Copy ${spec.file}`}</span>
                </button>
                {url && (
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => e.stopPropagation()}
                    title={`Open ${spec.file} XML`}
                    aria-label={`Open ${spec.file} XML`}
                    className="inline-flex items-center justify-center w-[38px] h-[38px] shrink-0 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
                  >
                    <ExternalLink size={13} />
                  </a>
                )}
              </div>

              {(health.status === 'error' || health.status === 'warning') && (
                <p
                  role={health.status === 'error' ? 'alert' : 'status'}
                  className={`text-[11px] mt-2 leading-snug break-words ${health.status === 'error' ? 'text-rose-300' : 'text-amber-300'}`}
                >
                  {health.status === 'error' ? health.errorMessage : health.warningMessage}
                </p>
              )}
            </article>
          );
        })}
      </div>

      {/* Platform 3-Step Connection Guides */}
      <section className="rounded-xl bg-slate-900/70 border border-slate-800 overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 sm:px-5 pt-4 pb-3 border-b border-slate-800">
          <div>
            <h2 className="text-sm font-semibold text-white">Connect Your Feed in 3 Steps</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Paste your feed once — new finished Spaces sync automatically.
            </p>
          </div>
          <div
            role="tablist"
            aria-label="Podcast platform guides"
            className="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 overflow-x-auto max-w-full"
          >
            {PLATFORM_GUIDES.map((guide, idx) => {
              const active = activeGuide === guide.id;
              return (
                <button
                  key={guide.id}
                  id={`rss-guide-tab-${guide.id}`}
                  type="button"
                  role="tab"
                  tabIndex={active ? 0 : -1}
                  aria-selected={active}
                  aria-controls={`rss-guide-panel-${guide.id}`}
                  onClick={() => setActiveGuide(guide.id)}
                  onKeyDown={e => handleGuideTabKeyDown(e, idx)}
                  className={`shrink-0 min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                    active
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {guide.shortName}
                </button>
              );
            })}
          </div>
        </div>

        <div
          id={`rss-guide-panel-${activeGuideData.id}`}
          role="tabpanel"
          aria-labelledby={`rss-guide-tab-${activeGuideData.id}`}
          className="p-4 sm:p-5 space-y-4"
        >
          <ol className="space-y-2.5">
            {activeGuideData.steps.map((step, idx) => (
              <li key={idx} className="flex items-start gap-3">
                <span className="flex-shrink-0 w-5 h-5 rounded-full bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 text-[11px] font-bold flex items-center justify-center mt-0.5">
                  {idx + 1}
                </span>
                <span className="text-xs sm:text-[13px] text-slate-300 leading-relaxed">{step}</span>
              </li>
            ))}
          </ol>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={!guideFeedUrl}
              onClick={() => void copyUrl(guideFeedUrl, `guide-${activeGuideData.id}`)}
              className={`inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-1.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                copiedTarget === `guide-${activeGuideData.id}`
                  ? 'bg-emerald-600 hover:bg-emerald-500'
                  : 'bg-indigo-600 hover:bg-indigo-500'
              }`}
            >
              {copiedTarget === `guide-${activeGuideData.id}` ? (
                <Check size={13} className="text-white" />
              ) : (
                <Copy size={13} />
              )}
              <span>
                {copiedTarget === `guide-${activeGuideData.id}`
                  ? `Copied ${activeGuideData.recommendedFeed}`
                  : `Copy ${activeGuideData.recommendedFeed}`}
              </span>
            </button>
            <a
              href={activeGuideData.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
            >
              <span>Open {activeGuideData.shortName}</span>
              <ExternalLink size={12} className="text-slate-400" />
            </a>
          </div>

          {activeGuideData.secondaryFeedTip && (
            <p className="text-[11px] text-slate-400 leading-relaxed">
              {activeGuideData.secondaryFeedTip}
            </p>
          )}

          {/* Concise 10-hour auto-splitting callout */}
          <div className="flex items-start gap-2.5 rounded-lg bg-slate-950/70 border border-slate-800 px-3.5 py-2.5">
            <Scissors size={14} className="text-indigo-400 shrink-0 mt-0.5" />
            <p className="text-[11px] sm:text-xs text-slate-400 leading-relaxed">
              <strong className="text-slate-200 font-semibold">Automatic 10-hour splitting:</strong>{' '}
              YouTube rejects single podcast episodes over 12 hours. Any Space longer than 10 hours is automatically
              split into <span className="text-slate-200 font-medium">(Part 1)</span>,{' '}
              <span className="text-slate-200 font-medium">(Part 2)</span>, … inside{' '}
              <code className="font-mono text-indigo-300">podcast.xml</code>, while the uncut file stays safe inside{' '}
              <code className="font-mono text-sky-300">podcast_archive.xml</code>.
            </p>
          </div>
        </div>
      </section>

      {/* Selected Feed Episode Preview Card */}
      <section className="bg-slate-900/70 border border-slate-800 rounded-xl overflow-hidden">
        <div className="flex items-start gap-4 p-4 sm:p-5">
          <div className="flex-shrink-0 w-16 h-16 sm:w-20 sm:h-20 rounded-xl overflow-hidden bg-slate-800 ring-1 ring-slate-700">
            {artwork ? (
              <img src={artwork} alt="Podcast artwork" className="w-full h-full object-cover" />
            ) : (
              <div className="w-full h-full flex items-center justify-center">
                <Music size={24} className="text-slate-500" />
              </div>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap mb-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-400">
                {activeSpec.label}
              </p>
              {activeFeedValid && (
                <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 bg-emerald-500/15 text-emerald-400 rounded font-bold">
                  <ShieldCheck size={10} />
                  {mode === 'demo' ? 'DEMO' : 'LIVE'}
                </span>
              )}
              {activeHealth.multipartCount > 0 && selectedFeed === 'podcast.xml' && (
                <span className="text-[10px] px-1.5 py-0.5 bg-slate-800 text-slate-300 border border-slate-700 rounded font-medium">
                  {activeHealth.multipartCount} split part{activeHealth.multipartCount === 1 ? '' : 's'}
                </span>
              )}
            </div>
            <h3 title={displayTitle} className="text-base sm:text-lg font-bold text-white leading-tight truncate">
              {displayTitle}
            </h3>
            <p className="text-xs sm:text-sm text-slate-400 mt-0.5 truncate">
              {displayAuthor}
            </p>
            <p className="text-xs text-slate-500 mt-1 line-clamp-2 leading-relaxed">
              {displayDescription}
            </p>
          </div>
        </div>

        <div className="border-t border-slate-800">
          <div className="px-4 sm:px-5 py-3 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Episodes</span>
            <span className="text-[11px] text-slate-500">
              {activeFeedValid
                ? `Showing ${visibleEpisodes.length} of ${activeHealth.episodes.length.toLocaleString()} item${activeHealth.episodes.length === 1 ? '' : 's'}`
                : activeHealth.status === 'loading'
                  ? 'Checking feed…'
                  : activeHealth.status === 'error'
                    ? 'Feed check failed'
                    : 'Preview'}
            </span>
          </div>

          {activeHealth.status === 'error' && !showSampleFallback ? (
            <div role="alert" className="px-5 py-8 text-center space-y-3">
              <p className="text-xs text-rose-300 max-w-md mx-auto break-words">{activeHealth.errorMessage}</p>
              <button
                type="button"
                onClick={() => void checkSingleFeed(selectedFeed)}
                className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-3.5 py-1.5 text-xs font-semibold bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
              >
                <RefreshCw size={12} aria-hidden="true" />
                Retry check
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-800/50">
              {visibleEpisodes.length === 0 && activeFeedValid && (
                <p className="px-5 py-7 text-xs text-slate-400 text-center">
                  No episodes in <code className="font-mono text-slate-300">{selectedFeed}</code> yet. Add a Space or cut a highlight clip to populate it automatically.
                </p>
              )}
              {visibleEpisodes.map((ep, i) => (
                <div
                  key={ep.guid || `${selectedFeed}-${i}`}
                  className="flex items-center gap-3 sm:gap-4 px-4 sm:px-5 py-3.5 hover:bg-slate-800/30 transition-colors"
                >
                  <button
                    type="button"
                    disabled={!ep.url}
                    onClick={() => {
                      if (!ep.url) return;
                      play({
                        id: ep.guid || `rss-${selectedFeed}-${i}`,
                        title: ep.title,
                        audioUrl: ep.url,
                        durationLabel: ep.duration || undefined,
                      });
                    }}
                    title={ep.url ? `Play ${ep.title}` : 'Sample item'}
                    aria-label={ep.url ? `Play ${ep.title}` : 'Sample item'}
                    className="flex-shrink-0 w-9 h-9 flex items-center justify-center bg-indigo-500/10 hover:bg-indigo-500/25 disabled:opacity-40 disabled:cursor-not-allowed rounded-full transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
                  >
                    <Play size={12} aria-hidden="true" className="text-indigo-400 translate-x-0.5" />
                  </button>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-white truncate">{ep.title}</p>
                    <p className="text-xs text-slate-400 mt-0.5 truncate">
                      {formatPubDateShort(ep.pubDate)}
                      {ep.duration && ` · ${ep.duration}`}
                      {ep.size && ` · ${ep.size}`}
                    </p>
                  </div>
                  {ep.url && (
                    <a
                      href={ep.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-2 text-slate-500 hover:text-slate-200 transition-colors shrink-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
                      title="Open direct audio file"
                      aria-label={`Open direct audio for ${ep.title}`}
                    >
                      <ExternalLink size={13} />
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}

          {activeFeedValid && visibleCount < activeHealth.episodes.length && (
            <div className="px-5 py-3 border-t border-slate-800/50 text-center">
              <button
                type="button"
                onClick={() => setVisibleCount(c => c + PAGE_SIZE)}
                className="min-h-[40px] sm:min-h-0 px-4 py-1.5 text-xs font-semibold text-indigo-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-lg border border-slate-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
              >
                Show more ({(activeHealth.episodes.length - visibleCount).toLocaleString()} remaining)
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};

export default RSSPreview;
