import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  isGitHubAppToken,
  listAccessibleRepos,
  inspectGitHubAppRepoAccess,
  pushFile,
} from '../github';

describe('GitHub App permissions & repo scoping', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects GitHub App user tokens (ghu_) vs Personal Access Tokens', () => {
    expect(isGitHubAppToken('ghu_abc123')).toBe(true);
    expect(isGitHubAppToken('  ghu_xyz987  ')).toBe(true);
    expect(isGitHubAppToken('github_pat_123')).toBe(false);
    expect(isGitHubAppToken('ghp_classic123')).toBe(false);
    expect(isGitHubAppToken('')).toBe(false);
  });

  it('never leaks uninstalled /user/repos public repos for GitHub App ghu_ tokens', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/user/installations') && !url.includes('/repositories')) {
        return new Response(JSON.stringify({ installations: [] }), { status: 200 });
      }
      if (url.includes('/user/repos')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              name: 'uninstalled-public-repo',
              full_name: 'alice/uninstalled-public-repo',
              owner: { login: 'alice' },
              private: false,
              default_branch: 'main',
              updated_at: '2026-12-20T00:00:00Z',
              html_url: 'https://github.com/alice/uninstalled-public-repo',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const repos = await listAccessibleRepos('ghu_testtoken123');
    expect(repos).toEqual([]);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/user/repos'))).toBe(false);
  });

  it('returns approved installation repositories for GitHub App ghu_ tokens', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/user/installations/99/repositories')) {
        return new Response(
          JSON.stringify({
            repositories: [
              {
                id: 42,
                name: 'my-spaces-archive',
                full_name: 'alice/my-spaces-archive',
                owner: { login: 'alice' },
                private: false,
                default_branch: 'main',
                updated_at: '2026-12-20T01:00:00Z',
                html_url: 'https://github.com/alice/my-spaces-archive',
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/user/installations')) {
        return new Response(
          JSON.stringify({
            installations: [
              {
                id: 99,
                html_url: 'https://github.com/settings/installations/99',
                permissions: { contents: 'write', workflows: 'write', actions: 'write' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const repos = await listAccessibleRepos('ghu_approvedtoken');
    expect(repos).toHaveLength(1);
    expect(repos[0].full_name).toBe('alice/my-spaces-archive');

    const okCheck = await inspectGitHubAppRepoAccess('ghu_approvedtoken', 'alice', 'my-spaces-archive');
    expect(okCheck.installedOnRepo).toBe(true);
    expect(okCheck.hasWorkflowsWrite).toBe(true);
    expect(okCheck.hasContentsWrite).toBe(true);

    const missingCheck = await inspectGitHubAppRepoAccess('ghu_approvedtoken', 'alice', 'other-repo');
    expect(missingCheck.installedOnRepo).toBe(false);
    expect(missingCheck.installationHtmlUrl).toBe('https://github.com/settings/installations/99');
  });

  it('translates HTTP 403 Resource not accessible by integration on workflow push into plain English', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if ((init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response('{}', { status: 404 });
      }
      return new Response(
        JSON.stringify({ message: 'Resource not accessible by integration' }),
        { status: 403 }
      );
    });

    await expect(
      pushFile('ghu_token', 'alice', 'my-spaces-archive', '.github/workflows/ingest.yml', 'name: test', 'ci: test')
    ).rejects.toThrow(/Grant the SpacePipe GitHub App access to alice\/my-spaces-archive/i);
  });
});
