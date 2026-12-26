import React, { useState } from 'react';
import {
  Sparkles,
  CheckCircle2,
  Undo2,
  Check,
  ShieldAlert,
  Clock,
  XCircle,
  AlertCircle,
  ExternalLink,
  Code,
  ChevronDown,
  ChevronUp,
  Play,
} from 'lucide-react';
import type { CopilotAction } from '../../utils/copilotTypes';
import { resolveActionTier } from '../../utils/contracts/copilotActions';

export interface ActionCardProps {
  action: CopilotAction;
  onApply: (options?: { confirmed?: boolean }) => void;
  onRevert: () => void;
  onAnalyze?: (action: CopilotAction) => void;
  compact?: boolean;
}

export const ActionCard: React.FC<ActionCardProps> = ({
  action,
  onApply,
  onRevert,
  onAnalyze,
  compact = false,
}) => {
  const isSearchAction = action.action === 'SEARCH_TRANSCRIPTS';
  const isInspectionAction =
    action.action.startsWith('GET_') ||
    action.action === 'INSPECT_KNOWLEDGE_GRAPH' ||
    action.action === 'FETCH_RAW_AUDIO' ||
    action.action === 'READ_FILE' ||
    action.action === 'INTROSPECT_NODE_LINKAGE' ||
    action.action === 'REVEAL_VECTOR_EMBEDDINGS' ||
    action.action === 'STREAM_LIVE_LOGS';
  const tier = action.tier ?? resolveActionTier(action.action, action.params);
  const isTier2 = tier === 2;
  const [showTelemetry, setShowTelemetry] = useState(false);

  const getBadge = () => {
    switch (action.action) {
      case 'CREATE_CLIP':
        return { label: 'New Clip', bg: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
      case 'TRIM_CLIP':
        return { label: 'Trim Audio', bg: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' };
      case 'SEQUENCE_MONTAGE':
        return { label: 'Story Arc', bg: 'bg-rose-500/15 text-rose-300 border-rose-500/30' };
      case 'PLAY_AUDIO':
        return { label: 'Audio Playback', bg: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' };
      case 'PAUSE_AUDIO':
        return { label: 'Pause Audio', bg: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' };
      case 'SEEK_AUDIO':
        return { label: 'Seek Audio', bg: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' };
      case 'UPDATE_CONFIG':
        return { label: 'Config Update', bg: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
      case 'NAVIGATE_TAB':
        return { label: 'Navigate', bg: 'bg-purple-500/15 text-purple-300 border-purple-500/30' };
      case 'SEARCH_TRANSCRIPTS':
        return { label: 'Search Transcripts', bg: 'bg-blue-500/15 text-blue-300 border-blue-500/30' };
      case 'LOAD_EPISODE':
        return { label: 'Load Episode', bg: 'bg-teal-500/15 text-teal-300 border-teal-500/30' };
      case 'ENQUEUE_SPACE':
        return { label: 'Enqueue Space', bg: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
      case 'DISPATCH_WORKFLOW':
        return { label: 'Dispatch Workflow', bg: 'bg-violet-500/15 text-violet-300 border-violet-500/30' };
      case 'AUDITION_MONTAGE':
        return { label: 'Audition Reel', bg: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' };
      case 'LOAD_CONTRADICTION_REEL':
        return { label: 'Contradiction Reel', bg: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
      case 'APPROVE_SPEAKER':
        return { label: 'Approve Speaker', bg: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
      case 'REJECT_SPEAKER':
        return { label: 'Reject Speaker', bg: 'bg-slate-500/20 text-slate-300 border-slate-500/40' };
      case 'RELABEL_SPEAKER':
        return { label: 'Relabel Speaker', bg: 'bg-blue-500/20 text-blue-300 border-blue-500/40' };
      case 'CREATE_PROJECT':
      case 'ANALYZE_PROJECT':
      case 'OUTLINE_PROJECT':
      case 'DRAFT_PROJECT':
      case 'REFINE_PROJECT':
        return { label: 'Script Studio', bg: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' };
      case 'GENERATE_IMAGE':
        return { label: 'Generate Image', bg: 'bg-fuchsia-500/20 text-fuchsia-300 border-fuchsia-500/40' };
      case 'SYNTHESIZE_VOX':
        return { label: 'Voice Synth', bg: 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/30' };
      case 'AUTO_EXECUTE_VOX':
        return { label: 'Auto Vox', bg: 'bg-fuchsia-500/20 text-fuchsia-300 border-fuchsia-500/40' };
      case 'RENDER_AVATAR':
        return { label: 'Render Avatar', bg: 'bg-pink-500/15 text-pink-300 border-pink-500/30' };
      case 'RENDER_AVATAR_DIRECT':
        return { label: 'Direct Avatar', bg: 'bg-pink-500/20 text-pink-300 border-pink-500/40' };
      case 'RENDER_MONTAGE':
        return { label: 'Render Montage', bg: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
      case 'FETCH_RAW_AUDIO':
        return { label: 'Acoustic Audio', bg: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' };
      case 'SELECT_CLIP_FILE':
        return { label: 'Bind Clip Audio', bg: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40' };
      case 'WRITE_WORKFLOW_FILE':
        return { label: 'Workflow File', bg: 'bg-purple-500/20 text-purple-300 border-purple-500/40' };
      case 'GET_SERVER_LOGS':
        return { label: 'Server Logs', bg: 'bg-blue-500/20 text-blue-300 border-blue-500/40' };
      case 'ENROLL_VOICE_PROFILE':
        return { label: 'Enroll Voice', bg: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
      case 'CLONE_VOICE_PROFILE':
        return { label: 'Clone Voice', bg: 'bg-teal-500/20 text-teal-300 border-teal-500/40' };
      case 'MUTATE_KNOWLEDGE_GRAPH':
        return { label: 'Mutate Graph', bg: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
      case 'INTROSPECT_NODE_LINKAGE':
        return { label: 'Graph Topology', bg: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' };
      case 'REVEAL_VECTOR_EMBEDDINGS':
        return { label: 'Vector Search', bg: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40' };
      case 'PURGE_AND_REINDEX':
        return { label: 'Purge & Reindex', bg: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
      case 'READ_FILE':
        return { label: 'Read File', bg: 'bg-blue-500/20 text-blue-300 border-blue-500/40' };
      case 'WRITE_FILE':
        return { label: 'Write File', bg: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
      case 'EXECUTE_BASH_COMMAND':
        return { label: 'Bash Exec', bg: 'bg-red-500/20 text-red-300 border-red-500/40' };
      case 'SYNC_CRON':
        return { label: 'Cron Sync', bg: 'bg-yellow-500/20 text-yellow-300 border-yellow-500/40' };
      case 'STREAM_LIVE_LOGS':
        return { label: 'Stream Logs', bg: 'bg-sky-500/20 text-sky-300 border-sky-500/40' };
      case 'SEND_DISCORD_MESSAGE':
        return { label: 'Discord Alert', bg: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40' };
      case 'SEND_SLACK_MESSAGE':
        return { label: 'Slack Alert', bg: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
      case 'TOGGLE_KILL_SWITCH':
        return { label: 'Kill Switch', bg: 'bg-red-600/30 text-red-300 border-red-500/60 font-bold' };
      case 'DISPATCH_TRANSCRIPT_BACKFILL':
        return { label: 'Backfill Queue', bg: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
      case 'GET_QUEUE':
      case 'GET_RUN_HISTORY':
      case 'GET_RUN_JOBS':
      case 'GET_VOICE_PROFILES':
      case 'GET_SCRIPT_PROJECTS':
      case 'GET_TRANSCRIPT_GAPS':
        return { label: 'Inspect Pipeline', bg: 'bg-blue-500/15 text-blue-300 border-blue-500/30' };
      default:
        return { label: action.action, bg: 'bg-slate-800 text-slate-300 border-slate-700' };
    }
  };

  const badge = getBadge();
  const runTotal = action.resultData?.total ?? action.resultData?.totalReturned ?? action.resultData?.runs?.length ?? 0;
  const runFailedCount = action.resultData?.failedCount ?? action.resultData?.failedInWindow ?? action.resultData?.totalFailedOverall;
  const voiceProfilesList: any[] | undefined =
    action.resultData?.profiles || action.resultData?.voiceProfilesCatalog?.speakers;

  return (
    <div
      data-action-card={action.action}
      data-action-tier={tier}
      data-action-status={action.status || 'pending'}
      className={`${compact ? 'p-2.5' : 'p-3.5'} rounded-xl border flex flex-col gap-2 text-xs transition-colors ${
        isTier2 && !action.applied && action.status !== 'accepted' && action.status !== 'completed'
          ? 'bg-amber-950/20 border-amber-500/40 shadow-sm shadow-amber-950/40'
          : 'bg-slate-950/70 border-slate-800'
      }`}
    >
      <div className={`flex items-start justify-between gap-2 ${compact ? 'flex-col' : ''}`}>
        <div className="min-w-0 flex-1 w-full">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold border uppercase tracking-wider ${badge.bg}`}>
              {badge.label}
            </span>
            <span
              className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-bold ${
                tier === 2
                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                  : tier === 1
                  ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              TIER {tier}
            </span>
            <p className="font-semibold text-slate-200 text-[11px] leading-snug">{action.explanation}</p>
          </div>

          {/* Context Details */}
          {action.params?.query && (
            <p className="text-[11px] text-slate-400 mt-1 truncate">
              Query: <span className="text-white font-medium">"{action.params.query}"</span>
              {action.params.scope && (
                <span className="text-slate-500 ml-1.5 font-mono text-[10px]">
                  ({action.params.scope})
                </span>
              )}
            </p>
          )}
          {action.params?.title && (
            <p className="text-[11px] text-slate-400 mt-1 truncate">
              Target: <span className="text-white font-medium">{action.params.title}</span>
              {action.params.startSec !== undefined && (
                <span className="text-slate-500 ml-1.5">
                  ({action.params.startSec}s - {action.params.endSec}s)
                </span>
              )}
            </p>
          )}

          {/* Tier 2 Explicit Diff / Impact Details */}
          {isTier2 && action.action === 'UPDATE_CONFIG' && action.params?.updates && (
            <div className="mt-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px] font-mono">
              <span className="text-slate-400 font-sans block mb-1">Proposed Config Changes:</span>
              {Object.entries(action.params.updates).map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-2 text-slate-300 py-0.5">
                  <span className="text-amber-400">{k}:</span>
                  <span className="text-emerald-400 font-bold truncate">{JSON.stringify(v)}</span>
                </div>
              ))}
            </div>
          )}

          {isTier2 && action.action === 'ENQUEUE_SPACE' && (
            <div className="mt-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px]">
              <div><span className="text-slate-400">Target URL:</span> <span className="font-mono text-cyan-300 break-all">{action.params?.spaceUrl || action.params?.url}</span></div>
              <div><span className="text-slate-400">Queue:</span> <span className="font-mono text-amber-300">{action.params?.queueType === 'priority' ? 'space_queue.txt (Priority)' : 'batch_queue.txt (Batch)'}</span></div>
              {action.params?.title && <div><span className="text-slate-400">Title:</span> {action.params.title}</div>}
            </div>
          )}

          {isTier2 && action.action === 'DISPATCH_WORKFLOW' && (
            <div className="mt-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px]">
              <div><span className="text-slate-400">Workflow:</span> <span className="font-mono text-violet-300">{action.params?.workflowFile}</span></div>
              <div><span className="text-slate-400">Ref:</span> <span className="font-mono text-slate-300">{action.params?.ref || 'main'}</span></div>
              {action.params?.inputs && Object.keys(action.params.inputs).length > 0 && (
                <div className="mt-1 text-[10px] font-mono text-slate-400">
                  Inputs: {JSON.stringify(action.params.inputs)}
                </div>
              )}
            </div>
          )}

          {isTier2 && action.action === 'WRITE_FILE' && (
            <div className="mt-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px]">
              <div><span className="text-slate-400">File:</span> <span className="font-mono text-amber-300">{action.params?.path}</span></div>
            </div>
          )}

          {isTier2 && (action.action === 'SEND_DISCORD_MESSAGE' || action.action === 'SEND_SLACK_MESSAGE') && (
            <div className="mt-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px]">
              <div className="text-slate-300 line-clamp-2">{action.params?.message}</div>
            </div>
          )}

          {/* Rich Results for GET_RUN_HISTORY */}
          {action.action === 'GET_RUN_HISTORY' && action.resultData && (
            <div className="mt-2 space-y-2">
              {action.resultData.runStatus === 'unavailable' ? (
                <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs flex items-start gap-2">
                  <AlertCircle size={14} className="text-amber-400 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">GitHub Actions Telemetry Unavailable</p>
                    <p className="text-[11px] text-amber-200/80 mt-0.5">
                      {action.resultData.message || 'Configure your GitHub Token in Settings to inspect live workflow runs.'}
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span className="font-semibold text-white">
                      Workflow Runs ({action.resultData.runs?.length || 0} of {runTotal})
                    </span>
                    {runFailedCount !== undefined && runFailedCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">
                        {runFailedCount} Failed
                      </span>
                    )}
                  </div>
                  {action.resultData.runs && action.resultData.runs.length > 0 ? (
                    <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                      {action.resultData.runs.map((run: any) => {
                        const isFail = run.conclusion === 'failure';
                        const isSuccess = run.conclusion === 'success';
                        const isRunning = run.status === 'in_progress' || run.status === 'queued';
                        return (
                          <div key={run.id} className="p-2 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-white truncate">{run.name || 'Workflow Run'}</span>
                                <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider ${
                                  isFail ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30' :
                                  isSuccess ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' :
                                  isRunning ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30 animate-pulse' :
                                  'bg-slate-800 text-slate-400'
                                }`}>
                                  {run.conclusion || run.status}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-[10px] text-slate-500 mt-0.5">
                                <span>Branch: {run.headBranch || 'master'}</span>
                                <span>•</span>
                                <span>{run.createdAt ? new Date(run.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : 'Recent'}</span>
                                {run.runNumber && <span>• #{run.runNumber}</span>}
                              </div>
                            </div>
                            {run.htmlUrl && (
                              <a
                                href={run.htmlUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-indigo-300 text-[11px] font-medium flex items-center gap-1 transition-colors flex-shrink-0"
                                title="View run logs on GitHub"
                              >
                                <span>Logs</span>
                                <ExternalLink size={10} />
                              </a>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-500 italic">No workflow runs found matching this filter.</p>
                  )}
                </>
              )}
            </div>
          )}

          {/* Rich Results for GET_QUEUE */}
          {action.action === 'GET_QUEUE' && action.resultData?.queues && (
            <div className="mt-2 space-y-2">
              <span className="text-[11px] font-semibold text-white block">Queue Files Inspection</span>
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {Object.entries(action.resultData.queues).map(([file, items]: [string, any]) => (
                  <div key={file} className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-xs">
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-mono text-cyan-300 text-[11px] font-semibold">{file}</span>
                      <span className="text-[10px] text-slate-400 font-mono">{Array.isArray(items) ? items.length : 0} items</span>
                    </div>
                    {Array.isArray(items) && items.length > 0 ? (
                      <ul className="space-y-0.5 pl-2 border-l border-slate-700/60 max-h-24 overflow-y-auto">
                        {items.slice(0, 10).map((it, idx) => (
                          <li key={idx} className="text-[10px] text-slate-400 truncate font-mono">
                            {typeof it === 'string' ? it : JSON.stringify(it)}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-[10px] text-slate-500 italic">Queue is currently empty.</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Rich Results for GET_VOICE_PROFILES (supports both client & server shapes) */}
          {action.action === 'GET_VOICE_PROFILES' && Array.isArray(voiceProfilesList) && (
            <div className="mt-2 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span className="font-semibold text-white">Voice Profiles Catalog ({voiceProfilesList.length})</span>
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {voiceProfilesList.slice(0, 10).map((p: any, idx: number) => {
                  const isEnrolled = p.enrolled === true || p.status === 'enrolled' || p.hasEmbedding === true;
                  return (
                    <div key={idx} className="p-2 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-white truncate">{p.name}</p>
                        <div className="flex items-center gap-1.5 text-[10px] text-slate-500 mt-0.5">
                          <span className={`px-1 rounded text-[9px] font-semibold ${isEnrolled ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}`}>
                            {isEnrolled ? 'Enrolled' : 'Pending'}
                          </span>
                          {p.traits?.length > 0 && <span>• {p.traits.join(', ')}</span>}
                          {p.sampleCount > 0 && <span>• {p.sampleCount} samples</span>}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Rich Results for GET_SCRIPT_PROJECTS */}
          {action.action === 'GET_SCRIPT_PROJECTS' && action.resultData?.projects && (
            <div className="mt-2 space-y-2">
              <span className="text-[11px] font-semibold text-white block">Script Projects ({action.resultData.projects.length})</span>
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {action.resultData.projects.map((p: any) => (
                  <div key={p.id} className="p-2 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between text-xs">
                    <div>
                      <p className="font-semibold text-white">{p.title}</p>
                      <p className="text-[10px] text-slate-500">{p.format || 'Standard'} • {p.clipsCount || 0} clips</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Rich Results for CREATE_CLIP / TRIM_CLIP */}
          {(action.action === 'CREATE_CLIP' || action.action === 'TRIM_CLIP') && action.resultData?.clip && (
            <div className="mt-2 p-2.5 rounded-lg bg-indigo-950/40 border border-indigo-500/30 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white truncate">{action.resultData.clip.title}</span>
                {action.resultData.clip.viral_score && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                    🔥 {action.resultData.clip.viral_score}/10
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400 mt-1 italic line-clamp-2">"{action.resultData.clip.quote || action.resultData.clip.transcript_snippet}"</p>
              <div className="flex items-center gap-2 mt-2 text-[10px] text-slate-500">
                <span>Speaker: {action.resultData.clip.speaker || action.resultData.clip.speakers?.[0]}</span>
                <span>•</span>
                <span>{action.resultData.clip.startSec}s - {action.resultData.clip.endSec}s</span>
              </div>
            </div>
          )}

          {/* Universal Raw Telemetry & Payloads Inspector */}
          <div className="mt-2 pt-1.5 border-t border-slate-800/80">
            <button
              type="button"
              onClick={() => setShowTelemetry(!showTelemetry)}
              className="text-[10px] font-semibold text-slate-400 hover:text-slate-200 flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Code size={11} className="text-slate-500" />
              <span>{showTelemetry ? 'Hide' : 'View'} Raw Action Telemetry &amp; Payloads</span>
              {action.executionDurationMs !== undefined && (
                <span className="text-[9px] text-slate-500 font-mono ml-auto">
                  ⏱️ {action.executionDurationMs}ms
                </span>
              )}
              {showTelemetry ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
            {showTelemetry && (
              <div className="mt-2 space-y-2 p-2 rounded-lg bg-slate-900/90 border border-slate-800 text-[10px] font-mono">
                <div>
                  <span className="text-slate-400 font-sans font-semibold block mb-0.5">Parameters Sent:</span>
                  <pre className="p-2 rounded bg-slate-950 text-slate-300 overflow-x-auto max-h-32">
                    {JSON.stringify(action.params || {}, null, 2)}
                  </pre>
                </div>
                {action.resultData && (
                  <div>
                    <span className="text-slate-400 font-sans font-semibold block mb-0.5">Execution Result Data:</span>
                    <pre className="p-2 rounded bg-slate-950 text-emerald-300/90 overflow-x-auto max-h-40">
                      {JSON.stringify(action.resultData, null, 2)}
                    </pre>
                  </div>
                )}
                {action.errorMessage && (
                  <div>
                    <span className="text-rose-400 font-sans font-semibold block mb-0.5">Error Message:</span>
                    <pre className="p-2 rounded bg-rose-950/40 border border-rose-500/30 text-rose-300 overflow-x-auto">
                      {action.errorMessage}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Analyze Findings with Copilot CTA */}
          {action.resultData && (isInspectionAction || isSearchAction) && action.status === 'completed' && onAnalyze && (
            <button
              type="button"
              onClick={() => onAnalyze(action)}
              className="w-full mt-2 py-1.5 px-3 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/30 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <Sparkles size={12} className="text-amber-400" />
              <span>Ask Copilot to Analyze These Results</span>
            </button>
          )}

          {/* Error Message if Failed */}
          {action.status === 'failed' && action.errorMessage && (
            <p className="mt-1 text-[11px] text-rose-400 bg-rose-500/10 border border-rose-500/20 px-2 py-1 rounded">
              Error: {action.errorMessage}
            </p>
          )}
        </div>

        {/* Action Controls & Status Badges */}
        <div className={`flex items-center gap-1.5 flex-shrink-0 ${compact ? 'self-end' : 'self-center'}`}>
          {action.status === 'running' ? (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-500/15 text-blue-300 border border-blue-500/30 animate-pulse">
              <span className="w-2 h-2 rounded-full bg-blue-400 animate-ping" />
              Executing...
            </span>
          ) : isSearchAction ? (
            action.status === 'no_matches' || action.matchCount === 0 ? (
              <span className="text-[11px] font-semibold text-slate-400">
                No matches found
              </span>
            ) : (
              <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-500/15 text-blue-300 border border-blue-500/30">
                <CheckCircle2 size={13} className="text-blue-400" />
                Found {action.matchCount ?? 'matches'}
              </span>
            )
          ) : isInspectionAction ? (
            action.status === 'failed' ? (
              <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/30">
                <XCircle size={13} />
                Failed
              </span>
            ) : action.status === 'completed' ? (
              <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                <CheckCircle2 size={13} className="text-emerald-400" />
                Completed
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onApply()}
                className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-lg text-xs transition-colors flex items-center gap-1 cursor-pointer"
              >
                <Play size={11} className="fill-current" />
                Run Inspection
              </button>
            )
          ) : action.status === 'accepted' ? (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30" title="Enqueued for runner execution">
              <Clock size={13} className="text-amber-400" />
              Accepted (Async)
            </span>
          ) : action.status === 'failed' ? (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/30">
              <XCircle size={13} />
              Failed
            </span>
          ) : action.applied || action.status === 'completed' ? (
            <>
              <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-400">
                <Check size={13} />
                Applied
              </span>
              {action.snapshot && (
                <button
                  type="button"
                  onClick={onRevert}
                  className="p-1 rounded text-slate-400 hover:text-amber-400 hover:bg-slate-800 transition-colors cursor-pointer"
                  title="Undo this action"
                >
                  <Undo2 size={13} />
                </button>
              )}
            </>
          ) : isTier2 ? (
            <button
              type="button"
              onClick={() => onApply({ confirmed: true })}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white font-semibold rounded-lg text-xs transition-colors flex items-center gap-1.5 shadow-lg shadow-amber-600/20 cursor-pointer"
            >
              <ShieldAlert size={13} />
              Confirm &amp; Execute
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onApply()}
              className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-lg text-xs transition-colors cursor-pointer"
            >
              Apply Fix
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
