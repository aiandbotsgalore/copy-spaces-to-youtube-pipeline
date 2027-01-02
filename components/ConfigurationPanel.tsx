import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Archive, AlertCircle, CheckCircle2, Bookmark, Github, Mic2, BookOpen, Zap, FolderGit2, Rocket, RotateCcw, RefreshCw, ArrowRight, Rss, Cloud
} from 'lucide-react';
import { GitHubUser } from '../types';
import { useConfig } from '../contexts/ConfigContext';
import { useCloudAuth } from '../contexts/AuthContext';
import { deleteCloudAccount, updateCloudSettings } from '../utils/cloudApi';
import { AccountStorageBar } from './AccountStorageBar';
import { isPublicDemoMode } from '../utils/demoMode';
import { shouldShowSelfHostGenerator } from '../utils/publicNav';
import { useAccessibleRepos } from '../hooks/useAccessibleRepos';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';
import SetupProgressBar from './SetupProgressBar';
import ArtworkUpload from './ArtworkUpload';

interface ConfigurationPanelProps {
  githubUser?: GitHubUser | null;
  onNavigate: (panel: string) => void;
  onExportZip: () => void;
  isExportingZip: boolean;
}

export const ConfigurationPanel: React.FC<ConfigurationPanelProps> = ({
  githubUser,
  onNavigate,
  onExportZip,
  isExportingZip,
}) => {
  const {
    config,
    updateConfig,
    resetConfig,
    validationErrors,
    profiles,
    activeProfileId,
    saveCurrentAsProfile,
    loadProfile,
    deleteProfile,
  } = useConfig();

  const [newProfileName, setNewProfileName] = useState('');
  const [cloudSlug, setCloudSlug] = useState<string | null>(null);
  const [cloudMsg, setCloudMsg] = useState('');
  const [cloudMsgTone, setCloudMsgTone] = useState<'ok' | 'err'>('ok');
  const [savingCloud, setSavingCloud] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const mountedRef = useRef(true);
  const savingCloudRef = useRef(false);
  const accountEpochRef = useRef(0);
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
  const demoMode = useMemo(() => isPublicDemoMode(), []);
  const {
    cloudUser,
    cloudFeeds,
    cloudAuthConfigured,
    openAuthModal,
    refreshSession,
    logoutCloud,
    advancedGitHubEnabled,
    setAdvancedGitHubEnabled,
  } = useCloudAuth();
  const cloudUserId = cloudUser?.id ?? null;
  useEffect(() => {
    accountEpochRef.current += 1;
    savingCloudRef.current = false;
    setCloudSlug(null);
    setCloudMsg('');
    setCloudMsgTone('ok');
    setSavingCloud(false);
    setRedirecting(false);
  }, [cloudUserId]);
  const showSelfHostGenerator = shouldShowSelfHostGenerator(
    demoMode,
    advancedGitHubEnabled,
    Boolean(githubUser),
  );
  const onboarding = useOnboardingStatus(config, githubUser, undefined, cloudUser);
  const {
    repos,
    loading: reposLoading,
    refresh: refreshRepos,
  } = useAccessibleRepos(config.githubToken);

  const currentRepoFullName =
    config.ownerName.trim() && config.repoName.trim()
      ? `${config.ownerName.trim()}/${config.repoName.trim()}`
      : '';
  const selectedAccessibleRepo = repos.find(
    r => r.full_name.toLowerCase() === currentRepoFullName.toLowerCase()
  );

  const handleInput = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    updateConfig({ [name]: value });
  };

  const handleSaveCloudSlug = async () => {
    if (!cloudUser || savingCloudRef.current) return;
    const slugClean = (cloudSlug ?? cloudUser.feedSlug).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slugClean)) {
      setCloudMsgTone('err');
      setCloudMsg('Feed link name must be 3–40 lowercase letters, numbers, or hyphens.');
      return;
    }
    const epoch = accountEpochRef.current;
    savingCloudRef.current = true;
    setSavingCloud(true);
    setCloudMsg('');
    try {
      await updateCloudSettings({ feedSlug: slugClean });
      if (!mountedRef.current || epoch !== accountEpochRef.current) return;
      await refreshSession();
      if (!mountedRef.current || epoch !== accountEpochRef.current) return;
      setCloudSlug(null);
      setCloudMsgTone('ok');
      setCloudMsg('Saved! Existing episode audio links keep working even if you rename your feed link.');
    } catch (e) {
      if (!mountedRef.current || epoch !== accountEpochRef.current) return;
      setCloudMsgTone('err');
      setCloudMsg((e as Error).message || 'Could not save feed link right now.');
    } finally {
      if (epoch === accountEpochRef.current) {
        savingCloudRef.current = false;
        if (mountedRef.current) setSavingCloud(false);
      }
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-40 md:pb-28 max-w-4xl mx-auto w-full">
      <SetupProgressBar
        config={config}
        githubUser={githubUser}
        activePage="config"
        onNavigate={onNavigate}
      />

      {demoMode && (
        <div className="mb-6 space-y-4">
          <div>
            <h2 className="text-2xl font-bold text-white mb-1.5">Account &amp; Settings</h2>
            <p className="text-slate-400 text-sm">
              Manage your SpacePipe Cloud account and podcast feed link, or enable the optional self-hosted GitHub generator.
            </p>
          </div>
          {cloudUser ? (
            <>
              <AccountStorageBar
                key={cloudUser.id}
                user={cloudUser}
                feeds={cloudFeeds}
                onLogout={() => { void logoutCloud(); }}
                onDeleteAccount={async () => {
                  await deleteCloudAccount();
                  await refreshSession();
                }}
              />
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <h3 className="text-sm font-semibold text-white">Cloud Podcast Feed Link</h3>
                  <button
                    type="button"
                    onClick={() => onNavigate('rss-preview')}
                    className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 py-1.5 sm:py-0 rounded-md text-xs font-medium text-indigo-300 hover:text-indigo-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                  >
                    <Rss size={13} aria-hidden="true" />
                    <span>Open Podcast Feeds</span>
                  </button>
                </div>
                <label htmlFor="cloud-feed-slug-input" className="block text-[11px] text-slate-400">
                  Custom feed link slug (edit show title, author, and description inside Podcast Feeds)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="cloud-feed-slug-input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={Boolean(cloudMsg && cloudMsgTone === 'err')}
                    aria-describedby={cloudMsg ? 'cloud-feed-slug-msg' : undefined}
                    value={cloudSlug ?? cloudUser.feedSlug}
                    onChange={e => setCloudSlug(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSaveCloudSlug();
                      }
                    }}
                    placeholder="my-spaces-slug"
                    className="flex-1 min-h-[44px] sm:min-h-0 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-400 focus-visible:ring-2 focus-visible:ring-indigo-500/40"
                  />
                  <button
                    type="button"
                    disabled={savingCloud}
                    aria-busy={savingCloud}
                    onClick={() => { void handleSaveCloudSlug(); }}
                    className="min-h-[44px] sm:min-h-0 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 cursor-pointer"
                  >
                    {savingCloud ? 'Saving…' : 'Save Feed Link'}
                  </button>
                </div>
                {cloudMsg && (
                  <p
                    id="cloud-feed-slug-msg"
                    role={cloudMsgTone === 'err' ? 'alert' : 'status'}
                    className={`text-xs break-words ${cloudMsgTone === 'err' ? 'text-rose-300' : 'text-emerald-300'}`}
                  >
                    {cloudMsg}
                  </p>
                )}
              </div>
            </>
          ) : (
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <p className="text-sm font-semibold text-white">Hosted Cloud Account</p>
                <p className="text-xs text-slate-400">
                  No GitHub account required. Sign in free with Google to save Spaces, transcripts, and your podcast RSS feeds.
                </p>
              </div>
              <button
                type="button"
                disabled={redirecting}
                aria-busy={redirecting}
                onClick={() => {
                  if (redirecting) return;
                  if (cloudAuthConfigured) {
                    setRedirecting(true);
                    window.location.href = '/api/auth/google/login';
                  } else {
                    openAuthModal();
                  }
                }}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] sm:min-h-0 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 transition-colors cursor-pointer shrink-0"
              >
                <Cloud size={14} aria-hidden="true" />
                <span>{redirecting ? 'Redirecting…' : 'Sign in Free with Google'}</span>
              </button>
            </div>
          )}
          <label className="flex items-center justify-between gap-3 rounded-xl bg-slate-900/60 border border-slate-800 px-4 py-3 focus-within:ring-2 focus-within:ring-indigo-500/40 cursor-pointer">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white">Advanced: Self-Host on GitHub</p>
              <p className="text-[11px] text-slate-400">
                Optional for power users who want to generate and deploy GitHub Actions workflows in their own repository instead of SpacePipe Cloud.
              </p>
            </div>
            <input
              type="checkbox"
              checked={advancedGitHubEnabled}
              onChange={e => setAdvancedGitHubEnabled(e.target.checked)}
              className="w-4 h-4 accent-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer shrink-0"
            />
          </label>
        </div>
      )}

      {showSelfHostGenerator && (
      <>
      <div className="mb-8 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h2 className={demoMode ? 'text-lg font-bold text-white mb-1' : 'text-2xl font-bold text-white mb-2'}>
            {demoMode ? 'Self-Hosted GitHub Pipeline Generator' : 'Pipeline Configuration'}
          </h2>
          <p className="text-slate-400 text-sm">
            Fill in your repository details and podcast metadata. All values are injected into the generated workflow files.
          </p>
        </div>

        {/* Profiles & Zip Actions */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={resetConfig}
            data-tip-title="Reset Defaults"
            data-tip={
              __PUBLIC_BUILD__
                ? 'Restores default repository and podcast settings.'
                : 'Restores default repository and podcast settings (including Author: Logan Black).'
            }
            className="flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold rounded-lg border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
          >
            <RotateCcw size={13} aria-hidden="true" />
            Reset Defaults
          </button>
          <button
            type="button"
            onClick={onExportZip}
            disabled={isExportingZip}
            aria-busy={isExportingZip}
            data-tip-title="Export Pipeline ZIP"
            data-tip="Download all generated GitHub Actions workflows and ingest scripts as a ZIP file."
            className="flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-md transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer"
          >
            <Archive size={14} aria-hidden="true" />
            {isExportingZip ? 'Packaging...' : 'Export ZIP'}
          </button>
        </div>
      </div>

      {/* Validation Banner */}
      {validationErrors.length > 0 ? (
        <div role="alert" className="mb-6 p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs space-y-1.5">
          <div className="flex items-center gap-2 font-semibold">
            <AlertCircle size={15} className="text-amber-400 flex-shrink-0" aria-hidden="true" />
            <span>Configuration Warnings ({validationErrors.length})</span>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-amber-200/80 break-words">
            {validationErrors.map((err, idx) => (
              <li key={`${err.field}-${idx}`}><strong>{err.field}:</strong> {err.message}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div role="status" className="mb-6 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 size={15} className="text-emerald-400 flex-shrink-0" aria-hidden="true" />
          <span>Configuration parameters pass validation checks.</span>
        </div>
      )}

      {/* Profile Management Bar */}
      <div className="mb-8 p-4 bg-slate-900 border border-slate-800 rounded-xl flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Bookmark size={16} className="text-indigo-400 flex-shrink-0" aria-hidden="true" />
          <label htmlFor="config-saved-profiles" className="text-xs font-semibold text-slate-300 whitespace-nowrap">Saved Profiles:</label>
          <select
            id="config-saved-profiles"
            value={activeProfileId || ''}
            onChange={(e) => {
              if (e.target.value) loadProfile(e.target.value);
            }}
            className="min-h-[40px] sm:min-h-0 flex-1 min-w-[160px] bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40"
          >
            <option value="">Default / Current Working Session</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {activeProfileId && (
            <button
              type="button"
              onClick={() => deleteProfile(activeProfileId)}
              className="min-h-[40px] sm:min-h-0 text-xs text-rose-400 hover:text-rose-300 px-2.5 py-1 bg-rose-500/10 hover:bg-rose-500/20 rounded border border-rose-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 cursor-pointer"
              title="Delete profile"
            >
              Delete
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            aria-label="New profile name"
            placeholder="New profile name..."
            value={newProfileName}
            onChange={(e) => setNewProfileName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && newProfileName.trim()) {
                e.preventDefault();
                saveCurrentAsProfile(newProfileName.trim());
                setNewProfileName('');
              }
            }}
            className="min-h-[40px] sm:min-h-0 flex-1 min-w-0 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40"
          />
          <button
            type="button"
            onClick={() => {
              if (newProfileName.trim()) {
                saveCurrentAsProfile(newProfileName.trim());
                setNewProfileName('');
              }
            }}
            disabled={!newProfileName.trim()}
            className="min-h-[40px] sm:min-h-0 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-slate-200 text-xs font-medium rounded-lg transition-colors border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer shrink-0"
          >
            Save Preset
          </button>
        </div>
      </div>

      <div className="grid gap-8">
        {/* Repository Details */}
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800 flex-wrap">
            <div className="flex items-center gap-2">
              <Github size={16} className="text-slate-400" aria-hidden="true" />
              <h3 className="text-xs font-bold text-slate-300 uppercase tracking-widest">Repository Details</h3>
            </div>
            {config.githubToken && (
              <button
                type="button"
                onClick={refreshRepos}
                disabled={reposLoading}
                aria-busy={reposLoading}
                className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 py-1.5 sm:py-0 rounded-md text-[11px] font-medium text-slate-400 hover:text-indigo-300 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
              >
                <RefreshCw size={11} className={reposLoading ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{reposLoading ? 'Loading repos…' : 'Refresh Repos'}</span>
              </button>
            )}
          </div>

          {config.githubToken && repos.length > 0 && (
            <div className="space-y-1.5">
              <label htmlFor="config-repo-picker" className="text-xs font-semibold text-slate-300">
                Choose from your approved GitHub repositories
              </label>
              <p className="text-[11px] text-slate-400">
                Any repository pre-selected here was detected from your GitHub account (or starter repo created during signup) for you to review and approve.
              </p>
              <select
                id="config-repo-picker"
                value={selectedAccessibleRepo ? selectedAccessibleRepo.full_name : ''}
                onChange={e => {
                  const chosen = repos.find(r => r.full_name === e.target.value);
                  if (chosen) {
                    updateConfig({ ownerName: chosen.owner, repoName: chosen.name });
                  }
                }}
                className="w-full min-h-[44px] sm:min-h-0 bg-slate-900 border border-slate-700 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors cursor-pointer"
              >
                <option value="">Pick an existing repository (or type manually below)…</option>
                {repos.map(r => (
                  <option key={r.full_name} value={r.full_name}>
                    {r.full_name} {r.isPrivate ? '(Private)' : '(Public)'}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-500">
                Selecting a repository fills in both fields below automatically, or you can type a new name manually.
              </p>
            </div>
          )}

          <div className="grid md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="config-owner-name" className="text-xs font-semibold text-slate-400">Owner / Username</label>
              <input
                id="config-owner-name"
                type="text"
                name="ownerName"
                autoComplete="off"
                spellCheck={false}
                placeholder={__PUBLIC_BUILD__ ? 'e.g. your-github-username' : 'e.g. aiandbotsgalore'}
                value={config.ownerName}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
              />
              <p className="text-[11px] text-slate-500">Your GitHub username</p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="config-repo-name" className="text-xs font-semibold text-slate-400">Repository Name</label>
              <input
                id="config-repo-name"
                type="text"
                name="repoName"
                autoComplete="off"
                spellCheck={false}
                placeholder="e.g. spaces-archive"
                value={config.repoName}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
              />
              <p className="text-[11px] text-slate-500">New or existing repo name</p>
            </div>
          </div>

          {!onboarding.isSetupComplete && onboarding.step2Done && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => onNavigate('deploy')}
                className="inline-flex items-center gap-2 min-h-[44px] sm:min-h-0 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
              >
                <span>Continue to Step 3: Install Pipeline</span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </div>
          )}
        </section>

        {/* Podcast Metadata */}
        <section className="space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-800">
            <Mic2 size={16} className="text-slate-400" aria-hidden="true" />
            <h3 className="text-xs font-bold text-slate-300 uppercase tracking-widest">Podcast Metadata</h3>
          </div>
          <div className="grid gap-4">
            <div className="space-y-1.5">
              <label htmlFor="config-podcast-title" className="text-xs font-semibold text-slate-400">Podcast Title</label>
              <input
                id="config-podcast-title"
                type="text"
                name="podcastTitle"
                placeholder="e.g. Engineering Spaces"
                value={config.podcastTitle}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="config-podcast-description" className="text-xs font-semibold text-slate-400">Description</label>
              <input
                id="config-podcast-description"
                type="text"
                name="podcastDescription"
                placeholder="e.g. A collection of great discussions..."
                value={config.podcastDescription}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
              />
            </div>
            <div className="grid md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="config-author-name" className="text-xs font-semibold text-slate-400">Author Name</label>
                <input
                  id="config-author-name"
                  type="text"
                  name="authorName"
                  autoComplete="off"
                  placeholder={__PUBLIC_BUILD__ ? 'e.g. Alex Rivera' : 'e.g. Logan Black'}
                  value={config.authorName}
                  onChange={handleInput}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="config-email" className="text-xs font-semibold text-slate-400">Email</label>
                <input
                  id="config-email"
                  type="email"
                  name="email"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="e.g. hello@example.com"
                  value={config.email}
                  onChange={handleInput}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
                />
                <p className="text-[11px] text-slate-500">Used for iTunes / Apple Podcasts owner verification</p>
              </div>
            </div>
          </div>
        </section>

        {/* Artwork */}
        <section className="space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-800">
            <BookOpen size={16} className="text-slate-400" aria-hidden="true" />
            <h3 className="text-xs font-bold text-slate-300 uppercase tracking-widest">Artwork</h3>
          </div>
          <ArtworkUpload config={config} onChange={updateConfig} />
        </section>

        {/* Actions */}
        <div className="flex flex-wrap gap-3 pt-2">
          <button
            type="button"
            onClick={() => onNavigate('features')}
            className="flex items-center gap-2 min-h-[44px] sm:min-h-0 px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-medium rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-all cursor-pointer"
          >
            <Zap size={15} aria-hidden="true" />
            Configure Features
          </button>
          <button
            type="button"
            onClick={() => onNavigate('deploy')}
            className="flex items-center gap-2 min-h-[44px] sm:min-h-0 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium rounded-lg shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-all active:scale-95 cursor-pointer"
          >
            <Rocket size={15} aria-hidden="true" />
            Deploy to GitHub
          </button>
          {!demoMode && (
            <button
              type="button"
              onClick={() => onNavigate('file:.github/workflows/ingest.yml')}
              className="flex items-center gap-2 min-h-[44px] sm:min-h-0 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 text-sm font-medium rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-all cursor-pointer"
            >
              <FolderGit2 size={15} aria-hidden="true" />
              View Generated Files
            </button>
          )}
        </div>
      </div>
      </>
      )}
    </div>
  );
};

export default ConfigurationPanel;
