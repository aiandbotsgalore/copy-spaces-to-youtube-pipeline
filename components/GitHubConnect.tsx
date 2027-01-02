import React, { useState, useEffect, useRef } from 'react';
import {
  Github,
  CheckCircle,
  AlertCircle,
  Loader,
  ExternalLink,
  LogOut,
  KeyRound,
  Settings,
  ShieldCheck,
  RefreshCw,
  ArrowRight,
  FolderGit2,
  ChevronDown,
  Rocket,
} from 'lucide-react';
import { EnhancedConfig, GitHubUser } from '../types';
import { validateToken, isGitHubAppToken } from '../utils/github';
import { saveToken, hasStoredToken, logoutGitHubSession } from '../utils/storage';
import { isPublicDemoMode } from '../utils/demoMode';
import { clearAccessibleReposCache, useAccessibleRepos } from '../hooks/useAccessibleRepos';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';
import { useGitHubOAuthStatus } from '../hooks/useGitHubOAuthStatus';
import SetupProgressBar from './SetupProgressBar';

interface Props {
  config: EnhancedConfig;
  token: string;
  user: GitHubUser | null;
  onTokenChange: (token: string) => void;
  onUserChange: (user: GitHubUser | null) => void;
  onUpdateConfig: (partial: Partial<EnhancedConfig>) => void;
  onNavigate?: (panel: string) => void;
}

const CUSTOM_REPO_OPTION = '__custom__';

const GitHubConnect: React.FC<Props> = ({
  config,
  token,
  user,
  onTokenChange,
  onUserChange,
  onUpdateConfig,
  onNavigate,
}) => {
  const [input, setInput] = useState(token);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [useCustomRepo, setUseCustomRepo] = useState(false);
  const [showChecklist, setShowChecklist] = useState(false);
  const [showNewToGitHub, setShowNewToGitHub] = useState(false);
  const [showTokenSection, setShowTokenSection] = useState(() => Boolean(token));
  const [redirecting, setRedirecting] = useState(false);
  const lastAutoRefreshRef = useRef(0);
  const mountedRef = useRef(true);
  const connectingRef = useRef(false);
  const authEpochRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    const handlePageShow = () => {
      setRedirecting(false);
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, []);
  const demoMode = isPublicDemoMode();
  const oauthStatus = useGitHubOAuthStatus(true);
  const status = useOnboardingStatus(config, user);

  const {
    repos,
    loading: reposLoading,
    loaded: reposLoaded,
    error: reposError,
    refresh: refreshRepos,
  } = useAccessibleRepos(user ? token : '');

  useEffect(() => {
    if (oauthStatus.checked && !oauthStatus.configured) {
      setShowTokenSection(true);
    }
  }, [oauthStatus.checked, oauthStatus.configured]);

  // Auto-detect newly created or newly approved repositories the moment the user tabs back from GitHub
  useEffect(() => {
    if (!user || !reposLoaded || repos.length > 0) return;

    const triggerAutoRefresh = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastAutoRefreshRef.current < 2500) return;
      lastAutoRefreshRef.current = now;
      refreshRepos();
    };

    window.addEventListener('focus', triggerAutoRefresh);
    document.addEventListener('visibilitychange', triggerAutoRefresh);
    return () => {
      window.removeEventListener('focus', triggerAutoRefresh);
      document.removeEventListener('visibilitychange', triggerAutoRefresh);
    };
  }, [user, reposLoaded, repos.length, refreshRepos]);

  useEffect(() => {
    setInput(token);
  }, [token]);

  useEffect(() => {
    try {
      const oauthErr = sessionStorage.getItem('spacepipe_oauth_error');
      if (oauthErr) {
        setError(oauthErr);
        sessionStorage.removeItem('spacepipe_oauth_error');
      }
    } catch {}
  }, []);

  // Auto-select the repository if the user has exactly 1 accessible repo and none is set yet
  useEffect(() => {
    if (!user || !reposLoaded || useCustomRepo) return;
    if (repos.length === 1 && !config.repoName.trim()) {
      const only = repos[0];
      onUpdateConfig({
        ownerName: only.owner,
        repoName: only.name,
      });
    }
  }, [user, reposLoaded, repos, config.repoName, useCustomRepo, onUpdateConfig]);

  const handleConnect = async () => {
    const trimmed = input.trim();
    if (!trimmed || connectingRef.current) return;
    const epoch = ++authEpochRef.current;
    connectingRef.current = true;
    setLoading(true);
    setError('');
    try {
      const u = await validateToken(trimmed);
      if (!mountedRef.current || epoch !== authEpochRef.current) return;
      clearAccessibleReposCache();
      onTokenChange(trimmed);
      onUserChange(u);
      saveToken(trimmed, null);
    } catch (e) {
      if (!mountedRef.current || epoch !== authEpochRef.current) return;
      setError((e as Error).message);
      onUserChange(null);
    } finally {
      if (epoch === authEpochRef.current) {
        connectingRef.current = false;
        if (mountedRef.current) setLoading(false);
      }
    }
  };

  const handleOAuthSignIn = (signup = false) => {
    if (redirecting) return;
    setError('');
    setRedirecting(true);
    window.location.href = signup ? '/api/auth/github/login?signup=1' : '/api/auth/github/login';
  };

  const handleDisconnect = () => {
    authEpochRef.current += 1;
    connectingRef.current = false;
    setLoading(false);
    void logoutGitHubSession();
    clearAccessibleReposCache();
    onTokenChange('');
    onUserChange(null);
    setUseCustomRepo(false);
    setError('');
    setInput('');
  };

  const storedTokenExists = hasStoredToken();
  const usingGitHubAppToken = isGitHubAppToken(token);
  const selectReposUrl = `https://github.com/apps/${encodeURIComponent(oauthStatus.appSlug)}/installations/new`;
  const createRepoUrl = 'https://github.com/new?name=my-spaces-archive&description=Automated+X+Spaces+archive+powered+by+SpacePipe';

  const currentFullName =
    config.ownerName.trim() && config.repoName.trim()
      ? `${config.ownerName.trim()}/${config.repoName.trim()}`
      : '';
  const matchingRepo = repos.find(
    r => r.full_name.toLowerCase() === currentFullName.toLowerCase()
  );
  const selectValue = useCustomRepo
    ? CUSTOM_REPO_OPTION
    : matchingRepo
      ? matchingRepo.full_name
      : currentFullName && reposLoaded && repos.length > 0
        ? CUSTOM_REPO_OPTION
        : '';

  const showManualInput =
    !usingGitHubAppToken &&
    (useCustomRepo ||
      (reposLoaded && repos.length === 0) ||
      Boolean(currentFullName && reposLoaded && !matchingRepo));

  const canProceedToDeploy = Boolean(config.ownerName.trim() && config.repoName.trim());

  const handleRepoDropdownChange = (value: string) => {
    if (value === CUSTOM_REPO_OPTION) {
      setUseCustomRepo(true);
      if (user && !config.ownerName.trim()) {
        onUpdateConfig({ ownerName: user.login });
      }
      return;
    }
    setUseCustomRepo(false);
    const chosen = repos.find(r => r.full_name === value);
    if (chosen) {
      onUpdateConfig({
        ownerName: chosen.owner,
        repoName: chosen.name,
      });
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-40 md:pb-28 max-w-3xl mx-auto w-full">
      <SetupProgressBar
        config={config}
        githubUser={user}
        activePage="github"
        onNavigate={onNavigate}
      />

      <div className="mb-6">
        <h2 className="text-2xl font-bold text-white mb-2">
          {user ? 'GitHub Connected — Choose Your Archive Repo' : 'Step 1: Connect Your GitHub Account'}
        </h2>
        <p className="text-slate-400 text-sm leading-relaxed">
          {user
            ? 'Your GitHub account is linked. Pick which repository will store your archived Spaces and podcast feed, then install the pipeline in one click.'
            : 'SpacePipe saves your recorded Spaces, transcripts, and podcast feed inside your own free GitHub account. When you click Sign in with GitHub, GitHub will ask you to approve SpacePipe and bring you right back here.'}
        </p>
      </div>

      {user ? (
        <div className="space-y-6">
          {/* Step 1 Celebration Banner */}
          <div className="flex items-center gap-4 p-4 sm:p-5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl flex-wrap">
            <img
              src={user.avatar_url}
              alt={user.login}
              referrerPolicy="no-referrer"
              className="w-11 h-11 rounded-full ring-2 ring-emerald-500/50 shrink-0"
            />
            <div className="flex-1 min-w-[180px]">
              <div className="flex items-center gap-2">
                <CheckCircle size={15} className="text-emerald-400 shrink-0" />
                <span className="text-sm font-semibold text-emerald-300">
                  You&apos;re signed in as @{user.login} — Step 1 of 4 complete!
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-0.5">
                {user.name ? `${user.name} · ` : ''}
                {storedTokenExists
                  ? 'Session saved in this browser. Disconnect anytime.'
                  : 'Connected for this session.'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleDisconnect}
              className="flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-rose-300 bg-slate-900/80 hover:bg-rose-500/15 border border-slate-700 hover:border-rose-500/40 rounded-lg transition-colors cursor-pointer"
              title="Disconnect and remove saved token from this browser"
            >
              <LogOut size={13} />
              Disconnect
            </button>
          </div>

          {/* Fast-Track Install Banner (when a repo is already detected/selected and not yet installed) */}
          {canProceedToDeploy && !status.isSetupComplete && onNavigate && (
            <div
              data-component="step2-fast-track-install"
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 sm:p-5 bg-indigo-950/35 border border-indigo-500/40 rounded-xl"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-bold text-white break-words">
                  Ready to install into <span className="font-mono text-indigo-300 break-all">{config.ownerName.trim()}/{config.repoName.trim()}</span>
                </p>
                <p className="text-xs text-slate-300">
                  We detected your archive repository. Jump straight into 1-click install, or change repos below.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('deploy')}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] bg-indigo-600 hover:bg-indigo-500 text-white text-xs sm:text-sm font-bold rounded-xl shadow-lg shadow-indigo-600/25 transition-colors cursor-pointer shrink-0"
              >
                <Rocket size={15} />
                <span>Install Now</span>
                <ArrowRight size={15} />
              </button>
            </div>
          )}

          {/* Step 2: Pick Your Archive Repo (Right Here in Flow) */}
          <section
            data-component="step2-repo-picker"
            className="p-5 sm:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-5"
          >
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="flex items-start gap-3">
                <div className="w-7 h-7 rounded-full bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 flex items-center justify-center text-xs font-bold shrink-0 mt-0.5">
                  {status.step2Done ? <CheckCircle size={15} className="text-emerald-400" /> : '2'}
                </div>
                <div>
                  <h3 className="text-base font-semibold text-white">
                    Step 2: Pick Your Archive Repository
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                    Choose the GitHub folder where your archived Spaces, transcripts, and podcast RSS feed will live.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={refreshRepos}
                disabled={reposLoading}
                aria-busy={reposLoading}
                className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
              >
                <RefreshCw size={12} className={reposLoading ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{reposLoading ? 'Checking…' : 'Refresh Repo List'}</span>
              </button>
            </div>

            {reposLoading && !reposLoaded && (
              <div role="status" className="flex items-center gap-2.5 p-3.5 bg-slate-950/70 border border-slate-800 rounded-lg text-xs text-slate-300">
                <Loader size={14} className="animate-spin text-indigo-400 shrink-0" aria-hidden="true" />
                <span>Looking up repositories your GitHub account has shared with SpacePipe…</span>
              </div>
            )}

            {reposError && (
              <div
                role="alert"
                className="flex items-start gap-2 p-3 bg-rose-500/10 border border-rose-500/30 rounded-lg text-xs text-rose-300"
              >
                <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                <span className="min-w-0 break-words">{reposError}</span>
              </div>
            )}

            {/* Case A: 0 accessible repositories */}
            {reposLoaded && repos.length === 0 && (
              <div className="p-4 bg-indigo-950/25 border border-indigo-500/30 rounded-xl space-y-3">
                <p className="text-sm font-semibold text-white">
                  Next: Create or approve the repository SpacePipe can use
                </p>
                <p className="text-xs text-slate-300 leading-relaxed">
                  For your safety, GitHub only lets SpacePipe write to repositories you explicitly approve (otherwise Step 3 will be blocked by GitHub).
                </p>
                <ol className="text-xs text-slate-300 space-y-1.5 list-decimal pl-4 leading-relaxed">
                  <li>
                    <strong className="text-white">Need a fresh archive folder?</strong> Tap <strong>Create Blank Repo</strong> below (we pre-fill <code className="bg-slate-800 px-1 rounded text-indigo-300">my-spaces-archive</code> for you — just tap <em>Create repository</em> on GitHub).
                  </li>
                  <li>
                    <strong className="text-white">Approve SpacePipe:</strong> Tap <strong>Approve Repo on GitHub</strong>, choose that repository (or an existing one), and save. As soon as you switch back to this tab, SpacePipe automatically detects it and unlocks Step 3!
                  </li>
                </ol>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <a
                    href={createRepoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-semibold transition-colors"
                  >
                    <FolderGit2 size={14} className="text-indigo-400" />
                    <span>1. Create Blank Repo</span>
                    <ExternalLink size={12} />
                  </a>
                  <a
                    href={selectReposUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors"
                  >
                    <ShieldCheck size={14} />
                    <span>2. Approve Repo on GitHub</span>
                    <ExternalLink size={12} />
                  </a>
                  <button
                    type="button"
                    onClick={refreshRepos}
                    disabled={reposLoading}
                    aria-busy={reposLoading}
                    className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                    title="SpacePipe checks automatically when you return to this tab — click here anytime to check manually"
                  >
                    <RefreshCw size={13} className={reposLoading ? 'animate-spin text-emerald-400' : 'text-emerald-400'} aria-hidden="true" />
                    <span>{reposLoading ? 'Checking…' : 'Check Now'}</span>
                  </button>
                </div>
                <p className="text-[11px] text-emerald-300/80">
                  Auto-detect is on — just switch back to this tab after approving on GitHub.
                </p>
              </div>
            )}

            {/* Case B: 1+ accessible repositories */}
            {repos.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label htmlFor="github-connect-repo-select" className="text-xs font-semibold text-slate-300">
                    Approved Archive Repository
                  </label>
                  {oauthStatus.configured && (
                    <a
                      href={selectReposUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 min-h-[32px] sm:min-h-0 py-1 sm:py-0 text-[11px] text-indigo-400 hover:text-indigo-300 transition-colors"
                    >
                      <span>Approve another repo on GitHub</span>
                      <ExternalLink size={11} />
                    </a>
                  )}
                </div>
                <select
                  id="github-connect-repo-select"
                  value={selectValue}
                  onChange={e => handleRepoDropdownChange(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors cursor-pointer"
                >
                  <option value="">Choose a repository…</option>
                  {repos.map(r => (
                    <option key={r.full_name} value={r.full_name}>
                      {r.full_name} {r.isPrivate ? '(Private)' : '(Public)'}
                    </option>
                  ))}
                  {!usingGitHubAppToken && (
                    <option value={CUSTOM_REPO_OPTION}>+ Create or type a new repository name…</option>
                  )}
                </select>
                {matchingRepo && (
                  <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-200 leading-relaxed">
                    <strong className="text-emerald-300">Where did this repo come from?</strong>{' '}
                    <span className="font-mono text-white">{matchingRepo.full_name}</span> was automatically detected from your GitHub account (or starter repository created during signup) and pre-selected for you to approve. SpacePipe will only write inside this repository — or you can pick a different one above anytime.
                  </div>
                )}
              </div>
            )}

            {/* Manual repo name input (shown when 0 repos or custom option selected) */}
            {showManualInput && (
              <div className="space-y-2 pt-1">
                <label htmlFor="github-connect-custom-repo" className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                  <FolderGit2 size={13} className="text-slate-400" />
                  <span>
                    {repos.length > 0 ? 'New or custom repository name' : 'Or type a repository name to create'}
                  </span>
                </label>
                <div className="flex items-center rounded-lg bg-slate-950 border border-slate-700 focus-within:border-indigo-500 overflow-hidden transition-colors">
                  <span className="px-3 py-2.5 text-xs font-mono text-slate-400 bg-slate-900/90 border-r border-slate-800 shrink-0">
                    {config.ownerName.trim() || user.login}/
                  </span>
                  <input
                    id="github-connect-custom-repo"
                    type="text"
                    spellCheck={false}
                    value={config.repoName}
                    onChange={e =>
                      onUpdateConfig({
                        ownerName: config.ownerName.trim() || user.login,
                        repoName: e.target.value,
                      })
                    }
                    placeholder="my-spaces-archive"
                    autoComplete="off"
                    className="flex-1 min-h-[44px] sm:min-h-0 bg-transparent px-3 py-2.5 text-sm text-white font-mono placeholder:text-slate-500 focus:outline-none min-w-0"
                  />
                </div>
                <p className="text-[11px] text-slate-500">
                  If this folder doesn&apos;t exist yet and your token allows creating repos, Step 3 will create it for you.
                </p>
              </div>
            )}

            {/* Optional quick Podcast / Archive Name */}
            <div className="space-y-1.5 pt-2 border-t border-slate-800/80">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label htmlFor="github-connect-podcast-title" className="text-xs font-semibold text-slate-300">
                  Podcast / Archive Name <span className="text-slate-500 font-normal">(optional)</span>
                </label>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('config')}
                    className="inline-flex items-center gap-1 min-h-[32px] sm:min-h-0 py-1 sm:py-0 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer"
                  >
                    <Settings size={11} />
                    <span>More settings in Configuration</span>
                  </button>
                )}
              </div>
              <input
                id="github-connect-podcast-title"
                type="text"
                value={config.podcastTitle}
                onChange={e => onUpdateConfig({ podcastTitle: e.target.value })}
                placeholder="My Spaces Archive"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
              />
            </div>

            {/* Single unmistakable primary next-step CTA */}
            {onNavigate && (
              <div className="pt-2 space-y-2">
                {status.isSetupComplete ? (
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => onNavigate('dashboard')}
                      className="flex-1 min-w-[180px] inline-flex items-center justify-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-lg transition-colors cursor-pointer"
                    >
                      <span>Open Command Center</span>
                      <ArrowRight size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('deploy')}
                      className="inline-flex items-center justify-center gap-1.5 px-4 py-3 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                    >
                      <span>Re-sync Pipeline Files</span>
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={!canProceedToDeploy}
                      onClick={() => onNavigate('deploy')}
                      className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white text-sm font-semibold rounded-lg shadow-lg transition-colors cursor-pointer"
                    >
                      <span>Continue to Step 3: Install Pipeline</span>
                      <ArrowRight size={16} />
                    </button>
                    {!canProceedToDeploy && (
                      <p className="text-[11px] text-slate-400 text-center">
                        Select or enter a repository name above to continue.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Option 1: 1-Click Scoped GitHub App Sign-In (Front and Center, Above the Fold) */}
          {(demoMode || __PUBLIC_BUILD__ || oauthStatus.configured) && (
            <div className="p-5 sm:p-6 bg-indigo-950/30 border border-indigo-500/40 rounded-xl space-y-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldCheck size={15} className="text-emerald-400" />
                  <span className="text-xs font-semibold text-indigo-300">
                    Recommended · Easiest Way
                  </span>
                </div>
                <h3 className="text-lg font-bold text-white">1-Click Sign in with GitHub</h3>
                <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                  Approve the SpacePipe GitHub App for one repository and you&apos;ll land right back here automatically for Step 2.
                </p>
              </div>

              {error && oauthStatus.configured && (
                <div
                  role="alert"
                  className="flex items-start gap-2 p-3 bg-rose-500/10 border border-rose-500/30 rounded-lg text-rose-300 text-xs"
                >
                  <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="min-w-0 break-words">{error}</span>
                </div>
              )}

              <button
                type="button"
                onClick={() => handleOAuthSignIn(false)}
                disabled={!oauthStatus.configured || redirecting}
                aria-busy={redirecting}
                className="w-full min-h-[52px] flex items-center justify-center gap-2.5 px-5 py-3.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-400 disabled:border disabled:border-slate-700 disabled:cursor-not-allowed text-white text-base font-bold rounded-xl shadow-lg shadow-indigo-600/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 transition-all cursor-pointer"
              >
                <Github size={19} aria-hidden="true" />
                <span>
                  {redirecting
                    ? 'Redirecting to GitHub…'
                    : oauthStatus.configured
                      ? 'Sign in with GitHub'
                      : oauthStatus.checked
                        ? '1-Click Sign-In Unavailable Here (Use Token Below)'
                        : 'Checking GitHub Sign-In…'}
                </span>
                {oauthStatus.configured && !redirecting && <ArrowRight size={17} aria-hidden="true" />}
              </button>

              {/* Dedicated Guided Signup Path for Brand-New GitHub Users */}
              <div className="pt-1 border-t border-indigo-500/20 space-y-2.5">
                <button
                  type="button"
                  onClick={() => setShowNewToGitHub(v => !v)}
                  aria-expanded={showNewToGitHub}
                  aria-controls="new-to-github-panel"
                  className="w-full min-h-[40px] sm:min-h-0 flex items-center justify-between gap-2 rounded text-xs font-medium text-emerald-300 hover:text-emerald-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 transition-colors cursor-pointer py-1.5 sm:py-1"
                >
                  <span>New to GitHub? Create a free account in 60 seconds</span>
                  <ChevronDown
                    size={15}
                    className={`shrink-0 transition-transform ${showNewToGitHub ? 'rotate-180' : ''}`}
                    aria-hidden="true"
                  />
                </button>

                {showNewToGitHub && (
                  <div id="new-to-github-panel" className="p-3.5 rounded-lg bg-slate-950/75 border border-emerald-500/25 space-y-3">
                    <p className="text-xs font-semibold text-white">
                      Here&apos;s what GitHub will ask for (100% free, no credit card):
                    </p>
                    <ol className="space-y-1.5 text-xs text-slate-300 list-decimal pl-4 leading-relaxed">
                      <li>
                        Enter your <strong className="text-white">email</strong>, pick a <strong className="text-white">password</strong>, and choose a <strong className="text-white">username</strong>.
                      </li>
                      <li>
                        Enter the <strong className="text-white">verification code</strong> GitHub emails you <span className="text-slate-400">(click &ldquo;Skip&rdquo; on any survey questions)</span>.
                      </li>
                      <li>
                        Click <strong className="text-white">Authorize SpacePipe</strong> — GitHub brings you right back here automatically for Step 2!
                      </li>
                    </ol>
                    {oauthStatus.configured ? (
                      <button
                        type="button"
                        disabled={redirecting}
                        aria-busy={redirecting}
                        onClick={() => handleOAuthSignIn(true)}
                        className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 disabled:cursor-not-allowed text-white text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 transition-colors cursor-pointer"
                      >
                        <Github size={16} aria-hidden="true" />
                        <span>{redirecting ? 'Redirecting to GitHub…' : 'Create Free GitHub Account'}</span>
                        {!redirecting && <ArrowRight size={15} aria-hidden="true" />}
                      </button>
                    ) : (
                      <a
                        href="https://github.com/signup"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition-colors"
                      >
                        <Github size={16} />
                        <span>Create Free GitHub Account on GitHub</span>
                        <ExternalLink size={14} />
                      </a>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Compact Collapsible Pre-Setup Checklist (Never pushes Sign-In below the fold) */}
          <section
            data-component="pre-setup-checklist"
            className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden"
          >
            <button
              type="button"
              onClick={() => setShowChecklist(v => !v)}
              aria-expanded={showChecklist}
              aria-controls="pre-setup-checklist-panel"
              className="w-full flex items-center justify-between gap-3 p-4 text-left hover:bg-slate-800/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400 transition-colors cursor-pointer"
            >
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white">What you&apos;ll need (2 min, no coding)</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Just a free GitHub account—plus an optional Public X List if you want zero-cookie Auto-Watch.
                </p>
              </div>
              <ChevronDown
                size={16}
                className={`text-slate-400 shrink-0 transition-transform ${showChecklist ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>
            {showChecklist && (
              <ol id="pre-setup-checklist-panel" className="px-4 pb-4 pt-1 space-y-2.5 text-xs text-slate-300 leading-relaxed border-t border-slate-800/80">
                <li className="flex items-start gap-2.5 pt-2">
                  <span className="w-5 h-5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/35 flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5">1</span>
                  <span>
                    <strong className="text-white">A free GitHub account (required):</strong>{' '}
                    GitHub hosts your audio archive, transcripts, and podcast RSS feed for free. After signing in, you&apos;ll approve one archive repository.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5">2</span>
                  <span>
                    <strong className="text-white">Optional — Public X List for hands-free Auto-Watch (~30 sec):</strong>{' '}
                    On X, go to <strong>Lists → New List → leave Private OFF</strong>, add your favorite hosts, and paste the link in Step 3 for zero-cookie Auto-Watch. <em>(Or skip and paste Space links manually anytime.)</em>
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-slate-800 text-slate-300 border border-slate-700 flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5">3</span>
                  <span>
                    <strong className="text-white">1-Click Install:</strong>{' '}
                    Step 3 copies the automated downloader and podcast feed straight into your approved repo—then you&apos;re ready to archive your first Space.
                  </span>
                </li>
              </ol>
            )}
          </section>

          {/* Option 2: Fine-Grained Personal Access Token (Collapsed when 1-Click OAuth is active) */}
          <section className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowTokenSection(v => !v)}
              aria-expanded={showTokenSection}
              aria-controls="github-token-section-panel"
              className="w-full flex items-center justify-between gap-3 p-4 sm:p-5 text-left hover:bg-slate-800/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                <KeyRound size={15} className="text-slate-400 shrink-0" aria-hidden="true" />
                <span className="text-sm font-semibold text-slate-200">
                  {demoMode || __PUBLIC_BUILD__
                    ? 'Or Connect With a Personal Access Token (Advanced)'
                    : 'Connect With a Personal Access Token'}
                </span>
              </div>
              <ChevronDown
                size={16}
                className={`text-slate-400 shrink-0 transition-transform ${showTokenSection ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>

            {showTokenSection && (
              <div id="github-token-section-panel" className="px-4 sm:px-5 pb-5 pt-1 space-y-4 border-t border-slate-800/80">
                <div className="space-y-2 pt-3">
                  <input
                    type="password"
                    aria-label="GitHub Personal Access Token"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={Boolean(error && !oauthStatus.configured)}
                    aria-describedby={error && !oauthStatus.configured ? 'github-token-error' : undefined}
                    value={input}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleConnect();
                      }
                    }}
                    placeholder="github_pat_xxxxxxxxxxxxxxxxxxxx"
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white font-mono focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
                  />
                  {error && !oauthStatus.configured && (
                    <div id="github-token-error" role="alert" className="flex items-start gap-2 text-rose-400 text-xs">
                      <AlertCircle size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
                      <span className="min-w-0 break-words">{error}</span>
                    </div>
                  )}
                </div>

                <p className="text-xs text-slate-400">
                  Tokens stay in your browser&apos;s local storage and talk directly to GitHub—never saved on our servers.
                </p>

                <button
                  type="button"
                  onClick={handleConnect}
                  disabled={!input.trim() || loading}
                  aria-busy={loading}
                  className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                >
                  {loading ? <Loader size={16} className="animate-spin" aria-hidden="true" /> : <Github size={16} aria-hidden="true" />}
                  {loading ? 'Connecting…' : 'Connect With Token'}
                </button>

                <div className="pt-3 border-t border-slate-800/80 space-y-2">
                  <p className="text-xs font-medium text-slate-300">Need a single-repo token? 4 quick steps:</p>
                  <ol className="text-xs text-slate-400 space-y-1.5 list-none">
                    <li className="flex gap-2.5"><span className="text-indigo-400 font-bold">1.</span> Open GitHub Fine-Grained Personal Access Tokens</li>
                    <li className="flex gap-2.5"><span className="text-indigo-400 font-bold">2.</span> Under Repository access, pick <strong className="text-slate-200">Only select repositories</strong> and choose your archive repo</li>
                    <li className="flex gap-2.5"><span className="text-indigo-400 font-bold">3.</span> Enable Repository permissions: <code className="bg-slate-800 px-1 rounded text-slate-300">Actions</code>, <code className="bg-slate-800 px-1 rounded text-slate-300">Contents</code>, <code className="bg-slate-800 px-1 rounded text-slate-300">Pages</code>, <code className="bg-slate-800 px-1 rounded text-slate-300">Workflows</code> (Read &amp; Write)</li>
                    <li className="flex gap-2.5"><span className="text-indigo-400 font-bold">4.</span> Copy and paste the token above</li>
                  </ol>
                  <a
                    href="https://github.com/settings/personal-access-tokens/new"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs text-indigo-400 hover:text-indigo-300 transition-colors pt-1"
                  >
                    <ExternalLink size={12} />
                    Create a Fine-Grained Token on GitHub
                  </a>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};

export default GitHubConnect;
