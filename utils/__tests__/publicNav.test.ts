import { describe, expect, it } from 'vitest';
import {
  getPanelDisplayLabel,
  getSidebarBrandSubtitle,
  isSelfHostSectionPanel,
  shouldShowSelfHostGenerator,
} from '../publicNav';

describe('publicNav helpers', () => {
  it('tucks self-hosted generator panels under Advanced / Self-Host while keeping Podcast Feeds primary in public mode', () => {
    expect(isSelfHostSectionPanel('rss-preview', true)).toBe(false);
    expect(isSelfHostSectionPanel('rss-preview', false)).toBe(true);

    for (const id of ['github', 'deploy', 'features', 'config', 'run-history', 'file:.github/workflows/ingest.yml']) {
      expect(isSelfHostSectionPanel(id, true)).toBe(true);
      expect(isSelfHostSectionPanel(id, false)).toBe(true);
    }

    for (const id of ['dashboard', 'library', 'transcripts', 'clips', 'submit-space', 'montage']) {
      expect(isSelfHostSectionPanel(id, true)).toBe(false);
    }
  });

  it('hides the GitHub pipeline generator by default in public mode until opted in', () => {
    expect(shouldShowSelfHostGenerator(true, false, false)).toBe(false);
    expect(shouldShowSelfHostGenerator(true, true, false)).toBe(true);
    expect(shouldShowSelfHostGenerator(true, false, true)).toBe(true);
    expect(shouldShowSelfHostGenerator(false, false, false)).toBe(true);
  });

  it('uses hosted SaaS branding and labels in public mode while preserving local Studio labels', () => {
    expect(getSidebarBrandSubtitle(true)).toBe('X Spaces to Podcasts');
    expect(getSidebarBrandSubtitle(false)).toBe('Audio Pipeline Generator');

    expect(getPanelDisplayLabel('dashboard', true, false, 'Command Center')).toBe('Home');
    expect(getPanelDisplayLabel('submit-space', true, false, 'Ingest')).toBe('Ingest & Auto-Watch');
    expect(getPanelDisplayLabel('rss-preview', true, false, 'RSS Feed Preview')).toBe('Podcast Feeds');
    expect(getPanelDisplayLabel('config', true, true, 'Configuration')).toBe('Account & Settings');
    expect(getPanelDisplayLabel('run-history', true, true, 'Run History')).toBe('Download Activity');
    expect(getPanelDisplayLabel('run-history', true, false, 'Run History')).toBe('Run History');

    expect(getPanelDisplayLabel('dashboard', false, false, 'Command Center')).toBe('Command Center');
    expect(getPanelDisplayLabel('rss-preview', false, false, 'RSS Feed Preview')).toBe('RSS Feed Preview');
  });
});
