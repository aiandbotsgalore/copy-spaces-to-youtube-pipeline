import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Zap, Play, ListPlus, Loader, CheckCircle, XCircle, AlertCircle,
  Copy, Check, Github, ExternalLink, Library, FileText, ChevronRight, Radio, Cloud,
} from 'lucide-react';
import { Release, EnhancedConfig, GitHubUser } from '../types';
import { dispatchWorkflow, appendLineToRepositoryTextFile, pickFullEpisodeMp3Asset } from '../utils/github';
import { validateSubmission, friendlyGitHubError } from '../utils/submitSpace';
import { useActiveOperations } from '../hooks/useActiveOperations';
import { useWorkflowRuns, isActiveRun } from '../hooks/useWorkflowRuns';
import { useReleasesQuery } from '../hooks/useStudioQueries';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';
import { extractPublicListId } from '../utils/templates';
import { usePlayerControls } from '../contexts/PlayerContext';
import { useCloudAuth } from '../contexts/AuthContext';
import { formatStorageBytes, ingestCloudSpaceUrl, scanCloudWatchersNow } from '../utils/cloudApi';
import { getEpisodeRecordedDate } from '../utils/dates';
import PipelineHealthWidget from './PipelineHealthWidget';
import SetupProgressBar, { FirstSpaceNudge, SetupNeededBanner } from './SetupProgressBar';
import { isPublicDemoMode } from '../utils/demoMode';
import { getEpisodeWorkProgress, getRunWorkProgress } from '../utils/episodeProgress';
import EpisodeProgressBar from './EpisodeProgressBar';

interface Props {
  config: EnhancedConfig;
  githubUser?: GitHubUser | null;
  onNavigate: (
    panel:
      | 'library'
      | 'transcripts'
      | 'run-history'
      | 'live-queue'
      | 'submit-space'
      | 'github'
      | 'config'
      | 'features'
      | 'deploy'
      | 'dashboard'
  ) => void;
  onOpenTranscript?: (releaseId: number | string, startSec?: number) => void;
}

function parseDuration(body: string | null): string {
  if (!body) return '';
  const m = body.match(/METADATA::DURATION::(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : '';
}

const DashboardOverview: React.FC<Props> = ({ config, githubUser, onNavigate, onOpenTranscript }) => {
  const [url, setUrl] = useState('');
  const [recordLive, setRecordLive] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState<'run' | 'queue' | null>(null);
  const [notice, setNotice] = useState<{ kind: 'success' | 'warning' | 'error'; message: string } | null>(null);
  const quickIngestInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const accountEpochRef = useRef(0);
  const submittingRef = useRef(false);
  const scanningRef = useRef(false);
  const healthTestRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const [copied, setCopied] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [healthTestState, setHealthTestState] = useState<'idle' | 'running' | 'dispatched' | 'error'>('idle');
  const demoMode = useMemo(() => isPublicDemoMode(), []);

  const { play } = usePlayerControls();
  const { cloudUser, cloudFeeds, cloudAuthConfigured, openAuthModal, advancedGitHubEnabled } = useCloudAuth();
  const isCloudFirstPublic = demoMode && !advancedGitHubEnabled && !githubUser;
  const activeAccountId = cloudUser?.id || '';
  const prevAccountIdRef = useRef(activeAccountId);

  useEffect(() => {
    if (prevAccountIdRef.current !== activeAccountId) {
      prevAccountIdRef.current = activeAccountId;
      accountEpochRef.current += 1;
      submittingRef.current = false;
      scanningRef.current = false;
      healthTestRef.current = false;
      setUrl('');
      setConfirming(false);
      setSubmitting(null);
      setScanning(false);
      setHealthTestState('idle');
      setRecordLive(false);
      setNotice(null);
      setCopied(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }
  }, [activeAccountId]);
  const { operations, trackDispatch, dismissOperation } = useActiveOperations(config);
  const { runs: cloudJobs, refresh: refreshCloudJobs } = useWorkflowRuns(
    config,
    Boolean(cloudUser) || !!(config.ownerName?.trim() && config.repoName?.trim()),
    cloudUser?.id
  );
  const recentCloudJobs = useMemo(() => (cloudUser ? cloudJobs.slice(0, 3) : []), [cloudUser, cloudJobs]);
  const activeRunsForCards = useMemo(() => cloudJobs.filter(isActiveRun), [cloudJobs]);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = Boolean(cloudUser) || !!(config.githubToken && owner && repo);
  const hasRepo = Boolean(cloudUser) || !!(owner && repo);
  const rssUrl = cloudFeeds?.podcast || (owner && repo ? `https://${owner}.github.io/${repo}/podcast.xml` : '');

  const {
    data: releases = [],
    isLoading: releasesLoading,
    error: releasesQueryError,
    refetch: loadReleases,
  } = useReleasesQuery(config, cloudUser?.id);
  const releasesError = releasesQueryError ? (releasesQueryError as Error).message : '';

  const recent: Release[] = useMemo(() => releases.slice(0, 4), [releases]);
  const hasUserEpisodes = hasCredentials && releases.length > 0;
  const onboarding = useOnboardingStatus(config, githubUser, hasUserEpisodes, cloudUser);

  const handlePlay = (rel: Release) => {
    const mp3 = pickFullEpisodeMp3Asset(rel.assets);
    if (!mp3) return;
    play({
      id: rel.id,
      title: rel.name || rel.tag_name,
      audioUrl: mp3.browser_download_url,
      durationLabel: parseDuration(rel.body),
    });
  };

  const handleCopyRss = () => {
    if (!rssUrl) return;
    if (!navigator.clipboard?.writeText) {
      setNotice({ kind: 'error', message: 'Could not copy RSS link automatically. Open Podcast Feeds to copy it.' });
      return;
    }
    const epoch = accountEpochRef.current;
    navigator.clipboard.writeText(rssUrl).then(() => {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    }).catch(() => {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({ kind: 'error', message: 'Clipboard access was blocked. Open Podcast Feeds to copy your RSS link.' });
    });
  };

  const handlePresubmit = () => {
    if (submittingRef.current || submitting !== null) return;
    const trimmed = url.trim();
    if (cloudUser) {
      if (!trimmed) {
        setNotice({ kind: 'error', message: 'Paste a Space link first.' });
        return;
      }
      setNotice(null);
      setConfirming(true);
      return;
    }
    const err = validateSubmission(trimmed, config);
    if (err) {
      setNotice({ kind: 'error', message: err });
      return;
    }
    setNotice(null);
    setConfirming(true);
  };

  const handleConfirm = async (action: 'run' | 'queue') => {
    if (submittingRef.current || submitting !== null) return;
    const trimmed = url.trim();
    const epoch = accountEpochRef.current;
    submittingRef.current = true;
    setSubmitting(action);
    setNotice(null);
    try {
      if (cloudUser) {
        const res = await ingestCloudSpaceUrl(trimmed);
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({
          kind: res.liveWait ? 'warning' : 'success',
          message: res.duplicate
            ? 'This Space is already in your archive.'
            : res.cloned
              ? res.message || 'Ready instantly in your library!'
              : res.liveWait
                ? res.message || 'Space is still live — auto-retrying when it ends.'
                : res.message || 'Download started in the cloud. It will appear in your Library automatically.',
        });
        setUrl('');
        setConfirming(false);
        setRecordLive(false);
        void loadReleases();
        void refreshCloudJobs(true);
        return;
      }
      if (action === 'run') {
        await dispatchWorkflow(
          config.githubToken,
          config.ownerName,
          config.repoName,
          'ingest.yml',
          {
            space_url: trimmed,
            ...(recordLive ? { record_live: 'true' } : {}),
          }
        );
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        trackDispatch(trimmed);
        setNotice({
          kind: 'success',
          message: recordLive
            ? 'Workflow dispatched: capturing active live stream.'
            : 'Ingest started — tracking below.',
        });
      } else {
        await appendLineToRepositoryTextFile(
          config.githubToken, config.ownerName, config.repoName,
          'batch_queue.txt', trimmed, 'chore(queue): enqueue space'
        );
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({ kind: 'success', message: 'Added to the queue.' });
      }
      setUrl('');
      setConfirming(false);
      setRecordLive(false);
    } catch (error) {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({ kind: 'error', message: friendlyGitHubError(error, action) });
    } finally {
      if (accountEpochRef.current === epoch) {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(null);
      }
    }
  };

  const handleScanXSpaces = async () => {
    if (!hasCredentials || scanningRef.current || scanning) return;
    const epoch = accountEpochRef.current;
    scanningRef.current = true;
    setScanning(true);
    setNotice(null);
    if (cloudUser) {
      try {
        const res = await scanCloudWatchersNow();
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({
          kind: 'success',
          message:
            res.spacesQueued > 0
              ? `Queued ${res.spacesQueued} new Space${res.spacesQueued === 1 ? '' : 's'} from your watchers!`
              : `Checked your watchers (${res.spacesDiscovered} Space${res.spacesDiscovered === 1 ? '' : 's'} seen) — no new finished replays found yet.`,
        });
        if (res.spacesQueued > 0) void loadReleases();
      } catch (err) {
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({ kind: 'error', message: (err as Error).message });
      } finally {
        if (accountEpochRef.current === epoch) {
          scanningRef.current = false;
          if (mountedRef.current) setScanning(false);
        }
      }
      return;
    }
    const targetHandle = config.authorName?.replace(/^@/, '').trim() || (__PUBLIC_BUILD__ ? owner : 'LoganBlack');
    const watched = (config.watchedHosts && config.watchedHosts.length > 0)
      ? config.watchedHosts
      : (__PUBLIC_BUILD__
          ? []
          : ['TurtleOfTime12', 'UFOkimball', 'Gabe_Trust', 'Kaalos_', 'UNTITLED2X2X2', 'shdw_nxs', 'DecipheringTV', 'RedPandaKoala', 'tupacabra', 'GodSawUs', 'StopTehMadness', 'YOIMSTEVE_']);
    const seedHandles = __PUBLIC_BUILD__
      ? [targetHandle, ...watched].filter(Boolean)
      : ['AngelaMaggard3', 'txrrxstrxxl', targetHandle, ...watched];
    const allHandlesToScan = Array.from(new Set(seedHandles));

    try {
      await dispatchWorkflow(
        config.githubToken,
        owner,
        repo,
        'auto_detect_spaces.yml',
        { x_handles: allHandlesToScan.join(',') }
      );
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({
        kind: 'success',
        message: __PUBLIC_BUILD__
          ? `Auto-detection scan triggered for ${allHandlesToScan.length || 1} monitored account(s). Checking recent posts for new Spaces in GitHub Actions...`
          : `🛰️ Auto-detection scan triggered for ${allHandlesToScan.length} monitored accounts (including @TurtleOfTime12, @UFOkimball, @${targetHandle})! Checking recent tweets for new Spaces in GitHub Actions...`,
      });
    } catch (err) {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({
        kind: 'error',
        message: friendlyGitHubError(err, 'dispatching auto-detect scan'),
      });
    } finally {
      if (accountEpochRef.current === epoch) {
        scanningRef.current = false;
        if (mountedRef.current) setScanning(false);
      }
    }
  };

  const handleRunHealthTest = async () => {
    if (!hasCredentials || healthTestRef.current || healthTestState === 'running') return;
    const epoch = accountEpochRef.current;
    healthTestRef.current = true;
    setHealthTestState('running');
    setNotice(null);
    try {
      await dispatchWorkflow(config.githubToken, owner, repo, 'test_audio.yml', {});
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setHealthTestState('dispatched');
      setNotice({
        kind: 'success',
        message: '30-second pipeline test started in GitHub Actions! Checking ffmpeg & yt-dlp in your repo.',
      });
    } catch (err) {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setHealthTestState('error');
      setNotice({
        kind: 'error',
        message: friendlyGitHubError(err, 'running the pipeline health test'),
      });
    } finally {
      if (accountEpochRef.current === epoch) {
        healthTestRef.current = false;
      }
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 max-w-5xl mx-auto w-full pb-48 md:pb-28">
      <SetupProgressBar
        config={config}
        githubUser={githubUser}
        activePage="dashboard"
        hasExistingEpisodes={hasUserEpisodes}
        onNavigate={onNavigate}
        className="mb-6"
      />

      {isCloudFirstPublic && !cloudUser ? (
        <section className="p-6 md:p-8 bg-gradient-to-br from-slate-900 via-slate-900 to-indigo-950/50 border border-indigo-500/30 rounded-2xl mb-6 shadow-xl">
          <div className="max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-white tracking-tight mb-2.5">
              Turn X Spaces into Searchable Podcasts
            </h2>
            <p className="text-slate-300 text-sm sm:text-base leading-relaxed mb-5">
              Paste any X Space link or watch a public X List. SpacePipe automatically saves the audio in your private cloud, transcribes every speaker, and gives you a permanent podcast feed for YouTube and Apple Podcasts.
            </p>
            <div className="flex flex-wrap items-center gap-3 mb-5">
              <button
                type="button"
                onClick={() => {
                  if (cloudAuthConfigured) window.location.href = '/api/auth/google/login';
                  else openAuthModal();
                }}
                className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[44px] bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-xl shadow-lg shadow-indigo-500/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                <Cloud size={16} aria-hidden="true" /> Sign in free with Google
              </button>
              <button
                type="button"
                onClick={() => onNavigate('transcripts')}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[44px] bg-slate-800/90 hover:bg-slate-800 border border-slate-700 text-slate-200 text-sm font-medium rounded-xl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                Explore Demo Transcripts <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-4 border-t border-slate-800/80 text-xs text-slate-300">
              <div className="flex items-center gap-2">
                <CheckCircle size={14} className="text-emerald-400 flex-shrink-0" aria-hidden="true" />
                <span>Unlimited free cloud storage</span>
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle size={14} className="text-emerald-400 flex-shrink-0" aria-hidden="true" />
                <span>Automatic speaker transcripts</span>
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle size={14} className="text-emerald-400 flex-shrink-0" aria-hidden="true" />
                <span>No X login or coding required</span>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <div className="mb-6">
          <h2 className="text-2xl font-bold text-white mb-1">{isCloudFirstPublic ? 'Home' : 'Command Center'}</h2>
          <p className="text-slate-400 text-sm">
            {isCloudFirstPublic
              ? 'Save a new Space, check active downloads, and jump back into your recent episodes.'
              : "Ingest a new Space, keep an eye on what's running, and jump back into recent episodes."}
          </p>
        </div>
      )}

      {/* Automated Pipeline Health & Telemetry Monitor (Local Studio Only) */}
      {!demoMode && (
        <div className="mb-6">
          <PipelineHealthWidget
            config={config}
            onNavigateToGitHub={() => onNavigate('github')}
          />
        </div>
      )}

      <SetupNeededBanner
        config={config}
        githubUser={githubUser}
        hasExistingEpisodes={hasUserEpisodes}
        onNavigate={onNavigate}
        featureLabel="Quick Ingest"
        className="mb-6"
      />

      {/* Hero Quick Ingest */}
      <section className="p-5 md:p-6 bg-slate-900 border border-slate-800 rounded-xl mb-6">
        <div className="flex items-center gap-2 mb-4">
          <Zap size={16} className="text-indigo-400" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-slate-100">{isCloudFirstPublic ? 'Save a Space' : 'Quick ingest'}</h3>
        </div>

        {!confirming ? (
          <>
            <input
              ref={quickIngestInputRef}
              type="url"
              aria-label="X Space or audio link"
              value={url}
              onChange={e => { setUrl(e.target.value); if (notice) setNotice(null); }}
              onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handlePresubmit(); }}
              placeholder="Paste an X Space or audio link…"
              autoComplete="url"
              spellCheck={false}
              disabled={!hasCredentials}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white font-mono placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 transition-colors mb-3"
            />
            <button
              type="button"
              onClick={handlePresubmit}
              disabled={!hasCredentials || !url.trim()}
              className="w-full sm:w-auto flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <Play size={15} aria-hidden="true" /> {isCloudFirstPublic ? 'Save Space' : 'Continue'}
            </button>
          </>
        ) : (
          <div className="space-y-4">
            <div className="p-4 bg-slate-950 border border-slate-800 rounded-lg">
              <p className="text-[11px] text-slate-400 uppercase tracking-wide mb-1">Confirm link</p>
              <p className="text-sm text-white font-mono break-all">{url.trim()}</p>
            </div>

            {!cloudUser && (
              <div className={`p-3 rounded-lg border transition-all ${
                recordLive
                  ? 'bg-rose-500/10 border-rose-500/30 ring-1 ring-rose-500/20'
                  : 'bg-slate-950/60 border-slate-800/80 hover:border-slate-700'
              }`}>
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={recordLive}
                    onChange={e => setRecordLive(e.target.checked)}
                    disabled={submitting !== null}
                    className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-rose-500 focus:ring-rose-500/20 focus:ring-offset-0 cursor-pointer"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <Radio size={13} aria-hidden="true" className={recordLive ? "text-rose-400 animate-pulse" : "text-slate-400"} />
                      <span className={`text-xs font-semibold ${recordLive ? 'text-rose-300' : 'text-slate-300'}`}>
                        Record live broadcast (Space is currently in progress)
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                      Automated pipelines ignore live streams to prevent runner hangs. Check this only to manually record an ongoing live stream.
                    </p>
                  </div>
                </label>
              </div>
            )}

            <div className={cloudUser ? 'flex flex-wrap items-center gap-3' : 'grid sm:grid-cols-2 gap-3'}>
              <button
                type="button"
                onClick={() => handleConfirm('run')}
                disabled={submitting !== null}
                aria-busy={submitting === 'run'}
                className={`flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                  recordLive ? 'bg-rose-600 hover:bg-rose-500' : 'bg-indigo-600 hover:bg-indigo-500'
                }`}
              >
                {submitting === 'run' ? (
                  <Loader size={15} className="animate-spin" aria-hidden="true" />
                ) : recordLive ? (
                  <Radio size={15} className="animate-pulse" aria-hidden="true" />
                ) : (
                  <Play size={15} aria-hidden="true" />
                )}
                {submitting === 'run'
                  ? (recordLive ? 'Connecting to Stream…' : 'Starting…')
                  : (cloudUser ? 'Save & Transcribe Now' : (recordLive ? 'Record Live Now' : 'Run Now'))}
              </button>
              {!cloudUser && (
                <button
                  type="button"
                  onClick={() => handleConfirm('queue')}
                  disabled={submitting !== null || recordLive}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 text-sm font-medium rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  {submitting === 'queue' ? <Loader size={15} className="animate-spin" aria-hidden="true" /> : <ListPlus size={15} aria-hidden="true" />}
                  {submitting === 'queue' ? 'Adding…' : 'Add to Queue'}
                </button>
              )}
            </div>
            {recordLive && (
              <p className="text-[11px] text-amber-400/90 text-center">
                Live streams cannot be added to the queue for automated processing.
              </p>
            )}
            <button
              type="button"
              onClick={() => { setConfirming(false); setRecordLive(false); setNotice(null); }}
              disabled={submitting !== null}
              className="inline-flex items-center min-h-[40px] sm:min-h-0 px-2 py-1 text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              Cancel
            </button>
          </div>
        )}

        {notice && (
          <div
            role={notice.kind === 'error' ? 'alert' : 'status'}
            aria-live={notice.kind === 'error' ? 'assertive' : 'polite'}
            className={`mt-4 flex items-start gap-2 p-3 border rounded-lg ${
              notice.kind === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30'
                : notice.kind === 'warning'
                  ? 'bg-amber-500/10 border-amber-500/30'
                  : 'bg-rose-500/10 border-rose-500/30'
            }`}
          >
            {notice.kind === 'success'
              ? <CheckCircle size={14} className="text-emerald-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
              : <AlertCircle size={14} className={`${notice.kind === 'warning' ? 'text-amber-400' : 'text-rose-400'} flex-shrink-0 mt-0.5`} aria-hidden="true" />}
            <p className={`text-xs min-w-0 break-words ${
              notice.kind === 'success'
                ? 'text-emerald-300'
                : notice.kind === 'warning'
                  ? 'text-amber-200'
                  : 'text-rose-300'
            }`}>{notice.message}</p>
          </div>
        )}

        {(!demoMode || hasCredentials) && (
          <div className="mt-4 pt-4 border-t border-slate-800 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
              <span className="text-xs text-slate-400">
                {cloudUser
                  ? 'Auto-Watch checks your tracked accounts & Lists every 10 minutes'
                  : demoMode || __PUBLIC_BUILD__
                    ? 'Auto-Watch saves new Spaces from your watched X Lists automatically'
                    : `Auto-Detect active (scans @AngelaMaggard3, @txrrxstrxxl, @${config.authorName?.replace(/^@/, '').trim() || 'LoganBlack'})`}
              </span>
            </div>

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => onNavigate(cloudUser ? 'submit-space' : 'live-queue')}
                className="text-xs text-slate-400 hover:text-slate-200 transition-colors inline-flex items-center gap-0.5 min-h-[40px] sm:min-h-0 px-1 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                {cloudUser ? 'Manage watchers' : 'View queue'} <ChevronRight size={11} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={handleScanXSpaces}
                disabled={!hasCredentials || scanning}
                aria-busy={scanning}
                className="flex items-center gap-1.5 px-3 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-slate-200 text-xs font-medium rounded-lg border border-slate-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Scan your watched X accounts and Lists for new Space broadcasts right now"
              >
                {scanning ? <Loader size={12} className="animate-spin text-indigo-400" aria-hidden="true" /> : <Radio size={12} className="text-indigo-400" aria-hidden="true" />}
                {scanning ? 'Scanning…' : 'Scan X Now'}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Active Operations Tracker (Cloud Jobs for Cloud users; GitHub Actions for GitHub mode) */}
      {cloudUser ? (
        recentCloudJobs.length > 0 && (
          <section className="mb-6 space-y-2">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <Radio size={13} className="text-indigo-400" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-slate-200">Recent cloud downloads</h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('run-history')}
                className="text-xs text-slate-400 hover:text-slate-300 transition-colors inline-flex items-center min-h-[36px] sm:min-h-0 px-1 rounded cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                View all
              </button>
            </div>
            {recentCloudJobs.map(job => {
              const active = isActiveRun(job);
              const runProgress = active ? getRunWorkProgress(job) : null;
              const jobTitle = job.display_title || job.name;
              return (
                <div key={job.id} className="p-3.5 bg-slate-900 border border-slate-800 rounded-xl">
                  <div className="flex items-center gap-3">
                    <div className="flex-shrink-0 w-7 h-7 flex items-center justify-center">
                      {active ? (
                        <Loader size={18} className="text-amber-400 animate-spin" aria-hidden="true" />
                      ) : job.conclusion === 'success' ? (
                        <CheckCircle size={18} className="text-emerald-400" aria-hidden="true" />
                      ) : (
                        <XCircle size={18} className="text-rose-400" aria-hidden="true" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p title={jobTitle} className="text-sm text-white truncate">{jobTitle}</p>
                      {!runProgress && (
                        <p className="text-xs text-slate-400 truncate">
                          {active
                            ? 'Processing in SpacePipe Cloud…'
                            : job.conclusion === 'success'
                              ? 'Saved to your Library and podcast RSS feed'
                              : job.head_commit?.message || 'Job failed — try again'}
                        </p>
                      )}
                    </div>
                  </div>
                  {runProgress && (
                    <EpisodeProgressBar
                      progress={runProgress}
                      episodeTitle={jobTitle}
                      showSteps={false}
                    />
                  )}
                </div>
              );
            })}
          </section>
        )
      ) : operations.length > 0 && (
        <section className="mb-6 space-y-2">
          <div className="flex items-center gap-2 px-1">
            <Radio size={13} className="text-amber-400" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-200">Active operations</h3>
          </div>
          {operations.map(op => (
            <div key={op.id} className="flex items-center gap-3 p-3.5 bg-slate-900 border border-slate-800 rounded-xl">
              <div className="flex-shrink-0 w-7 h-7 flex items-center justify-center">
                {op.status === 'success' && <CheckCircle size={18} className="text-emerald-400" aria-hidden="true" />}
                {op.status === 'failure' && <XCircle size={18} className="text-rose-400" aria-hidden="true" />}
                {op.status === 'not_found' && <AlertCircle size={18} className="text-slate-400" aria-hidden="true" />}
                {(op.status === 'dispatching' || op.status === 'in_progress') && <Loader size={18} className="text-amber-400 animate-spin" aria-hidden="true" />}
              </div>
              <div className="flex-1 min-w-0">
                <p title={op.url} className="text-sm text-white truncate font-mono">{op.url}</p>
                <p className="text-xs text-slate-400">
                  {op.status === 'dispatching' && 'Waiting for GitHub to register the run…'}
                  {op.status === 'in_progress' && 'Running…'}
                  {op.status === 'success' && 'Completed successfully'}
                  {op.status === 'failure' && 'Run failed — check the Action log'}
                  {op.status === 'not_found' && "Couldn't confirm this started — check Run History"}
                </p>
              </div>
              {op.matchedRun && (
                <a
                  href={op.matchedRun.html_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="View run on GitHub"
                  className="flex-shrink-0 p-2 sm:p-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                  title="View on GitHub"
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              )}
              {(op.status === 'success' || op.status === 'failure' || op.status === 'not_found') && (
                <button
                  type="button"
                  onClick={() => dismissOperation(op.id)}
                  className="flex-shrink-0 inline-flex items-center min-h-[36px] sm:min-h-0 text-xs text-slate-400 hover:text-slate-200 transition-colors px-2 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  Dismiss
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {/* Pipeline Health & Quick Stats */}
      <section className="grid sm:grid-cols-3 gap-3 mb-6">
        {isCloudFirstPublic ? (
          cloudUser ? (
            <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl">
              <div className="flex items-center gap-2 mb-2">
                <Cloud size={13} className="text-indigo-400" aria-hidden="true" />
                <p className="text-[11px] text-slate-400 uppercase tracking-wide">Cloud Storage</p>
              </div>
              <p className="text-sm font-semibold text-white truncate">
                {formatStorageBytes(cloudUser.storageUsedBytes)} / {formatStorageBytes(cloudUser.storageQuotaBytes)}
              </p>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (cloudAuthConfigured) window.location.href = '/api/auth/google/login';
                else openAuthModal();
              }}
              className="p-4 bg-slate-900 border border-indigo-500/30 hover:border-indigo-400/60 rounded-xl text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <div className="flex items-center gap-2 mb-2">
                <Cloud size={13} className="text-indigo-400" aria-hidden="true" />
                <p className="text-[11px] text-indigo-300 uppercase tracking-wide">SpacePipe Cloud</p>
              </div>
              <p className="text-sm font-semibold text-white truncate">Sign in with Google</p>
            </button>
          )
        ) : (
          <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl">
            <div className="flex items-center gap-2 mb-2">
              <Github size={13} className="text-slate-400" aria-hidden="true" />
              <p className="text-[11px] text-slate-400 uppercase tracking-wide">Repository</p>
            </div>
            <p className="text-sm font-semibold text-white truncate">{config.ownerName || '—'}/{config.repoName || '—'}</p>
          </div>
        )}
        <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl">
          <div className="flex items-center gap-2 mb-2">
            <Library size={13} className="text-slate-400" aria-hidden="true" />
            <p className="text-[11px] text-slate-400 uppercase tracking-wide">Published Episodes</p>
          </div>
          <p className="text-sm font-semibold text-white">
            {releasesLoading ? (
              <>
                <Loader size={14} className="animate-spin text-slate-400" aria-hidden="true" />
                <span className="sr-only">Loading episodes</span>
              </>
            ) : releases.length}
          </p>
        </div>
        <button
          type="button"
          onClick={handleCopyRss}
          disabled={!hasCredentials || !rssUrl}
          aria-label={copied ? 'RSS feed link copied' : 'Copy RSS feed URL'}
          className="p-4 bg-slate-900 border border-slate-800 rounded-xl text-left hover:border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <div className="flex items-center gap-2 mb-2">
            {copied ? <Check size={13} className="text-emerald-400" aria-hidden="true" /> : <Copy size={13} className="text-slate-400" aria-hidden="true" />}
            <p className="text-[11px] text-slate-400 uppercase tracking-wide">RSS Feed URL</p>
          </div>
          <p className="text-sm font-semibold text-white">{copied ? 'Copied!' : 'Copy link'}</p>
        </button>
      </section>

      {/* Recent Episodes Showcase */}
      <section>
        <div className="flex items-center justify-between mb-3 px-1">
          <h3 className="text-sm font-semibold text-slate-200">Recent episodes</h3>
          <button
            type="button"
            onClick={() => onNavigate('library')}
            className="flex items-center gap-1 min-h-[36px] sm:min-h-0 px-1 text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            View all <ChevronRight size={12} aria-hidden="true" />
          </button>
        </div>

        {releasesError && (
          <div role="alert" className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl">
            <AlertCircle size={16} className="text-rose-400 flex-shrink-0" aria-hidden="true" />
            <p className="text-sm text-rose-400 min-w-0 break-words">{releasesError}</p>
          </div>
        )}

        {!releasesLoading && !releasesError && recent.length === 0 && hasCredentials && (
          onboarding.isSetupComplete ? (
            <FirstSpaceNudge
              hasPublicList={cloudUser ? false : Boolean(extractPublicListId(config.publicListId))}
              onSetupAutoWatch={() => onNavigate(cloudUser ? 'submit-space' : 'features')}
              onRunHealthTest={cloudUser ? undefined : handleRunHealthTest}
              healthTestState={healthTestState}
              repoActionsUrl={cloudUser ? undefined : `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions`}
              onFocusQuickIngest={() => {
                quickIngestInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                quickIngestInputRef.current?.focus();
              }}
            />
          ) : (
            <div className="flex flex-col items-center justify-center py-10 px-6 text-center bg-slate-900 border border-slate-800 rounded-xl">
              <p className="text-slate-300 text-sm font-medium">No episodes yet</p>
              <p className="text-slate-500 text-xs mt-1">Finish Step 3 above to install SpacePipe, then paste your first Space link.</p>
            </div>
          )
        )}

        {recent.length > 0 && (
          <div className="space-y-2">
            {recent.map(release => {
              const mp3 = pickFullEpisodeMp3Asset(release.assets);
              const txt = release.assets.find(a => a.name.endsWith('.txt') || a.name.endsWith('.json'));
              const duration = parseDuration(release.body);
              const workProgress = getEpisodeWorkProgress(release, { activeRuns: activeRunsForCards });
              return (
                <div
                  key={release.id}
                  className={`p-4 bg-slate-900 border rounded-xl transition-all ${
                    workProgress
                      ? workProgress.phase === 'downloading'
                        ? 'border-sky-500/35 hover:border-sky-400/50'
                        : 'border-emerald-500/35 hover:border-emerald-400/50'
                      : 'border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      onClick={() => handlePlay(release)}
                      disabled={!mp3}
                      aria-label={`Play ${release.name || release.tag_name}`}
                      className="flex-shrink-0 w-10 h-10 sm:w-9 sm:h-9 flex items-center justify-center bg-indigo-500/10 hover:bg-indigo-500/20 disabled:opacity-40 disabled:cursor-not-allowed rounded-full mt-0.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                    >
                      {!mp3 && workProgress?.phase === 'downloading' ? (
                        <Loader size={14} className="text-sky-400 animate-spin" aria-hidden="true" />
                      ) : (
                        <Play size={14} className="text-indigo-400 translate-x-0.5" aria-hidden="true" />
                      )}
                    </button>
                    <div className="flex-1 min-w-0">
                      <p title={release.name || release.tag_name} className="text-sm font-semibold text-white truncate">{release.name || release.tag_name}</p>
                      <div className="flex items-center gap-2 flex-wrap mt-0.5">
                        <span className="text-xs text-slate-400">{getEpisodeRecordedDate(release).displayDate}</span>
                        {duration && <span className="text-xs text-slate-400">· {duration}</span>}
                        {txt && (
                          <button
                            type="button"
                            onClick={() => (onOpenTranscript ? onOpenTranscript(release.id) : onNavigate('transcripts'))}
                            className="flex items-center gap-1 min-h-[32px] sm:min-h-0 text-[11px] px-2 sm:px-1.5 py-0.5 bg-slate-800 text-slate-300 rounded-md font-medium hover:bg-slate-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          >
                            <FileText size={9} aria-hidden="true" /> Transcript
                          </button>
                        )}
                      </div>
                      {workProgress && (
                        <EpisodeProgressBar
                          progress={workProgress}
                          episodeTitle={release.name || release.tag_name}
                        />
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};

export default DashboardOverview;
