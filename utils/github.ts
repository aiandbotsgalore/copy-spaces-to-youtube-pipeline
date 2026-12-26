import { GitHubUser, WorkflowRun, Release, ReleaseAsset, EpisodePart } from '../types';
import { sortReleasesByRecordedDate } from './dates';
import { estimatePartDurationSec, isLikelyTranscriptAsset, transcriptAssetScore, type EpisodeSummary } from './transcriptData';

const BASE = 'https://api.github.com';

export class GitHubApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

export interface RepositoryTextFile {
  content: string;
  sha: string;
}

export interface GitHubRateLimitInfo {
  limit: number;
  remaining: number;
  reset: number;
  used: number;
}

interface CachedResponse {
  etag: string;
  data: any;
  status: number;
  timestamp: number;
}

const ETAG_CACHE = new Map<string, CachedResponse>();
let lastRateLimit: GitHubRateLimitInfo | null = null;
const rateLimitListeners = new Set<(info: GitHubRateLimitInfo) => void>();

export function getCachedRateLimit(): GitHubRateLimitInfo | null {
  return lastRateLimit;
}

export function onRateLimitChange(listener: (info: GitHubRateLimitInfo) => void): () => void {
  rateLimitListeners.add(listener);
  if (lastRateLimit) listener(lastRateLimit);
  return () => { rateLimitListeners.delete(listener); };
}

function updateRateLimitFromHeaders(headers: Headers) {
  const limit = headers.get('x-ratelimit-limit');
  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  const used = headers.get('x-ratelimit-used');
  if (limit && remaining && reset) {
    lastRateLimit = {
      limit: parseInt(limit, 10),
      remaining: parseInt(remaining, 10),
      reset: parseInt(reset, 10),
      used: used ? parseInt(used, 10) : 0,
    };
    rateLimitListeners.forEach(cb => {
      try { cb(lastRateLimit!); } catch { /* ignore */ }
    });
  }
}

async function ghFetch(token: string, path: string, options: RequestInit = {}) {
  const url = path.startsWith('http') ? path : `${BASE}${path}`;
  const method = (options.method || 'GET').toUpperCase();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(options.headers as Record<string, string> || {}),
  };
  if (token && token.trim()) {
    headers['Authorization'] = `Bearer ${token.trim()}`;
  }
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const cacheKey = `${(token || 'anon').slice(-6)}:${url}`;
  const isGet = method === 'GET';

  if (isGet && ETAG_CACHE.has(cacheKey)) {
    const cached = ETAG_CACHE.get(cacheKey)!;
    if (cached.etag) {
      headers['If-None-Match'] = cached.etag;
    }
  }

  const res = await fetch(url, {
    ...options,
    headers,
  });

  updateRateLimitFromHeaders(res.headers);

  // If 304 Not Modified, serve cached body cleanly
  if (isGet && res.status === 304 && ETAG_CACHE.has(cacheKey)) {
    const cached = ETAG_CACHE.get(cacheKey)!;
    return new Response(JSON.stringify(cached.data), {
      status: 200,
      headers: res.headers,
    });
  }

  // If 200 with an ETag, store in cache for subsequent polling
  if (isGet && res.status === 200) {
    const etag = res.headers.get('etag');
    if (etag) {
      const cloned = res.clone();
      cloned.json().then(data => {
        ETAG_CACHE.set(cacheKey, {
          etag,
          data,
          status: 200,
          timestamp: Date.now(),
        });
      }).catch(() => {});
    }
  }

  // Mutation commands invalidate the cache
  if (!isGet && res.ok) {
    ETAG_CACHE.clear();
  }

  return res;
}

function assertNotRateLimited(res: Response) {
  if (res.status === 429 || (res.status === 403 && res.headers.get('X-RateLimit-Remaining') === '0')) {
    const reset = res.headers.get('X-RateLimit-Reset');
    const msg = reset
      ? `GitHub rate limit reached. Resets at ${new Date(Number(reset) * 1000).toLocaleTimeString()}.`
      : 'GitHub rate limit reached. Try again in a few minutes.';
    throw new Error(msg);
  }
}

async function githubError(res: Response, fallback: string): Promise<GitHubApiError> {
  const data = await res.json().catch(() => ({})) as { message?: string };
  return new GitHubApiError(data.message || fallback, res.status);
}

function encodeRepositoryPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function encodeText(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let binary = '';
  bytes.forEach(byte => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

function decodeText(content: string): string {
  const binary = atob(content.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export interface AccessibleRepo {
  id: number;
  name: string;
  full_name: string;
  owner: string;
  isPrivate: boolean;
  default_branch: string;
  updated_at: string;
  html_url: string;
}

export interface GitHubAppRepoAccessCheck {
  isAppToken: boolean;
  installedOnRepo: boolean;
  hasContentsWrite: boolean;
  hasWorkflowsWrite: boolean;
  installationHtmlUrl: string;
}

/**
 * GitHub App user-to-server OAuth tokens always begin with `ghu_`.
 * Unlike classic PATs, `GET /user/repos` with a `ghu_` token returns public repos
 * that the GitHub App is NOT installed on (which fail on write with 403
 * "Resource not accessible by integration").
 */
export function isGitHubAppToken(token: string): boolean {
  return (token || '').trim().startsWith('ghu_');
}

function mapRawRepo(raw: any): AccessibleRepo | null {
  if (!raw || typeof raw.name !== 'string' || !raw.owner?.login) return null;
  return {
    id: Number(raw.id) || 0,
    name: raw.name,
    full_name: raw.full_name || `${raw.owner.login}/${raw.name}`,
    owner: String(raw.owner.login),
    isPrivate: Boolean(raw.private),
    default_branch: String(raw.default_branch || 'main'),
    updated_at: String(raw.updated_at || ''),
    html_url: String(raw.html_url || `https://github.com/${raw.owner.login}/${raw.name}`),
  };
}

/**
 * Lists GitHub repositories the current token can actually write to.
 * - For GitHub App tokens (`ghu_`), ONLY returns repositories explicitly granted
 *   to the user's SpacePipe GitHub App installations (prevents selecting an
 *   unapproved public repo that would fail on Step 3 with 403).
 * - For Personal Access Tokens (`ghp_` / `github_pat_`), queries `/user/repos`.
 */
export async function listAccessibleRepos(token: string): Promise<AccessibleRepo[]> {
  if (!token || !token.trim()) return [];
  const byFullName = new Map<string, AccessibleRepo>();
  const appToken = isGitHubAppToken(token);

  const collectFromInstallations = async () => {
    try {
      const instRes = await ghFetch(token, '/user/installations?per_page=30');
      assertNotRateLimited(instRes);
      if (!instRes.ok) return;
      const instData = (await instRes.json()) as { installations?: Array<{ id: number }> };
      const installations = Array.isArray(instData?.installations) ? instData.installations : [];
      for (const inst of installations.slice(0, 10)) {
        const reposRes = await ghFetch(token, `/user/installations/${inst.id}/repositories?per_page=100`);
        if (!reposRes.ok) continue;
        const reposData = (await reposRes.json()) as { repositories?: unknown[] };
        if (Array.isArray(reposData?.repositories)) {
          for (const item of reposData.repositories) {
            const mapped = mapRawRepo(item);
            if (mapped) byFullName.set(mapped.full_name.toLowerCase(), mapped);
          }
        }
      }
    } catch {
      // Ignore installation lookup failures and return whatever was gathered
    }
  };

  if (appToken) {
    await collectFromInstallations();
  } else {
    try {
      const res = await ghFetch(token, '/user/repos?sort=updated&per_page=100&type=all');
      assertNotRateLimited(res);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          for (const item of data) {
            const mapped = mapRawRepo(item);
            if (mapped) byFullName.set(mapped.full_name.toLowerCase(), mapped);
          }
        }
      }
    } catch {
      // Fall through to installation lookup fallback
    }
    if (byFullName.size === 0) {
      await collectFromInstallations();
    }
  }

  return Array.from(byFullName.values()).sort((a, b) =>
    (b.updated_at || '').localeCompare(a.updated_at || '')
  );
}

/**
 * Verifies whether a GitHub App token (`ghu_`) has an installation covering `owner/repo`
 * with both `contents: write` and `workflows: write`.
 */
export async function inspectGitHubAppRepoAccess(
  token: string,
  owner: string,
  repo: string,
  appSlug = 'spacepipe'
): Promise<GitHubAppRepoAccessCheck> {
  const defaultInstallUrl = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`;
  if (!isGitHubAppToken(token)) {
    return {
      isAppToken: false,
      installedOnRepo: true,
      hasContentsWrite: true,
      hasWorkflowsWrite: true,
      installationHtmlUrl: defaultInstallUrl,
    };
  }

  const targetSlug = `${owner.trim()}/${repo.trim()}`.toLowerCase();
  let fallbackInstallUrl = defaultInstallUrl;

  try {
    const instRes = await ghFetch(token, '/user/installations?per_page=30');
    assertNotRateLimited(instRes);
    if (!instRes.ok) {
      return {
        isAppToken: true,
        installedOnRepo: false,
        hasContentsWrite: false,
        hasWorkflowsWrite: false,
        installationHtmlUrl: defaultInstallUrl,
      };
    }

    const instData = (await instRes.json()) as {
      installations?: Array<{
        id: number;
        html_url?: string;
        permissions?: Record<string, string>;
      }>;
    };
    const installations = Array.isArray(instData?.installations) ? instData.installations : [];
    if (installations[0]?.html_url) {
      fallbackInstallUrl = installations[0].html_url;
    }

    for (const inst of installations.slice(0, 10)) {
      const reposRes = await ghFetch(token, `/user/installations/${inst.id}/repositories?per_page=100`);
      if (!reposRes.ok) continue;
      const reposData = (await reposRes.json()) as { repositories?: Array<{ full_name?: string }> };
      const match = (reposData?.repositories || []).some(
        r => String(r?.full_name || '').toLowerCase() === targetSlug
      );
      if (match) {
        const perms = inst.permissions || {};
        return {
          isAppToken: true,
          installedOnRepo: true,
          hasContentsWrite: perms.contents === 'write',
          hasWorkflowsWrite: perms.workflows === 'write',
          installationHtmlUrl: inst.html_url || defaultInstallUrl,
        };
      }
    }
  } catch {
    // Fall through to safe negative result
  }

  return {
    isAppToken: true,
    installedOnRepo: false,
    hasContentsWrite: false,
    hasWorkflowsWrite: false,
    installationHtmlUrl: fallbackInstallUrl,
  };
}

export async function validateToken(token: string): Promise<GitHubUser> {
  const res = await ghFetch(token, '/user');
  assertNotRateLimited(res);
  if (!res.ok) throw new Error('Invalid token or insufficient permissions.');
  return res.json();
}

export async function repoExists(token: string, owner: string, repo: string): Promise<boolean> {
  const res = await ghFetch(token, `/repos/${owner}/${repo}`);
  assertNotRateLimited(res);
  return res.ok;
}

export async function getRepositoryDefaultBranch(
  token: string,
  owner: string,
  repo: string
): Promise<string> {
  const res = await ghFetch(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
  assertNotRateLimited(res);
  if (!res.ok) throw await githubError(res, 'Could not read the repository settings.');
  const data = await res.json() as { default_branch?: string };
  if (!data.default_branch) throw new Error('The repository does not have a default branch yet.');
  return data.default_branch;
}

export async function readRepositoryTextFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  branch: string
): Promise<RepositoryTextFile | null> {
  const encodedPath = encodeRepositoryPath(path);
  const res = await ghFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`
  );
  assertNotRateLimited(res);
  if (res.status === 404) return null;
  if (!res.ok) throw await githubError(res, `Could not read ${path}.`);
  const data = await res.json() as { content?: string; encoding?: string; sha?: string; type?: string };
  if (data.type !== 'file' || data.encoding !== 'base64' || !data.sha || data.content === undefined) {
    throw new Error(`${path} is not a readable text file.`);
  }
  return { content: decodeText(data.content), sha: data.sha };
}

export async function writeRepositoryTextFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  branch: string,
  sha?: string
): Promise<void> {
  const encodedPath = encodeRepositoryPath(path);
  let fileSha = sha;

  if (!fileSha) {
    try {
      const checkRes = await ghFetch(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`
      );
      if (checkRes.ok) {
        const data = await checkRes.json() as { sha?: string };
        fileSha = data.sha;
      }
    } catch {
      // file does not exist yet
    }
  }

  const body: Record<string, string> = {
    message,
    content: encodeText(content),
    branch,
  };
  if (fileSha) body.sha = fileSha;

  const res = await ghFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
    { method: 'PUT', body: JSON.stringify(body) }
  );
  assertNotRateLimited(res);
  if (!res.ok) throw await githubError(res, `Could not update ${path}.`);
}

export async function writeRepositoryBinaryFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  base64Content: string,
  message: string,
  branch: string,
  sha?: string
): Promise<void> {
  const encodedPath = encodeRepositoryPath(path);
  let fileSha = sha;

  if (!fileSha) {
    try {
      const checkRes = await ghFetch(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`
      );
      if (checkRes.ok) {
        const data = await checkRes.json() as { sha?: string };
        fileSha = data.sha;
      }
    } catch {
      // file does not exist yet
    }
  }

  const body: Record<string, string> = {
    message,
    content: base64Content,
    branch,
  };
  if (fileSha) body.sha = fileSha;

  const res = await ghFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
    { method: 'PUT', body: JSON.stringify(body) }
  );
  assertNotRateLimited(res);
  if (!res.ok) throw await githubError(res, `Could not upload binary file ${path}.`);
}

export async function appendLineToRepositoryTextFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  line: string,
  message: string,
  maxAttempts = 3
): Promise<void> {
  const branch = await getRepositoryDefaultBranch(token, owner, repo);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await readRepositoryTextFile(token, owner, repo, path, branch);
    const existing = current?.content.replace(/(?:\r?\n)+$/, '') || '';
    const updated = existing ? `${existing}\n${line}\n` : `${line}\n`;

    try {
      await writeRepositoryTextFile(token, owner, repo, path, updated, message, branch, current?.sha);
      return;
    } catch (error) {
      const isConflict = error instanceof GitHubApiError && (error.status === 409 || error.status === 422);
      if (!isConflict || attempt === maxAttempts) {
        if (isConflict) {
          throw new Error(`Queue update conflict after ${maxAttempts} attempts. Reload and try again.`);
        }
        throw error;
      }
    }
  }
}

export async function appendLinesToRepositoryTextFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  lines: string[],
  message: string,
  maxAttempts = 3
): Promise<{ addedCount: number; totalCount: number }> {
  const cleanLines = lines.map(l => l.trim()).filter(Boolean);
  if (cleanLines.length === 0) {
    return { addedCount: 0, totalCount: 0 };
  }
  const branch = await getRepositoryDefaultBranch(token, owner, repo);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await readRepositoryTextFile(token, owner, repo, path, branch);
    const existing = current?.content.replace(/(?:\r?\n)+$/, '') || '';
    const existingList = existing ? existing.split(/\r?\n/).map(l => l.trim()).filter(Boolean) : [];
    const updated = existing ? `${existing}\n${cleanLines.join('\n')}\n` : `${cleanLines.join('\n')}\n`;

    try {
      await writeRepositoryTextFile(token, owner, repo, path, updated, message, branch, current?.sha);
      return { addedCount: cleanLines.length, totalCount: existingList.length + cleanLines.length };
    } catch (error) {
      const isConflict = error instanceof GitHubApiError && (error.status === 409 || error.status === 422);
      if (!isConflict || attempt === maxAttempts) {
        if (isConflict) {
          throw new Error(`Queue update conflict after ${maxAttempts} attempts. Reload and try again.`);
        }
        throw error;
      }
    }
  }
  return { addedCount: cleanLines.length, totalCount: cleanLines.length };
}

export async function createRepo(token: string, name: string, description: string): Promise<void> {
  const res = await ghFetch(token, '/user/repos', {
    method: 'POST',
    body: JSON.stringify({ name, description, private: false, auto_init: true }),
  });
  assertNotRateLimited(res);
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { message?: string };
    const rawMsg = err.message || 'Failed to create repository.';
    if (res.status === 403 && /resource not accessible by integration/i.test(rawMsg)) {
      throw new GitHubApiError(
        'SpacePipe GitHub App cannot auto-create brand-new repositories directly. Create an empty repository on GitHub first, approve SpacePipe for it, then tap Resume.',
        403
      );
    }
    throw new GitHubApiError(rawMsg, res.status);
  }
}

async function getFileSha(token: string, owner: string, repo: string, path: string): Promise<string | null> {
  const res = await ghFetch(token, `/repos/${owner}/${repo}/contents/${path}`);
  if (!res.ok) return null;
  const data = await res.json();
  return data.sha || null;
}

export async function readDefaultBranchTextFile(
  token: string,
  owner: string,
  repo: string,
  path: string
): Promise<string | null> {
  const encodedPath = encodeRepositoryPath(path);
  const res = await ghFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`
  );
  assertNotRateLimited(res);
  if (res.status === 404) return null;
  if (!res.ok) throw await githubError(res, `Could not read ${path}.`);
  const data = (await res.json()) as { content?: string; encoding?: string; type?: string };
  if (data.type !== 'file' || data.encoding !== 'base64' || data.content === undefined) {
    return null;
  }
  return decodeText(data.content);
}

export async function pushFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  isBinary = false
): Promise<void> {
  const sha = await getFileSha(token, owner, repo, path);
  const encoded = isBinary ? content : btoa(unescape(encodeURIComponent(content)));
  const body: Record<string, unknown> = { message, content: encoded };
  if (sha) body.sha = sha;
  const res = await ghFetch(token, `/repos/${owner}/${repo}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  assertNotRateLimited(res);
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { message?: string };
    const rawMsg = err.message || `Failed to push ${path}`;
    if (res.status === 403 && /resource not accessible by integration/i.test(rawMsg)) {
      const isWorkflow = path.startsWith('.github/workflows/');
      throw new GitHubApiError(
        isWorkflow
          ? `GitHub blocked pushing ${path} ("Resource not accessible by integration"). Grant the SpacePipe GitHub App access to ${owner}/${repo} (with Workflows: Read & write) on GitHub, then tap Resume.`
          : `GitHub blocked writing ${path} ("Resource not accessible by integration"). Approve the SpacePipe GitHub App for ${owner}/${repo} on GitHub, then tap Resume.`,
        403
      );
    }
    throw new GitHubApiError(rawMsg, res.status);
  }
}

export async function enablePages(token: string, owner: string, repo: string): Promise<void> {
  const res = await ghFetch(token, `/repos/${owner}/${repo}/pages`, {
    method: 'POST',
    body: JSON.stringify({ build_type: 'workflow' }),
  });
  assertNotRateLimited(res);
  if (!res.ok && res.status !== 409) {
    const res2 = await ghFetch(token, `/repos/${owner}/${repo}/pages`, {
      method: 'PUT',
      body: JSON.stringify({ build_type: 'workflow' }),
    });
    assertNotRateLimited(res2);
    if (!res2.ok && res2.status !== 409) {
      console.warn('Pages will be configured automatically on first workflow run.');
    }
  }
}

export async function getWorkflowRuns(token: string, owner: string, repo: string): Promise<WorkflowRun[]> {
  const res = await ghFetch(token, `/repos/${owner}/${repo}/actions/runs?per_page=30`);
  assertNotRateLimited(res);
  if (!res.ok) {
    if (res.status === 404) throw new Error('Repository not found or Actions not enabled.');
    throw new Error('Could not fetch workflow runs. Check your token permissions.');
  }
  const data = await res.json();
  return data.workflow_runs || [];
}

export interface WorkflowJobStep {
  name: string;
  status: string;
  conclusion: string | null;
  number: number;
  started_at?: string;
  completed_at?: string;
}

export interface WorkflowJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string;
  html_url: string;
  steps: WorkflowJobStep[];
}

export async function getWorkflowRunJobs(token: string, owner: string, repo: string, runId: number): Promise<WorkflowJob[]> {
  const res = await ghFetch(token, `/repos/${owner}/${repo}/actions/runs/${runId}/jobs`);
  assertNotRateLimited(res);
  if (!res.ok) {
    if (res.status === 404) throw new Error(`Run #${runId} not found or no jobs exist.`);
    throw new Error(`Could not fetch jobs for run #${runId}. Check token permissions.`);
  }
  const data = await res.json();
  return data.jobs || [];
}

export async function rerunWorkflowRun(
  token: string,
  owner: string,
  repo: string,
  runId: number,
  failedOnly: boolean = false
): Promise<void> {
  const endpoint = failedOnly
    ? `/repos/${owner}/${repo}/actions/runs/${runId}/rerun-failed-jobs`
    : `/repos/${owner}/${repo}/actions/runs/${runId}/rerun`;
  const res = await ghFetch(token, endpoint, {
    method: 'POST',
  });
  assertNotRateLimited(res);
  if (!res.ok) {
    if (failedOnly) {
      const fallback = await ghFetch(token, `/repos/${owner}/${repo}/actions/runs/${runId}/rerun`, {
        method: 'POST',
      });
      assertNotRateLimited(fallback);
      if (!fallback.ok) {
        throw await githubError(fallback, 'Failed to rerun workflow run.');
      }
      return;
    }
    throw await githubError(res, 'Failed to rerun workflow run.');
  }
}

export async function getJobStepLogExcerpt(
  token: string,
  owner: string,
  repo: string,
  jobId: number,
  stepNumber?: number,
  maxBytes = 2048
): Promise<string> {
  try {
    const res = await ghFetch(token, `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`, {
      redirect: 'follow',
    });
    if (!res.ok) {
      return '';
    }
    const fullLog = await res.text();
    if (!fullLog) return '';

    const lines = fullLog.split(/\r?\n/);
    const errorIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (/##\[error\]|\b(fatal|exception|error|failed with exit code)\b/i.test(lines[i])) {
        errorIndices.push(i);
      }
    }

    if (errorIndices.length > 0) {
      const firstError = errorIndices[0];
      const start = Math.max(0, firstError - 5);
      const end = Math.min(lines.length, firstError + 25);
      const snippet = lines.slice(start, end).join('\n');
      return snippet.slice(0, maxBytes);
    }

    return lines.slice(-30).join('\n').slice(0, maxBytes);
  } catch (err: any) {
    console.warn(`[github] Could not retrieve log for job ${jobId}:`, err?.message);
    return '';
  }
}

export async function inspectRunFailure(
  token: string,
  owner: string,
  repo: string,
  runId: number
): Promise<{ failedJobName?: string; failedStepName?: string; errorExcerpt?: string }> {
  const jobs = await getWorkflowRunJobs(token, owner, repo, runId);
  const failedJob = jobs.find(j => j.conclusion === 'failure') || jobs[0];
  if (!failedJob) return {};

  const failedStep = (failedJob.steps || []).find(s => s.conclusion === 'failure');
  let errorExcerpt = '';
  if (failedJob.id) {
    errorExcerpt = await getJobStepLogExcerpt(token, owner, repo, failedJob.id, failedStep?.number);
  }

  return {
    failedJobName: failedJob.name,
    failedStepName: failedStep?.name,
    errorExcerpt: errorExcerpt || undefined,
  };
}

interface ReleasesCacheEntry {
  data: Release[];
  timestamp: number;
}
const RELEASES_CACHE = new Map<string, ReleasesCacheEntry>();
const RELEASES_INFLIGHT = new Map<string, Promise<Release[]>>();
const RELEASES_RATE_LIMITED_UNTIL = new Map<string, number>();
const RELEASES_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export function clearReleasesCache(owner?: string, repo?: string): void {
  if (owner && repo) {
    RELEASES_CACHE.delete(`${owner}/${repo}`);
    RELEASES_RATE_LIMITED_UNTIL.delete(`anon:${owner}/${repo}`);
  } else {
    RELEASES_CACHE.clear();
    RELEASES_INFLIGHT.clear();
    RELEASES_RATE_LIMITED_UNTIL.clear();
  }
}

const RELEASES_GRAPHQL_QUERY = `
  query FetchAllReleases($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          databaseId
          tagName
          name
          description
          url
          publishedAt
          createdAt
          isDraft
          isPrerelease
          releaseAssets(first: 100) {
            nodes {
              id
              name
              downloadUrl
              size
              contentType
            }
          }
        }
      }
    }
  }
`;

async function fetchReleasesViaGraphQL(token: string, owner: string, repo: string): Promise<Release[] | null> {
  if (!token) return null;
  const collected: Release[] = [];
  let cursor: string | null = null;
  const MAX_GQL_PAGES = 100; // Up to 10,000 releases safely without runaway loops

  for (let page = 0; page < MAX_GQL_PAGES; page++) {
    const res: Response = await fetch(`${BASE}/graphql`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: RELEASES_GRAPHQL_QUERY,
        variables: { owner, repo, cursor },
      }),
    });
    if (!res.ok) return null;
    const payload: any = await res.json();
    const relConn: any = payload?.data?.repository?.releases;
    if (!relConn || !Array.isArray(relConn.nodes)) return null;

    for (const node of relConn.nodes) {
      if (!node || !node.tagName) continue;
      const numericId = typeof node.databaseId === 'number' && node.databaseId > 0
        ? node.databaseId
        : stableEpisodeNumericId(undefined, node.tagName);
      const rawAssets = Array.isArray(node.releaseAssets?.nodes) ? node.releaseAssets.nodes : [];
      const assets: ReleaseAsset[] = rawAssets
        .filter((a: any) => a && a.name && a.downloadUrl)
        .map((a: any, idx: number) => ({
          id: stableEpisodeNumericId(undefined, `${node.tagName}:${a.name}:${idx}`),
          name: String(a.name),
          browser_download_url: String(a.downloadUrl),
          size: Number(a.size) || 0,
          content_type: String(a.contentType || 'application/octet-stream'),
        }));

      collected.push({
        id: numericId,
        tag_name: String(node.tagName),
        name: node.name || String(node.tagName),
        body: node.description ?? null,
        published_at: node.publishedAt || node.createdAt || '',
        html_url: node.url || `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(node.tagName)}`,
        assets,
        draft: Boolean(node.isDraft),
        prerelease: Boolean(node.isPrerelease),
      });
    }

    if (!relConn.pageInfo?.hasNextPage || !relConn.pageInfo?.endCursor) break;
    cursor = relConn.pageInfo.endCursor;
  }

  return collected;
}

/**
 * Synthesizes a Release record from a static EpisodeSummary entry.
 * Ensures episodes beyond GitHub REST's 1,000-release ceiling (or while offline)
 * remain fully visible, playable, and searchable across the entire studio.
 */
export function summaryToSyntheticRelease(ep: EpisodeSummary, owner?: string, repo?: string): Release {
  const stableId = stableEpisodeNumericId(ep.release_id, ep.release_tag);
  const synthAssets: ReleaseAsset[] = ep.audio_parts && ep.audio_parts.length > 1
    ? ep.audio_parts.map(p => {
        const isM4a = (p.name || p.audio_url || '').toLowerCase().split('?')[0].endsWith('.m4a');
        return {
          id: stableId * 100 + p.part,
          name: p.name || `${ep.release_tag}_Part${p.part}.${isM4a ? 'm4a' : 'mp3'}`,
          browser_download_url: p.audio_url,
          size: p.size || 0,
          content_type: isM4a ? 'audio/mp4' : 'audio/mpeg',
        };
      })
    : (ep.audio_url ? (() => {
        const isM4a = ep.audio_url.toLowerCase().split('?')[0].endsWith('.m4a');
        return [{
          id: stableId,
          name: `${ep.release_tag}.${isM4a ? 'm4a' : 'mp3'}`,
          browser_download_url: ep.audio_url,
          size: Number(ep.audio_size_bytes) || 0,
          content_type: isM4a ? 'audio/mp4' : 'audio/mpeg',
        }];
      })() : []);

  const hasTranscriptSegments =
    (typeof ep.segment_count === 'number' && ep.segment_count > 0) ||
    (Array.isArray(ep.segments) && ep.segments.length > 0);
  if (hasTranscriptSegments) {
    synthAssets.push({
      id: stableId * 100 + 99,
      name: `${ep.release_tag}.json`,
      browser_download_url: `./transcripts/episodes/${encodeURIComponent(ep.release_tag)}.json`,
      size: 0,
      content_type: 'application/json',
    });
  }

  const htmlUrl = owner && repo
    ? `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(ep.release_tag)}`
    : '';

  return {
    id: stableId,
    tag_name: ep.release_tag,
    name: ep.title || ep.release_tag,
    body: ep.body || null,
    published_at: ep.published_at || '',
    html_url: htmlUrl,
    assets: synthAssets,
    draft: false,
    prerelease: false,
    episode_date: ep.episode_date ?? undefined,
  };
}

/**
 * Merges live GitHub Releases with the complete transcripts_summary_index.json catalog.
 * Live Release objects take precedence (freshest assets/metadata); any older episode
 * truncated by GitHub REST's 1,000-result cap is preserved from summaryIndex.
 */
export function mergeReleasesWithSummaryIndex(
  releases: Release[],
  summaryIndex: EpisodeSummary[] | null | undefined,
  owner?: string,
  repo?: string
): Release[] {
  const byTag = new Map<string, Release>();
  for (const r of releases || []) {
    if (r?.tag_name) byTag.set(r.tag_name, r);
  }
  if (summaryIndex && summaryIndex.length > 0) {
    for (const ep of summaryIndex) {
      if (!ep?.release_tag || byTag.has(ep.release_tag)) continue;
      byTag.set(ep.release_tag, summaryToSyntheticRelease(ep, owner, repo));
    }
  }
  return sortReleasesByRecordedDate(Array.from(byTag.values()), 'desc');
}

function parseLastPageFromLinkHeader(linkHeader: string | null): number | null {
  if (!linkHeader) return null;
  const match = linkHeader.match(/<[^>]*[?&]page=(\d+)[^>]*>\s*;\s*rel="last"/i);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 1 ? parsed : null;
}

export async function getReleases(token: string, owner: string, repo: string, forceRefresh = false): Promise<Release[]> {
  const cacheKey = `${owner}/${repo}`;
  const authKey = `${token ? 'auth' : 'anon'}:${cacheKey}`;
  const now = Date.now();
  if (!forceRefresh) {
    const cached = RELEASES_CACHE.get(cacheKey);
    if (cached && (now - cached.timestamp < RELEASES_CACHE_TTL_MS)) {
      return cached.data;
    }
    const rateLimitedUntil = RELEASES_RATE_LIMITED_UNTIL.get(authKey) || 0;
    if (rateLimitedUntil > now) {
      throw new GitHubApiError('GitHub API rate limit reached; using local transcript archive.', 403);
    }
    const pending = RELEASES_INFLIGHT.get(authKey);
    if (pending) return pending;
  }

  const run = (async (): Promise<Release[]> => {
    const MAX_RELEASES_REST_PAGES = 10; // GitHub REST API hard ceiling: 1,000 results (10 * per_page=100); page 11+ returns HTTP 422

    const fetchPage = async (pageNum: number) => {
      const res = await ghFetch(token, `/repos/${owner}/${repo}/releases?per_page=100&page=${pageNum}`);
      if (res.status === 403 || res.status === 429) {
        const resetSec = Number.parseInt(res.headers.get('x-ratelimit-reset') || '', 10);
        const untilMs = Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : Date.now() + 5 * 60 * 1000;
        RELEASES_RATE_LIMITED_UNTIL.set(authKey, untilMs);
      }
      assertNotRateLimited(res);
      if (!res.ok) {
        if (res.status === 404) return { batch: [] as Release[], lastPage: 1, notFound: true, limitReached: false };
        if (res.status === 422 && pageNum > 1) {
          return { batch: [] as Release[], lastPage: pageNum - 1, notFound: false, limitReached: true };
        }
        throw new Error('Could not fetch releases.');
      }
      const batch: Release[] = await res.json();
      const lastPage = parseLastPageFromLinkHeader(res.headers?.get?.('Link') ?? null);
      return { batch, lastPage, notFound: false, limitReached: false };
    };

    const first = await fetchPage(1);
    if (first.notFound) return [];

    const all: Release[] = [...first.batch];
    if (first.batch.length === 100) {
      if (first.lastPage && first.lastPage > 1) {
        const cappedLastPage = Math.min(first.lastPage, MAX_RELEASES_REST_PAGES);
        const remainingPages = Array.from({ length: cappedLastPage - 1 }, (_, i) => i + 2);
        const CONCURRENCY = 4;
        for (let i = 0; i < remainingPages.length; i += CONCURRENCY) {
          const chunk = remainingPages.slice(i, i + CONCURRENCY);
          const results = await Promise.all(chunk.map(p => fetchPage(p)));
          let hitLimit = false;
          for (const r of results) {
            if (r.batch.length) all.push(...r.batch);
            if (r.limitReached) hitLimit = true;
          }
          if (hitLimit) break;
        }
      } else {
        let page = 2;
        while (page <= MAX_RELEASES_REST_PAGES) {
          const next = await fetchPage(page);
          if (!next.batch.length || next.limitReached) break;
          all.push(...next.batch);
          if (next.batch.length < 100) break;
          page++;
        }
      }
    }

    // When authenticated and the repo exceeds GitHub REST's 1,000-release ceiling,
    // transparently continue via GitHub GraphQL cursor pagination (no 1,000 cap).
    const hitRestCeiling = Boolean(
      (first.lastPage && first.lastPage > MAX_RELEASES_REST_PAGES) || all.length >= MAX_RELEASES_REST_PAGES * 100
    );
    if (token && hitRestCeiling) {
      try {
        const gqlAll = await fetchReleasesViaGraphQL(token, owner, repo);
        if (gqlAll && gqlAll.length > all.length) {
          const seenTags = new Set(all.map(r => r.tag_name));
          for (const rel of gqlAll) {
            if (!seenTags.has(rel.tag_name)) {
              all.push(rel);
              seenTags.add(rel.tag_name);
            }
          }
        }
      } catch {
        // Keep the 1,000 REST releases cleanly if GraphQL is unavailable
      }
    }

    const filtered = all.filter(r => !r.draft && !r.prerelease);
    const sorted = sortReleasesByRecordedDate(filtered, 'desc');
    RELEASES_CACHE.set(cacheKey, { data: sorted, timestamp: Date.now() });
    return sorted;
  })().finally(() => {
    RELEASES_INFLIGHT.delete(authKey);
  });

  RELEASES_INFLIGHT.set(authKey, run);
  return run;
}

export async function dispatchWorkflow(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
  inputs: Record<string, string> = {},
  ref?: string
): Promise<void> {
  const branch = ref || await getRepositoryDefaultBranch(token, owner, repo);
  const res = await ghFetch(token, `/repos/${owner}/${repo}/actions/workflows/${workflowFile}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: branch, inputs }),
  });
  assertNotRateLimited(res);
  if (!res.ok) {
    throw await githubError(res, 'Failed to dispatch workflow.');
  }
  clearReleasesCache(owner, repo);
}

export async function deleteRelease(token: string, owner: string, repo: string, releaseId: number): Promise<void> {
  const res = await ghFetch(token, `/repos/${owner}/${repo}/releases/${releaseId}`, { method: 'DELETE' });
  assertNotRateLimited(res);
  if (!res.ok && res.status !== 404) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { message?: string }).message || `Failed to delete release ${releaseId}.`);
  }
  clearReleasesCache(owner, repo);
}

export async function createOrUpdateRelease(
  token: string,
  owner: string,
  repo: string,
  options: {
    tag_name: string;
    name: string;
    body: string;
    draft?: boolean;
    prerelease?: boolean;
  }
): Promise<Release> {
  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);
  const createRes = await ghFetch(token, `/repos/${encodedOwner}/${encodedRepo}/releases`, {
    method: 'POST',
    body: JSON.stringify({
      tag_name: options.tag_name,
      name: options.name,
      body: options.body,
      draft: options.draft ?? false,
      prerelease: options.prerelease ?? false,
      make_latest: 'true',
    }),
  });
  assertNotRateLimited(createRes);

  if (createRes.ok) {
    clearReleasesCache(owner, repo);
    return createRes.json();
  }

  // If tag already exists (422), fetch existing release by tag and update it
  if (createRes.status === 422) {
    const getRes = await ghFetch(
      token,
      `/repos/${encodedOwner}/${encodedRepo}/releases/tags/${encodeURIComponent(options.tag_name)}`
    );
    assertNotRateLimited(getRes);
    if (getRes.ok) {
      const existing = await getRes.json() as Release;
      const patchRes = await ghFetch(
        token,
        `/repos/${encodedOwner}/${encodedRepo}/releases/${existing.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            name: options.name,
            body: options.body,
            draft: options.draft ?? false,
            prerelease: options.prerelease ?? false,
          }),
        }
      );
      assertNotRateLimited(patchRes);
      if (patchRes.ok) {
        clearReleasesCache(owner, repo);
        return patchRes.json();
      }
      return existing;
    }
  }

  throw await githubError(createRes, 'Failed to create GitHub Release.');
}

export async function uploadReleaseAsset(
  token: string,
  owner: string,
  repo: string,
  releaseId: number,
  assetName: string,
  content: string | Blob | ArrayBuffer | Uint8Array,
  contentType: string = 'text/plain; charset=utf-8',
  existingAssets?: ReleaseAsset[]
): Promise<void> {
  // Delete any conflicting asset with the same name first so re-uploads succeed cleanly
  if (existingAssets && existingAssets.length > 0) {
    const conflict = existingAssets.find(a => a.name === assetName);
    if (conflict) {
      try {
        await ghFetch(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${conflict.id}`, {
          method: 'DELETE',
        });
      } catch (e) {
        console.warn(`Could not delete existing release asset ${assetName}:`, e);
      }
    }
  }

  const isLocal = typeof window !== 'undefined' && (
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname.startsWith('10.') ||
    window.location.hostname.startsWith('192.168.')
  );

  if (isLocal) {
    try {
      const res = await fetch(`/api/upload-asset?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}&releaseId=${releaseId}&name=${encodeURIComponent(assetName)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
        },
        body: content as BodyInit,
      });
      if (res.ok) {
        clearReleasesCache(owner, repo);
        return;
      }
      const errData = await res.json().catch(() => ({})) as { message?: string };
      if (res.status === 401 || res.status === 403 || res.status === 422) {
        throw new GitHubApiError(errData.message || `Failed to upload ${assetName} (${res.status}).`, res.status);
      }
    } catch (e) {
      if (e instanceof GitHubApiError) throw e;
      console.warn('Local proxy upload error, falling back:', e);
    }
  }

  const uploadUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(assetName)}`;
  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': contentType,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: content as BodyInit,
  });
  assertNotRateLimited(res);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new GitHubApiError((err as { message?: string }).message || `Failed to upload ${assetName} to release.`, res.status);
  }
  clearReleasesCache(owner, repo);
}

export async function updateReleaseTranscriptAssets(
  token: string,
  owner: string,
  repo: string,
  release: Release,
  updatedTxtContent: string,
  updatedJsonContent?: string
): Promise<void> {
  const baseTag = release.tag_name || `episode_${release.id}`;
  const baseName = (release.name || release.tag_name || 'transcript').replace(/[^a-zA-Z0-9_-]/g, '_');
  const txtPath = `transcripts/${baseTag}.txt`;
  const jsonPath = `transcripts/${baseTag}.json`;

  // 1. Commit to git repository first (Canonical version controlled storage, 100% CORS-safe)
  try {
    const branch = await getRepositoryDefaultBranch(token, owner, repo).catch(() => 'master');
    const existingTxt = await readRepositoryTextFile(token, owner, repo, txtPath, branch).catch(() => null);
    await writeRepositoryTextFile(
      token,
      owner,
      repo,
      txtPath,
      updatedTxtContent,
      `chore(transcripts): update speaker names for ${release.tag_name} [skip ci]`,
      branch,
      existingTxt?.sha
    );

    if (updatedJsonContent) {
      const existingJson = await readRepositoryTextFile(token, owner, repo, jsonPath, branch).catch(() => null);
      await writeRepositoryTextFile(
        token,
        owner,
        repo,
        jsonPath,
        updatedJsonContent,
        `chore(transcripts): update speaker json for ${release.tag_name} [skip ci]`,
        branch,
        existingJson?.sha
      );
    }
  } catch (gitErr) {
    console.error('Repository file commit error:', gitErr);
    throw new Error(`Failed to commit transcript updates to git repository: ${(gitErr as Error).message}`);
  }

  // 2. Safe replacement of release assets (preserves original naming conventions)
  const txtAsset = release.assets.find(a => a.name.endsWith('.txt') && !a.name.endsWith('_catalog.txt') && !a.name.endsWith('.md'));
  const jsonAsset = release.assets.find(a => a.name.endsWith('.json') && !a.name.endsWith('_clips.json') && a.name !== 'clips_catalog.json' && !a.name.endsWith('_catalog.json'));

  const txtName = txtAsset ? txtAsset.name : `${baseTag}_${baseName}.txt`;
  const jsonName = jsonAsset ? jsonAsset.name : `${baseTag}_${baseName}.json`;

  for (const asset of release.assets) {
    if ((txtAsset && asset.id === txtAsset.id) || (jsonAsset && asset.id === jsonAsset.id) || asset.name === txtName || (updatedJsonContent && asset.name === jsonName)) {
      try {
        await ghFetch(token, `/repos/${owner}/${repo}/releases/assets/${asset.id}`, {
          method: 'DELETE',
        });
      } catch (delErr) {
        console.warn(`Notice: Could not delete old release asset ${asset.name}:`, delErr);
      }
    }
  }

  // 3. Upload updated txt and json release assets
  try {
    await uploadReleaseAsset(token, owner, repo, release.id, txtName, updatedTxtContent, 'text/plain; charset=utf-8');
  } catch (err) {
    console.warn('Release asset txt upload notice (canonical copy is saved in git):', err);
  }

  if (updatedJsonContent) {
    try {
      await uploadReleaseAsset(token, owner, repo, release.id, jsonName, updatedJsonContent, 'application/json');
    } catch (err) {
      console.warn('Release asset json upload notice (canonical copy is saved in git):', err);
    }
  }
}


export async function fetchRssXml(url: string): Promise<string> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Feed returned HTTP ${res.status}. Has the repo been deployed to GitHub Pages?`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('xml') && !ct.includes('text')) {
    throw new Error(`Unexpected content type: ${ct}`);
  }
  return res.text();
}

export async function fetchAssetText(url: string): Promise<string> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not fetch asset (HTTP ${res.status}).`);
  return res.text();
}

export async function fetchReleaseAssetText(
  token: string,
  asset: { id?: number; url?: string; browser_download_url: string; name?: string },
  owner?: string,
  repo?: string,
  releaseTag?: string
): Promise<string> {
  const isLocal = typeof window !== 'undefined' && (
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname.startsWith('10.') ||
    window.location.hostname.startsWith('192.168.')
  );

  // 1. If running locally (Vite dev or preview server), use the asset proxy
  if (isLocal && asset.browser_download_url) {
    try {
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const proxyRes = await fetch(`/api/fetch-asset?url=${encodeURIComponent(asset.browser_download_url)}`, {
        headers,
      });
      if (proxyRes.ok) {
        return await proxyRes.text();
      }
    } catch (e) {
      console.warn('Proxy asset fetch failed, falling back:', e);
    }
  }

  // 2. CORS-Safe Fallback: Read transcript file committed in git repository
  // raw.githubusercontent.com and GitHub Contents API support CORS (Access-Control-Allow-Origin: *)
  if (owner && repo) {
    const candidatePaths: string[] = [];
    if (asset.name) {
      candidatePaths.push(`transcripts/${asset.name}`);
      candidatePaths.push(asset.name);
    }
    if (releaseTag) {
      candidatePaths.push(`transcripts/${releaseTag}.json`);
      candidatePaths.push(`transcripts/${releaseTag}.txt`);
      candidatePaths.push(`transcripts/md/${releaseTag}.md`);
    }

    // 2a. Try raw.githubusercontent.com (fast, publicly accessible, full CORS support)
    for (const path of candidatePaths) {
      for (const branch of ['master', 'main']) {
        try {
          const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${branch}/${path}`;
          const rawRes = await fetch(rawUrl, { cache: 'no-store' });
          if (rawRes.ok) {
            return await rawRes.text();
          }
        } catch {
          // ignore and try next path
        }
      }
    }

    // 2b. Try GitHub Contents API with authentication (CORS enabled, returns base64)
    if (token) {
      for (const path of candidatePaths) {
        try {
          const defaultBranch = await getRepositoryDefaultBranch(token, owner, repo).catch(() => 'master');
          const file = await readRepositoryTextFile(token, owner, repo, path, defaultBranch);
          if (file?.content) {
            return file.content;
          }
        } catch {
          // ignore and continue
        }
      }
    }
  }

  // 3. Try GitHub API release asset endpoint (works in environments where CORS redirects are permitted)
  const assetApiUrl = asset.url || (asset.id && owner && repo ? `https://api.github.com/repos/${owner}/${repo}/releases/assets/${asset.id}` : null);
  if (assetApiUrl && token) {
    try {
      const res = await ghFetch(token, assetApiUrl, {
        headers: {
          Accept: 'application/octet-stream',
        },
      });
      if (res.ok) {
        return await res.text();
      }
    } catch (e) {
      console.warn('API asset fetch failed, falling back to direct URL:', e);
    }
  }

  // 4. Public Cloudflare edge asset helper (no credentials forwarded) or direct browser download fallback
  if (!isLocal && asset.browser_download_url) {
    try {
      const edgeRes = await fetch(`/api/fetch-asset?url=${encodeURIComponent(asset.browser_download_url)}`);
      if (edgeRes.ok) {
        return await edgeRes.text();
      }
    } catch {
      // Fall through to direct fetch
    }
  }

  try {
    const res = await fetch(asset.browser_download_url, { cache: 'no-store' });
    if (res.ok) return await res.text();
    throw new Error(`Could not fetch asset (HTTP ${res.status}).`);
  } catch (e) {
    throw new Error(`Could not download release asset directly from GitHub (${(e as Error).message || 'CORS restriction'}).`);
  }
}

export async function dataUrlToBase64(dataUrl: string): Promise<string> {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) throw new Error('Invalid image data: expected a base64 data URL.');
  return dataUrl.slice(commaIdx + 1);
}

export const HIGHLIGHT_CLIP_MP3_RE = /^(?:\d+(?:h\d+)?m\d+s_|clip_)/i;

/** Pick the full episode audio (.m4a preferred, .mp3 fallback) from release assets without colliding with highlight clips. */
export function pickFullEpisodeMp3Asset(assets?: ReleaseAsset[] | null): ReleaseAsset | null {
  if (!assets || assets.length === 0) return null;
  const audioAssets = assets.filter(a => {
    const lower = a.name.toLowerCase();
    return lower.endsWith('.m4a') || lower.endsWith('.mp3');
  });
  if (audioAssets.length === 0) return null;
  const nonClip = audioAssets.filter(a => !HIGHLIGHT_CLIP_MP3_RE.test(a.name));
  const pool = nonClip.length > 0 ? nonClip : audioAssets;
  const m4a = pool.find(a => a.name.toLowerCase().endsWith('.m4a'));
  if (m4a) return m4a;
  if (nonClip.length > 0) return nonClip[0];
  return [...audioAssets].sort((a, b) => (b.size || 0) - (a.size || 0))[0] || audioAssets[0];
}

/** Return a collision-free non-zero numeric ID when release_id is missing (0/null). */
export function stableEpisodeNumericId(releaseId: number | null | undefined, tag?: string): number {
  if (typeof releaseId === 'number' && Number.isFinite(releaseId) && releaseId > 0) {
    return releaseId;
  }
  const src = String(tag || 'unknown');
  let hash = 2166136261;
  for (let i = 0; i < src.length; i++) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return -((hash >>> 0) + 1);
}

export function getReleaseParts(release: Release): EpisodePart[] {
  if (!release || !release.assets) return [];

  // Filter full episode audio assets (.m4a preferred, .mp3 fallback; excluding short highlight clips)
  const rawFullAudio = release.assets.filter(a => {
    const lower = a.name.toLowerCase();
    return (lower.endsWith('.m4a') || lower.endsWith('.mp3')) && !HIGHLIGHT_CLIP_MP3_RE.test(a.name);
  });
  const m4aFullAudio = rawFullAudio.filter(a => a.name.toLowerCase().endsWith('.m4a'));
  const fullMp3s = m4aFullAudio.length > 0 ? m4aFullAudio : rawFullAudio;

  // Find all valid transcript text/json assets (excluding clip catalogs, embeddings, word sidecars, checkpoints)
  const textAssets = release.assets.filter(a => isLikelyTranscriptAsset(a));

  const partRegex = /(?:[_-]|\b)part\s*(\d+)/i;
  const partNumbers = new Set<number>();

  fullMp3s.forEach(a => {
    const m = a.name.match(partRegex);
    if (m) partNumbers.add(parseInt(m[1], 10));
  });
  textAssets.forEach(a => {
    const m = a.name.match(partRegex);
    if (m) partNumbers.add(parseInt(m[1], 10));
  });

  if (partNumbers.size <= 1 && fullMp3s.length <= 1) {
    const singleMp3 = pickFullEpisodeMp3Asset(release.assets);
    const singleTranscript = [...textAssets].sort((a, b) => transcriptAssetScore(b, release.tag_name) - transcriptAssetScore(a, release.tag_name))[0] || null;
    const dur = estimatePartDurationSec(singleMp3?.size, 0);
    return [{
      partNumber: 1,
      label: 'Full Episode',
      mp3Asset: singleMp3,
      transcriptAsset: singleTranscript,
      isCombinedTranscript: false,
      partStartSec: 0,
      partEndSec: dur > 0 ? dur : null,
      durationSec: dur > 0 ? dur : undefined,
    }];
  }

  const sortedPartNums = Array.from(partNumbers).sort((a, b) => a - b);
  if (!sortedPartNums.length) {
    fullMp3s.sort((a, b) => a.name.localeCompare(b.name)).forEach((_, idx) => sortedPartNums.push(idx + 1));
  }

  const combinedTranscript = [...textAssets.filter(a => !partRegex.test(a.name))]
    .sort((a, b) => transcriptAssetScore(b, release.tag_name) - transcriptAssetScore(a, release.tag_name))[0] || null;

  let cursorSec = 0;
  return sortedPartNums.map((num, idx) => {
    const numRegex = new RegExp(`(?:[_-]|\\b)part\\s*${num}(?:[._-]|$)`, 'i');
    const mp3 = fullMp3s.find(a => numRegex.test(a.name)) || fullMp3s[num - 1] || null;

    const matchingTranscripts = textAssets.filter(a => numRegex.test(a.name));
    const perPartTranscript = [...matchingTranscripts].sort(
      (a, b) => transcriptAssetScore(b, release.tag_name) - transcriptAssetScore(a, release.tag_name)
    )[0] || null;
    const transcript = perPartTranscript || combinedTranscript;
    const isCombinedTranscript = !perPartTranscript && Boolean(combinedTranscript);

    const dur = estimatePartDurationSec(mp3?.size, 36000);
    const partStartSec = cursorSec;
    const isLast = idx === sortedPartNums.length - 1;
    const partEndSec = isLast ? (mp3?.size ? cursorSec + dur : null) : cursorSec + dur;
    cursorSec += dur;

    return {
      partNumber: num,
      label: `Part ${num}`,
      mp3Asset: mp3,
      transcriptAsset: transcript,
      isCombinedTranscript,
      partStartSec,
      partEndSec,
      durationSec: dur,
    };
  });
}

