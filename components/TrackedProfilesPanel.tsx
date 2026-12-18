import React, { useState, useMemo, useEffect, useCallback } from 'react';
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
import { dispatchWorkflow, pushFile, readDefaultBranchTextFile } from '../utils/github';
import { friendlyGitHubError } from '../utils/submitSpace';
import { useWorkflowRuns, isActiveRun } from '../hooks/useWorkflowRuns';
import { useVoiceProfilesQuery } from '../hooks/useStudioQueries';
import { useConfig } from '../contexts/ConfigContext';
import { isPublicDemoMode } from '../utils/demoMode';
import watchedHostsJson from '../config/watched_hosts.json';

const VALID_X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export interface TrackedProfileItem {
  id: string;
  handle: string;
  displayName: string;
  role: string;
  avatarEmoji?: string;
  color?: string;
  isCoreHost?: boolean;
  priority?: boolean;
  watchSources: Array<'x-timeline'>;
  pollSchedule: string;
  voiceProfileKey?: string;
  custom?: boolean;
}

// Single source of truth imported from config/watched_hosts.json
export const BASE_TRACKED_PROFILES: TrackedProfileItem[] = (
  watchedHostsJson.profiles || []
) as TrackedProfileItem[];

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
  onNavigateVoiceProfiles?: () => void;
  onSelectHandleForIngest?: (handle: string) => void;
  onUpdateWatchedHosts?: (hosts: string[]) => void;
}

function timeAgo(dateString?: string): string {
  if (!dateString) return 'Never';
  const now = Date.now();
  const past = new Date(dateString).getTime();
  if (isNaN(past)) return 'Recently';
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
  onNavigateVoiceProfiles,
  onSelectHandleForIngest,
  onUpdateWatchedHosts,
}) => {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'verified' | 'needs_audio' | 'watched_only'>('all');
  const [scanning, setScanning] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  // New handle quick addition
  const [newHandle, setNewHandle] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);
  const [showSecretsGuide, setShowSecretsGuide] = useState(false);
  const [syncingGithub, setSyncingGithub] = useState(false);
  const [repoProfiles, setRepoProfiles] = useState<TrackedProfileItem[] | null>(null);

  const demoMode = useMemo(() => isPublicDemoMode(), []);
  const { updateConfig } = useConfig();

  // Workflow runs for checking real-time status and last run timestamps
  const { runs, loading: runsLoading, refresh: refreshRuns } = useWorkflowRuns(config);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = !!(config.githubToken && owner && repo);
  const isOriginDemoRepo =
    owner.toLowerCase() === 'aiandbotsgalore' &&
    repo.toLowerCase() === 'copy-spaces-to-youtube-pipeline';

  // Load live config/watched_hosts.json from the connected GitHub repo
  useEffect(() => {
    let cancelled = false;
    if (!hasCredentials) {
      setRepoProfiles(null);
      return;
    }
    readDefaultBranchTextFile(config.githubToken, owner, repo, 'config/watched_hosts.json')
      .then(raw => {
        if (cancelled) return;
        if (!raw) {
          setRepoProfiles([]);
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          const list = Array.isArray(parsed?.profiles) ? (parsed.profiles as TrackedProfileItem[]) : [];
          setRepoProfiles(list);
        } catch {
          setRepoProfiles([]);
        }
      })
      .catch(() => {
        if (!cancelled) setRepoProfiles(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hasCredentials, config.githubToken, owner, repo]);

  // Load voice_profiles.json via shared React Query cache
  const { data: voiceCatalogData } = useVoiceProfilesQuery(owner, repo);
  const voiceCatalog: Record<string, VoiceProfileData> = voiceCatalogData?.profiles || {};

  // Build active watchlist:
  // - On a user's own repo (!isOriginDemoRepo), use their GitHub watched_hosts.json + local watchedHosts (never Logan's defaults).
  // - On the origin demo repo, use live GitHub watched_hosts.json if fetched, falling back to bundled watched_hosts.json.
  const profilesList = useMemo(() => {
    const baseSource: TrackedProfileItem[] =
      repoProfiles !== null
        ? repoProfiles
        : isOriginDemoRepo
          ? BASE_TRACKED_PROFILES
          : [];

    const list: TrackedProfileItem[] = baseSource.map(p => ({
      ...p,
      custom: !isOriginDemoRepo ? true : Boolean(p.custom),
    }));
    const existingHandles = new Set(list.map(p => p.handle.toLowerCase()));

    if (config.watchedHosts && Array.isArray(config.watchedHosts)) {
      config.watchedHosts.forEach(h => {
        const clean = h.trim().replace(/^@/, '');
        if (clean && VALID_X_HANDLE_RE.test(clean) && !existingHandles.has(clean.toLowerCase())) {
          existingHandles.add(clean.toLowerCase());
          list.push({
            id: `custom-${clean.toLowerCase()}`,
            handle: clean,
            displayName: `@${clean}`,
            role: hasCredentials ? 'Watched Account (Syncing)' : 'Watched Account (Browser Only)',
            avatarEmoji: '🛰️',
            color: 'indigo',
            watchSources: ['x-timeline'],
            pollSchedule: hasCredentials ? `Scheduled (${config.autoWatchCron || '13 * * * *'})` : 'Manual Scan Only',
            custom: true,
          });
        }
      });
    }

    return list;
  }, [repoProfiles, isOriginDemoRepo, config.watchedHosts, hasCredentials, config.autoWatchCron]);

  const persistWatchlistToGithub = useCallback(
    async (nextProfiles: TrackedProfileItem[], commitMessage: string): Promise<boolean> => {
      if (!hasCredentials) return false;
      setSyncingGithub(true);
      try {
        const cleaned: TrackedProfileItem[] = nextProfiles.map(({ custom: _c, ...rest }) => ({
          ...rest,
          pollSchedule: rest.pollSchedule || `Scheduled (${config.autoWatchCron || '13 * * * *'})`,
          watchSources: rest.watchSources?.length ? rest.watchSources : (['x-timeline'] as Array<'x-timeline'>),
        }));
        const jsonContent = JSON.stringify({ profiles: cleaned }, null, 2) + '\n';
        await pushFile(
          config.githubToken,
          owner,
          repo,
          'config/watched_hosts.json',
          jsonContent,
          commitMessage
        );
        setRepoProfiles(cleaned);
        return true;
      } catch (err) {
        setNotice({
          kind: 'error',
          message: friendlyGitHubError(err, 'saving watched accounts to GitHub'),
        });
        return false;
      } finally {
        setSyncingGithub(false);
      }
    },
    [hasCredentials, config.githubToken, owner, repo, config.autoWatchCron]
  );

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
    if (!hasCredentials) {
      setNotice({
        kind: 'error',
        message: 'GitHub credentials missing. Set Token, Owner, and Repo in Configuration.',
      });
      return;
    }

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
      setNotice({
        kind: 'success',
        message: `🛰️ Auto-detection scan dispatched for ${profileDetails.length} monitored accounts. GitHub Actions runner started.`,
      });
      await refreshRuns(true);
    } catch (err) {
      setNotice({
        kind: 'error',
        message: friendlyGitHubError(err, 'triggering auto-detection scan'),
      });
    } finally {
      setScanning(false);
    }
  };

  // Add watched handle (commits directly to config/watched_hosts.json when GitHub is connected)
  const handleAddHandle = async () => {
    const clean = newHandle.trim().replace(/^@/, '');
    if (!clean) return;
    if (!VALID_X_HANDLE_RE.test(clean)) {
      setNotice({
        kind: 'error',
        message: `Invalid X handle "@${clean}". Handles must be 1-15 letters, digits, or underscores.`,
      });
      return;
    }

    const currentWatched = config.watchedHosts || [];
    if (!currentWatched.some(h => h.toLowerCase() === clean.toLowerCase())) {
      const updated = [...currentWatched, clean];
      if (onUpdateWatchedHosts) {
        onUpdateWatchedHosts(updated);
      } else {
        updateConfig({ watchedHosts: updated });
      }
    }
    setNewHandle('');
    setShowAddForm(false);

    if (hasCredentials) {
      const alreadyInList = profilesList.some(p => p.handle.toLowerCase() === clean.toLowerCase());
      const nextProfiles: TrackedProfileItem[] = alreadyInList
        ? profilesList
        : [
            ...profilesList,
            {
              id: clean.toLowerCase(),
              handle: clean,
              displayName: `@${clean}`,
              role: 'Watched Space Host',
              avatarEmoji: '🎙️',
              color: 'indigo',
              isCoreHost: true,
              priority: false,
              watchSources: ['x-timeline'],
              pollSchedule: `Scheduled (${config.autoWatchCron || '13 * * * *'})`,
              custom: true,
            },
          ];
      const saved = await persistWatchlistToGithub(nextProfiles, `chore: watch @${clean} for automatic Space downloads`);
      if (saved) {
        setNotice({
          kind: 'success',
          message: `Saved @${clean} to ${owner}/${repo} (config/watched_hosts.json). New Spaces will auto-download on schedule.`,
        });
      }
    } else {
      setNotice({
        kind: 'success',
        message: `Added @${clean} locally. Connect GitHub in Settings to save it to your repo for automatic hourly downloads.`,
      });
    }
  };

  const handleRemoveCustomHandle = async (handle: string) => {
    const updated = (config.watchedHosts || []).filter(
      h => h.trim().replace(/^@/, '').toLowerCase() !== handle.toLowerCase()
    );
    if (onUpdateWatchedHosts) {
      onUpdateWatchedHosts(updated);
    } else {
      updateConfig({ watchedHosts: updated });
    }

    if (hasCredentials) {
      const nextProfiles = profilesList.filter(p => p.handle.toLowerCase() !== handle.toLowerCase());
      const saved = await persistWatchlistToGithub(nextProfiles, `chore: remove @${handle} from watched X accounts`);
      if (saved) {
        setNotice({
          kind: 'success',
          message: `Removed @${handle} from ${owner}/${repo} (config/watched_hosts.json).`,
        });
      }
    } else {
      setNotice({
        kind: 'success',
        message: `Removed @${handle} from browser watchlist.`,
      });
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
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-indigo-500/15 border border-indigo-500/30 rounded-lg text-indigo-400">
              <Radio size={16} className={isScanningNow ? 'animate-pulse text-rose-400' : ''} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-white tracking-wide">
                  Tracked Profiles &amp; Hosts
                </h3>
                <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-full font-mono">
                  {profileDetails.length}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Monitored for new Space broadcasts &amp; speaker diarization
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleScanAllNow}
            disabled={isScanningNow || !hasCredentials}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg shadow-sm transition-all cursor-pointer"
            title="Trigger GitHub Actions Auto-Detect workflow for all handles now"
          >
            <RefreshCw size={12} className={isScanningNow ? 'animate-spin' : ''} />
            <span>{isScanningNow ? 'Scanning…' : 'Scan Now'}</span>
          </button>
        </div>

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
            <span className="text-slate-400 font-mono">Hourly (:13)</span>
          </div>

          <div className="flex items-center gap-1.5 text-slate-400">
            <Clock size={11} className="text-indigo-400" />
            <span>Last checked:</span>
            <span className="text-slate-200 font-semibold font-mono">
              {autoDetectRun ? timeAgo(autoDetectRun.updated_at) : 'Active'}
            </span>
            {autoDetectRun?.conclusion === 'success' && (
              <span className="text-emerald-400 font-bold text-[10px]">✓</span>
            )}
          </div>
        </div>

        {/* Collapsible Auto-Watch Setup Guide (X Cookies) */}
        <div className="mt-2.5">
          <button
            type="button"
            onClick={() => setShowSecretsGuide(s => !s)}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-indigo-950/30 hover:bg-indigo-950/50 border border-indigo-500/20 text-[11px] text-indigo-300 transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 font-medium">
              <KeyRound size={11} className="text-indigo-400 shrink-0" />
              <span>How automatic hourly downloads work (X cookie setup)</span>
            </span>
            <ChevronDown size={12} className={`transition-transform ${showSecretsGuide ? 'rotate-180' : ''}`} />
          </button>
          {showSecretsGuide && (
            <div className="mt-2 p-3 rounded-lg bg-slate-950/90 border border-slate-800 text-[11px] text-slate-300 space-y-2 leading-relaxed">
              <ol className="space-y-1.5 list-decimal pl-4 text-slate-400">
                <li>Deploy SpacePipe to your GitHub repo (<strong>Setup &amp; Settings → Deploy to GitHub</strong>) with <strong>Auto-Watch X Accounts</strong> turned on.</li>
                <li>Add any X <code className="text-indigo-300">@handles</code> below—they save straight to <code className="text-slate-300">config/watched_hosts.json</code> in your repo.</li>
                <li>In your GitHub repo’s <strong>Settings → Secrets and variables → Actions</strong>, add <code className="text-indigo-300">X_AUTH_TOKEN</code> and <code className="text-indigo-300">X_CT0</code> (copy from your browser’s x.com cookies so X lets the scanner read timelines).</li>
              </ol>
              {owner && repo && (
                <a
                  href={`https://github.com/${owner}/${repo}/settings/secrets/actions`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-400 hover:text-indigo-300 hover:underline"
                >
                  Open {owner}/{repo} Actions Secrets
                  <ExternalLink size={10} />
                </a>
              )}
            </div>
          )}
        </div>

        {notice && (
          <div
            className={`mt-2.5 p-2.5 rounded-lg border text-xs flex items-center justify-between gap-2 ${
              notice.kind === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            <span>{notice.message}</span>
            <button
              onClick={() => setNotice(null)}
              className="text-slate-400 hover:text-white text-xs"
            >
              ✕
            </button>
          </div>
        )}
      </div>

      {/* Search & Filter Controls */}
      <div className="p-3 border-b border-slate-800/80 bg-slate-900/60 space-y-2">
        <div className="relative">
          <Search size={13} className="absolute left-3 top-2.5 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search handle, name, or role..."
            className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 transition-colors"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="absolute right-2.5 top-2 text-slate-400 hover:text-white text-xs"
            >
              ✕
            </button>
          )}
        </div>

        {/* Filter Pills (Voice Profile statuses are Local Studio Only) */}
        {!demoMode && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-[11px] no-scrollbar">
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`px-2 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                filter === 'all'
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              All ({profileDetails.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('verified')}
              className={`flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                filter === 'verified'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-950 text-emerald-400 hover:text-emerald-300 border border-slate-800'
              }`}
            >
              <ShieldCheck size={11} />
              Enrolled ({verifiedCount})
            </button>
            <button
              type="button"
              onClick={() => setFilter('needs_audio')}
              className={`flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                filter === 'needs_audio'
                  ? 'bg-amber-600 text-white'
                  : 'bg-slate-950 text-amber-400 hover:text-amber-300 border border-slate-800'
              }`}
            >
              <AlertTriangle size={11} />
              Needs Sample ({needsAudioCount})
            </button>
            <button
              type="button"
              onClick={() => setFilter('watched_only')}
              className={`flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                filter === 'watched_only'
                  ? 'bg-slate-700 text-white'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-300 border border-slate-800'
              }`}
            >
              <Eye size={11} />
              Watchlist ({watchedOnlyCount})
            </button>
          </div>
        )}
      </div>

      {/* Profiles List */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60 p-2 space-y-1 max-h-[560px]">
        {filteredProfiles.length === 0 ? (
          <div className="py-10 text-center text-slate-400 text-xs">
            No tracked profiles match "{search}".
          </div>
        ) : (
          filteredProfiles.map((p, idx) => {
            return (
              <div
                key={p.id}
                className="p-3 rounded-lg hover:bg-slate-800/40 border border-transparent hover:border-slate-800 transition-all group"
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex items-start gap-2.5 min-w-0">
                    {/* Avatar Emoji */}
                    <div className="w-8 h-8 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center text-base flex-shrink-0 shadow-inner group-hover:border-slate-700">
                      {p.avatarEmoji || '🎙️'}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold text-white truncate">
                          {p.displayName}
                        </span>
                        <a
                          href={`https://x.com/${p.handle}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[11px] font-mono text-indigo-400 hover:text-indigo-300 hover:underline flex items-center gap-0.5"
                          title="Open on X / Twitter"
                        >
                          @{p.handle}
                          <ExternalLink size={9} className="opacity-70" />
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
                        <ShieldCheck size={11} className="text-emerald-400" />
                        Enrolled (192-d)
                      </span>
                    ) : !demoMode && p.inAppStatus === 'needs_audio' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                        <AlertTriangle size={11} className="text-amber-400" />
                        Sample Needed
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
                        <CheckCircle2 size={10} className="text-emerald-400" />
                        Auto-Watched
                      </span>
                    )}
                  </div>
                </div>

                {/* Sub-details / Telemetry row */}
                <div className="mt-2.5 pt-2 border-t border-slate-800/40 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="flex items-center gap-1">
                      <Clock size={10} className="text-indigo-400" />
                      Checked {timeAgo(p.lastCheckedIso)}
                    </span>
                    <span>·</span>
                    <span className="text-slate-400">
                      X Auto-Detect
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {p.inAppStatus === 'needs_audio' && onNavigateVoiceProfiles && (
                      <button
                        type="button"
                        onClick={onNavigateVoiceProfiles}
                        className="text-amber-400 hover:text-amber-300 font-medium cursor-pointer underline text-[10px]"
                      >
                        Enroll Audio →
                      </button>
                    )}
                    {p.inAppStatus === 'verified' && onNavigateVoiceProfiles && (
                      <button
                        type="button"
                        onClick={onNavigateVoiceProfiles}
                        className="text-indigo-400 hover:text-indigo-300 cursor-pointer text-[10px]"
                      >
                        Voice Profile
                      </button>
                    )}
                    {onSelectHandleForIngest && (
                      <button
                        type="button"
                        onClick={() => onSelectHandleForIngest(p.handle)}
                        className="text-slate-400 hover:text-white cursor-pointer text-[10px]"
                        title="Submit space for this host"
                      >
                        Ingest Space →
                      </button>
                    )}
                    {(p.custom || (!isOriginDemoRepo && hasCredentials)) && (
                      <button
                        type="button"
                        disabled={syncingGithub}
                        onClick={() => handleRemoveCustomHandle(p.handle)}
                        className="text-rose-400 hover:text-rose-300 disabled:opacity-50 cursor-pointer text-[10px] inline-flex items-center gap-0.5"
                        title={`Remove @${p.handle}`}
                        aria-label={`Remove @${p.handle}`}
                      >
                        <X size={10} />
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer / Quick Add Handle */}
      <div className="p-3 border-t border-slate-800/80 bg-slate-950/60">
        {!showAddForm ? (
          <button
            type="button"
            onClick={() => setShowAddForm(true)}
            className="w-full flex items-center justify-center gap-1.5 py-1.5 text-xs text-indigo-400 hover:text-indigo-300 hover:bg-indigo-500/10 rounded-lg border border-dashed border-indigo-500/30 transition-colors cursor-pointer"
          >
            <Plus size={13} />
            Add Custom Tracked Account
          </button>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={newHandle}
                onChange={e => setNewHandle(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') handleAddHandle();
                  if (e.key === 'Escape') setShowAddForm(false);
                }}
                placeholder="Twitter / X handle (e.g. news_speaker)"
                autoFocus
                className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="button"
                disabled={syncingGithub}
                onClick={handleAddHandle}
                className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg cursor-pointer"
              >
                {syncingGithub ? 'Saving…' : 'Add'}
              </button>
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="px-2 py-1.5 text-slate-400 hover:text-white text-xs cursor-pointer"
              >
                Cancel
              </button>
            </div>
            <p className="text-[10px] text-slate-400">
              {hasCredentials
                ? `Saves directly to ${owner}/${repo} (config/watched_hosts.json) so new Spaces download automatically on schedule.`
                : 'Connect GitHub in Settings to save added handles directly to your repository for automatic hourly downloads.'}
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

export default TrackedProfilesPanel;
