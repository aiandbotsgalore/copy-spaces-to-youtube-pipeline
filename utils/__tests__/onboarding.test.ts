import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOnboardingStatus, isRepoMarkedDeployed } from '../onboarding';
import { listAccessibleRepos } from '../github';

describe('onboarding state derivation', () => {
  it('starts at Step 1 when no GitHub token or user exists', () => {
    const status = getOnboardingStatus(
      { githubToken: '', ownerName: '', repoName: '' },
      null,
      { demoMode: true }
    );
    expect(status.step1Done).toBe(false);
    expect(status.step2Done).toBe(false);
    expect(status.step3Done).toBe(false);
    expect(status.isSetupComplete).toBe(false);
    expect(status.currentStep).toBe(1);
    expect(status.completedSetupSteps).toBe(0);
    expect(status.nextPanel).toBe('github');
  });

  it('advances to Step 2 when GitHub is connected but repo name is blank', () => {
    const status = getOnboardingStatus(
      { githubToken: 'ghu_test_token', ownerName: 'alice', repoName: '' },
      { login: 'alice', name: 'Alice', avatar_url: '' },
      { demoMode: true }
    );
    expect(status.step1Done).toBe(true);
    expect(status.step2Done).toBe(false);
    expect(status.step3Done).toBe(false);
    expect(status.isSetupComplete).toBe(false);
    expect(status.currentStep).toBe(2);
    expect(status.completedSetupSteps).toBe(1);
    expect(status.nextPanel).toBe('config');
    expect(status.username).toBe('alice');
  });

  it('advances to Step 3 when GitHub and repo are set but not deployed yet', () => {
    const status = getOnboardingStatus(
      { githubToken: 'ghu_test_token', ownerName: 'alice', repoName: 'my-spaces' },
      { login: 'alice', name: 'Alice', avatar_url: '' },
      { deployedInfo: null, demoMode: true }
    );
    expect(status.step1Done).toBe(true);
    expect(status.step2Done).toBe(true);
    expect(status.step3Done).toBe(false);
    expect(status.isSetupComplete).toBe(false);
    expect(status.currentStep).toBe(3);
    expect(status.completedSetupSteps).toBe(2);
    expect(status.nextPanel).toBe('deploy');
    expect(status.repoSlug).toBe('alice/my-spaces');
  });

  it('completes setup when deployedInfo matches owner/repo (case-insensitive)', () => {
    const status = getOnboardingStatus(
      { githubToken: 'ghu_test_token', ownerName: 'Alice', repoName: 'My-Spaces' },
      { login: 'Alice', name: 'Alice', avatar_url: '' },
      { deployedInfo: { owner: 'alice', repo: 'my-spaces', at: 123456 }, demoMode: true }
    );
    expect(status.step1Done).toBe(true);
    expect(status.step2Done).toBe(true);
    expect(status.step3Done).toBe(true);
    expect(status.isSetupComplete).toBe(true);
    expect(status.currentStep).toBe(4);
    expect(status.completedSetupSteps).toBe(3);
    expect(status.nextPanel).toBe('dashboard');
  });

  it('marks setup complete if the target repo already has published episodes', () => {
    const deployed = isRepoMarkedDeployed(
      { ownerName: 'alice', repoName: 'existing-archive' },
      null,
      { hasExistingEpisodes: true, demoMode: true }
    );
    expect(deployed).toBe(true);
  });

  it('requires explicit deploy for a different repo than the previously deployed one', () => {
    const deployed = isRepoMarkedDeployed(
      { ownerName: 'alice', repoName: 'second-archive' },
      { owner: 'alice', repo: 'first-archive', at: 123456 },
      { demoMode: true }
    );
    expect(deployed).toBe(false);
  });
});

describe('listAccessibleRepos', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns empty array for blank token without making network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const repos = await listAccessibleRepos('');
    expect(repos).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns accessible repos from /user/repos sorted by updated_at descending', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            id: 1,
            name: 'older-repo',
            full_name: 'alice/older-repo',
            owner: { login: 'alice' },
            private: false,
            default_branch: 'main',
            updated_at: '2026-01-01T00:00:00Z',
            html_url: 'https://github.com/alice/older-repo',
          },
          {
            id: 2,
            name: 'spaces-archive',
            full_name: 'alice/spaces-archive',
            owner: { login: 'alice' },
            private: true,
            default_branch: 'main',
            updated_at: '2026-12-01T00:00:00Z',
            html_url: 'https://github.com/alice/spaces-archive',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const repos = await listAccessibleRepos('ghu_multi_repo_token');
    expect(repos).toHaveLength(2);
    expect(repos[0].full_name).toBe('alice/spaces-archive');
    expect(repos[0].isPrivate).toBe(true);
    expect(repos[1].full_name).toBe('alice/older-repo');
  });

  it('falls back to /user/installations when /user/repos returns empty', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ installations: [{ id: 99 }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            repositories: [
              {
                id: 77,
                name: 'app-scoped-archive',
                full_name: 'alice/app-scoped-archive',
                owner: { login: 'alice' },
                private: false,
                default_branch: 'main',
                updated_at: '2026-12-10T00:00:00Z',
                html_url: 'https://github.com/alice/app-scoped-archive',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const repos = await listAccessibleRepos('ghu_scoped_fallback_token');
    expect(repos).toHaveLength(1);
    expect(repos[0].full_name).toBe('alice/app-scoped-archive');
  });
});
