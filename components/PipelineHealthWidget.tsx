import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ShieldCheck, AlertCircle, CheckCircle2, Clock, RefreshCw,
  ExternalLink, Loader, Activity, Key, Server, Check, X, AlertTriangle, FileText, RotateCcw
} from 'lucide-react';
import { EnhancedConfig, WorkflowRun, DeadLetterJob } from '../types';
import { useWorkflowRuns, isActiveRun } from '../hooks/useWorkflowRuns';
import { getCachedRateLimit, onRateLimitChange, GitHubRateLimitInfo, validateToken, rerunWorkflowRun } from '../utils/github';
import { loadHealedRunIds, loadDeadLetterQueue, removeFromDeadLetterQueue, markRunHealed } from '../utils/storage';
import { fetchJsonCandidates } from '../utils/safeFetch';
import { appDialog } from '../contexts/DialogContext';

export type FourAreaKey = 'tracking' | 'downloading' | 'transcribing' | 'speaker_labels';

export interface FourAreaStatus {
  status: 'ok' | 'warning' | 'broken' | string;
  what_broke?: string;
  why?: string;
}

export interface PipelineHealthSnapshot {
  timestamp?: string;
  overall_status?: string;
  transcript_coverage?: {
    on_disk_transcripts?: number;
    indexed_transcripts?: number;
    expected_releases_live?: number;
    gap_estimate?: number;
  };
  speaker_labels_audit?: {
    checked_recent_episodes?: number;
    zero_named_episodes?: string[];
    zero_named_enrolled_or_failed_episodes?: string[];
    zero_named_unenrolled_episodes?: string[];
    speaker_explosion_episodes?: Array<{ episode: string; generic_speakers: number }>;
    recent_automated_label_changes?: number;
    recent_human_labels_protected?: number;
  };
  four_areas?: Partial<Record<FourAreaKey, FourAreaStatus>>;
  plain_language_note?: string;
}

export interface FourAreaDisplayItem {
  key: FourAreaKey;
  label: string;
  subtitle: string;
  status: 'ok' | 'warning' | 'broken';
  whatBroke: string;
  why: string;
}

const FOUR_AREA_META: Array<{ key: FourAreaKey; label: string; subtitle: string }> = [
  { key: 'tracking', label: 'Tracking', subtitle: 'Finding new Spaces' },
  { key: 'downloading', label: 'Downloading', subtitle: 'Saving Space audio' },
  { key: 'transcribing', label: 'Transcribing', subtitle: 'Speech to text' },
  { key: 'speaker_labels', label: 'Speaker Labels', subtitle: 'Naming voices' },
];

export function extractFourAreaItems(snapshot: PipelineHealthSnapshot | null): FourAreaDisplayItem[] {
  const areas = snapshot?.four_areas;
  if (!areas) return [];
  return FOUR_AREA_META
    .filter(({ key }) => Boolean(areas[key]))
    .map(({ key, label, subtitle }) => {
      const raw = areas[key]!;
      const normalizedStatus: 'ok' | 'warning' | 'broken' =
        raw.status === 'broken' ? 'broken' : raw.status === 'warning' ? 'warning' : 'ok';
      return {
        key,
        label,
        subtitle,
        status: normalizedStatus,
        whatBroke: (raw.what_broke || '').trim(),
        why: (raw.why || '').trim(),
      };
    });
}

export function isDeprecatedWorkflowRun(run: Pick<WorkflowRun, 'name' | 'path'>): boolean {
  if (__PUBLIC_BUILD__) return false;
  const label = `${run.name} ${run.path || ''}`.toLowerCase();
  return label.includes('echomimic') || label.includes('generate_avatar_short');
}

export function formatCoverageSummary(snapshot: PipelineHealthSnapshot | null): {
  transcribed: number;
  expected: number;
  percent: number;
  gaps: number;
  hasLiveData: boolean;
} {
  const cov = snapshot?.transcript_coverage;
  if (!cov || typeof cov.on_disk_transcripts !== 'number') {
    return { transcribed: 0, expected: 0, percent: 0, gaps: 0, hasLiveData: false };
  }
  const transcribed = Math.max(0, cov.on_disk_transcripts);
  const expected = Math.max(transcribed, cov.expected_releases_live ?? cov.indexed_transcripts ?? transcribed);
  const gaps = Math.max(0, cov.gap_estimate ?? (expected - transcribed));
  const percent = expected > 0 ? Math.round((transcribed / expected) * 100) : 100;
  return { transcribed, expected, percent, gaps, hasLiveData: true };
}

interface Props {
  config: EnhancedConfig;
  onNavigateToGitHub?: () => void;
  compact?: boolean;
}

export const PipelineHealthWidget: React.FC<Props> = ({
  config,
  onNavigateToGitHub,
  compact = false,
}) => {
  const { runs, loading: runsLoading, error: runsError, refresh: refreshRuns } = useWorkflowRuns(config, true);
  const [rateLimit, setRateLimit] = useState<GitHubRateLimitInfo | null>(getCachedRateLimit());
  const [tokenValid, setTokenValid] = useState<boolean | null>(null);
  const [tokenUser, setTokenUser] = useState<string | null>(null);
  const [tokenChecking, setTokenChecking] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [retryingRunId, setRetryingRunId] = useState<number | null>(null);
  const [retryStatus, setRetryStatus] = useState<string | null>(null);
  const [sentinelHealth, setSentinelHealth] = useState<PipelineHealthSnapshot | null>(null);
  const [sentinelLoading, setSentinelLoading] = useState(false);
  const [dismissedRunId, setDismissedRunId] = useState<number | null>(() => {
    try {
      return Number(localStorage.getItem('spacepipe_dismissed_failed_run')) || null;
    } catch {
      return null;
    }
  });
  const isMountedRef = useRef(true);
  const rerunTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const compactTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (rerunTimerRef.current) clearTimeout(rerunTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setExpanded(false);
        compactTriggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasToken = !!config.githubToken?.trim();
  const hasRepo = !!(owner && repo);

  // Subscribe to rate limit updates
  useEffect(() => {
    return onRateLimitChange(info => setRateLimit(info));
  }, []);

  // Load plain-language Health Sentinel checkup (public/pipeline_health.json)
  const loadSentinelHealth = useCallback(async (signal?: AbortSignal) => {
    setSentinelLoading(true);
    try {
      const res = await fetchJsonCandidates<PipelineHealthSnapshot>(
        ['./pipeline_health.json', '/pipeline_health.json'],
        {
          signal,
          cache: 'no-store',
          validate: d => Boolean(d && typeof d === 'object' && ('four_areas' in d || 'plain_language_note' in d || 'overall_status' in d)),
        }
      );
      if (res?.data && !signal?.aborted) {
        setSentinelHealth(res.data);
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn('Could not load pipeline_health.json:', err);
      }
    } finally {
      if (!signal?.aborted) {
        setSentinelLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadSentinelHealth(controller.signal);
    return () => controller.abort();
  }, [loadSentinelHealth]);

  // Check token validity
  useEffect(() => {
    if (!hasToken) {
      setTokenValid(false);
      setTokenUser(null);
      return;
    }
    setTokenChecking(true);
    validateToken(config.githubToken)
      .then(u => {
        setTokenValid(true);
        setTokenUser(u.login);
      })
      .catch(() => {
        setTokenValid(false);
        setTokenUser(null);
      })
      .finally(() => setTokenChecking(false));
  }, [config.githubToken, hasToken]);

  // Retrieve healed run IDs and Dead-Letter Queue items
  const healedRunIds = loadHealedRunIds();
  const dlqJobs = loadDeadLetterQueue();

  // Evaluate recent failures (last 10 runs)
  const recentRuns = runs.slice(0, 30);
  const activeRuns = recentRuns.filter(r => isActiveRun(r));
  const failedRuns = recentRuns.filter(r => r.conclusion === 'failure');

  // Auto-Clear: A failed run is considered auto-healed if:
  // 1. Its ID is recorded in healed runs list, OR
  // 2. A subsequent run of the same workflow (or equivalent transcription engine) succeeded after the failure.
  const isTranscribeWorkflow = (run: WorkflowRun) =>
    run.name.toLowerCase().includes('transcribe') || (!!run.path && run.path.includes('transcribe'));

  const isDeprecatedWorkflow = (run: WorkflowRun) => isDeprecatedWorkflowRun(run);

  const unacknowledgedFailedRuns = failedRuns.filter(r => {
    if (r.id === dismissedRunId) return false;
    if (healedRunIds.includes(r.id)) return false;
    if (isDeprecatedWorkflow(r)) {
      markRunHealed(r.id);
      return false;
    }
    const newerSuccess = recentRuns.find(other => {
      if (other.conclusion !== 'success') return false;
      if (new Date(other.created_at) <= new Date(r.created_at)) return false;
      // Exact name, numeric workflow_id, or workflow path match
      if (
        other.name === r.name ||
        ((other as any).workflow_id && (r as any).workflow_id && (other as any).workflow_id === (r as any).workflow_id) ||
        (!!other.path && !!r.path && other.path === r.path)
      ) return true;
      // Cross-engine transcription auto-heal: if an episode or batch transcribe failed earlier,
      // but a subsequent transcription run (e.g. Kaggle GPU Transcribe) succeeded afterward
      if (isTranscribeWorkflow(r) && isTranscribeWorkflow(other)) return true;
      return false;
    });
    if (newerSuccess) {
      markRunHealed(r.id);
      return false;
    }
    return true;
  });

  const successfulRuns = recentRuns.filter(r => r.conclusion === 'success');
  const recentEnrollments = recentRuns.filter(r => r.name.toLowerCase().includes('enroll') && r.conclusion === 'success');

  const failureHint = (run: WorkflowRun): string => {
    const label = `${run.name} ${run.path || ''}`.toLowerCase();
    if (label.includes('avatar')) return 'Avatar generation or Kaggle artifact retrieval failed. Open the run log and inspect the Kaggle output step.';
    if (label.includes('transcrib')) return 'Transcript generation failed. Check the source audio, Kaggle status, and model download step.';
    if (label.includes('ingest')) return 'Ingest failed. Check the queued Space URL and the first failed Actions step.';
    return 'Open the Actions log for the first failed step and retry after correcting its reported input or secret.';
  };

  const fourAreas = extractFourAreaItems(sentinelHealth);
  const sentinelIssues = fourAreas.filter(item => item.status !== 'ok');
  const sentinelBroken = sentinelIssues.filter(item => item.status === 'broken');
  const coverage = formatCoverageSummary(sentinelHealth);
  const speakerAudit = sentinelHealth?.speaker_labels_audit;
  const sentinelUpdatedLabel = sentinelHealth?.timestamp
    ? new Date(sentinelHealth.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : null;

  // Overall Health Assessment
  const isHealthy = hasToken && tokenValid && !runsError && unacknowledgedFailedRuns.length === 0 && sentinelIssues.length === 0 && (rateLimit ? rateLimit.remaining > 50 : true);
  const isWarning = !!runsError || sentinelIssues.length > 0 || (hasToken && (unacknowledgedFailedRuns.length > 0 || dlqJobs.length > 0)) || (rateLimit ? rateLimit.remaining <= 100 : false);
  const isCritical = !hasToken || tokenValid === false || sentinelBroken.length > 0;

  const handleManualRefresh = () => {
    refreshRuns(false);
    loadSentinelHealth();
    if (hasToken) {
      validateToken(config.githubToken)
        .then(u => { setTokenValid(true); setTokenUser(u.login); })
        .catch(() => setTokenValid(false));
    }
  };

  const formatResetTime = (resetSec: number) => {
    const diff = Math.max(0, Math.floor(resetSec - Date.now() / 1000));
    const mins = Math.floor(diff / 60);
    const secs = diff % 60;
    return `${mins}m ${secs}s`;
  };

  const handleRerun = async (run: WorkflowRun) => {
    if (!config.githubToken || !owner || !repo) {
      appDialog.toast('GitHub Token or repository configuration missing.', 'warning');
      return;
    }
    if (rerunTimerRef.current) clearTimeout(rerunTimerRef.current);
    setRetryingRunId(run.id);
    setRetryStatus('Triggering rerun on GitHub Actions...');
    try {
      await rerunWorkflowRun(config.githubToken, owner, repo, run.id, true);
      if (!isMountedRef.current) return;
      setRetryStatus('Rerun requested successfully! Auto-healing run...');
      markRunHealed(run.id);
      rerunTimerRef.current = setTimeout(() => {
        if (!isMountedRef.current) return;
        refreshRuns(false);
        setRetryingRunId(null);
        setRetryStatus(null);
      }, 1500);
    } catch (err: any) {
      console.error('Failed to rerun workflow run:', err);
      if (!isMountedRef.current) return;
      setRetryStatus(err?.message || 'Failed to trigger rerun.');
      rerunTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) setRetryingRunId(null);
      }, 3000);
    }
  };

  const getStatusText = () => {
    if (sentinelBroken.length > 0) return `${sentinelBroken.length} Area${sentinelBroken.length === 1 ? '' : 's'} Broken`;
    if (isCritical) return 'Pipeline Alert';
    if (runsError) return 'Telemetry Error';
    if (unacknowledgedFailedRuns.length > 0) return `${unacknowledgedFailedRuns.length} Failed Run${unacknowledgedFailedRuns.length === 1 ? '' : 's'}`;
    if (dlqJobs.length > 0) return `${dlqJobs.length} Quarantined (DLQ)`;
    if (sentinelIssues.length > 0) return `${sentinelIssues.length} Checkup Warning${sentinelIssues.length === 1 ? '' : 's'}`;
    if (recentEnrollments.length > 0) return 'Healthy / Enrolled';
    return 'Pipeline Healthy';
  };

  if (compact) {
    return (
      <div className="relative">
        <button
          ref={compactTriggerRef}
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          aria-controls="pipeline-diagnostics-popover"
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
            isCritical
              ? 'bg-rose-500/15 text-rose-300 border-rose-500/30 hover:bg-rose-500/25'
              : isWarning
              ? 'bg-amber-500/15 text-amber-300 border-amber-500/30 hover:bg-amber-500/25'
              : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/25'
          }`}
          title="Click to inspect pipeline health and telemetry"
        >
          <span
            aria-hidden="true"
            className={`w-2 h-2 rounded-full ${
              isCritical ? 'bg-rose-500 animate-pulse' : isWarning ? 'bg-amber-400' : 'bg-emerald-400'
            }`}
          />
          <span>{getStatusText()}</span>
        </button>

        {expanded && (
          <>
            <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setExpanded(false)} />
            <div
              id="pipeline-diagnostics-popover"
              role="dialog"
              aria-label="Pipeline Diagnostics"
              className="absolute left-0 bottom-full mb-3 w-80 max-w-[calc(100vw-2rem)] bg-slate-900 border border-slate-700/90 rounded-xl shadow-2xl p-4 z-50 space-y-3 animate-in fade-in zoom-in-95 duration-150"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                <span className="text-xs font-bold text-white flex items-center gap-1.5">
                  <Activity size={13} aria-hidden="true" className="text-indigo-400" /> Pipeline Diagnostics
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setExpanded(false);
                    compactTriggerRef.current?.focus();
                  }}
                  aria-label="Close pipeline diagnostics"
                  className="text-slate-400 hover:text-white p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>

              <div className="space-y-2 text-[11px]">
                {sentinelIssues.length > 0 && (
                  <div className={`p-2.5 rounded-lg border space-y-1.5 ${
                    sentinelBroken.length > 0
                      ? 'bg-rose-950/40 border-rose-500/35 text-rose-200'
                      : 'bg-amber-950/40 border-amber-500/35 text-amber-200'
                  }`}>
                    <p className="font-bold">What Broke and Why</p>
                    {sentinelIssues.map(item => (
                      <div key={item.key} className="text-[10px] leading-snug">
                        <span className="font-semibold text-white">{item.label}:</span>{' '}
                        <span>{item.whatBroke || item.why}</span>
                      </div>
                    ))}
                  </div>
                )}

                {runsError && (
                  <div className="p-2.5 bg-amber-950/40 border border-amber-500/30 rounded-lg text-amber-200">
                    <p className="font-bold">Workflow telemetry unavailable</p>
                    <p className="mt-0.5">{runsError} Refresh after checking GitHub connectivity and token permissions.</p>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">GitHub Authentication</span>
                  <span className={`font-semibold ${tokenValid ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {tokenChecking ? 'Checking…' : tokenValid ? `@${tokenUser}` : 'Disconnected'}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-slate-400">API Rate Limit</span>
                  <span className="font-mono text-slate-200">
                    {rateLimit ? `${rateLimit.remaining} / ${rateLimit.limit}` : 'Nominal'}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Active Workflows</span>
                  <span className={`font-semibold ${activeRuns.length > 0 ? 'text-amber-400' : 'text-slate-300'}`}>
                    {activeRuns.length > 0 ? `${activeRuns.length} running` : 'Idle'}
                  </span>
                </div>

                {dlqJobs.length > 0 && (
                  <div className="p-2.5 bg-rose-500/15 border border-rose-500/30 rounded-lg text-rose-300 space-y-1.5">
                    <div className="flex items-center justify-between font-bold text-rose-200">
                      <span>Dead-Letter Queue ({dlqJobs.length})</span>
                      <span className="text-[10px] bg-rose-500/30 px-1.5 py-0.5 rounded font-mono">Quarantined</span>
                    </div>
                    {dlqJobs.slice(0, 3).map((job) => (
                      <div key={job.id} className="border-t border-rose-500/20 pt-1.5 text-[10px] space-y-0.5">
                        <div className="flex justify-between font-semibold text-white">
                          <span>{job.speakerName || job.workflow}</span>
                          <span className="text-slate-400 font-normal">{new Date(job.failedAt).toLocaleTimeString()}</span>
                        </div>
                        <p className="text-rose-300/90 leading-tight">Root Cause: {job.rootCause}</p>
                        <div className="flex items-center justify-between pt-0.5">
                          {job.logUrl && (
                            <a
                              href={job.logUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[10px] text-rose-400 hover:text-rose-200 underline font-bold"
                            >
                              [View Failure Log] <ExternalLink size={9} />
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => removeFromDeadLetterQueue(job.id)}
                            className="text-[10px] text-slate-400 hover:text-white rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {unacknowledgedFailedRuns.length > 0 && (
                  <div className="p-2.5 bg-rose-500/10 border border-rose-500/25 rounded-lg text-rose-300 space-y-2">
                    <div className="flex items-center justify-between">
                      <p className="font-bold text-xs text-rose-200">
                        Failed Runs ({unacknowledgedFailedRuns.length}):
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          unacknowledgedFailedRuns.forEach(f => markRunHealed(f.id));
                          const firstId = unacknowledgedFailedRuns[0]?.id;
                          if (firstId) {
                            setDismissedRunId(firstId);
                            try {
                              localStorage.setItem('spacepipe_dismissed_failed_run', String(firstId));
                            } catch {}
                          }
                        }}
                        className="text-[10px] text-slate-400 hover:text-white cursor-pointer rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                        title="Dismiss all failure alerts"
                      >
                        Dismiss All
                      </button>
                    </div>

                    {retryStatus && (
                      <p className="text-[10px] text-amber-300 bg-amber-500/10 p-1.5 rounded border border-amber-500/20 leading-tight">
                        {retryStatus}
                      </p>
                    )}

                    <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                      {unacknowledgedFailedRuns.map((failedRun) => (
                        <div key={failedRun.id} className="p-2 bg-slate-950/60 rounded border border-rose-500/20 text-[11px] space-y-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-semibold text-white truncate max-w-[170px]" title={failedRun.name}>
                              {failedRun.display_title || failedRun.name}
                            </span>
                            <span className="text-[10px] text-slate-400 font-mono flex-shrink-0">
                              {new Date(failedRun.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </div>
                          <p className="text-[10px] text-rose-300/90 leading-tight">
                            {failureHint(failedRun)}
                          </p>
                          <div className="flex items-center justify-between pt-1 gap-1 flex-wrap">
                            <a
                              href={failedRun.html_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[10px] text-rose-400 hover:text-rose-200 underline font-bold"
                            >
                              [Log] <ExternalLink size={9} />
                            </a>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleRerun(failedRun)}
                                disabled={retryingRunId === failedRun.id}
                                className="inline-flex items-center gap-1 text-[10px] bg-rose-600/80 hover:bg-rose-600 text-white px-2 py-0.5 rounded font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
                                title="One-click automatic re-run on GitHub Actions"
                              >
                                {retryingRunId === failedRun.id ? (
                                  <>
                                    <Loader size={9} aria-hidden="true" className="animate-spin" /> Retrying…
                                  </>
                                ) : (
                                  <>
                                    <RotateCcw size={9} aria-hidden="true" /> One-Click Rerun
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  markRunHealed(failedRun.id);
                                  setDismissedRunId(failedRun.id);
                                  try {
                                    localStorage.setItem('spacepipe_dismissed_failed_run', String(failedRun.id));
                                  } catch {}
                                }}
                                className="text-[10px] text-emerald-400 hover:text-emerald-300 font-semibold cursor-pointer rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
                                title="Mark this run as healed"
                              >
                                ✓ Clear
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    );
  }

  // Full Widget Mode (for Dashboard)
  return (
    <div className="bg-slate-900/80 border border-slate-800/90 rounded-xl p-5 shadow-lg space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2.5">
          <div className={`p-2 rounded-xl border ${
            isCritical ? 'bg-rose-500/15 text-rose-400 border-rose-500/30' :
            isWarning ? 'bg-amber-500/15 text-amber-400 border-amber-500/30' :
            'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
          }`}>
            <Activity size={18} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-white tracking-tight">Pipeline Health &amp; Telemetry</h3>
              <span className={`text-[11px] uppercase font-bold px-2 py-0.5 rounded-full border ${
                isCritical ? 'bg-rose-500/20 text-rose-300 border-rose-500/40' :
                isWarning ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' :
                'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
              }`}>
                {isCritical ? 'Attention Required' : isWarning ? 'Degraded Performance' : recentEnrollments.length > 0 ? 'Healthy / Enrolled' : 'Optimal'}
              </span>
            </div>
            <p className="text-xs text-slate-400">Continuous monitoring of GitHub token validity, rate quotas, and cloud workflow executions</p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleManualRefresh}
          disabled={runsLoading || tokenChecking}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <RefreshCw size={12} aria-hidden="true" className={runsLoading || tokenChecking ? 'animate-spin' : ''} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Plain-Language "What Broke and Why" Checkup (from public/pipeline_health.json) */}
      {(fourAreas.length > 0 || sentinelHealth?.plain_language_note) && (
        <div
          data-testid="pipeline-what-broke-card"
          className={`p-4 rounded-xl border space-y-3 ${
            sentinelBroken.length > 0
              ? 'bg-rose-950/30 border-rose-500/40'
              : sentinelIssues.length > 0
              ? 'bg-amber-950/25 border-amber-500/35'
              : 'bg-emerald-950/20 border-emerald-500/25'
          }`}
        >
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              {sentinelBroken.length > 0 ? (
                <AlertCircle size={15} className="text-rose-400 flex-shrink-0" />
              ) : sentinelIssues.length > 0 ? (
                <AlertTriangle size={15} className="text-amber-400 flex-shrink-0" />
              ) : (
                <CheckCircle2 size={15} className="text-emerald-400 flex-shrink-0" />
              )}
              <span className="text-xs font-bold text-white">
                {sentinelIssues.length > 0 ? 'What Broke and Why' : 'All 4 Core Areas Working Normally'}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-slate-400">
              {sentinelUpdatedLabel && (
                <span className="inline-flex items-center gap-1">
                  <Clock size={11} /> Checked {sentinelUpdatedLabel}
                </span>
              )}
              {sentinelLoading && <Loader size={11} className="animate-spin text-indigo-400" />}
            </div>
          </div>

          {sentinelIssues.length > 0 ? (
            <div className="space-y-2">
              {sentinelIssues.map(issue => (
                <div
                  key={issue.key}
                  className={`p-3 rounded-lg border text-xs space-y-1 ${
                    issue.status === 'broken'
                      ? 'bg-slate-950/70 border-rose-500/30 text-rose-100'
                      : 'bg-slate-950/70 border-amber-500/30 text-amber-100'
                  }`}
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-white">{issue.label}</span>
                    <span className={`text-[10px] uppercase font-bold px-1.5 py-0.5 rounded ${
                      issue.status === 'broken'
                        ? 'bg-rose-500/25 text-rose-200'
                        : 'bg-amber-500/25 text-amber-200'
                    }`}>
                      {issue.status === 'broken' ? 'Broken' : 'Needs Attention'}
                    </span>
                  </div>
                  {issue.whatBroke && (
                    <p className="text-xs text-slate-100 leading-relaxed">{issue.whatBroke}</p>
                  )}
                  {issue.why && (
                    <p className="text-[11px] text-slate-300 leading-relaxed">{issue.why}</p>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-emerald-200/90 leading-relaxed">
              Tracking, downloading, transcribing, and speaker labels all checked out cleanly on the latest automated checkup.
            </p>
          )}

          {fourAreas.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-1">
              {fourAreas.map(area => {
                const badgeCls =
                  area.status === 'broken'
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/35'
                    : area.status === 'warning'
                    ? 'bg-amber-500/20 text-amber-300 border-amber-500/35'
                    : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
                const statusLabel =
                  area.status === 'broken' ? 'Broken' : area.status === 'warning' ? 'Check' : 'OK';
                return (
                  <div
                    key={area.key}
                    className="p-2.5 bg-slate-950/60 border border-slate-800/80 rounded-lg space-y-1"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-[11px] font-bold text-slate-200">{area.label}</span>
                      <span className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border ${badgeCls}`}>
                        {statusLabel}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug line-clamp-2" title={area.whatBroke || area.why}>
                      {area.whatBroke || area.why || area.subtitle}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {speakerAudit && (
            ((speakerAudit.recent_human_labels_protected ?? 0) > 0 || (speakerAudit.recent_automated_label_changes ?? 0) > 0) && (
              <div className="flex items-center gap-2 text-[11px] text-slate-300 pt-0.5">
                <ShieldCheck size={13} className="text-emerald-400 flex-shrink-0" />
                <span>
                  Speaker protection log: {speakerAudit.recent_human_labels_protected ?? 0} manual correction(s) protected from overwrite,{' '}
                  {speakerAudit.recent_automated_label_changes ?? 0} automated label change(s) logged.
                </span>
              </div>
            )
          )}
        </div>
      )}

      {/* Diagnostics Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Token Status */}
        <div className="p-3 bg-slate-950/70 border border-slate-800/80 rounded-xl space-y-1">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-bold uppercase tracking-wider">GitHub Auth</span>
            <Key size={13} className={tokenValid ? 'text-emerald-400' : 'text-rose-400'} />
          </div>
          <div className="flex items-center gap-1.5">
            {tokenChecking ? (
              <span className="text-xs text-slate-400">Validating…</span>
            ) : tokenValid ? (
              <span className="text-xs font-bold text-emerald-300 truncate">@{tokenUser}</span>
            ) : (
              <span className="text-xs font-bold text-rose-400">Token Invalid / Missing</span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            {tokenValid ? 'Full workflow dispatch scopes' : (
              <button
                type="button"
                onClick={onNavigateToGitHub}
                className="text-indigo-400 hover:underline cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                Connect GitHub Token →
              </button>
            )}
          </p>
        </div>

        {/* API Rate Limit */}
        <div className="p-3 bg-slate-950/70 border border-slate-800/80 rounded-xl space-y-1">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-bold uppercase tracking-wider">GitHub API Quota</span>
            <Server size={13} className="text-indigo-400" />
          </div>
          <div className="text-xs font-bold text-white font-mono">
            {rateLimit ? (
              <span>{rateLimit.remaining} <span className="text-slate-400 text-[11px]">/ {rateLimit.limit} reqs</span></span>
            ) : (
              <span>5,000 reqs / hr</span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            {rateLimit ? `Reset in ${formatResetTime(rateLimit.reset)}` : 'ETag caching active (304 saves quota)'}
          </p>
        </div>

        {/* Workflow Executions */}
        <div className="p-3 bg-slate-950/70 border border-slate-800/80 rounded-xl space-y-1">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-bold uppercase tracking-wider">Workflow Runs</span>
            <Activity size={13} className={activeRuns.length > 0 ? 'text-amber-400 animate-spin' : 'text-emerald-400'} />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-white">
              {activeRuns.length > 0 ? `${activeRuns.length} In-Flight` : `${successfulRuns.length} Succeeded`}
            </span>
            {unacknowledgedFailedRuns.length > 0 && (
              <span className="text-[11px] bg-rose-500/20 text-rose-300 px-1.5 py-0.5 rounded font-bold">
                {unacknowledgedFailedRuns.length} Failed
              </span>
            )}
            {unacknowledgedFailedRuns.length === 0 && recentEnrollments.length > 0 && (
              <span className="text-[11px] bg-emerald-500/20 text-emerald-300 px-1.5 py-0.5 rounded font-bold">
                Healthy / Enrolled
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            {hasRepo ? `${owner}/${repo}` : 'Repository not configured'}
          </p>
        </div>

        {/* Transcript Archive Coverage */}
        <div className="p-3 bg-slate-950/70 border border-slate-800/80 rounded-xl space-y-1">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-bold uppercase tracking-wider">Archive Coverage</span>
            <FileText size={13} className="text-indigo-400" />
          </div>
          <div className="flex items-center gap-2">
            {coverage.hasLiveData ? (
              <>
                <span className="text-xs font-bold text-white font-mono">
                  {coverage.transcribed} <span className="text-slate-400 text-[11px]">/ {coverage.expected} ({coverage.percent}%)</span>
                </span>
                {coverage.gaps > 0 && (
                  <span className="text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-1.5 py-0.5 rounded font-bold">
                    {coverage.gaps} Waiting
                  </span>
                )}
              </>
            ) : (
              <span className="text-xs font-bold text-slate-300">Loading checkup…</span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            {coverage.hasLiveData
              ? (coverage.gaps > 0 ? 'Queued for free GPU batch transcription' : 'All archived Spaces transcribed')
              : 'Reading pipeline_health.json'}
          </p>
        </div>
      </div>

      {runsError && (
        <div className="p-3 bg-amber-950/35 border border-amber-500/30 rounded-xl text-xs text-amber-200">
          <p className="font-bold">Workflow telemetry unavailable</p>
          <p className="mt-0.5">{runsError} Refresh after checking GitHub connectivity and token permissions.</p>
        </div>
      )}

      {/* Dead-Letter Queue (DLQ) Quarantined Jobs */}
      {dlqJobs.length > 0 && (
        <div className="p-4 bg-rose-950/25 border border-rose-500/35 rounded-xl space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2 text-rose-300 font-bold text-xs">
              <AlertTriangle size={15} className="text-rose-400" />
              <span>Dead-Letter Queue ({dlqJobs.length} Quarantined)</span>
              {hasRepo && (
                <a
                  href={`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?q=is%3Aissue+label%3Adlq-quarantine`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-rose-300 hover:text-white underline font-semibold ml-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
                >
                  GitHub DLQ Tracker <ExternalLink size={10} aria-hidden="true" />
                </a>
              )}
            </div>
            <span className="text-[10px] bg-rose-500/30 text-rose-200 border border-rose-500/40 px-2 py-0.5 rounded font-mono uppercase font-bold">
              Quarantined After 3 Failed Remediation Attempts
            </span>
          </div>
          <div className="space-y-2">
            {dlqJobs.map((job) => (
              <div key={job.id} className="p-3 bg-slate-950/70 border border-rose-500/20 rounded-lg text-xs space-y-1.5">
                <div className="flex items-center justify-between flex-wrap gap-1">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-white">{job.speakerName || job.workflow}</span>
                    <span className="text-[10px] text-slate-400 font-mono">Run #{job.runId || 'N/A'}</span>
                  </div>
                  <span className="text-[10px] text-slate-400">{new Date(job.failedAt).toLocaleString()}</span>
                </div>
                <p className="text-rose-300/90 text-[11px] leading-relaxed">
                  <strong className="text-rose-200 font-semibold">Root Cause:</strong> {job.rootCause}
                </p>
                <div className="flex items-center justify-between pt-1">
                  {job.logUrl && (
                    <a
                      href={job.logUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-rose-400 hover:text-rose-200 underline font-bold"
                    >
                      [View Failure Log] <ExternalLink size={11} />
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => removeFromDeadLetterQueue(job.id)}
                    className="text-[11px] text-slate-400 hover:text-white px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                  >
                    Dismiss from DLQ
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Actionable Error Remediation (If any failures detected) */}
      {unacknowledgedFailedRuns.length > 0 && (
        <div className="p-3.5 bg-rose-950/30 border border-rose-500/30 rounded-xl space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-rose-200 flex items-center gap-1.5">
              <AlertTriangle size={14} className="text-rose-400" />
              Failed Workflow Runs ({unacknowledgedFailedRuns.length})
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  unacknowledgedFailedRuns.forEach(f => markRunHealed(f.id));
                  const firstId = unacknowledgedFailedRuns[0]?.id;
                  if (firstId) {
                    setDismissedRunId(firstId);
                    try {
                      localStorage.setItem('spacepipe_dismissed_failed_run', String(firstId));
                    } catch {}
                  }
                }}
                className="text-xs text-slate-400 hover:text-white px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                title="Dismiss all failure alerts"
              >
                Clear All
              </button>
            </div>
          </div>

          {retryStatus && (
            <p className="text-xs text-amber-300 bg-amber-500/15 p-2 rounded-lg border border-amber-500/25 leading-tight">
              {retryStatus}
            </p>
          )}

          <div className="space-y-2.5">
            {unacknowledgedFailedRuns.map((failedRun) => (
              <div key={failedRun.id} className="p-3 bg-slate-950/70 border border-rose-500/25 rounded-lg space-y-1.5">
                <div className="flex items-center justify-between flex-wrap gap-1">
                  <span className="font-bold text-white text-xs">
                    {failedRun.display_title || failedRun.name}
                    {failedRun.head_branch ? ` (${failedRun.head_branch})` : ''}
                  </span>
                  <span className="text-[11px] text-slate-400 font-mono">
                    {new Date(failedRun.created_at).toLocaleString()}
                  </span>
                </div>
                <p className="text-[11px] text-rose-300/90 leading-relaxed">
                  {failureHint(failedRun)}
                </p>
                <div className="flex items-center gap-2 pt-1 flex-wrap">
                  <a
                    href={failedRun.html_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-800 hover:bg-slate-700 text-rose-300 rounded-lg text-xs font-bold transition-colors cursor-pointer"
                  >
                    [View Failure Log] <ExternalLink size={12} />
                  </a>
                  <button
                    type="button"
                    onClick={() => handleRerun(failedRun)}
                    disabled={retryingRunId === failedRun.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
                    title="One-click automatic re-run on GitHub Actions"
                  >
                    {retryingRunId === failedRun.id ? (
                      <>
                        <Loader size={12} aria-hidden="true" className="animate-spin" /> Retrying…
                      </>
                    ) : (
                      <>
                        <RotateCcw size={12} aria-hidden="true" /> One-Click Rerun
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      markRunHealed(failedRun.id);
                      setDismissedRunId(failedRun.id);
                      try {
                        localStorage.setItem('spacepipe_dismissed_failed_run', String(failedRun.id));
                      } catch {}
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1 bg-slate-800 hover:bg-slate-700 text-emerald-400 hover:text-emerald-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
                  >
                    <Check size={12} aria-hidden="true" /> Mark as Healed
                  </button>
                </div>
              </div>
            ))}
          </div>

          {hasRepo && (
            <div className="pt-1">
              <a
                href={`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/secrets/actions`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-800/80 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                Manage Repository Secrets <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default PipelineHealthWidget;
