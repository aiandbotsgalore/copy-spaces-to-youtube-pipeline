import React from 'react';
import { ArrowRight, CheckCircle2, Cloud, FolderGit2, Github, Rocket, Zap } from 'lucide-react';
import { EnhancedConfig, GitHubUser } from '../types';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus';
import { SetupPanelTarget } from '../utils/onboarding';
import { useCloudAuth } from '../contexts/AuthContext';
import { isPublicDemoMode } from '../utils/demoMode';

interface SetupProgressBarProps {
  config: EnhancedConfig;
  githubUser?: GitHubUser | null;
  activePage: SetupPanelTarget;
  onNavigate?: (panel: SetupPanelTarget) => void;
  hasExistingEpisodes?: boolean;
  /** Optional class override for spacing */
  className?: string;
}

interface StepDef {
  number: 1 | 2 | 3 | 4;
  title: string;
  shortTitle: string;
  description: string;
  target: SetupPanelTarget;
  done: boolean;
}

export const SetupProgressBar: React.FC<SetupProgressBarProps> = ({
  config,
  githubUser,
  activePage,
  onNavigate,
  hasExistingEpisodes,
  className = 'mb-6',
}) => {
  const { cloudUser, advancedGitHubEnabled } = useCloudAuth();
  const demoMode = isPublicDemoMode();
  const status = useOnboardingStatus(config, githubUser, hasExistingEpisodes, cloudUser);

  // On spacepipe.app public Cloud mode, never show the 3-step GitHub setup progress bar
  // unless the user explicitly opted into Advanced GitHub self-hosting.
  if (status.isSetupComplete || (demoMode && !advancedGitHubEnabled && !githubUser)) {
    return null;
  }

  const steps: StepDef[] = [
    {
      number: 1,
      title: 'Connect GitHub',
      shortTitle: 'Connect',
      description: 'Log in so SpacePipe can save episodes to your account',
      target: 'github',
      done: status.step1Done,
    },
    {
      number: 2,
      title: 'Pick Your Archive Repo',
      shortTitle: 'Pick Repo',
      description: 'Choose or name the GitHub folder for your Spaces',
      target: 'config',
      done: status.step2Done,
    },
    {
      number: 3,
      title: 'Install SpacePipe Files',
      shortTitle: 'Install Files',
      description: '1-click setup for the downloader & podcast feed',
      target: 'deploy',
      done: status.step3Done,
    },
    {
      number: 4,
      title: 'Archive Your First Space',
      shortTitle: 'First Space',
      description: 'Paste a Space link or upload audio',
      target: 'dashboard',
      done: false,
    },
  ];

  // Determine which step should display "You are here":
  // If user is on GitHubConnect and Step 1 is already done (Step 2 is shown inline), highlight Step 2 if incomplete.
  const activeStepNumber: 1 | 2 | 3 | 4 =
    activePage === 'github'
      ? status.step1Done && !status.step2Done
        ? 2
        : 1
      : activePage === 'config'
        ? 2
        : activePage === 'deploy'
          ? 3
          : 4;

  // Determine whether the step for the user's current screen is complete so we can offer ONE unmistakable "Next Step ->" button
  let nextAction: { label: string; target: SetupPanelTarget } | null = null;
  if (activePage === 'github') {
    if (status.step1Done && status.step2Done) {
      nextAction = { label: 'Next Step: Install Files', target: 'deploy' };
    }
  } else if (activePage === 'config') {
    if (status.step2Done) {
      nextAction = { label: 'Next Step: Install Files', target: 'deploy' };
    } else if (!status.step1Done) {
      nextAction = { label: 'Start Step 1: Connect GitHub', target: 'github' };
    }
  } else if (activePage === 'deploy') {
    if (!status.step1Done) {
      nextAction = { label: 'Go to Step 1: Connect GitHub', target: 'github' };
    } else if (!status.step2Done) {
      nextAction = { label: 'Go to Step 2: Pick Repo', target: 'config' };
    }
  } else if (activePage === 'dashboard') {
    if (!status.step1Done) {
      nextAction = { label: 'Step 1: Connect GitHub', target: 'github' };
    } else if (!status.step2Done) {
      nextAction = { label: 'Step 2: Pick Your Repo', target: 'config' };
    } else if (!status.step3Done) {
      nextAction = { label: 'Step 3: Install Files', target: 'deploy' };
    }
  }

  return (
    <nav
      aria-label="SpacePipe setup progress"
      data-component="setup-progress-bar"
      className={`rounded-xl bg-slate-900/90 border border-slate-800 p-3.5 sm:p-4 ${className}`}
    >
      <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-white">Setup Progress</span>
          <span className="text-xs text-slate-400">
            · {status.completedSetupSteps} of 3 setup steps done
          </span>
        </div>

        {nextAction && onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate(nextAction.target)}
            className="inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 min-h-[38px] sm:min-h-0 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            <span>{nextAction.label}</span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      <ol className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        {steps.map(step => {
          const isCurrent = step.number === activeStepNumber;
          const clickable = Boolean(onNavigate);

          return (
            <li key={step.number} className="min-w-0">
              <button
                type="button"
                disabled={!clickable}
                onClick={() => onNavigate?.(step.target)}
                aria-current={isCurrent ? 'step' : undefined}
                className={`w-full h-full text-left p-2.5 rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                  clickable ? 'cursor-pointer' : 'cursor-default'
                } ${
                  isCurrent
                    ? 'bg-indigo-500/15 border-indigo-400/60 ring-1 ring-indigo-500/20'
                    : step.done
                      ? 'bg-emerald-500/5 border-emerald-500/25 hover:border-emerald-500/45'
                      : 'bg-slate-950/60 border-slate-800/90 hover:border-slate-700'
                }`}
              >
                <div className="flex items-start gap-2 min-w-0">
                  <span
                    className={`w-5 h-5 mt-0.5 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 ${
                      step.done
                        ? 'bg-emerald-500/20 text-emerald-400'
                        : isCurrent
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {step.done ? (
                      <>
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span className="sr-only">Completed: </span>
                      </>
                    ) : (
                      step.number
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className={`text-xs font-semibold leading-snug ${
                        isCurrent
                          ? 'text-white'
                          : step.done
                            ? 'text-emerald-300'
                            : 'text-slate-300'
                      }`}
                    >
                      <span className="sm:hidden">{step.shortTitle}</span>
                      <span className="hidden sm:inline">{step.title}</span>
                    </p>
                  </div>
                </div>

                <p className="hidden sm:block text-[11px] text-slate-400 mt-1.5 leading-snug line-clamp-2">
                  {isCurrent ? (
                    <span className="text-indigo-300 font-medium">You are here — {step.description}</span>
                  ) : (
                    step.description
                  )}
                </p>
                {isCurrent && (
                  <p className="sm:hidden text-[10px] text-indigo-300 font-medium mt-1">
                    You are here
                  </p>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
};

interface SetupNeededBannerProps {
  config: EnhancedConfig;
  githubUser?: GitHubUser | null;
  onNavigate?: (panel: SetupPanelTarget) => void;
  hasExistingEpisodes?: boolean;
  /** Feature label shown in the plain-English message, e.g. "Quick Ingest" or "Batch Submit" */
  featureLabel?: string;
  className?: string;
}

export const SetupNeededBanner: React.FC<SetupNeededBannerProps> = ({
  config,
  githubUser,
  onNavigate,
  hasExistingEpisodes,
  featureLabel = 'Quick Ingest',
  className = 'mb-6',
}) => {
  const { cloudUser, cloudAuthConfigured, openAuthModal, advancedGitHubEnabled } = useCloudAuth();
  const demoMode = isPublicDemoMode();
  const status = useOnboardingStatus(config, githubUser, hasExistingEpisodes, cloudUser);

  if (status.isSetupComplete) {
    return null;
  }

  // On spacepipe.app public Cloud mode, show 1-click Google Sign-In instead of GitHub steps.
  if (demoMode && !advancedGitHubEnabled && !githubUser) {
    return (
      <div
        data-component="setup-needed-banner"
        data-step="cloud-auth"
        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 sm:p-5 border rounded-xl bg-indigo-500/10 border-indigo-500/30 ${className}`}
      >
        <div className="flex items-start gap-3 min-w-0">
          <div className="mt-0.5">
            <Cloud size={18} aria-hidden="true" className="text-indigo-300 shrink-0" />
          </div>
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-semibold text-white leading-snug">
              Sign in with Google to unlock {featureLabel}.
            </p>
            <p className="text-xs text-slate-300 leading-relaxed">
              <span className="text-slate-100 font-medium">No GitHub needed — turn any X Space into speaker-labeled transcripts, AI-edited highlight reels in Montage Studio, and hands-free podcast episodes.</span>{' '}
              Stitch your best moments into shareable clips in seconds, or paste your personal RSS link once into YouTube, Spotify, or Apple Podcasts to auto-publish every Space (even 12+ hour marathons).
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            if (cloudAuthConfigured) {
              window.location.href = '/api/auth/google/login';
            } else {
              openAuthModal();
            }
          }}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] sm:min-h-0 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <span>Sign in Free with Google</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  let icon: React.ReactNode;
  let headline: string;
  let detail: string;
  let ctaLabel: string;
  let target: SetupPanelTarget;
  let toneClasses: string;

  if (!status.step1Done) {
    icon = <Github size={18} aria-hidden="true" className="text-indigo-300 shrink-0" />;
    headline = `Step 1 of 3: Connect your GitHub account to unlock ${featureLabel}.`;
    detail = 'Sign in with a free GitHub account so SpacePipe has a safe place to store your archived Spaces and podcast feed.';
    ctaLabel = 'Connect GitHub';
    target = 'github';
    toneClasses = 'bg-indigo-500/10 border-indigo-500/30';
  } else if (!status.step2Done) {
    icon = <FolderGit2 size={18} aria-hidden="true" className="text-amber-300 shrink-0" />;
    headline = status.username
      ? `GitHub is connected as @${status.username}! Next (Step 2 of 3): Choose which repository will store your archived Spaces.`
      : 'GitHub is connected! Next (Step 2 of 3): Choose which repository will store your archived Spaces.';
    detail = 'Pick an existing repository from your account or type a new folder name in Configuration.';
    ctaLabel = 'Pick Your Repository';
    target = 'config';
    toneClasses = 'bg-amber-500/10 border-amber-500/30';
  } else {
    icon = <Rocket size={18} aria-hidden="true" className="text-emerald-300 shrink-0" />;
    headline = `Almost ready! Final setup step (Step 3 of 3): Install SpacePipe's workflow files into ${status.repoSlug} so ${featureLabel} can run.`;
    detail = 'One click automatically adds the Space downloader, transcriber, and podcast RSS setup to your repository.';
    ctaLabel = 'Run 1-Click Install';
    target = 'deploy';
    toneClasses = 'bg-emerald-500/10 border-emerald-500/30';
  }

  return (
    <div
      data-component="setup-needed-banner"
      data-step={status.currentStep}
      className={`flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 sm:p-5 border rounded-xl ${toneClasses} ${className}`}
    >
      <div className="flex items-start gap-3 min-w-0">
        <div className="mt-0.5">{icon}</div>
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-semibold text-white leading-snug">{headline}</p>
          <p className="text-xs text-slate-300 leading-relaxed">{detail}</p>
        </div>
      </div>

      {onNavigate && (
        <button
          type="button"
          onClick={() => onNavigate(target)}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] sm:min-h-0 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <span>{ctaLabel}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
};

interface FirstSpaceNudgeProps {
  onFocusQuickIngest?: () => void;
  hasPublicList?: boolean;
  onSetupAutoWatch?: () => void;
  onRunHealthTest?: () => void;
  healthTestState?: 'idle' | 'running' | 'dispatched' | 'error';
  repoActionsUrl?: string;
}

export const FirstSpaceNudge: React.FC<FirstSpaceNudgeProps> = ({
  onFocusQuickIngest,
  hasPublicList = false,
  onSetupAutoWatch,
  onRunHealthTest,
  healthTestState = 'idle',
  repoActionsUrl,
}) => (
  <div
    data-component="first-space-nudge"
    className="flex flex-col items-center justify-center py-10 px-6 text-center bg-slate-900 border border-slate-800 rounded-xl space-y-3"
  >
    <div className="w-10 h-10 rounded-full bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
      <Zap size={18} aria-hidden="true" className="text-indigo-400" />
    </div>
    <div className="space-y-1 max-w-md">
      <p className="text-sm font-semibold text-white">You&apos;re all set!</p>
      <p className="text-xs text-slate-400 leading-relaxed">
        Paste any X Space link into Quick Ingest above to archive your first episode—or run a quick 30-second test to verify your repo is ready.
      </p>
    </div>
    <div className="flex flex-wrap items-center justify-center gap-2.5 pt-0.5">
      {onFocusQuickIngest && (
        <button
          type="button"
          onClick={onFocusQuickIngest}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 sm:py-2 min-h-[40px] sm:min-h-0 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <span>Paste a Space Link</span>
          <ArrowRight size={13} aria-hidden="true" />
        </button>
      )}
      {onRunHealthTest && (
        <button
          type="button"
          onClick={onRunHealthTest}
          disabled={healthTestState === 'running'}
          className="inline-flex items-center gap-1.5 px-3.5 py-2.5 sm:py-2 min-h-[40px] sm:min-h-0 rounded-lg bg-emerald-600/15 hover:bg-emerald-600/25 border border-emerald-500/40 text-emerald-200 text-xs font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
        >
          <span>
            {healthTestState === 'running'
              ? 'Starting Test…'
              : healthTestState === 'dispatched'
                ? 'Test Running on GitHub!'
                : 'Run 30-Second Test'}
          </span>
        </button>
      )}
      {!hasPublicList && onSetupAutoWatch && (
        <button
          type="button"
          onClick={onSetupAutoWatch}
          className="inline-flex items-center gap-1.5 px-3.5 py-2.5 sm:py-2 min-h-[40px] sm:min-h-0 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <span>Set up Auto-Watch (Zero cookies)</span>
        </button>
      )}
    </div>
    {healthTestState === 'dispatched' && repoActionsUrl && (
      <a
        href={repoActionsUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center min-h-[36px] sm:min-h-0 text-xs text-emerald-300 hover:text-emerald-200 underline underline-offset-2 font-medium rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
      >
        Watch your 30-second pipeline test in GitHub Actions →
      </a>
    )}
    {hasPublicList && (
      <p className="text-[11px] text-emerald-400 font-medium">
        Hands-free Auto-Watch is also monitoring your Public X List automatically.
      </p>
    )}
  </div>
);

export default SetupProgressBar;
