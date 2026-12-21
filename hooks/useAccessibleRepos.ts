import { useCallback, useEffect, useState } from 'react';
import { AccessibleRepo, listAccessibleRepos } from '../utils/github';

interface RepoCacheEntry {
  token: string;
  repos: AccessibleRepo[];
  fetchedAt: number;
}

let cachedEntry: RepoCacheEntry | null = null;
const CACHE_TTL_MS = 60_000;

export function clearAccessibleReposCache(): void {
  cachedEntry = null;
}

export function useAccessibleRepos(token: string) {
  const trimmed = (token || '').trim();
  const hasFreshCache =
    Boolean(trimmed) &&
    cachedEntry !== null &&
    cachedEntry.token === trimmed &&
    Date.now() - cachedEntry.fetchedAt < CACHE_TTL_MS;

  const [repos, setRepos] = useState<AccessibleRepo[]>(() =>
    hasFreshCache && cachedEntry ? cachedEntry.repos : []
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [loaded, setLoaded] = useState<boolean>(hasFreshCache);
  const [error, setError] = useState<string>('');

  const fetchRepos = useCallback(
    async (force = false) => {
      if (!trimmed) {
        setRepos([]);
        setLoaded(false);
        setLoading(false);
        setError('');
        return;
      }

      if (
        !force &&
        cachedEntry &&
        cachedEntry.token === trimmed &&
        Date.now() - cachedEntry.fetchedAt < CACHE_TTL_MS
      ) {
        setRepos(cachedEntry.repos);
        setLoaded(true);
        setError('');
        return;
      }

      setLoading(true);
      setError('');
      try {
        const list = await listAccessibleRepos(trimmed);
        cachedEntry = { token: trimmed, repos: list, fetchedAt: Date.now() };
        setRepos(list);
        setLoaded(true);
      } catch (err) {
        setError((err as Error)?.message || 'Could not load your GitHub repositories.');
        setLoaded(true);
      } finally {
        setLoading(false);
      }
    },
    [trimmed]
  );

  useEffect(() => {
    if (!trimmed) {
      setRepos([]);
      setLoaded(false);
      setLoading(false);
      setError('');
      return;
    }
    void fetchRepos(false);
  }, [trimmed, fetchRepos]);

  const refresh = useCallback(() => {
    void fetchRepos(true);
  }, [fetchRepos]);

  return { repos, loading, loaded, error, refresh };
}
