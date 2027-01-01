import React, { useState, useMemo } from 'react';
import { RefreshCw, ExternalLink, CheckCircle, XCircle, Clock, Loader, AlertCircle, Play, Radio, Bot, Github, RotateCcw } from 'lucide-react';
import { WorkflowRun, EnhancedConfig } from '../types';
import { useWorkflowRuns, isActiveRun, RUN_POLL_INTERVAL_MS } from '../hooks/useWorkflowRuns';
import { useCopilot } from '../contexts/CopilotContext';
import { useCloudAuth } from '../contexts/AuthContext';
import { retryCloudSpace } from '../utils/cloudApi';
import { isPublicDemoMode } from '../utils/demoMode';
import { getRunWorkProgress } from '../utils/episodeProgress';
import EpisodeProgressBar from './EpisodeProgressBar';

interface Props {
  config: EnhancedConfig;
  onNavigate?: (panel: string) => void;
}

const WORKFLOW_COLORS: Record<string, string> = {
  ingest: 'bg-indigo-500/15 text-indigo-400',
  monitor: 'bg-amber-500/15 text-amber-400',
  test: 'bg-slate-700 text-slate-400',
  rss: 'bg-emerald-500/15 text-emerald-400',
};

function workflowBadgeColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('ingest') || lower.includes('space')) return WORKFLOW_COLORS.ingest;
  if (lower.includes('monitor') || lower.includes('batch')) return WORKFLOW_COLORS.monitor;
  if (lower.includes('test')) return WORKFLOW_COLORS.test;
  if (lower.includes('rss') || lower.includes('deploy')) return WORKFLOW_COLORS.rss;
  return 'bg-slate-700 text-slate-400';
}

function workflowShortName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('transcribe')) return 'Transcribe';
  if (lower.includes('upload')) return 'Upload';
  if (lower.includes('ingest')) return 'Ingest';
  if (lower.includes('monitor')) return 'Monitor';
  if (lower.includes('test')) return 'Test';
  if (lower.includes('rss')) return 'RSS';
  return name.split(' ')[0];
}

function StatusBadge({
  status,
  conclusion,
  isLiveWait,
  isRetrying,
}: {
  status: string;
  conclusion: string | null;
  isLiveWait?: boolean;
  isRetrying?: boolean;
}) {
  if (
    status === 'in_progress' ||
    status === 'queued' ||
    status === 'waiting' ||
    status === 'pending' ||
    status === 'requested'
  ) {
    if (isLiveWait) {
      return (
        <span className="flex items-center gap-1.5 px-2 py-0.5 bg-amber-500/15 text-amber-300 text-[11px] font-semibold rounded-full">
          <Radio size={10} className="animate-pulse" />
          Waiting (Live)
        </span>
      );
    }
    if (isRetrying) {
      return (
        <span className="flex items-center gap-1.5 px-2 py-0.5 bg-sky-500/15 text-sky-300 text-[11px] font-semibold rounded-full">
          <RefreshCw size={10} className="animate-spin" />
          Auto-Retry
        </span>
      );
    }
    return (
      <span className="flex items-center gap-1.5 px-2 py-0.5 bg-amber-500/15 text-amber-400 text-[11px] font-semibold rounded-full">
        <Loader size={10} className="animate-spin" />
        {status === 'queued'
          ? 'Queued'
          : status === 'waiting'
          ? 'Waiting'
          : status === 'pending' || status === 'requested'
          ? 'Pending'
          : 'Running'}
      </span>
    );
  }
  if (conclusion === 'success') {
    return (
      <span className="flex items-center gap-1.5 px-2 py-0.5 bg-emerald-500/15 text-emerald-400 text-[11px] font-semibold rounded-full">
        <CheckCircle size={10} /> Success
      </span>
    );
  }
  if (conclusion === 'failure') {
    return (
      <span className="flex items-center gap-1.5 px-2 py-0.5 bg-rose-500/15 text-rose-400 text-[11px] font-semibold rounded-full">
        <XCircle size={10} /> Failed
      </span>
    );
  }
  if (conclusion === 'cancelled') {
    return (
      <span className="flex items-center gap-1.5 px-2 py-0.5 bg-slate-700 text-slate-400 text-[11px] font-semibold rounded-full">
        <XCircle size={10} /> Cancelled
      </span>
    );
  }
  if (conclusion === 'skipped') {
    return (
      <span className="flex items-center gap-1.5 px-2 py-0.5 bg-slate-700 text-slate-400 text-[11px] font-semibold rounded-full">
        Skipped
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 px-2 py-0.5 bg-slate-800 text-slate-400 text-[11px] font-semibold rounded-full">
      <Clock size={10} /> {status}
    </span>
  );
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

const RunHistory: React.FC<Props> = ({ config, onNavigate }) => {
  const { sendMessage, activePanelNavHandler } = useCopilot();
  const { cloudUser, cloudAuthConfigured, openAuthModal, advancedGitHubEnabled } = useCloudAuth();
  const demoMode = useMemo(() => isPublicDemoMode(), []);
  const isCloudFirstPublic = demoMode && !advancedGitHubEnabled && !cloudUser;
  const [filter, setFilter] = useState<string>('all');
  const [retryingRunId, setRetryingRunId] = useState<number | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<Record<number, { text: string; isError?: boolean }>>({});
  const { runs, status, loading, error, loaded, isLive, refresh: fetchRuns } = useWorkflowRuns(config, true, cloudUser?.id);

  const handleCloudRetry = async (run: WorkflowRun) => {
    if (!run.space_id || retryingRunId !== null) return;
    setRetryingRunId(run.id);
    setRetryFeedback(prev => {
      const next = { ...prev };
      delete next[run.id];
      return next;
    });
    try {
      const jobType = run.job_type === 'transcribe' ? 'transcribe' : 'url_ingest';
      const res = await retryCloudSpace(run.space_id, jobType);
      setRetryFeedback(prev => ({
        ...prev,
        [run.id]: { text: res.message || 'Retry queued in SpacePipe Cloud.' },
      }));
      await fetchRuns(true);
    } catch (err) {
      setRetryFeedback(prev => ({
        ...prev,
        [run.id]: { text: (err as Error).message || 'Could not retry this job.', isError: true },
      }));
    } finally {
      setRetryingRunId(null);
    }
  };

  const hasRepo = Boolean(cloudUser) || !!(config.ownerName?.trim() && config.repoName?.trim());
  const hasToken = !!config.githubToken?.trim();

  const repoUrl = `https://github.com/${config.ownerName}/${config.repoName}`;
  const workflowNames = Array.from(new Set(runs.map(r => workflowShortName(r.name))));
  const filteredRuns = filter === 'all' ? runs : runs.filter(r => workflowShortName(r.name) === filter);
  const activeCount = runs.filter(isActiveRun).length;

  return (
    <div
      data-component="run-history"
      data-state={status}
      className="h-full overflow-y-auto p-6 md:p-12 pb-24 max-w-4xl mx-auto w-full"
    >
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 mb-2">
            <h2 className="text-2xl font-bold text-white">Run History</h2>
            {isLive && (
              <span className="flex items-center gap-1.5 px-2 py-0.5 bg-rose-500/15 text-rose-400 text-[11px] font-bold rounded-full animate-pulse">
                <Radio size={9} /> LIVE
              </span>
            )}
            {activeCount > 0 && (
              <span className="px-2 py-0.5 bg-amber-500/15 text-amber-400 text-[11px] font-semibold rounded-full">
                {activeCount} active
              </span>
            )}
          </div>
          <p className="text-slate-400 text-sm">
            {cloudUser ? (
              <>SpacePipe Cloud downloads, uploads &amp; transcription jobs</>
            ) : (
              <>
                GitHub Actions runs for{' '}
                <code className="text-slate-300 bg-slate-800 px-1 rounded text-xs">{config.ownerName}/{config.repoName}</code>
              </>
            )}
            {isLive && (
              <span className="ml-2 text-slate-500 text-xs">
                · auto-refreshing every {cloudUser ? 3.5 : RUN_POLL_INTERVAL_MS / 1000}s
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {config.ownerName && config.repoName && (
            <a
              href={`${repoUrl}/actions`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-400 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors"
            >
              <ExternalLink size={13} />
              GitHub
            </a>
          )}
          <button
            type="button"
            onClick={() => fetchRuns()}
            disabled={loading || !hasRepo}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors cursor-pointer"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            {loading ? 'Loading…' : loaded ? 'Refresh' : 'Load Runs'}
          </button>
        </div>
      </div>

      {!hasRepo && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><AlertCircle size={28} className="text-slate-400" /></div>
          {isCloudFirstPublic ? (
            <>
              <p className="text-slate-300 text-sm font-medium">Sign in to view your downloads</p>
              <p className="text-slate-500 text-xs mt-1">Sign in free with Google to track your Space downloads and auto-watcher jobs.</p>
              <button
                type="button"
                onClick={() => {
                  if (cloudAuthConfigured) window.location.href = '/api/auth/google/login';
                  else openAuthModal();
                }}
                className="mt-4 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
              >
                Sign in Free with Google
              </button>
            </>
          ) : (
            <>
              <p className="text-slate-300 text-sm font-medium">Repository not configured</p>
              <p className="text-slate-500 text-xs mt-1">Enter your GitHub username and repository name in Configuration to view workflow runs.</p>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('config')}
                  className="mt-4 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                >
                  Open Configuration
                </button>
              )}
            </>
          )}
        </div>
      )}

      {hasRepo && loading && !loaded && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <Loader size={26} className="text-indigo-400 animate-spin mb-3" />
          <p className="text-slate-400 text-sm font-medium">
            {cloudUser ? 'Loading recent SpacePipe Cloud jobs…' : 'Loading recent GitHub Actions runs…'}
          </p>
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between gap-3 flex-wrap p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl mb-4">
          <div className="flex items-center gap-3 min-w-0">
            <AlertCircle size={16} className="text-rose-400 flex-shrink-0" />
            <p className="text-sm text-rose-300">{error}</p>
          </div>
          {!hasToken && onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('github')}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white rounded-lg border border-slate-700 transition-colors cursor-pointer shrink-0"
            >
              <Github size={13} />
              Connect GitHub
            </button>
          )}
        </div>
      )}

      {loaded && runs.length === 0 && !error && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><Clock size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">No workflow runs found</p>
          <p className="text-slate-500 text-xs mt-1">Runs appear here after your first ingest.</p>
        </div>
      )}

      {runs.length > 0 && (
        <div className="space-y-4">
          {/* Filter tabs */}
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => setFilter('all')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${filter === 'all' ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30' : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-300'}`}
            >
              All ({runs.length})
            </button>
            {workflowNames.map(wfName => (
              <button
                key={wfName}
                onClick={() => setFilter(wfName)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${filter === wfName ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30' : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-300'}`}
              >
                {wfName} ({runs.filter(r => workflowShortName(r.name) === wfName).length})
              </button>
            ))}
          </div>

          <div className="space-y-2">
            {filteredRuns.map(run => {
              const active = isActiveRun(run);
              const runProgress = active ? getRunWorkProgress(run) : null;
              const Wrapper: any = run.html_url ? 'a' : 'div';
              const wrapperProps = run.html_url
                ? { href: run.html_url, target: '_blank', rel: 'noopener noreferrer' }
                : {};
              return (
              <Wrapper
                key={run.id}
                {...wrapperProps}
                className={`block p-4 border rounded-xl transition-all group ${
                  active
                    ? 'bg-slate-900 border-indigo-500/35 hover:border-indigo-400/50'
                    : 'bg-slate-900 border-slate-800 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center gap-4">
                  <div className="flex-shrink-0 w-8 h-8 flex items-center justify-center">
                    {run.conclusion === 'success' && <CheckCircle size={20} className="text-emerald-400" />}
                    {run.conclusion === 'failure' && <XCircle size={20} className="text-rose-400" />}
                    {(run.conclusion === 'cancelled' || run.conclusion === 'skipped') && <XCircle size={20} className="text-slate-400" />}
                    {(!run.conclusion || active) && <Loader size={20} className="text-amber-400 animate-spin" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                      <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded ${workflowBadgeColor(run.name)}`}>
                        {workflowShortName(run.name)}
                      </span>
                      <span className="text-sm font-semibold text-white group-hover:text-indigo-300 transition-colors truncate">
                        {run.display_title || run.head_commit?.message?.split('\n')[0] || run.name}
                      </span>
                      <StatusBadge
                        status={run.status}
                        conclusion={run.conclusion}
                        isLiveWait={Boolean(runProgress?.liveWait)}
                        isRetrying={Boolean(runProgress?.retrying)}
                      />
                      {cloudUser && run.conclusion === 'failure' && run.can_retry && run.space_id && (
                        <button
                          type="button"
                          disabled={retryingRunId !== null}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void handleCloudRetry(run);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-[11px] font-semibold bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-200 border border-indigo-500/35 transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                        >
                          {retryingRunId === run.id ? (
                            <Loader size={10} className="animate-spin" />
                          ) : (
                            <RotateCcw size={10} />
                          )}
                          <span>{retryingRunId === run.id ? 'Retrying…' : 'Retry'}</span>
                        </button>
                      )}
                      {!demoMode && run.conclusion === 'failure' && (
                        <button
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            sendMessage(`Diagnose pipeline failure for GitHub Action run #${run.id} (${run.name}). Head commit: "${run.head_commit?.message?.split('\n')[0] || 'unknown'}". What caused the failure and what workflow changes are recommended?`);
                            activePanelNavHandler?.('ai-copilot');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 transition-colors cursor-pointer"
                          title="Ask SpacePipe Copilot to diagnose this workflow failure"
                        >
                          <Bot size={11} className="text-rose-400" />
                          <span>Ask Copilot to Diagnose</span>
                        </button>
                      )}
                    </div>
                    {cloudUser && run.conclusion === 'failure' && (run.error_message || run.head_commit?.message) && (
                      <p className="text-xs text-rose-300 mt-1 break-words">
                        {run.error_message || run.head_commit?.message}
                      </p>
                    )}
                    {retryFeedback[run.id] && (
                      <p className={`text-xs mt-1 ${retryFeedback[run.id].isError ? 'text-rose-300' : 'text-emerald-300'}`}>
                        {retryFeedback[run.id].text}
                      </p>
                    )}
                    <p className="text-xs text-slate-400">{timeAgo(run.created_at)}</p>
                  </div>
                  {run.html_url && (
                    <ExternalLink size={14} className="flex-shrink-0 text-slate-500 group-hover:text-slate-400 transition-colors" />
                  )}
                </div>
                {runProgress && (
                  <EpisodeProgressBar
                    progress={runProgress}
                    episodeTitle={run.display_title || run.name}
                    showSteps={Boolean(runProgress.cloudStage)}
                  />
                )}
              </Wrapper>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default RunHistory;
