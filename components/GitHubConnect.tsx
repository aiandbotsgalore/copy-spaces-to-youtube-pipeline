import React, { useState, useEffect } from 'react';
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
} from 'lucide-react';
import { EnhancedConfig, GitHubUser } from '../types';
import { validateToken, isGitHubAppToken } from '../utils/github';
import { saveToken, hasStoredToken, logoutGitHubSession } from '../utils/storage';
import { isPublicDemoMode } from '../utils/demoMode';
import { clearAccessibleReposCache, useAccessibleRepos } from '../hooks/useAccessibleRepos';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';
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

interface OAuthStatus {
  checked: boolean;
  configured: boolean;
  appSlug: string;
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
  const [oauthStatus, setOauthStatus] = useState<OAuthStatus>({
    checked: false,
    configured: false,
    appSlug: 'spacepipe',
  });
  const demoMode = isPublicDemoMode();
  const status = useOnboardingStatus(config, user);

  const {
    repos,
    loading: reposLoading,
    loaded: reposLoaded,
    error: reposError,
    refresh: refreshRepos,
  } = useAccessibleRepos(user ? token : '');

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

    let cancelled = false;
    fetch('/api/auth/github/status', { cache: 'no-store' })
      .then(async res => {
        if (!res.ok) return null;
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('application/json')) return null;
        return res.json();
      })
      .then((data: { configured?: boolean; appSlug?: string } | null) => {
        if (cancelled) return;
        setOauthStatus({
          checked: true,
          configured: Boolean(data?.configured),
          appSlug: data?.appSlug || 'spacepipe',
        });
      })
      .catch(() => {
        if (!cancelled) {
          setOauthStatus(prev => ({ ...prev, checked: true, configured: false }));
        }
      });

    return () => {
      cancelled = true;
    };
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
    if (!input.trim()) return;
    setLoading(true);
    setError('');
    try {
      const u = await validateToken(input.trim());
      clearAccessibleReposCache();
      onTokenChange(input.trim());
      onUserChange(u);
      saveToken(input.trim(), null);
    } catch (e) {
      setError((e as Error).message);
      onUserChange(null);
    } finally {
      setLoading(false);
    }
  };

  const handleOAuthSignIn = () => {
    setError('');
    window.location.href = '/api/auth/github/login';
  };

  const handleDisconnect = () => {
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
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-28 max-w-3xl mx-auto w-full">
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
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-rose-300 bg-slate-900/80 hover:bg-rose-500/15 border border-slate-700 hover:border-rose-500/40 rounded-lg transition-colors cursor-pointer"
              title="Disconnect and remove saved token from this browser"
            >
              <LogOut size={13} />
              Disconnect
            </button>
          </div>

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
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <RefreshCw size={12} className={reposLoading ? 'animate-spin' : ''} />
                <span>{reposLoading ? 'Checking…' : 'Refresh Repo List'}</span>
              </button>
            </div>

            {reposLoading && !reposLoaded && (
              <div className="flex items-center gap-2.5 p-3.5 bg-slate-950/70 border border-slate-800 rounded-lg text-xs text-slate-300">
                <Loader size={14} className="animate-spin text-indigo-400 shrink-0" />
                <span>Looking up repositories your GitHub account has shared with SpacePipe…</span>
              </div>
            )}

            {reposError && (
              <div className="flex items-center gap-2 p-3 bg-rose-500/10 border border-rose-500/30 rounded-lg text-xs text-rose-300">
                <AlertCircle size={14} className="shrink-0" />
                <span>{reposError}</span>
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
                    <strong className="text-white">Approve SpacePipe:</strong> Tap <strong>Approve Repo on GitHub</strong>, choose that repository (or an existing one), and save.
                  </li>
                  <li>
                    Come back here and tap <strong>Refresh Repo List</strong> — your approved repo will appear automatically.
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
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold transition-colors cursor-pointer"
                  >
                    <RefreshCw size={13} className={reposLoading ? 'animate-spin' : ''} />
                    <span>3. Refresh Repo List</span>
                  </button>
                </div>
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
                      className="inline-flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300 transition-colors"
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
                    value={config.repoName}
                    onChange={e =>
                      onUpdateConfig({
                        ownerName: config.ownerName.trim() || user.login,
                        repoName: e.target.value,
                      })
                    }
                    placeholder="my-spaces-archive"
                    autoComplete="off"
                    className="flex-1 bg-transparent px-3 py-2.5 text-sm text-white font-mono placeholder:text-slate-500 focus:outline-none min-w-0"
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
                    className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer"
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
                      className="flex-1 inline-flex items-center justify-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-lg transition-colors cursor-pointer"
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
        <div className="space-y-6">
          {/* Before You Begin Checklist (Prepares users ahead of time for Steps 1–3) */}
          <section
            data-component="pre-setup-checklist"
            className="p-4 sm:p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-3"
          >
            <div>
              <h3 className="text-sm font-semibold text-white">Before You Begin — 2-Minute Checklist</h3>
              <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                Here is everything you&apos;ll need and what to expect during setup — no coding required:
              </p>
            </div>
            <ol className="space-y-2.5 text-xs text-slate-300 leading-relaxed">
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/35 flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5">1</span>
                <span>
                  <strong className="text-white">A free GitHub account (required):</strong>{' '}
                  GitHub hosts your audio archive, transcripts, and podcast RSS feed for free. After signing in, you&apos;ll review and approve an archive repository (either an existing one or a fresh starter repo).
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5">2</span>
                <span>
                  <strong className="text-white">Optional: A Public X List for hands-free Auto-Watch (~30 sec):</strong>{' '}
                  If you want SpacePipe to automatically spot and record new Spaces from your favorite hosts <em>without</em> X login cookies, create a Public List on X ahead of time: open X → <strong>Lists</strong> → <strong>New List</strong> → leave <strong>Private OFF</strong> → add the accounts you follow → copy the link for Step 3. <em>(You can skip this and paste individual Space links manually anytime.)</em>
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-slate-800 text-slate-300 border border-slate-700 flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5">3</span>
                <span>
                  <strong className="text-white">1-Click Install:</strong>{' '}
                  In Step 3, SpacePipe copies the automated downloader and podcast feed straight into your approved repo — then you&apos;re ready to archive your first Space!
                </span>
              </li>
            </ol>
          </section>

          {/* Option 1: 1-Click Scoped GitHub App Sign-In */}
          {(demoMode || __PUBLIC_BUILD__ || oauthStatus.configured) && (
            <div className="p-5 bg-indigo-950/25 border border-indigo-500/30 rounded-xl space-y-3.5">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldCheck size={15} className="text-emerald-400" />
                  <span className="text-xs font-semibold text-indigo-300">
                    Recommended · Easiest Way
                  </span>
                </div>
                <h3 className="text-base font-semibold text-white">1-Click Sign in with GitHub</h3>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Sign in with the SpacePipe GitHub App. You choose the exact repository SpacePipe can access, and you&apos;ll return right here automatically to pick it.
                </p>
              </div>

              <button
                type="button"
                onClick={handleOAuthSignIn}
                disabled={!oauthStatus.configured}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-400 disabled:border disabled:border-slate-700 disabled:cursor-not-allowed text-white text-sm font-semibold rounded-lg transition-colors cursor-pointer"
              >
                <Github size={16} />
                <span>
                  {oauthStatus.configured
                    ? 'Sign in with GitHub'
                    : oauthStatus.checked
                      ? '1-Click Sign-In Pending GitHub App Credentials (Use Token Below)'
                      : 'Checking GitHub App Sign-In…'}
                </span>
              </button>
            </div>
          )}

          {/* Option 2: Fine-Grained Personal Access Token */}
          <div className="p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
            <div className="space-y-2">
              <label className="text-xs font-semibold text-slate-300">
                {demoMode || __PUBLIC_BUILD__
                  ? 'Or Connect With a GitHub Personal Access Token'
                  : 'Personal Access Token'}
              </label>
              <input
                type="password"
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleConnect()}
                placeholder="github_pat_xxxxxxxxxxxxxxxxxxxx"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white font-mono focus:outline-none focus:border-indigo-500 transition-colors"
              />
              {error && (
                <div className="flex items-center gap-2 text-rose-400 text-xs">
                  <AlertCircle size={13} />
                  <span>{error}</span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 p-2.5 bg-indigo-500/10 border border-indigo-500/20 rounded-lg">
              <KeyRound size={13} className="text-indigo-400 flex-shrink-0" />
              <p className="text-xs text-indigo-300">
                Tokens stay in your browser&apos;s local storage and talk directly to GitHub—never saved on our servers.
              </p>
            </div>

            <button
              type="button"
              onClick={handleConnect}
              disabled={!input.trim() || loading}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg transition-colors cursor-pointer"
            >
              {loading ? <Loader size={16} className="animate-spin" /> : <Github size={16} />}
              {loading ? 'Connecting…' : 'Connect With Token'}
            </button>
          </div>

          <div className="p-4 bg-slate-900/50 border border-slate-800 rounded-xl space-y-3">
            <p className="text-sm font-medium text-slate-300">Need a token? Create a single-repo token in 4 quick steps:</p>
            <ol className="text-xs text-slate-400 space-y-2 list-none">
              <li className="flex gap-3"><span className="text-indigo-400 font-bold">1.</span> Open GitHub Fine-Grained Personal Access Tokens</li>
              <li className="flex gap-3"><span className="text-indigo-400 font-bold">2.</span> Under Repository access, pick <strong className="text-slate-200">Only select repositories</strong> and choose your archive repo</li>
              <li className="flex gap-3"><span className="text-indigo-400 font-bold">3.</span> Enable Repository permissions: <code className="bg-slate-800 px-1 rounded text-slate-300">Actions</code>, <code className="bg-slate-800 px-1 rounded text-slate-300">Contents</code>, <code className="bg-slate-800 px-1 rounded text-slate-300">Pages</code>, <code className="bg-slate-800 px-1 rounded text-slate-300">Workflows</code> (Read &amp; Write)</li>
              <li className="flex gap-3"><span className="text-indigo-400 font-bold">4.</span> Copy and paste the token above</li>
            </ol>
            <a
              href="https://github.com/settings/personal-access-tokens/new"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs text-indigo-400 hover:text-indigo-300 transition-colors mt-2"
            >
              <ExternalLink size={12} />
              Create a Fine-Grained Token on GitHub
            </a>
          </div>
        </div>
      )}
    </div>
  );
};

export default GitHubConnect;
