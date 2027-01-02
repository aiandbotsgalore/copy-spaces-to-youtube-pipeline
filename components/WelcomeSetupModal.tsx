import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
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
import { useGitHubOAuthStatus } from '../hooks/useGitHubOAuthStatus';
import { useCloudAuth } from '../contexts/AuthContext';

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
  const [showNewToGitHub, setShowNewToGitHub] = useState(false);
  const demoMode = isPublicDemoMode();
  const {
    cloudUser,
    cloudAuthConfigured,
    openAuthModal,
    setAdvancedGitHubEnabled,
  } = useCloudAuth();
  const onboarding = useOnboardingStatus(config, githubUser, undefined, cloudUser);
  const [dontShowAgain, setDontShowAgain] = useState(onboarding.isSetupComplete);
  const { hintsEnabled, toggleHints } = useTooltipSettings();
  const oauthStatus = useGitHubOAuthStatus(isOpen && !demoMode && !onboarding.step1Done);
  const quickJumpTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (quickJumpTimerRef.current !== null) {
        window.clearTimeout(quickJumpTimerRef.current);
        quickJumpTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose(dontShowAgain);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, dontShowAgain, onClose]);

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

  /**
   * Primary 1-click setup CTA: skip redundant middle screens and take the user
   * straight into GitHub OAuth sign-in (when configured) or the exact next step.
   */
  const handleStartSetup = () => {
    if (!step1Done) {
      if (oauthStatus.configured) {
        window.location.href = '/api/auth/github/login';
        return;
      }
      jumpAndClose('github', false);
      return;
    }
    if (!step2Done) {
      jumpAndClose('github', false);
      return;
    }
    if (!step3Done) {
      jumpAndClose('deploy', false);
      return;
    }
    jumpAndClose('dashboard', true);
  };

  const primarySetupLabel = !step1Done
    ? oauthStatus.configured || (!oauthStatus.checked && (demoMode || __PUBLIC_BUILD__))
      ? 'Sign in with GitHub'
      : 'Connect GitHub & Start'
    : !step2Done
      ? 'Pick Your Archive Repo'
      : !step3Done
        ? 'Install Pipeline (1 Click)'
        : 'Open Command Center';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-modal-title"
      onClick={() => onClose(dontShowAgain)}
    >
      <div
        className="w-full max-w-3xl max-h-[90dvh] flex flex-col rounded-2xl bg-[#0c1425] border border-slate-700/80 shadow-2xl overflow-hidden text-slate-100"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 sm:py-4 border-b border-slate-800 bg-[#09101f]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 sm:p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 shrink-0">
              <Mic2 size={20} aria-hidden="true" />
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
            className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] -mr-2 -mt-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer transition-colors shrink-0"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* Mode Switcher */}
        {!demoMode && (
        <div
          role="tablist"
          aria-label="Welcome guide view"
          className="flex items-center gap-1.5 px-4 sm:px-5 pt-2.5 pb-0 border-b border-slate-800/80 bg-[#0a1222] overflow-x-auto"
          onKeyDown={e => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              setTab(prev => (prev === 'overview' ? 'setup' : 'overview'));
            }
          }}
        >
          <button
            type="button"
            role="tab"
            id="welcome-tab-overview"
            aria-selected={tab === 'overview'}
            aria-controls="welcome-panel-overview"
            onClick={() => setTab('overview')}
            className={`inline-flex items-center gap-2 px-3 sm:px-3.5 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 whitespace-nowrap text-xs font-semibold border-b-2 -mb-px transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer ${
              tab === 'overview'
                ? 'border-indigo-400 text-white'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Compass size={14} aria-hidden="true" className={tab === 'overview' ? 'text-indigo-400' : 'text-slate-500'} />
            <span>Explore Demo</span>
          </button>
          <button
            type="button"
            role="tab"
            id="welcome-tab-setup"
            aria-selected={tab === 'setup'}
            aria-controls="welcome-panel-setup"
            onClick={() => setTab('setup')}
            className={`inline-flex items-center gap-2 px-3 sm:px-3.5 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 whitespace-nowrap text-xs font-semibold border-b-2 -mb-px transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer ${
              tab === 'setup'
                ? 'border-indigo-400 text-white'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Rocket size={14} aria-hidden="true" className={tab === 'setup' ? 'text-indigo-400' : 'text-slate-500'} />
            <span>Set Up Your Own</span>
            <span className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-800 text-indigo-300 border border-slate-700">
              {completedSteps}/3
            </span>
          </button>
        </div>
        )}

        {/* Scrollable Content */}
        <div
          id={!demoMode ? `welcome-panel-${tab}` : undefined}
          role={!demoMode ? 'tabpanel' : undefined}
          aria-labelledby={!demoMode ? `welcome-tab-${tab}` : undefined}
          className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-4"
        >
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
                        className="flex items-center gap-2 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                      >
                        <FileSearch size={14} aria-hidden="true" className="text-indigo-400 shrink-0" />
                        <span className="truncate">Transcripts</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpAndClose('library')}
                        data-tip-title="Open Episode Library"
                        data-tip="Listen to full archived episodes, filter by date, or download MP3 recordings."
                        className="flex items-center gap-2 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                      >
                        <Library size={14} aria-hidden="true" className="text-sky-400 shrink-0" />
                        <span className="truncate">Library</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpAndClose('clips')}
                        data-tip-title="Open Best Clips"
                        data-tip="Browse curated audio highlights and viral soundbites pulled from episodes."
                        className="flex items-center gap-2 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                      >
                        <Flame size={14} aria-hidden="true" className="text-amber-400 shrink-0" />
                        <span className="truncate">Best Clips</span>
                      </button>
                      {demoMode || __PUBLIC_BUILD__ ? (
                        <button
                          type="button"
                          onClick={() => jumpAndClose('submit-space')}
                          data-tip-title="Open Ingest"
                          data-tip="Submit a Twitter/X Space link or batch list to archive and transcribe."
                          className="flex items-center gap-2 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                        >
                          <PlusCircle size={14} aria-hidden="true" className="text-emerald-400 shrink-0" />
                          <span className="truncate">Ingest</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => jumpAndClose('investigative-radar')}
                          data-tip-title="Open Investigative Radar"
                          data-tip="Trace people, themes, and statements chronologically across multiple Spaces."
                          className="flex items-center gap-2 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800/80 hover:bg-indigo-500/20 border border-slate-700/80 hover:border-indigo-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 text-xs font-medium text-slate-100 cursor-pointer transition-colors text-left"
                        >
                          <Scale size={14} aria-hidden="true" className="text-emerald-400 shrink-0" />
                          <span className="truncate">Radar</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Path 2: Set Up Your Own */}
                {demoMode ? (
                  <div className="rounded-xl bg-indigo-950/25 border border-indigo-500/30 p-4 sm:p-5 flex flex-col justify-between gap-4">
                    <div>
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                        Option B · Free · No GitHub Needed
                      </span>
                      <h3 className="text-base font-bold text-white mt-1">
                        {cloudUser ? 'Your Cloud Archive Is Ready' : 'Save Your Own Spaces'}
                      </h3>
                      <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
                        {cloudUser
                          ? `Signed in as ${cloudUser.displayName || cloudUser.email}. Paste any Space link to download it and publish your podcast RSS feed.`
                          : 'Sign in with Google in seconds. Paste X Space links, download audio, and get your own YouTube-ready podcast RSS feed—everything stays saved for next time.'}
                      </p>
                      <ul className="mt-3 space-y-1.5 text-xs text-slate-300">
                        <li className="flex items-center gap-2">
                          <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                          <span>Unlimited cloud audio storage &amp; GPU transcription</span>
                        </li>
                        <li className="flex items-center gap-2">
                          <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                          <span>Automatic YouTube 12-hour safe splitting</span>
                        </li>
                        <li className="flex items-center gap-2">
                          <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                          <span>Transcripts stay saved forever</span>
                        </li>
                      </ul>
                    </div>
                    <div className="space-y-2 pt-1">
                      {cloudUser ? (
                        <button
                          type="button"
                          onClick={() => jumpAndClose('submit-space', false)}
                          className="w-full min-h-[52px] inline-flex items-center justify-center gap-2.5 px-5 py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 text-white text-sm sm:text-base font-bold shadow-lg cursor-pointer transition-all"
                        >
                          <PlusCircle size={18} aria-hidden="true" className="shrink-0" />
                          <span>Add Your First Space</span>
                          <ArrowRight size={17} aria-hidden="true" className="shrink-0" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            onClose(false);
                            if (cloudAuthConfigured) {
                              window.location.href = '/api/auth/google/login';
                            } else {
                              openAuthModal();
                            }
                          }}
                          className="w-full min-h-[52px] inline-flex items-center justify-center gap-2.5 px-5 py-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 text-white text-sm sm:text-base font-bold shadow-lg shadow-indigo-600/25 cursor-pointer transition-all"
                        >
                          <span>Sign in Free with Google</span>
                          <ArrowRight size={17} aria-hidden="true" className="shrink-0" />
                        </button>
                      )}
                      {!cloudUser && (
                        <div className="flex items-center justify-center pt-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setAdvancedGitHubEnabled(true);
                              jumpAndClose('github', false);
                            }}
                            className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-2 sm:py-0.5 rounded-lg text-[11px] text-slate-400 hover:text-indigo-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                          >
                            <Github size={11} aria-hidden="true" />
                            <span>Advanced: Self-host on GitHub</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                <div className="rounded-xl bg-indigo-950/25 border border-indigo-500/30 p-4 sm:p-5 flex flex-col justify-between gap-4">
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                      Option B · Free on GitHub
                    </span>
                    <h3 className="text-base font-bold text-white mt-1">Set Up Your Own SpacePipe</h3>
                    <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
                      Launch your own automated Space archiver, transcriber, and YouTube Podcast RSS feed in 3 quick steps—no coding required.
                    </p>
                    <ul className="mt-3 space-y-1.5 text-xs text-slate-300">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className={step1Done ? 'text-emerald-400 shrink-0' : 'text-slate-600 shrink-0'} />
                        <span>1. Sign in with GitHub (1 click)</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className={step2Done ? 'text-emerald-400 shrink-0' : 'text-slate-600 shrink-0'} />
                        <span>2. Pick or name your archive repo</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className={step3Done ? 'text-emerald-400 shrink-0' : 'text-slate-600 shrink-0'} />
                        <span>3. Install pipeline files in 1 click</span>
                      </li>
                    </ul>
                  </div>
                  <div className="space-y-2 pt-1">
                    <button
                      type="button"
                      onClick={handleStartSetup}
                      className="w-full min-h-[52px] inline-flex items-center justify-center gap-2.5 px-5 py-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 active:scale-[0.99] text-white text-sm sm:text-base font-bold shadow-lg shadow-indigo-600/25 cursor-pointer transition-all"
                    >
                      {!step1Done && <Github size={18} className="shrink-0" />}
                      <span>{primarySetupLabel}</span>
                      <ArrowRight size={17} className="shrink-0" />
                    </button>
                    {!step1Done && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-center gap-3 flex-wrap pt-0.5">
                          <button
                            type="button"
                            onClick={() => setShowNewToGitHub(v => !v)}
                            aria-expanded={showNewToGitHub}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-300 hover:text-emerald-200 transition-colors cursor-pointer py-0.5"
                          >
                            <span>New to GitHub? Create free account (60s)</span>
                            <ChevronDown
                              size={12}
                              className={`transition-transform ${showNewToGitHub ? 'rotate-180' : ''}`}
                            />
                          </button>
                          {oauthStatus.configured && (
                            <button
                              type="button"
                              onClick={() => jumpAndClose('github', false)}
                              className="text-[11px] text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer py-0.5"
                            >
                              Use Token
                            </button>
                          )}
                        </div>

                        {showNewToGitHub && (
                          <div className="p-3 rounded-lg bg-slate-950/80 border border-emerald-500/25 space-y-2.5 text-left">
                            <p className="text-[11px] font-semibold text-emerald-300">
                              Quick 60-second GitHub signup (100% free, no credit card):
                            </p>
                            <ol className="space-y-1 text-[11px] text-slate-300 list-decimal pl-4 leading-relaxed">
                              <li>Enter your email, pick a password &amp; username.</li>
                              <li>Type the verification code GitHub emails you <span className="text-slate-400">(skip any survey prompts)</span>.</li>
                              <li>Click <strong className="text-white">Authorize SpacePipe</strong> — you&apos;ll land right back here automatically!</li>
                            </ol>
                            {oauthStatus.configured ? (
                              <button
                                type="button"
                                onClick={() => {
                                  window.location.href = '/api/auth/github/login?signup=1';
                                }}
                                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-colors cursor-pointer"
                              >
                                <span>Create Free GitHub Account</span>
                                <ArrowRight size={13} />
                              </button>
                            ) : (
                              <a
                                href="https://github.com/signup"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-colors"
                              >
                                <span>Create Free GitHub Account</span>
                                <ExternalLink size={12} />
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                )}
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
                      if (quickJumpTimerRef.current !== null) {
                        window.clearTimeout(quickJumpTimerRef.current);
                      }
                      quickJumpTimerRef.current = window.setTimeout(() => {
                        quickJumpTimerRef.current = null;
                        onOpenQuickJump();
                      }, 60);
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer transition-colors"
                  >
                    <Search size={12} aria-hidden="true" />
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
                    {!step1Done && oauthStatus.configured ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            window.location.href = '/api/auth/github/login';
                          }}
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold bg-indigo-600 hover:bg-indigo-500 text-white shadow-sm cursor-pointer transition-colors"
                        >
                          <Github size={14} />
                          <span>Sign in with GitHub</span>
                          <ArrowRight size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => jumpAndClose('github', false)}
                          className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer transition-colors"
                        >
                          <span>Use Token</span>
                        </button>
                      </>
                    ) : (
                      <>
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
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer transition-colors"
                        >
                          <Github size={13} />
                          <span>{step1Done ? 'Manage Connection' : 'Connect GitHub'}</span>
                        </button>
                      </>
                    )}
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
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 pt-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] border-t border-slate-800 bg-[#09101f] flex-wrap">
          <label className="inline-flex items-center gap-2 min-h-[44px] sm:min-h-0 text-xs text-slate-400 hover:text-slate-200 cursor-pointer select-none">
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
            className="inline-flex items-center gap-1.5 min-h-[44px] sm:min-h-0 px-4 py-2 sm:py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 text-white cursor-pointer transition-colors"
          >
            <span>Start Exploring</span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
};
