import { useEffect, useState } from 'react';

export interface GitHubOAuthStatus {
  checked: boolean;
  configured: boolean;
  appSlug: string;
}

const DEFAULT_STATUS: GitHubOAuthStatus = {
  checked: false,
  configured: false,
  appSlug: 'spacepipe',
};

let cachedStatus: GitHubOAuthStatus | null = null;
let inflightPromise: Promise<GitHubOAuthStatus> | null = null;

function fetchOAuthStatus(): Promise<GitHubOAuthStatus> {
  if (cachedStatus) return Promise.resolve(cachedStatus);
  if (inflightPromise) return inflightPromise;

  inflightPromise = fetch('/api/auth/github/status', { cache: 'no-store' })
    .then(async res => {
      if (!res.ok) return null;
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return null;
      return (await res.json()) as { configured?: boolean; appSlug?: string } | null;
    })
    .then(data => {
      const next: GitHubOAuthStatus = {
        checked: true,
        configured: Boolean(data?.configured),
        appSlug: data?.appSlug || 'spacepipe',
      };
      cachedStatus = next;
      return next;
    })
    .catch(() => {
      const fallback: GitHubOAuthStatus = { ...DEFAULT_STATUS, checked: true };
      cachedStatus = fallback;
      return fallback;
    })
    .finally(() => {
      inflightPromise = null;
    });

  return inflightPromise;
}

export function useGitHubOAuthStatus(enabled = true): GitHubOAuthStatus {
  const [status, setStatus] = useState<GitHubOAuthStatus>(() => cachedStatus ?? DEFAULT_STATUS);

  useEffect(() => {
    if (!enabled) return;
    if (cachedStatus) {
      setStatus(cachedStatus);
      return;
    }

    let cancelled = false;
    void fetchOAuthStatus().then(next => {
      if (!cancelled) setStatus(next);
    });

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return status;
}
