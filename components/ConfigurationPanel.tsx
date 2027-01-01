import React, { useState, useMemo } from 'react';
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

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-28 max-w-4xl mx-auto w-full">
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
                  <h3 className="text-sm font-semibold text-white">Cloud Podcast Feed Settings</h3>
                  <button
                    type="button"
                    onClick={() => onNavigate('rss-preview')}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-300 hover:text-indigo-200 transition-colors cursor-pointer"
                  >
                    <Rss size={13} />
                    <span>Open Podcast Feeds</span>
                  </button>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={cloudSlug ?? cloudUser.feedSlug}
                    onChange={e => setCloudSlug(e.target.value)}
                    placeholder="my-spaces-slug"
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-400"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      setCloudMsg('');
                      try {
                        await updateCloudSettings({
                          podcastTitle: config.podcastTitle,
                          podcastDescription: config.podcastDescription,
                          podcastAuthor: config.authorName,
                          feedSlug: (cloudSlug ?? cloudUser.feedSlug).trim().toLowerCase(),
                        });
                        await refreshSession();
                        setCloudSlug(null);
                        setCloudMsg('Saved! Existing episode audio links keep working even if you rename your feed slug.');
                      } catch (e) {
                        setCloudMsg((e as Error).message);
                      }
                    }}
                    className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                  >
                    Save Feed Settings
                  </button>
                </div>
                {cloudMsg && <p className="text-xs text-slate-300">{cloudMsg}</p>}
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
                onClick={() => {
                  if (cloudAuthConfigured) window.location.href = '/api/auth/google/login';
                  else openAuthModal();
                }}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0"
              >
                <Cloud size={14} />
                <span>Sign in Free with Google</span>
              </button>
            </div>
          )}
          <label className="flex items-center justify-between gap-3 rounded-xl bg-slate-900/60 border border-slate-800 px-4 py-3 cursor-pointer">
            <div>
              <p className="text-xs font-semibold text-white">Advanced: Self-Host on GitHub</p>
              <p className="text-[11px] text-slate-400">
                Optional for power users who want to generate and deploy GitHub Actions workflows in their own repository instead of SpacePipe Cloud.
              </p>
            </div>
            <input
              type="checkbox"
              checked={advancedGitHubEnabled}
              onChange={e => setAdvancedGitHubEnabled(e.target.checked)}
              className="w-4 h-4 accent-indigo-500 cursor-pointer shrink-0"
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
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={resetConfig}
            data-tip-title="Reset Defaults"
            data-tip={
              __PUBLIC_BUILD__
                ? 'Restores default repository and podcast settings.'
                : 'Restores default repository and podcast settings (including Author: Logan Black).'
            }
            className="flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold rounded-lg border border-slate-700 transition-colors cursor-pointer"
          >
            <RotateCcw size={13} />
            Reset Defaults
          </button>
          <button
            type="button"
            onClick={onExportZip}
            disabled={isExportingZip}
            data-tip-title="Export Pipeline ZIP"
            data-tip="Download all generated GitHub Actions workflows and ingest scripts as a ZIP file."
            className="flex items-center gap-1.5 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-md transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
          >
            <Archive size={14} />
            {isExportingZip ? 'Packaging...' : 'Export ZIP'}
          </button>
        </div>
      </div>

      {/* Validation Banner */}
      {validationErrors.length > 0 ? (
        <div className="mb-6 p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs space-y-1.5">
          <div className="flex items-center gap-2 font-semibold">
            <AlertCircle size={15} className="text-amber-400 flex-shrink-0" />
            <span>Configuration Warnings ({validationErrors.length})</span>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-amber-200/80">
            {validationErrors.map((err, idx) => (
              <li key={idx}><strong>{err.field}:</strong> {err.message}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="mb-6 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 size={15} className="text-emerald-400 flex-shrink-0" />
          <span>Configuration parameters pass validation checks.</span>
        </div>
      )}

      {/* Profile Management Bar */}
      <div className="mb-8 p-4 bg-slate-900 border border-slate-800 rounded-xl flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Bookmark size={16} className="text-indigo-400 flex-shrink-0" />
          <span className="text-xs font-semibold text-slate-300 whitespace-nowrap">Saved Profiles:</span>
          <select
            value={activeProfileId || ''}
            onChange={(e) => {
              if (e.target.value) loadProfile(e.target.value);
            }}
            className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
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
              onClick={() => deleteProfile(activeProfileId)}
              className="text-xs text-rose-400 hover:text-rose-300 px-2 py-1 bg-rose-500/10 hover:bg-rose-500/20 rounded border border-rose-500/20 cursor-pointer"
              title="Delete profile"
            >
              Delete
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            placeholder="New profile name..."
            value={newProfileName}
            onChange={(e) => setNewProfileName(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
          />
          <button
            onClick={() => {
              if (newProfileName.trim()) {
                saveCurrentAsProfile(newProfileName.trim());
                setNewProfileName('');
              }
            }}
            disabled={!newProfileName.trim()}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-medium rounded-lg transition-colors border border-slate-700 cursor-pointer"
          >
            Save Preset
          </button>
        </div>
      </div>

      <div className="grid gap-8">
        {/* Repository Details */}
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <Github size={16} className="text-slate-400" />
              <h3 className="text-xs font-bold text-slate-300 uppercase tracking-widest">Repository Details</h3>
            </div>
            {config.githubToken && (
              <button
                type="button"
                onClick={refreshRepos}
                disabled={reposLoading}
                className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-400 hover:text-indigo-300 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <RefreshCw size={11} className={reposLoading ? 'animate-spin' : ''} />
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
                className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors cursor-pointer"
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
              <label className="text-xs font-semibold text-slate-400">Owner / Username</label>
              <input
                type="text"
                name="ownerName"
                autoComplete="off"
                placeholder={__PUBLIC_BUILD__ ? 'e.g. your-github-username' : 'e.g. aiandbotsgalore'}
                value={config.ownerName}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
              />
              <p className="text-[11px] text-slate-500">Your GitHub username</p>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-400">Repository Name</label>
              <input
                type="text"
                name="repoName"
                autoComplete="off"
                placeholder="e.g. spaces-archive"
                value={config.repoName}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
              />
              <p className="text-[11px] text-slate-500">New or existing repo name</p>
            </div>
          </div>

          {!onboarding.isSetupComplete && onboarding.step2Done && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => onNavigate('deploy')}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
              >
                <span>Continue to Step 3: Install Pipeline</span>
                <ArrowRight size={14} />
              </button>
            </div>
          )}
        </section>

        {/* Podcast Metadata */}
        <section className="space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-800">
            <Mic2 size={16} className="text-slate-400" />
            <h3 className="text-xs font-bold text-slate-300 uppercase tracking-widest">Podcast Metadata</h3>
          </div>
          <div className="grid gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-400">Podcast Title</label>
              <input
                type="text"
                name="podcastTitle"
                placeholder="e.g. Engineering Spaces"
                value={config.podcastTitle}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-400">Description</label>
              <input
                type="text"
                name="podcastDescription"
                placeholder="e.g. A collection of great discussions..."
                value={config.podcastDescription}
                onChange={handleInput}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
              />
            </div>
            <div className="grid md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-400">Author Name</label>
                <input
                  type="text"
                  name="authorName"
                  autoComplete="off"
                  placeholder={__PUBLIC_BUILD__ ? 'e.g. Alex Rivera' : 'e.g. Logan Black'}
                  value={config.authorName}
                  onChange={handleInput}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-400">Email</label>
                <input
                  type="email"
                  name="email"
                  autoComplete="off"
                  placeholder="e.g. hello@example.com"
                  value={config.email}
                  onChange={handleInput}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
                />
                <p className="text-[11px] text-slate-500">Used for iTunes / Apple Podcasts owner verification</p>
              </div>
            </div>
          </div>
        </section>

        {/* Artwork */}
        <section className="space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-800">
            <BookOpen size={16} className="text-slate-400" />
            <h3 className="text-xs font-bold text-slate-300 uppercase tracking-widest">Artwork</h3>
          </div>
          <ArtworkUpload config={config} onChange={updateConfig} />
        </section>

        {/* Actions */}
        <div className="flex flex-wrap gap-3 pt-2">
          <button
            type="button"
            onClick={() => onNavigate('features')}
            className="flex items-center gap-2 px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-medium rounded-lg transition-all cursor-pointer"
          >
            <Zap size={15} />
            Configure Features
          </button>
          <button
            type="button"
            onClick={() => onNavigate('deploy')}
            className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium rounded-lg shadow-lg transition-all active:scale-95 cursor-pointer"
          >
            <Rocket size={15} />
            Deploy to GitHub
          </button>
          {!demoMode && (
            <button
              type="button"
              onClick={() => onNavigate('file:.github/workflows/ingest.yml')}
              className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 text-sm font-medium rounded-lg transition-all cursor-pointer"
            >
              <FolderGit2 size={15} />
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
