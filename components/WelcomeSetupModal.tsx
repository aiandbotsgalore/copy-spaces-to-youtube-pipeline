import React, { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Compass,
  ExternalLink,
  FileSearch,
  Flame,
  Github,
  HelpCircle,
  Library,
  Mic2,
  PlusCircle,
  Rocket,
  Scale,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { EnhancedConfig, GitHubUser } from '../types';
import { useTooltipSettings } from './GlobalTooltipLayer';
import { isPublicDemoMode } from '../utils/demoMode';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';

export const WELCOME_DISMISSED_KEY = 'spacepipe:welcome:dismissed:v1';

interface WelcomeSetupModalProps {
  isOpen: boolean;
  config: EnhancedConfig;
  githubUser: GitHubUser | null;
  onUpdateConfig: (partial: Partial<EnhancedConfig>) => void;
  onNavigate: (panel: string) => void;
  onOpenQuickJump: () => void;
  onClose: (dontShowAgain: boolean) => void;
}

export const WelcomeSetupModal: React.FC<WelcomeSetupModalProps> = ({
  isOpen,
  config,
  githubUser,
  onUpdateConfig,
  onNavigate,
  onOpenQuickJump,
  onClose,
}) => {
  const [tab, setTab] = useState<'overview' | 'setup'>('overview');
  const onboarding = useOnboardingStatus(config, githubUser);
  const [dontShowAgain, setDontShowAgain] = useState(onboarding.isSetupComplete);
  const { hintsEnabled, toggleHints } = useTooltipSettings();
  const demoMode = isPublicDemoMode();

  if (!isOpen) return null;

  const { step1Done, step2Done, step3Done, completedSetupSteps: completedSteps } = onboarding;

  /**
   * Clicking a setup step button takes the user to that step WITHOUT permanently
   * saving "Don't show again" so unfinished setup can always be resumed cleanly.
   */
  const jumpAndClose = (panel: string, persistDismissal = false) => {
    onNavigate(panel);
    onClose(persistDismissal && dontShowAgain);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-modal-title"
      onClick={() => onClose(dontShowAgain)}
    >
      <div
        className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl bg-[#0c1425] border border-slate-700/80 shadow-2xl overflow-hidden text-slate-100"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 sm:py-4 border-b border-slate-800 bg-[#09101f]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 sm:p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 shrink-0">
              <Mic2 size={20} />
            </div>
            <div className="min-w-0">
              <h2 id="welcome-modal-title" className="text-base sm:text-lg font-bold text-white leading-tight">
                Welcome to SpacePipe Studio
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Turn Twitter/X Spaces into searchable transcripts, audio clips, and podcasts.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onClose(dontShowAgain)}
            aria-label="Close welcome guide"
            className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] -mr-2 -mt-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer transition-colors shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="flex items-center gap-1.5 px-4 sm:px-5 pt-2.5 pb-0 border-b border-slate-800/80 bg-[#0a1222] overflow-x-auto">
          <button
            type="button"
            onClick={() => setTab('overview')}
            className={`inline-flex items-center gap-2 px-3 sm:px-3.5 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 whitespace-nowrap text-xs font-semibold border-b-2 -mb-px transition-colors cursor-pointer ${
              tab === 'overview'
                ? 'border-indigo-400 text-white'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Compass size={14} className={tab === 'overview' ? 'text-indigo-400' : 'text-slate-500'} />
            <span>Explore Demo</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('setup')}
            className={`inline-flex items-center gap-2 px-3 sm:px-3.5 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 whitespace-nowrap text-xs font-semibold border-b-2 -mb-px transition-colors cursor-pointer ${
              tab === 'setup'
                ? 'border-indigo-400 text-white'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Rocket size={14} className={tab === 'setup' ? 'text-indigo-400' : 'text-slate-500'} />
            <span>Set Up Your Own</span>
            <span className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-800 text-indigo-300 border border-slate-700">
              {completedSteps}/3
            </span>
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-4">
          {tab === 'overview' ? (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Path 1: Browse the Live Demo */}
                <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 flex flex-col justify-between gap-4">
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-indigo-300">
                      Option A · No Account Needed
                    </span>
                    <h3 className="text-sm font-bold text-white mt-1">Browse the Live Demo Archive</h3>
                    <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
                      Try the studio right now using the public archive of recorded Twitter/X Spaces. Jump straight to any tool:
                    </p>
                    <div className="grid grid-cols-2 gap-2 mt-3.5">
                      <button
                        type="button"
                        onClick={() => jumpAndClose('transcripts')}
                        data-tip-title="Open Transcripts"
                        data-tip="Search across every spoken turn and click any word to play its exact audio."
                        className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                      >
                        <FileSearch size={14} className="text-indigo-400 shrink-0" />
                        <span className="truncate">Transcripts</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpAndClose('library')}
                        data-tip-title="Open Episode Library"
                        data-tip="Listen to full archived episodes, filter by date, or download MP3 recordings."
                        className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                      >
                        <Library size={14} className="text-sky-400 shrink-0" />
                        <span className="truncate">Library</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpAndClose('clips')}
                        data-tip-title="Open Best Clips"
                        data-tip="Browse curated audio highlights and viral soundbites pulled from episodes."
                        className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                      >
                        <Flame size={14} className="text-amber-400 shrink-0" />
                        <span className="truncate">Best Clips</span>
                      </button>
                      {demoMode ? (
                        <button
                          type="button"
                          onClick={() => jumpAndClose('submit-space')}
                          data-tip-title="Open Ingest"
                          data-tip="Submit a Twitter/X Space link or batch list to archive and transcribe."
                          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                        >
                          <PlusCircle size={14} className="text-emerald-400 shrink-0" />
                          <span className="truncate">Ingest</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => jumpAndClose('investigative-radar')}
                          data-tip-title="Open Investigative Radar"
                          data-tip="Trace people, themes, and statements chronologically across multiple Spaces."
                          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                        >
                          <Scale size={14} className="text-emerald-400 shrink-0" />
                          <span className="truncate">Radar</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Path 2: Set Up Your Own */}
                <div className="rounded-xl bg-indigo-950/25 border border-indigo-500/30 p-4 flex flex-col justify-between gap-4">
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                      Option B · Free on GitHub
                    </span>
                    <h3 className="text-sm font-bold text-white mt-1">Set Up Your Own SpacePipe</h3>
                    <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
                      Connect your GitHub account to launch your own automated Space archiver, transcriber, and YouTube Podcast RSS feed in 3 quick steps.
                    </p>
                    <ul className="mt-3 space-y-1.5 text-xs text-slate-300">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className={step1Done ? 'text-emerald-400 shrink-0' : 'text-slate-600 shrink-0'} />
                        <span>1. Connect GitHub token</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className={step2Done ? 'text-emerald-400 shrink-0' : 'text-slate-600 shrink-0'} />
                        <span>2. Name your repo &amp; podcast</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className={step3Done ? 'text-emerald-400 shrink-0' : 'text-slate-600 shrink-0'} />
                        <span>3. Push pipeline files in 1 click</span>
                      </li>
                    </ul>
                  </div>
                  <button
                    type="button"
                    onClick={() => setTab('setup')}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer transition-colors"
                  >
                    <span>Start 3-Step Setup</span>
                    <ArrowRight size={14} />
                  </button>
                </div>
              </div>

              {/* Navigation & Hover Hints Helper Strip (Desktop only — phones don't hover or use Ctrl+K) */}
              <div className="hidden sm:flex rounded-xl bg-slate-900/60 border border-slate-800 p-3.5 flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <HelpCircle size={16} className="text-indigo-400 shrink-0 mt-0.5" />
                  <div className="text-xs text-slate-300 leading-relaxed">
                    <span className="font-semibold text-white">Hover over anything for help.</span>{' '}
                    Point at any sidebar item, icon, or button to see what it does and how it works—or press{' '}
                    <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-800 border border-slate-700 text-indigo-300">
                      Ctrl+K
                    </kbd>{' '}
                    to jump to any page.
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={toggleHints}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border cursor-pointer transition-colors ${
                      hintsEnabled
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/25'
                        : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-white'
                    }`}
                  >
                    Hover Hints: {hintsEnabled ? 'ON' : 'OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onClose(dontShowAgain);
                      setTimeout(onOpenQuickJump, 60);
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer transition-colors"
                  >
                    <Search size={12} />
                    <span>Quick Jump</span>
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              {/* Before You Begin Checklist */}
              <div className="rounded-xl bg-indigo-950/25 border border-indigo-500/30 p-3.5 space-y-2">
                <p className="text-xs font-semibold text-indigo-200">
                  Before you begin — what you&apos;ll need (2 min, no coding):
                </p>
                <ul className="space-y-1.5 text-[11px] text-slate-300 leading-relaxed list-disc pl-4">
                  <li>
                    <strong className="text-white">A free GitHub account:</strong> You&apos;ll approve one archive repository (either an existing one or a fresh starter repo prepared for you) where SpacePipe saves your audio &amp; podcast feed.
                  </li>
                  <li>
                    <strong className="text-white">Optional — a Public X List (~30 sec):</strong> Lets SpacePipe auto-record new Spaces with <strong className="text-emerald-300">zero X cookies</strong>. On X, go to <strong>Lists → New List → leave Private OFF</strong>, add your favorite hosts, and copy the link for Step 3. (You can also skip this and paste Space links manually.)
                  </li>
                </ul>
              </div>

              {/* Step 1: Connect GitHub */}
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2.5">
                    <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${step1Done ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'}`}>
                      {step1Done ? <CheckCircle2 size={14} /> : '1'}
                    </span>
                    <div>
                      <h3 className="text-sm font-semibold text-white">Connect Your GitHub Account</h3>
                      <p className="text-xs text-slate-400">
                        {githubUser
                          ? `Connected as @${githubUser.login}. Ready to deploy and save edits.`
                          : 'Needed so SpacePipe can create workflows, save transcripts, and run downloads.'}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                      {!step1Done && (
                        <a
                          href={
                            __PUBLIC_BUILD__
                              ? 'https://github.com/settings/personal-access-tokens/new'
                              : 'https://github.com/settings/tokens/new?scopes=repo,workflow&description=SpacePipe%20Studio'
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors"
                        >
                          <span>{__PUBLIC_BUILD__ ? 'Fine-Grained Token' : 'Create Token'}</span>
                          <ExternalLink size={12} />
                        </a>
                      )}
                    <button
                      type="button"
                      onClick={() => jumpAndClose('github', false)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer transition-colors"
                    >
                      <Github size={13} />
                      <span>{step1Done ? 'Manage Connection' : 'Connect GitHub'}</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Step 2: Configure Repo & Podcast */}
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2.5">
                    <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${step2Done ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'}`}>
                      {step2Done ? <CheckCircle2 size={14} /> : '2'}
                    </span>
                    <div>
                      <h3 className="text-sm font-semibold text-white">Name Your Repository &amp; Podcast</h3>
                      <p className="text-xs text-slate-400">
                        Customize where your Spaces get archived and how your podcast feed appears.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => jumpAndClose('config', false)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer transition-colors"
                  >
                    <Settings size={13} />
                    <span>All Settings</span>
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pl-0 sm:pl-8">
                  <label className="block">
                    <span className="block text-[11px] font-medium text-slate-400 mb-1">GitHub Repository Name</span>
                    <input
                      type="text"
                      value={config.repoName}
                      onChange={e => onUpdateConfig({ repoName: e.target.value })}
                      placeholder="my-spaces-archive"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-400"
                    />
                  </label>
                  <label className="block">
                    <span className="block text-[11px] font-medium text-slate-400 mb-1">Podcast / Archive Title</span>
                    <input
                      type="text"
                      value={config.podcastTitle}
                      onChange={e => onUpdateConfig({ podcastTitle: e.target.value })}
                      placeholder="My Twitter Spaces Archive"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-400"
                    />
                  </label>
                </div>
              </div>

              {/* Step 3: Deploy */}
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2.5">
                    <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${step3Done ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'}`}>
                      {step3Done ? <CheckCircle2 size={14} /> : '3'}
                    </span>
                    <div>
                      <h3 className="text-sm font-semibold text-white">Deploy Pipeline to GitHub</h3>
                      <p className="text-xs text-slate-400">
                        {step3Done
                          ? `Installed in ${onboarding.repoSlug}. You are ready to archive Spaces!`
                          : 'Push all downloader scripts, transcription workflows, and RSS setup in one click.'}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => jumpAndClose(step3Done ? 'dashboard' : 'deploy', false)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer transition-colors"
                  >
                    <Rocket size={13} />
                    <span>{step3Done ? 'Open Command Center' : 'Open Deploy Wizard'}</span>
                  </button>
                </div>
              </div>

              {/* Upfront Requirements & Responsible Use Disclosure */}
              <div className="rounded-xl bg-amber-500/5 border border-amber-500/20 p-3.5 text-xs text-slate-300 space-y-1.5">
                <p className="font-semibold text-amber-300">Good to know before deploying:</p>
                <ul className="list-disc pl-4 space-y-1 text-[11px] text-slate-400 leading-relaxed">
                  <li>
                    <strong className="text-slate-200">Works right out of the box with a free GitHub account:</strong>{' '}
                    Pasting public recorded X Space links (downloaded anonymously via <code className="bg-slate-800 px-1 rounded text-slate-300">yt-dlp</code>), uploading audio files, hosting transcripts &amp; highlight clips, and publishing RSS feeds for YouTube / Apple Podcasts.
                  </li>
                  <li>
                    <strong className="text-slate-200">Optional hands-free Auto-Watch &amp; AI transcription:</strong>{' '}
                    Paste a <strong>Public X List</strong> link in Step 3 for zero-cookie Auto-Watch (X session secrets are only needed for locked accounts), and add a free Hugging Face, Kaggle, or Modal token if you want automated Whisper transcripts.
                  </li>
                  <li>
                    <strong className="text-slate-200">Permissions:</strong>{' '}
                    Only archive broadcasts you host or have permission to record.
                  </li>
                </ul>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-slate-800 bg-[#09101f] flex-wrap">
          <label className="inline-flex items-center gap-2 text-xs text-slate-400 hover:text-slate-200 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={e => setDontShowAgain(e.target.checked)}
              className="rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-indigo-500 cursor-pointer"
            />
            <span>Don&apos;t show automatically on startup</span>
          </label>
          <button
            type="button"
            onClick={() => onClose(dontShowAgain)}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer transition-colors"
          >
            <span>Start Exploring</span>
            <ArrowRight size={13} />
          </button>
        </div>
      </div>
    </div>
  );
};
