import { useCallback, useEffect, useMemo, useState } from 'react';
import { EnhancedConfig } from '../types';
import { pushFile, readDefaultBranchTextFile } from '../utils/github';
import { friendlyGitHubError } from '../utils/submitSpace';
import {
  mergeTrackedProfiles,
  parseXProfileHandle,
  serializeWatchedHosts,
  TrackedProfileItem,
  TrackedProfileSubmission,
} from '../utils/trackedProfiles';
import watchedHostsJson from '../config/watched_hosts.json';

export const BASE_TRACKED_PROFILES: TrackedProfileItem[] = (
  watchedHostsJson.profiles || []
) as TrackedProfileItem[];

export interface TrackedProfilesNotice {
  kind: 'success' | 'error';
  message: string;
}

export interface AddProfilesResult {
  ok: boolean;
  added: string[];
  skipped: string[];
  notice: TrackedProfilesNotice;
}

function parseRepoProfiles(raw: string | null): TrackedProfileItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.profiles) ? (parsed.profiles as TrackedProfileItem[]) : [];
  } catch {
    return [];
  }
}

export function useTrackedProfiles(
  config: EnhancedConfig,
  onUpdateWatchedHosts: (hosts: string[]) => void
) {
  const [repoProfiles, setRepoProfiles] = useState<TrackedProfileItem[] | null>(null);
  const [loadingRepo, setLoadingRepo] = useState(false);
  const [syncingGithub, setSyncingGithub] = useState(false);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = !!(config.githubToken && owner && repo);
  const isOriginDemoRepo =
    !__PUBLIC_BUILD__ &&
    owner.toLowerCase() === 'aiandbotsgalore' &&
    repo.toLowerCase() === 'copy-spaces-to-youtube-pipeline';
  const cron = config.autoWatchCron || '13 * * * *';
  const pollSchedule = `Scheduled (${cron})`;

  // Load live config/watched_hosts.json from the connected GitHub repo
  useEffect(() => {
    let cancelled = false;
    if (!hasCredentials) {
      setRepoProfiles(null);
      setLoadingRepo(false);
      return;
    }

    setLoadingRepo(true);
    readDefaultBranchTextFile(config.githubToken, owner, repo, 'config/watched_hosts.json')
      .then(raw => {
        if (cancelled) return;
        setRepoProfiles(parseRepoProfiles(raw));
      })
      .catch(() => {
        if (!cancelled) setRepoProfiles(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingRepo(false);
      });

    return () => {
      cancelled = true;
    };
  }, [hasCredentials, config.githubToken, owner, repo]);

  // Build active watchlist:
  // - On a user's own repo (!isOriginDemoRepo), use their GitHub watched_hosts.json + local watchedHosts (never origin defaults).
  // - On the origin demo repo, use live GitHub watched_hosts.json if fetched, falling back to bundled watched_hosts.json.
  const profilesList = useMemo(() => {
    const baseSource: TrackedProfileItem[] =
      repoProfiles !== null
        ? repoProfiles
        : isOriginDemoRepo
          ? BASE_TRACKED_PROFILES
          : [];

    const list: TrackedProfileItem[] = baseSource.map(p => ({
      ...p,
      custom: !isOriginDemoRepo ? true : Boolean(p.custom),
    }));
    const existingHandles = new Set(list.map(p => p.handle.toLowerCase()));

    if (config.watchedHosts && Array.isArray(config.watchedHosts)) {
      config.watchedHosts.forEach(h => {
        const clean = parseXProfileHandle(h);
        if (clean && !existingHandles.has(clean.toLowerCase())) {
          existingHandles.add(clean.toLowerCase());
          list.push({
            id: `custom-${clean.toLowerCase()}`,
            handle: clean,
            displayName: `@${clean}`,
            role: hasCredentials ? 'Watched Account (Browser Copy)' : 'Watched Account (Browser Only)',
            avatarEmoji: '🛰️',
            color: 'indigo',
            watchSources: ['x-timeline'],
            pollSchedule: hasCredentials ? pollSchedule : 'Manual Scan Only',
            custom: true,
          });
        }
      });
    }

    return list;
  }, [repoProfiles, isOriginDemoRepo, config.watchedHosts, hasCredentials, pollSchedule]);

  const loadLatestRepoBase = useCallback(async (): Promise<TrackedProfileItem[]> => {
    if (repoProfiles !== null) return repoProfiles;
    const raw = await readDefaultBranchTextFile(config.githubToken, owner, repo, 'config/watched_hosts.json');
    if (raw !== null) {
      return parseRepoProfiles(raw);
    }
    return isOriginDemoRepo ? BASE_TRACKED_PROFILES : [];
  }, [repoProfiles, config.githubToken, owner, repo, isOriginDemoRepo]);

  const addProfiles = useCallback(
    async (submissions: TrackedProfileSubmission[]): Promise<AddProfilesResult> => {
      if (submissions.length === 0) {
        return {
          ok: false,
          added: [],
          skipped: [],
          notice: { kind: 'error', message: 'Enter at least one valid X handle or profile URL.' },
        };
      }

      if (hasCredentials) {
        setSyncingGithub(true);
        try {
          const base = await loadLatestRepoBase();
          const { profiles: nextProfiles, added, skipped } = mergeTrackedProfiles(
            base,
            submissions,
            pollSchedule
          );

          if (added.length === 0) {
            const label = skipped.length === 1 ? `@${skipped[0]} is` : `${skipped.length} profiles are`;
            return {
              ok: true,
              added: [],
              skipped,
              notice: {
                kind: 'success',
                message: `${label} already being tracked in ${owner}/${repo}.`,
              },
            };
          }

          const commitMessage =
            added.length === 1
              ? `chore: watch @${added[0]} for automatic Space downloads`
              : `chore: watch ${added.length} X accounts (${added.map(h => `@${h}`).join(', ')})`;

          const jsonContent = serializeWatchedHosts(nextProfiles, cron);
          await pushFile(
            config.githubToken,
            owner,
            repo,
            'config/watched_hosts.json',
            jsonContent,
            commitMessage
          );

          const savedProfiles = nextProfiles.map(p => ({ ...p }));
          setRepoProfiles(savedProfiles);

          // Keep browser watchedHosts in sync after GitHub write succeeds
          const currentWatched = config.watchedHosts || [];
          const existingSet = new Set(currentWatched.map(h => h.trim().replace(/^@/, '').toLowerCase()));
          const additions = added.filter(h => !existingSet.has(h.toLowerCase()));
          if (additions.length > 0) {
            onUpdateWatchedHosts([...currentWatched, ...additions]);
          }

          const addedText = added.length === 1 ? `@${added[0]}` : `${added.length} profiles (${added.map(h => `@${h}`).join(', ')})`;
          const skippedSuffix = skipped.length > 0 ? ` (${skipped.length} already tracked)` : '';
          return {
            ok: true,
            added,
            skipped,
            notice: {
              kind: 'success',
              message: `Saved ${addedText} to ${owner}/${repo} (config/watched_hosts.json)${skippedSuffix}. New Spaces will auto-download on schedule.`,
            },
          };
        } catch (err) {
          return {
            ok: false,
            added: [],
            skipped: [],
            notice: {
              kind: 'error',
              message: friendlyGitHubError(err, 'saving watched accounts to GitHub'),
            },
          };
        } finally {
          setSyncingGithub(false);
        }
      }

      // Browser-only mode (no GitHub connected)
      const { added, skipped } = mergeTrackedProfiles(profilesList, submissions, 'Manual Scan Only');
      if (added.length === 0) {
        const label = skipped.length === 1 ? `@${skipped[0]} is` : `${skipped.length} profiles are`;
        return {
          ok: true,
          added: [],
          skipped,
          notice: {
            kind: 'success',
            message: `${label} already on your tracked list.`,
          },
        };
      }

      const currentWatched = config.watchedHosts || [];
      const existingSet = new Set(currentWatched.map(h => h.trim().replace(/^@/, '').toLowerCase()));
      const additions = added.filter(h => !existingSet.has(h.toLowerCase()));
      if (additions.length > 0) {
        onUpdateWatchedHosts([...currentWatched, ...additions]);
      }

      const addedText = added.length === 1 ? `@${added[0]}` : `${added.length} profiles (${added.map(h => `@${h}`).join(', ')})`;
      const skippedSuffix = skipped.length > 0 ? ` (${skipped.length} already tracked)` : '';
      return {
        ok: true,
        added,
        skipped,
        notice: {
          kind: 'success',
          message: `Added ${addedText} locally${skippedSuffix}. Connect GitHub in Settings to save to your repo for automatic hourly downloads.`,
        },
      };
    },
    [
      hasCredentials,
      loadLatestRepoBase,
      pollSchedule,
      owner,
      repo,
      cron,
      config.githubToken,
      config.watchedHosts,
      onUpdateWatchedHosts,
      profilesList,
    ]
  );

  const removeProfile = useCallback(
    async (handle: string): Promise<TrackedProfilesNotice> => {
      const targetLower = handle.toLowerCase();

      if (hasCredentials) {
        setSyncingGithub(true);
        try {
          const base = await loadLatestRepoBase();
          const nextProfiles = base.filter(p => p.handle.toLowerCase() !== targetLower);
          if (nextProfiles.length !== base.length) {
            const jsonContent = serializeWatchedHosts(nextProfiles, cron);
            await pushFile(
              config.githubToken,
              owner,
              repo,
              'config/watched_hosts.json',
              jsonContent,
              `chore: remove @${handle} from watched X accounts`
            );
            setRepoProfiles(nextProfiles);
          }

          const updatedWatched = (config.watchedHosts || []).filter(
            h => h.trim().replace(/^@/, '').toLowerCase() !== targetLower
          );
          onUpdateWatchedHosts(updatedWatched);

          return {
            kind: 'success',
            message: nextProfiles.length !== base.length
              ? `Removed @${handle} from ${owner}/${repo} (config/watched_hosts.json).`
              : `Removed @${handle} from browser watchlist.`,
          };
        } catch (err) {
          return {
            kind: 'error',
            message: friendlyGitHubError(err, 'removing watched account from GitHub'),
          };
        } finally {
          setSyncingGithub(false);
        }
      }

      const updatedWatched = (config.watchedHosts || []).filter(
        h => h.trim().replace(/^@/, '').toLowerCase() !== targetLower
      );
      onUpdateWatchedHosts(updatedWatched);
      return {
        kind: 'success',
        message: `Removed @${handle} from browser watchlist.`,
      };
    },
    [hasCredentials, loadLatestRepoBase, cron, config.githubToken, owner, repo, config.watchedHosts, onUpdateWatchedHosts]
  );

  return {
    profilesList,
    loadingRepo,
    syncingGithub,
    hasCredentials,
    isOriginDemoRepo,
    owner,
    repo,
    cron,
    addProfiles,
    removeProfile,
  };
}
