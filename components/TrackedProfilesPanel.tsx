import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Radio,
  AlertTriangle,
  Clock,
  RefreshCw,
  ExternalLink,
  Search,
  ShieldCheck,
  Plus,
  Eye,
  X,
  KeyRound,
  ChevronDown,
  CheckCircle2,
} from 'lucide-react';
import { EnhancedConfig } from '../types';
import { dispatchWorkflow } from '../utils/github';
import { friendlyGitHubError } from '../utils/submitSpace';
import { useWorkflowRuns, isActiveRun } from '../hooks/useWorkflowRuns';
import { useVoiceProfilesQuery } from '../hooks/useStudioQueries';
import { isPublicDemoMode } from '../utils/demoMode';
import {
  parseXProfileHandles,
  TrackedProfileItem,
  TrackedProfileSubmission,
} from '../utils/trackedProfiles';
import { AddProfilesResult, TrackedProfilesNotice } from '../hooks/useTrackedProfiles';

export type { TrackedProfileItem };

interface VoiceProfileData {
  name: string;
  role?: string;
  identity_verified?: boolean;
  sample_audio_url?: string;
  sample_audio_url_cdn?: string;
  embedding?: number[];
  notes?: string;
}

interface Props {
  config: EnhancedConfig;
  profilesList: TrackedProfileItem[];
  syncingGithub: boolean;
  hasCredentials: boolean;
  isOriginDemoRepo: boolean;
  owner: string;
  repo: string;
  cron: string;
  onAddProfiles: (submissions: TrackedProfileSubmission[]) => Promise<AddProfilesResult>;
  onRemoveProfile: (handle: string) => Promise<TrackedProfilesNotice>;
  onNavigateVoiceProfiles?: () => void;
  onSelectHandleForIngest?: (handle: string) => void;
  onOpenTrackTab?: () => void;
}

function timeAgo(dateString?: string): string {
  if (!dateString) return 'Never';
  const now = Date.now();
  const past = new Date(dateString).getTime();
  if (!Number.isFinite(past)) return 'Recently';
  const diffSec = Math.max(0, Math.floor((now - past) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

export const TrackedProfilesPanel: React.FC<Props> = ({
  config,
  profilesList,
  syncingGithub,
  hasCredentials,
  isOriginDemoRepo,
  owner,
  repo,
  cron,
  onAddProfiles,
  onRemoveProfile,
  onNavigateVoiceProfiles,
  onSelectHandleForIngest,
  onOpenTrackTab,
}) => {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'verified' | 'needs_audio' | 'watched_only'>('all');
  const [scanning, setScanning] = useState(false);
  const [removingHandles, setRemovingHandles] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<TrackedProfilesNotice | null>(null);

  // Quick-add form in header
  const [newHandle, setNewHandle] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);
  const [showSecretsGuide, setShowSecretsGuide] = useState(false);

  const isMountedRef = useRef(true);
  const scanningRef = useRef(false);
  const addingRef = useRef(false);
  const removingHandlesRef = useRef<Set<string>>(new Set());
  const addBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const closeAddForm = (restoreFocus = false) => {
    setShowAddForm(false);
    if (restoreFocus) {
      requestAnimationFrame(() => addBtnRef.current?.focus());
    }
  };

  const demoMode = useMemo(() => isPublicDemoMode(), []);

  // Workflow runs for checking real-time status and last run timestamps
  const { runs, refresh: refreshRuns } = useWorkflowRuns(config);

  // Load voice_profiles.json via shared React Query cache
  const { data: voiceCatalogData } = useVoiceProfilesQuery(owner, repo);
  const voiceCatalog: Record<string, VoiceProfileData> = voiceCatalogData?.profiles || {};

  // Extract latest auto-detect workflow runs
  const autoDetectRun = useMemo(() => {
    return runs.find(
      r =>
        r.name === 'Auto-Detect & Ingest Spaces' ||
        (r.path && r.path.includes('auto_detect_spaces.yml'))
    );
  }, [runs]);

  const isScanningNow = scanning || Boolean(autoDetectRun && isActiveRun(autoDetectRun));

  // Determine App & Voice presence for each profile
  const profileDetails = useMemo(() => {
    return profilesList.map(profile => {
      let voiceData: VoiceProfileData | undefined;

      if (profile.voiceProfileKey && voiceCatalog[profile.voiceProfileKey]) {
        voiceData = voiceCatalog[profile.voiceProfileKey];
      } else {
        // Fallback fuzzy search by handle or displayName
        const matchKey = Object.keys(voiceCatalog).find(
          k =>
            k.toLowerCase() === profile.handle.toLowerCase() ||
            k.toLowerCase() === profile.displayName.toLowerCase()
        );
        if (matchKey) voiceData = voiceCatalog[matchKey];
      }

      const hasEmbedding =
        Array.isArray(voiceData?.embedding) && voiceData.embedding.length === 192;
      const hasSampleAudio = Boolean(
        voiceData?.sample_audio_url_cdn?.trim() || voiceData?.sample_audio_url?.trim()
      );
      const isVerified = voiceData?.identity_verified === true;

      let inAppStatus: 'verified' | 'needs_audio' | 'watched_only' = 'watched_only';
      if (hasEmbedding && hasSampleAudio && isVerified) {
        inAppStatus = 'verified';
      } else if (voiceData) {
        inAppStatus = 'needs_audio';
      }

      // Last checked calculation based on monitoring source
      const lastCheckedIso = autoDetectRun?.updated_at || autoDetectRun?.created_at;

      return {
        ...profile,
        voiceData,
        inAppStatus,
        hasEmbedding,
        hasSampleAudio,
        isVerified,
        lastCheckedIso,
      };
    });
  }, [profilesList, voiceCatalog, autoDetectRun]);

  // Filtered and searched list
  const filteredProfiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profileDetails.filter(p => {
      const matchesSearch =
        !q ||
        p.handle.toLowerCase().includes(q) ||
        p.displayName.toLowerCase().includes(q) ||
        p.role.toLowerCase().includes(q);

      if (!matchesSearch) return false;

      if (filter === 'verified') return p.inAppStatus === 'verified';
      if (filter === 'needs_audio') return p.inAppStatus === 'needs_audio';
      if (filter === 'watched_only') return p.inAppStatus === 'watched_only';
      return true;
    });
  }, [profileDetails, search, filter]);

  // Trigger manual auto-detection scan on GitHub Actions
  const handleScanAllNow = async () => {
    if (scanningRef.current) return;
    if (!hasCredentials) {
      setNotice({
        kind: 'error',
        message: 'GitHub credentials missing. Set Token, Owner, and Repo in Configuration.',
      });
      return;
    }

    scanningRef.current = true;
    setScanning(true);
    setNotice(null);

    const allHandles = profileDetails.map(p => p.handle).join(',');

    try {
      await dispatchWorkflow(
        config.githubToken,
        owner,
        repo,
        'auto_detect_spaces.yml',
        { x_handles: allHandles }
      );
      if (isMountedRef.current) {
        setNotice({
          kind: 'success',
          message: `Auto-detection scan dispatched for ${profileDetails.length} monitored accounts. GitHub Actions runner started.`,
        });
      }
      await refreshRuns(true);
    } catch (err) {
      if (isMountedRef.current) {
        setNotice({
          kind: 'error',
          message: friendlyGitHubError(err, 'triggering auto-detection scan'),
        });
      }
    } finally {
      scanningRef.current = false;
      if (isMountedRef.current) setScanning(false);
    }
  };

  // Add watched handle(s) or profile URL(s)
  const handleAddHandle = async () => {
    if (addingRef.current || syncingGithub) return;
    const parsed = parseXProfileHandles(newHandle);
    if (parsed.valid.length === 0) {
      setNotice({
        kind: 'error',
        message: parsed.invalid.length > 0
          ? `Invalid handle or X profile URL: ${parsed.invalid.slice(0, 3).join(', ')}.`
          : 'Enter an X handle or profile URL (for example @host_handle or https://x.com/host_handle).',
      });
      return;
    }

    addingRef.current = true;
    try {
      const result = await onAddProfiles(parsed.valid.map(handle => ({ handle })));
      if (!isMountedRef.current) return;
      setNotice(result.notice);
      if (result.ok) {
        if (parsed.invalid.length > 0) {
          setNewHandle(parsed.invalid.join(', '));
        } else {
          setNewHandle('');
          closeAddForm(true);
        }
      }
    } finally {
      addingRef.current = false;
    }
  };

  const handleRemoveCustomHandle = async (handle: string) => {
    const key = handle.toLowerCase();
    if (removingHandlesRef.current.has(key) || syncingGithub) return;
    removingHandlesRef.current.add(key);
    setRemovingHandles(prev => ({ ...prev, [key]: true }));
    try {
      const resultNotice = await onRemoveProfile(handle);
      if (isMountedRef.current) setNotice(resultNotice);
    } finally {
      removingHandlesRef.current.delete(key);
      if (isMountedRef.current) {
        setRemovingHandles(prev => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  // Stats summary counts
  const verifiedCount = profileDetails.filter(p => p.inAppStatus === 'verified').length;
  const needsAudioCount = profileDetails.filter(p => p.inAppStatus === 'needs_audio').length;
  const watchedOnlyCount = profileDetails.filter(p => p.inAppStatus === 'watched_only').length;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden flex flex-col h-full shadow-xl">
      {/* Header */}
      <div className="p-4 md:p-5 border-b border-slate-800/80 bg-slate-950/40">
        <div className="flex flex-wrap items-start justify-between gap-2.5 mb-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 bg-indigo-500/15 border border-indigo-500/30 rounded-lg text-indigo-400 shrink-0" aria-hidden="true">
              <Radio size={16} className={isScanningNow ? 'animate-pulse text-rose-400' : ''} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-white tracking-wide whitespace-nowrap">
                  Tracked Profiles &amp; Hosts
                </h3>
                <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-full font-mono shrink-0">
                  {profileDetails.length}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 truncate">
                Monitored for new Spaces &amp; diarization
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              ref={addBtnRef}
              type="button"
              onClick={() => setShowAddForm(prev => !prev)}
              className="min-h-[36px] sm:min-h-0 flex items-center gap-1 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
              aria-expanded={showAddForm}
              aria-controls="tracked-profiles-add-form"
            >
              <Plus size={12} aria-hidden="true" />
              <span>Add</span>
            </button>
            <button
              type="button"
              onClick={handleScanAllNow}
              disabled={isScanningNow || !hasCredentials}
              aria-busy={isScanningNow}
              className="min-h-[36px] sm:min-h-0 flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-lg shadow-sm transition-all cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
              title="Trigger GitHub Actions Auto-Detect workflow for all handles now"
            >
              <RefreshCw size={12} className={isScanningNow ? 'animate-spin' : ''} aria-hidden="true" />
              <span>{isScanningNow ? 'Scanning…' : 'Scan Now'}</span>
            </button>
          </div>
        </div>

        {/* Inline Quick-Add Form (visible right at the top when toggled) */}
        {showAddForm && (
          <div id="tracked-profiles-add-form" className="mb-3 p-3 rounded-lg bg-slate-950/90 border border-indigo-500/30 space-y-2">
            <label htmlFor="quick-track-handle" className="block text-[11px] font-semibold text-slate-200">
              Add X handle or profile URL
            </label>
            <div className="flex items-center gap-2">
              <input
                id="quick-track-handle"
                type="text"
                autoComplete="off"
                value={newHandle}
                onChange={e => setNewHandle(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleAddHandle();
                  if (e.key === 'Escape') closeAddForm(true);
                }}
                placeholder="@host_handle or https://x.com/host_handle"
                autoFocus
                disabled={syncingGithub}
                className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 sm:py-1.5 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-400/40"
              />
              <button
                type="button"
                disabled={syncingGithub}
                onClick={() => void handleAddHandle()}
                className="min-h-[36px] sm:min-h-0 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-lg cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
              >
                {syncingGithub ? 'Saving…' : 'Track'}
              </button>
              <button
                type="button"
                onClick={() => closeAddForm(true)}
                aria-label="Cancel adding profile"
                className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1.5 text-slate-400 hover:text-white rounded-lg cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
              <span>
                {hasCredentials
                  ? `Saves to ${owner}/${repo} (config/watched_hosts.json).`
                  : 'Saves locally until GitHub is connected.'}
              </span>
              {onOpenTrackTab && (
                <button
                  type="button"
                  onClick={() => {
                    closeAddForm(false);
                    onOpenTrackTab();
                  }}
                  className="text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                >
                  Bulk / details →
                </button>
              )}
            </div>
          </div>
        )}

        {/* Global Schedule & Telemetry Banner */}
        <div className="p-2.5 bg-slate-950/80 border border-slate-800 rounded-lg flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                isScanningNow
                  ? 'bg-amber-400 animate-ping'
                  : 'bg-emerald-400 animate-pulse'
              }`}
            />
            <span className="text-slate-300 font-medium">
              {isScanningNow ? 'Active Auto-Detection Scan in Progress' : 'Continuous Cron Active'}
            </span>
            <span className="text-slate-400">·</span>
            <span className="text-slate-400 font-mono">{cron === '13 * * * *' ? 'Hourly (:13)' : cron}</span>
          </div>

          <div className="flex items-center gap-1.5 text-slate-400">
            <Clock size={11} className="text-indigo-400" aria-hidden="true" />
            <span>Last checked:</span>
            <span className="text-slate-200 font-semibold font-mono">
              {autoDetectRun ? timeAgo(autoDetectRun.updated_at || autoDetectRun.created_at) : 'Never'}
            </span>
            {autoDetectRun?.conclusion === 'success' && (
              <span className="text-emerald-400 font-bold text-[10px]" aria-label="Succeeded">✓</span>
            )}
          </div>
        </div>

        {/* Collapsible Auto-Watch Setup Guide (X Cookies) */}
        <div className="mt-2.5">
          <button
            type="button"
            onClick={() => setShowSecretsGuide(s => !s)}
            aria-expanded={showSecretsGuide}
            aria-controls="tracked-profiles-secrets-guide"
            className="min-h-[36px] sm:min-h-0 w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-indigo-950/30 hover:bg-indigo-950/50 border border-indigo-500/20 text-[11px] text-indigo-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
          >
            <span className="flex items-center gap-1.5 font-medium text-left">
              <KeyRound size={11} className="text-indigo-400 shrink-0" aria-hidden="true" />
              <span>How automatic hourly downloads work (X cookie setup)</span>
            </span>
            <ChevronDown size={12} className={`shrink-0 transition-transform ${showSecretsGuide ? 'rotate-180' : ''}`} aria-hidden="true" />
          </button>
          {showSecretsGuide && (
            <div id="tracked-profiles-secrets-guide" className="mt-2 p-3 rounded-lg bg-slate-950/90 border border-slate-800 text-[11px] text-slate-300 space-y-2 leading-relaxed">
              <ol className="space-y-1.5 list-decimal pl-4 text-slate-400">
                <li>Deploy SpacePipe to your GitHub repo (<strong>Setup &amp; Settings → Deploy to GitHub</strong>) with <strong>Auto-Watch X Accounts</strong> turned on.</li>
                <li>Add any X <code className="text-indigo-300">@handles</code> below—they save straight to <code className="text-slate-300">config/watched_hosts.json</code> in your repo.</li>
                <li>In your GitHub repo’s <strong>Settings → Secrets and variables → Actions</strong>, add <code className="text-indigo-300">X_AUTH_TOKEN</code> and <code className="text-indigo-300">X_CT0</code> (copy from your browser’s x.com cookies so X lets the scanner read timelines).</li>
              </ol>
              {owner && repo && (
                <a
                  href={`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/secrets/actions`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-400 hover:text-indigo-300 hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                >
                  Open {owner}/{repo} Actions Secrets
                  <ExternalLink size={10} aria-hidden="true" />
                </a>
              )}
            </div>
          )}
        </div>

        {notice && (
          <div
            role={notice.kind === 'error' ? 'alert' : 'status'}
            aria-live={notice.kind === 'error' ? 'assertive' : 'polite'}
            className={`mt-2.5 p-2.5 rounded-lg border text-xs flex items-start justify-between gap-2 ${
              notice.kind === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            <span className="break-words min-w-0">{notice.message}</span>
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={() => setNotice(null)}
              className="min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 -m-1 inline-flex items-center justify-center text-slate-400 hover:text-white rounded cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {/* Search & Filter Controls */}
      <div className="p-3 border-b border-slate-800/80 bg-slate-900/60 space-y-2">
        <div className="relative">
          <label htmlFor="tracked-profiles-search" className="sr-only">
            Search tracked profiles
          </label>
          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" aria-hidden="true" />
          <input
            id="tracked-profiles-search"
            type="text"
            autoComplete="off"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search handle, name, or role..."
            className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-9 py-2 sm:py-1.5 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-400/40 transition-colors"
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch('')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-400 hover:text-white rounded cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>

        {/* Filter Pills (Voice Profile statuses are Local Studio Only) */}
        {!demoMode && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-[11px] no-scrollbar" role="group" aria-label="Filter tracked profiles">
            <button
              type="button"
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
              className={`min-h-[32px] sm:min-h-0 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                filter === 'all'
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              All ({profileDetails.length})
            </button>
            <button
              type="button"
              aria-pressed={filter === 'verified'}
              onClick={() => setFilter('verified')}
              className={`min-h-[32px] sm:min-h-0 flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
                filter === 'verified'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-950 text-emerald-400 hover:text-emerald-300 border border-slate-800'
              }`}
            >
              <ShieldCheck size={11} aria-hidden="true" />
              Enrolled ({verifiedCount})
            </button>
            <button
              type="button"
              aria-pressed={filter === 'needs_audio'}
              onClick={() => setFilter('needs_audio')}
              className={`min-h-[32px] sm:min-h-0 flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 ${
                filter === 'needs_audio'
                  ? 'bg-amber-600 text-white'
                  : 'bg-slate-950 text-amber-400 hover:text-amber-300 border border-slate-800'
              }`}
            >
              <AlertTriangle size={11} aria-hidden="true" />
              Needs Sample ({needsAudioCount})
            </button>
            <button
              type="button"
              aria-pressed={filter === 'watched_only'}
              onClick={() => setFilter('watched_only')}
              className={`min-h-[32px] sm:min-h-0 flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/70 ${
                filter === 'watched_only'
                  ? 'bg-slate-700 text-white'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-300 border border-slate-800'
              }`}
            >
              <Eye size={11} aria-hidden="true" />
              Watchlist ({watchedOnlyCount})
            </button>
          </div>
        )}
      </div>

      {/* Profiles List */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60 p-2 space-y-1 max-h-[560px]">
        {filteredProfiles.length === 0 ? (
          <div className="py-10 px-4 text-center text-slate-400 text-xs">
            {search.trim()
              ? `No tracked profiles match "${search.trim()}".`
              : filter !== 'all'
                ? 'No tracked profiles match this filter.'
                : 'No tracked profiles yet. Use Track Profile or + Add above to start monitoring an X account.'}
          </div>
        ) : (
          filteredProfiles.map((p) => {
            const isRemovingThis = Boolean(removingHandles[p.handle.toLowerCase()]);
            return (
              <div
                key={p.id}
                className="p-3 rounded-lg hover:bg-slate-800/40 border border-transparent hover:border-slate-800 transition-all group"
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex items-start gap-2.5 min-w-0">
                    {/* Avatar Emoji */}
                    <div className="w-8 h-8 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center text-base flex-shrink-0 shadow-inner group-hover:border-slate-700" aria-hidden="true">
                      {p.avatarEmoji || '🎙️'}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold text-white truncate">
                          {p.displayName}
                        </span>
                        <a
                          href={`https://x.com/${encodeURIComponent(p.handle)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[11px] font-mono text-indigo-400 hover:text-indigo-300 hover:underline flex items-center gap-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                          title="Open on X / Twitter"
                        >
                          @{p.handle}
                          <ExternalLink size={9} className="opacity-70" aria-hidden="true" />
                        </a>
                      </div>

                      <div className="text-[11px] text-slate-400 truncate mt-0.5">
                        {p.role}
                      </div>
                    </div>
                  </div>

                  {/* App & Voice Status Badge */}
                  <div className="flex-shrink-0 text-right">
                    {!demoMode && p.inAppStatus === 'verified' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        <ShieldCheck size={11} className="text-emerald-400" aria-hidden="true" />
                        Enrolled (192-d)
                      </span>
                    ) : !demoMode && p.inAppStatus === 'needs_audio' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                        <AlertTriangle size={11} className="text-amber-400" aria-hidden="true" />
                        Sample Needed
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
                        <CheckCircle2 size={10} className="text-emerald-400" aria-hidden="true" />
                        Auto-Watched
                      </span>
                    )}
                  </div>
                </div>

                {/* Sub-details / Telemetry row */}
                <div className="mt-2.5 pt-2 border-t border-slate-800/40 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="flex items-center gap-1 whitespace-nowrap">
                      <Clock size={10} className="text-indigo-400" aria-hidden="true" />
                      Checked {timeAgo(p.lastCheckedIso)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-400 whitespace-nowrap">
                      X Auto-Detect
                    </span>
                  </div>

                  <div className="flex items-center flex-wrap gap-2.5 shrink-0">
                    {p.inAppStatus === 'needs_audio' && onNavigateVoiceProfiles && (
                      <button
                        type="button"
                        onClick={onNavigateVoiceProfiles}
                        className="min-h-[32px] sm:min-h-0 text-amber-400 hover:text-amber-300 font-medium cursor-pointer underline text-[10px] whitespace-nowrap rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                      >
                        Enroll Audio →
                      </button>
                    )}
                    {p.inAppStatus === 'verified' && onNavigateVoiceProfiles && (
                      <button
                        type="button"
                        onClick={onNavigateVoiceProfiles}
                        className="min-h-[32px] sm:min-h-0 text-indigo-400 hover:text-indigo-300 cursor-pointer text-[10px] whitespace-nowrap rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                      >
                        Voice Profile
                      </button>
                    )}
                    {onSelectHandleForIngest && (
                      <button
                        type="button"
                        onClick={() => onSelectHandleForIngest(p.handle)}
                        className="min-h-[32px] sm:min-h-0 text-slate-400 hover:text-white cursor-pointer text-[10px] whitespace-nowrap rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                        title="Submit space for this host"
                      >
                        Ingest Space →
                      </button>
                    )}
                    {(p.custom || (!isOriginDemoRepo && hasCredentials)) && (
                      <button
                        type="button"
                        disabled={syncingGithub || isRemovingThis}
                        aria-busy={isRemovingThis}
                        onClick={() => void handleRemoveCustomHandle(p.handle)}
                        className="min-h-[32px] sm:min-h-0 text-rose-400 hover:text-rose-300 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer text-[10px] inline-flex items-center gap-0.5 whitespace-nowrap rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                        title={`Remove @${p.handle}`}
                        aria-label={`Remove @${p.handle}`}
                      >
                        {isRemovingThis ? (
                          <RefreshCw size={10} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <X size={10} aria-hidden="true" />
                        )}
                        {isRemovingThis ? 'Removing…' : 'Remove'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Compact Footer */}
      <div className="p-3 border-t border-slate-800/80 bg-slate-950/60">
        <button
          type="button"
          onClick={() => (onOpenTrackTab ? onOpenTrackTab() : setShowAddForm(true))}
          className="min-h-[40px] sm:min-h-0 w-full flex items-center justify-center gap-1.5 py-2 sm:py-1.5 text-xs text-indigo-400 hover:text-indigo-300 hover:bg-indigo-500/10 rounded-lg border border-dashed border-indigo-500/30 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
        >
          <Plus size={13} aria-hidden="true" />
          Add Profile to Track
        </button>
      </div>
    </div>
  );
};

export default TrackedProfilesPanel;
