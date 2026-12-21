import React, { useState, useMemo, useRef } from 'react';
import {
  Zap, Play, ListPlus, Loader, CheckCircle, XCircle, AlertCircle,
  Copy, Check, Github, ExternalLink, Library, FileText, ChevronRight, Radio,
} from 'lucide-react';
import { Release, EnhancedConfig, GitHubUser } from '../types';
import { dispatchWorkflow, appendLineToRepositoryTextFile, pickFullEpisodeMp3Asset } from '../utils/github';
import { validateSubmission, friendlyGitHubError } from '../utils/submitSpace';
import { useActiveOperations } from '../hooks/useActiveOperations';
import { useReleasesQuery } from '../hooks/useStudioQueries';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';
import { extractPublicListId } from '../utils/templates';
import { usePlayerControls } from '../contexts/PlayerContext';
import { getEpisodeRecordedDate } from '../utils/dates';
import PipelineHealthWidget from './PipelineHealthWidget';
import SetupProgressBar, { FirstSpaceNudge, SetupNeededBanner } from './SetupProgressBar';
import { isPublicDemoMode } from '../utils/demoMode';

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

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

const DashboardOverview: React.FC<Props> = ({ config, githubUser, onNavigate, onOpenTranscript }) => {
  const [url, setUrl] = useState('');
  const [recordLive, setRecordLive] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState<'run' | 'queue' | null>(null);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const quickIngestInputRef = useRef<HTMLInputElement | null>(null);

  const [copied, setCopied] = useState(false);
  const [scanning, setScanning] = useState(false);
  const demoMode = useMemo(() => isPublicDemoMode(), []);

  const { play } = usePlayerControls();
  const { operations, trackDispatch, dismissOperation } = useActiveOperations(config);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = !!(config.githubToken && owner && repo);
  const hasRepo = !!(owner && repo);
  const rssUrl = owner && repo ? `https://${owner}.github.io/${repo}/podcast.xml` : '';

  const {
    data: releases = [],
    isLoading: releasesLoading,
    error: releasesQueryError,
    refetch: loadReleases,
  } = useReleasesQuery(config);
  const releasesError = releasesQueryError ? (releasesQueryError as Error).message : '';

  const recent: Release[] = useMemo(() => releases.slice(0, 4), [releases]);
  const hasUserEpisodes = hasCredentials && releases.length > 0;
  const onboarding = useOnboardingStatus(config, githubUser, hasUserEpisodes);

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
    navigator.clipboard.writeText(rssUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handlePresubmit = () => {
    const trimmed = url.trim();
    const err = validateSubmission(trimmed, config);
    if (err) {
      setNotice({ kind: 'error', message: err });
      return;
    }
    setNotice(null);
    setConfirming(true);
  };

  const handleConfirm = async (action: 'run' | 'queue') => {
    const trimmed = url.trim();
    setSubmitting(action);
    setNotice(null);
    try {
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
        setNotice({ kind: 'success', message: 'Added to the queue.' });
      }
      setUrl('');
      setConfirming(false);
      setRecordLive(false);
    } catch (error) {
      setNotice({ kind: 'error', message: friendlyGitHubError(error, action) });
    } finally {
      setSubmitting(null);
    }
  };

  const handleScanXSpaces = async () => {
    if (!hasCredentials) return;
    setScanning(true);
    setNotice(null);
    const targetHandle = config.authorName?.replace(/^@/, '').trim() || (__PUBLIC_BUILD__ ? owner : 'LoganBlack');
    const watched = (config.watchedHosts && config.watchedHosts.length > 0)
      ? config.watchedHosts
      : (__PUBLIC_BUILD__
          ? []
          : ['TurtleOfTime12', 'UFOkimball', 'Gabe_Trust', 'Kaalos_', 'shdw_nxs', 'DecipheringTV', 'RedPandaKoala', 'tupacabra', 'GodSawUs', 'StopTehMadness', 'YOIMSTEVE_']);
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
      setNotice({
        kind: 'success',
        message: __PUBLIC_BUILD__
          ? `Auto-detection scan triggered for ${allHandlesToScan.length || 1} monitored account(s). Checking recent posts for new Spaces in GitHub Actions...`
          : `🛰️ Auto-detection scan triggered for ${allHandlesToScan.length} monitored accounts (including @TurtleOfTime12, @UFOkimball, @${targetHandle})! Checking recent tweets for new Spaces in GitHub Actions...`,
      });
    } catch (err) {
      setNotice({
        kind: 'error',
        message: friendlyGitHubError(err, 'dispatching auto-detect scan'),
      });
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 max-w-5xl mx-auto w-full pb-28">
      <SetupProgressBar
        config={config}
        githubUser={githubUser}
        activePage="dashboard"
        hasExistingEpisodes={hasUserEpisodes}
        onNavigate={onNavigate}
        className="mb-6"
      />

      <div className="mb-6">
        <h2 className="text-2xl font-bold text-white mb-1">Command Center</h2>
        <p className="text-slate-400 text-sm">Ingest a new Space, keep an eye on what's running, and jump back into recent episodes.</p>
      </div>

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
          <Zap size={16} className="text-indigo-400" />
          <h3 className="text-sm font-semibold text-slate-100">Quick ingest</h3>
        </div>

        {!confirming ? (
          <>
            <input
              ref={quickIngestInputRef}
              type="url"
              value={url}
              onChange={e => { setUrl(e.target.value); if (notice) setNotice(null); }}
              onKeyDown={e => { if (e.key === 'Enter') handlePresubmit(); }}
              placeholder="https://x.com/i/spaces/..."
              disabled={!hasCredentials}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white font-mono placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 transition-colors mb-3"
            />
            <button
              onClick={handlePresubmit}
              disabled={!hasCredentials || !url.trim()}
              className="w-full sm:w-auto flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg transition-colors cursor-pointer"
            >
              <Play size={15} /> Continue
            </button>
          </>
        ) : (
          <div className="space-y-4">
            <div className="p-4 bg-slate-950 border border-slate-800 rounded-lg">
              <p className="text-[11px] text-slate-400 uppercase tracking-wide mb-1">Confirm submission</p>
              <p className="text-sm text-white font-mono break-all">{url.trim()}</p>
            </div>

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
                    <Radio size={13} className={recordLive ? "text-rose-400 animate-pulse" : "text-slate-400"} />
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

            <div className="grid sm:grid-cols-2 gap-3">
              <button
                onClick={() => handleConfirm('run')}
                disabled={submitting !== null}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50 ${
                  recordLive ? 'bg-rose-600 hover:bg-rose-500' : 'bg-indigo-600 hover:bg-indigo-500'
                }`}
              >
                {submitting === 'run' ? (
                  <Loader size={15} className="animate-spin" />
                ) : recordLive ? (
                  <Radio size={15} className="animate-pulse" />
                ) : (
                  <Play size={15} />
                )}
                {submitting === 'run'
                  ? (recordLive ? 'Connecting to Stream…' : 'Starting…')
                  : (recordLive ? 'Record Live Now' : 'Run Now')}
              </button>
              <button
                onClick={() => handleConfirm('queue')}
                disabled={submitting !== null || recordLive}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 text-sm font-medium rounded-lg transition-colors"
              >
                {submitting === 'queue' ? <Loader size={15} className="animate-spin" /> : <ListPlus size={15} />}
                {submitting === 'queue' ? 'Adding…' : 'Add to Queue'}
              </button>
            </div>
            {recordLive && (
              <p className="text-[11px] text-amber-400/90 text-center">
                Live streams cannot be added to the queue for automated processing.
              </p>
            )}
            <button
              onClick={() => { setConfirming(false); setRecordLive(false); setNotice(null); }}
              disabled={submitting !== null}
              className="text-xs text-slate-400 hover:text-slate-300 transition-colors"
            >
              Cancel
            </button>
          </div>
        )}

        {notice && (
          <div className={`mt-4 flex items-start gap-2 p-3 border rounded-lg ${
            notice.kind === 'success' ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-rose-500/10 border-rose-500/30'
          }`}>
            {notice.kind === 'success'
              ? <CheckCircle size={14} className="text-emerald-400 flex-shrink-0 mt-0.5" />
              : <AlertCircle size={14} className="text-rose-400 flex-shrink-0 mt-0.5" />}
            <p className={`text-xs ${notice.kind === 'success' ? 'text-emerald-300' : 'text-rose-300'}`}>{notice.message}</p>
          </div>
        )}

        {(!demoMode || hasCredentials) && (
          <div className="mt-4 pt-4 border-t border-slate-800 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <span className="text-xs text-slate-400">
                {demoMode || __PUBLIC_BUILD__
                  ? 'Auto-Detect monitors your configured X handles automatically'
                  : `Auto-Detect active (scans @AngelaMaggard3, @txrrxstrxxl, @${config.authorName?.replace(/^@/, '').trim() || 'LoganBlack'})`}
              </span>
            </div>

            <div className="flex items-center gap-3">
              <button
                onClick={() => onNavigate('live-queue')}
                className="text-xs text-slate-400 hover:text-slate-300 transition-colors flex items-center gap-0.5"
              >
                View queue <ChevronRight size={11} />
              </button>
              <button
                onClick={handleScanXSpaces}
                disabled={!hasCredentials || scanning}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-medium rounded-lg border border-slate-700 transition-colors"
                title="Scan X timeline for new Space broadcasts right now"
              >
                {scanning ? <Loader size={12} className="animate-spin text-indigo-400" /> : <Radio size={12} className="text-indigo-400" />}
                {scanning ? 'Scanning…' : 'Scan X Now'}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Active Operations Tracker */}
      {operations.length > 0 && (
        <section className="mb-6 space-y-2">
          <div className="flex items-center gap-2 px-1">
            <Radio size={13} className="text-amber-400" />
            <h3 className="text-sm font-semibold text-slate-200">Active operations</h3>
          </div>
          {operations.map(op => (
            <div key={op.id} className="flex items-center gap-3 p-3.5 bg-slate-900 border border-slate-800 rounded-xl">
              <div className="flex-shrink-0 w-7 h-7 flex items-center justify-center">
                {op.status === 'success' && <CheckCircle size={18} className="text-emerald-400" />}
                {op.status === 'failure' && <XCircle size={18} className="text-rose-400" />}
                {op.status === 'not_found' && <AlertCircle size={18} className="text-slate-400" />}
                {(op.status === 'dispatching' || op.status === 'in_progress') && <Loader size={18} className="text-amber-400 animate-spin" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm text-white truncate font-mono">{op.url}</p>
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
                  className="flex-shrink-0 p-1.5 text-slate-400 hover:text-slate-300 hover:bg-slate-800 rounded-lg transition-colors"
                  title="View on GitHub"
                >
                  <ExternalLink size={13} />
                </a>
              )}
              {(op.status === 'success' || op.status === 'failure' || op.status === 'not_found') && (
                <button
                  onClick={() => dismissOperation(op.id)}
                  className="flex-shrink-0 text-xs text-slate-500 hover:text-slate-400 transition-colors px-1"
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
        <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl">
          <div className="flex items-center gap-2 mb-2">
            <Github size={13} className="text-slate-400" />
            <p className="text-[11px] text-slate-400 uppercase tracking-wide">Repository</p>
          </div>
          <p className="text-sm font-semibold text-white truncate">{config.ownerName || '—'}/{config.repoName || '—'}</p>
        </div>
        <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl">
          <div className="flex items-center gap-2 mb-2">
            <Library size={13} className="text-slate-400" />
            <p className="text-[11px] text-slate-400 uppercase tracking-wide">Published Episodes</p>
          </div>
          <p className="text-sm font-semibold text-white">
            {releasesLoading ? <Loader size={14} className="animate-spin text-slate-400" /> : releases.length}
          </p>
        </div>
        <button
          onClick={handleCopyRss}
          disabled={!hasCredentials}
          className="p-4 bg-slate-900 border border-slate-800 rounded-xl text-left hover:border-slate-700 disabled:opacity-50 transition-colors"
        >
          <div className="flex items-center gap-2 mb-2">
            {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} className="text-slate-400" />}
            <p className="text-[11px] text-slate-400 uppercase tracking-wide">RSS Feed URL</p>
          </div>
          <p className="text-sm font-semibold text-white">{copied ? 'Copied!' : 'Copy link'}</p>
        </button>
      </section>

      {/* Recent Episodes Showcase */}
      <section>
        <div className="flex items-center justify-between mb-3 px-1">
          <h3 className="text-sm font-semibold text-slate-200">Recent episodes</h3>
          <button onClick={() => onNavigate('library')} className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-300 transition-colors">
            View all <ChevronRight size={12} />
          </button>
        </div>

        {releasesError && (
          <div className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl">
            <AlertCircle size={16} className="text-rose-400 flex-shrink-0" />
            <p className="text-sm text-rose-400">{releasesError}</p>
          </div>
        )}

        {!releasesLoading && !releasesError && recent.length === 0 && hasCredentials && (
          onboarding.isSetupComplete ? (
            <FirstSpaceNudge
              hasPublicList={Boolean(extractPublicListId(config.publicListId))}
              onSetupAutoWatch={() => onNavigate('features')}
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
              return (
                <div key={release.id} className="flex items-center gap-3 p-4 bg-slate-900 border border-slate-800 hover:border-slate-700 rounded-xl transition-all">
                  <button
                    onClick={() => handlePlay(release)}
                    disabled={!mp3}
                    className="flex-shrink-0 w-9 h-9 flex items-center justify-center bg-indigo-500/10 hover:bg-indigo-500/20 disabled:opacity-40 rounded-full transition-colors"
                  >
                    <Play size={14} className="text-indigo-400 translate-x-0.5" />
                  </button>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-white truncate">{release.name || release.tag_name}</p>
                    <div className="flex items-center gap-2 flex-wrap mt-0.5">
                      <span className="text-xs text-slate-400">{getEpisodeRecordedDate(release).displayDate}</span>
                      {duration && <span className="text-xs text-slate-400">· {duration}</span>}
                      {txt && (
                        <button
                          onClick={() => (onOpenTranscript ? onOpenTranscript(release.id) : onNavigate('transcripts'))}
                          className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 bg-slate-800 text-slate-300 rounded-md font-medium hover:bg-slate-700 transition-colors cursor-pointer"
                        >
                          <FileText size={9} /> Transcript
                        </button>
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
