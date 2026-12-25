import { EnhancedConfig, GitHubUser } from '../types';
import { isPublicDemoMode } from './demoMode';

export interface DeployedInfo {
  owner: string;
  repo: string;
  at: number;
}

export type SetupPanelTarget = 'github' | 'config' | 'deploy' | 'dashboard';

export interface OnboardingStatus {
  step1Done: boolean;
  step2Done: boolean;
  step3Done: boolean;
  /** Steps 1, 2, and 3 are all completed — user is ready to archive their first Space. */
  isSetupComplete: boolean;
  /** Which step the user still needs to complete (1..3), or 4 when setup is complete. */
  currentStep: 1 | 2 | 3 | 4;
  /** Number of setup steps completed out of 3 (Connect, Pick Repo, Install). */
  completedSetupSteps: number;
  /** Best panel to route the user to finish their next incomplete step. */
  nextPanel: SetupPanelTarget;
  /** Connected username for friendly messaging, if available. */
  username: string;
  /** Formatted owner/repo label when both are set. */
  repoSlug: string;
}

export interface OnboardingOptions {
  deployedInfo?: DeployedInfo | null;
  hasExistingEpisodes?: boolean;
  demoMode?: boolean;
  cloudUser?: { displayName?: string; email?: string; feedSlug?: string } | null;
}

export function isRepoMarkedDeployed(
  config: Pick<EnhancedConfig, 'ownerName' | 'repoName'>,
  deployedInfo: DeployedInfo | null | undefined,
  options?: { hasExistingEpisodes?: boolean; demoMode?: boolean }
): boolean {
  const owner = (config.ownerName || '').trim().toLowerCase();
  const repo = (config.repoName || '').trim().toLowerCase();
  if (!owner || !repo) return false;

  if (options?.hasExistingEpisodes) return true;

  if (
    deployedInfo &&
    (deployedInfo.owner || '').trim().toLowerCase() === owner &&
    (deployedInfo.repo || '').trim().toLowerCase() === repo
  ) {
    return true;
  }

  // In local personal studio mode, Logan's origin repo is already deployed.
  const isDemo = options?.demoMode ?? isPublicDemoMode();
  const isPublicBuild = typeof __PUBLIC_BUILD__ !== 'undefined' && __PUBLIC_BUILD__ === true;
  if (
    !isDemo &&
    !isPublicBuild &&
    owner === 'aiandbotsgalore' &&
    repo === 'copy-spaces-to-youtube-pipeline'
  ) {
    return true;
  }

  return false;
}

export function getOnboardingStatus(
  config: Pick<EnhancedConfig, 'githubToken' | 'ownerName' | 'repoName'>,
  githubUser?: GitHubUser | null,
  options?: OnboardingOptions
): OnboardingStatus {
  const token = (config.githubToken || '').trim();
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();

  if (options?.cloudUser) {
    return {
      step1Done: true,
      step2Done: true,
      step3Done: true,
      isSetupComplete: true,
      currentStep: 4,
      completedSetupSteps: 3,
      nextPanel: 'dashboard',
      username: options.cloudUser.displayName || options.cloudUser.email || '',
      repoSlug: options.cloudUser.feedSlug ? `cloud/${options.cloudUser.feedSlug}` : 'cloud',
    };
  }

  const step1Done = Boolean(token || githubUser);
  const step2Done = step1Done && Boolean(owner && repo);
  const step3Done =
    step2Done &&
    isRepoMarkedDeployed(config, options?.deployedInfo, {
      hasExistingEpisodes: options?.hasExistingEpisodes,
      demoMode: options?.demoMode,
    });

  const isSetupComplete = step1Done && step2Done && step3Done;
  const completedSetupSteps = [step1Done, step2Done, step3Done].filter(Boolean).length;

  let currentStep: 1 | 2 | 3 | 4 = 4;
  let nextPanel: SetupPanelTarget = 'dashboard';
  if (!step1Done) {
    currentStep = 1;
    nextPanel = 'github';
  } else if (!step2Done) {
    currentStep = 2;
    nextPanel = 'config';
  } else if (!step3Done) {
    currentStep = 3;
    nextPanel = 'deploy';
  }

  return {
    step1Done,
    step2Done,
    step3Done,
    isSetupComplete,
    currentStep,
    completedSetupSteps,
    nextPanel,
    username: githubUser?.login || owner || '',
    repoSlug: owner && repo ? `${owner}/${repo}` : '',
  };
}
