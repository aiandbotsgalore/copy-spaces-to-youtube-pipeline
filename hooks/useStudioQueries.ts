import { useQuery } from '@tanstack/react-query';
import { EnhancedConfig, Release } from '../types';
import { getReleases, mergeReleasesWithSummaryIndex } from '../utils/github';
import { fetchSummaryIndex } from '../utils/transcriptData';
import { fetchJsonCandidates } from '../utils/safeFetch';
import { sortReleasesByRecordedDate } from '../utils/dates';
import { cloudSpaceToRelease, listCloudSpaces } from '../utils/cloudApi';
import { hasAnyActiveEpisodeWork } from '../utils/episodeProgress';

export function useReleasesQuery(config: EnhancedConfig, cloudUserId?: string | null) {
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const token = (config.githubToken || '').trim();
  const hasRepo = !!(owner && repo);
  const enabled = Boolean(cloudUserId) || hasRepo || __PUBLIC_BUILD__;

  return useQuery<Release[]>({
    queryKey: ['releases', cloudUserId ? `cloud:${cloudUserId}` : owner, repo, Boolean(token)],
    enabled,
    queryFn: async () => {
      if (cloudUserId) {
        const spaces = await listCloudSpaces();
        return sortReleasesByRecordedDate(spaces.map(cloudSpaceToRelease), 'desc');
      }
      if (!hasRepo) {
        const summaryIndex = await fetchSummaryIndex('', '').catch(() => []);
        return mergeReleasesWithSummaryIndex([], summaryIndex, '', '');
      }
      const [liveReleases, summaryIndex] = await Promise.all([
        getReleases(token, owner, repo).catch(() => [] as Release[]),
        fetchSummaryIndex(owner, repo).catch(() => []),
      ]);
      if (liveReleases.length === 0 && summaryIndex.length === 0) {
        // Surface real error if both live and local archive failed
        const data = await getReleases(token, owner, repo);
        return sortReleasesByRecordedDate(data, 'desc');
      }
      return mergeReleasesWithSummaryIndex(liveReleases, summaryIndex, owner, repo);
    },
    staleTime: 1000 * 60 * 3,
    gcTime: 1000 * 60 * 30,
    refetchInterval: query =>
      hasAnyActiveEpisodeWork(query.state.data) ? 3500 : false,
  });
}

export function useVoiceProfilesQuery(owner?: string, repo?: string) {
  const cleanOwner = (owner || '').trim();
  const cleanRepo = (repo || '').trim();
  return useQuery<any>({
    queryKey: ['voice_profiles', cleanOwner, cleanRepo],
    queryFn: async ({ signal }) => {
      const candidates = [
        '/voice_profiles.json',
        './voice_profiles.json',
        ...(cleanOwner && cleanRepo
          ? [`https://raw.githubusercontent.com/${cleanOwner}/${cleanRepo}/master/public/voice_profiles.json`]
          : []),
      ];
      const hit = await fetchJsonCandidates<any>(candidates, {
        signal,
        validate: d => Boolean(d && (d.profiles || Array.isArray(d))),
      });
      return hit?.data ?? null;
    },
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 30,
  });
}

export function useSummaryIndexQuery(owner?: string, repo?: string) {
  const cleanOwner = (owner || '').trim();
  const cleanRepo = (repo || '').trim();
  return useQuery<any[]>({
    queryKey: ['transcripts_summary_index', cleanOwner, cleanRepo],
    queryFn: async ({ signal }) => {
      const candidates = [
        './transcripts/transcripts_summary_index.json',
        '/transcripts/transcripts_summary_index.json',
        ...(cleanOwner && cleanRepo
          ? [`https://raw.githubusercontent.com/${cleanOwner}/${cleanRepo}/master/public/transcripts/transcripts_summary_index.json`]
          : []),
      ];
      const hit = await fetchJsonCandidates<any[]>(candidates, {
        signal,
        validate: d => Array.isArray(d),
      });
      return hit?.data ?? [];
    },
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 30,
  });
}
