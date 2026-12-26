import { describe, it, expect } from 'vitest';
import { isPanelVisibleInCurrentMode, PUBLIC_DEMO_HIDDEN_PANELS } from '../demoMode';
import { isAllowedPublicReleaseUrl } from '../../functions/api/fetch-asset';

describe('Public Web Launch Isolation & Edge Proxy Security', () => {
  it('blocks all excluded personal and heavy studio panels in public demo mode', () => {
    const mustBlock = [
      'logan',
      'script-studio',
      'vox-studio',
      'avatar-studio',
      'investigative-radar',
      'voice-profiles',
      'ai-copilot',
      'site-analytics',
      'file:.github/workflows/ingest.yml',
    ];
    for (const panel of mustBlock) {
      expect(isPanelVisibleInCurrentMode(panel, true)).toBe(false);
    }
    expect(PUBLIC_DEMO_HIDDEN_PANELS.size).toBeGreaterThanOrEqual(8);
  });

  it('keeps all v1 public launch panels accessible', () => {
    const mustAllow = [
      'dashboard',
      'library',
      'transcripts',
      'clips',
      'montage',
      'submit-space',
      'rss-preview',
      'github',
      'config',
      'features',
      'deploy',
      'run-history',
    ];
    for (const panel of mustAllow) {
      expect(isPanelVisibleInCurrentMode(panel, true)).toBe(true);
    }
  });

  it('strictly restricts /api/fetch-asset to public GitHub Release download URLs over HTTPS', () => {
    // Valid public GitHub Release download URL
    expect(
      isAllowedPublicReleaseUrl(
        new URL('https://github.com/BlackkLABS/spaces-demo/releases/download/20261214_demo/episode.mp3'),
        false
      )
    ).toBe(true);

    // Valid CDN redirect hop
    expect(
      isAllowedPublicReleaseUrl(
        new URL('https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345/asset'),
        true
      )
    ).toBe(true);

    // Must block api.github.com so visitors never share a single Worker IP quota or proxy private API routes
    expect(
      isAllowedPublicReleaseUrl(new URL('https://api.github.com/repos/owner/repo/releases'), false)
    ).toBe(false);

    // Must block non-release github.com paths
    expect(
      isAllowedPublicReleaseUrl(new URL('https://github.com/owner/repo/archive/refs/heads/main.zip'), false)
    ).toBe(false);

    // Must block plain HTTP, custom ports, embedded credentials, and third-party SSRF targets
    expect(
      isAllowedPublicReleaseUrl(
        new URL('http://github.com/BlackkLABS/spaces-demo/releases/download/v1/ep.mp3'),
        false
      )
    ).toBe(false);
    expect(
      isAllowedPublicReleaseUrl(
        new URL('https://github.com:8443/BlackkLABS/spaces-demo/releases/download/v1/ep.mp3'),
        false
      )
    ).toBe(false);
    expect(
      isAllowedPublicReleaseUrl(
        new URL('https://user:pass@github.com/BlackkLABS/spaces-demo/releases/download/v1/ep.mp3'),
        false
      )
    ).toBe(false);
    expect(isAllowedPublicReleaseUrl(new URL('https://169.254.169.254/latest/meta-data/'), false)).toBe(
      false
    );
  });
});
