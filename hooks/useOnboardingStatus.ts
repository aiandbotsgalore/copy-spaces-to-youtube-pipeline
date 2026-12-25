import { useEffect, useMemo, useState } from 'react';
import { EnhancedConfig, GitHubUser } from '../types';
import { DEPLOYED_CHANGE_EVENT, loadDeployedInfo } from '../utils/storage';
import { getOnboardingStatus, OnboardingStatus } from '../utils/onboarding';

export function useOnboardingStatus(
  config: Pick<EnhancedConfig, 'githubToken' | 'ownerName' | 'repoName'>,
  githubUser?: GitHubUser | null,
  hasExistingEpisodes?: boolean,
  cloudUser?: { displayName?: string; email?: string; feedSlug?: string } | null
): OnboardingStatus {
  const [deployedInfo, setDeployedInfo] = useState(() => loadDeployedInfo());

  useEffect(() => {
    const refresh = () => setDeployedInfo(loadDeployedInfo());
    window.addEventListener(DEPLOYED_CHANGE_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(DEPLOYED_CHANGE_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  return useMemo(
    () =>
      getOnboardingStatus(config, githubUser, {
        deployedInfo,
        hasExistingEpisodes,
        cloudUser,
      }),
    [config.githubToken, config.ownerName, config.repoName, githubUser, deployedInfo, hasExistingEpisodes, cloudUser]
  );
}
