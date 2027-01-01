/**
 * Helpers that keep public (`spacepipe.app`) navigation focused on the hosted
 * SaaS workflow while tucking the optional self-hosted GitHub Actions pipeline
 * generator cleanly under "Advanced / Self-Host".
 *
 * Local Studio mode (`demoMode === false`) keeps its original layout and labels.
 */

export const SELF_HOST_GENERATOR_PANELS = new Set<string>([
  'github',
  'deploy',
  'features',
  'config',
  'run-history',
]);

export function isSelfHostSectionPanel(panelId: string, demoMode: boolean): boolean {
  if (panelId.startsWith('file:')) return true;
  if (SELF_HOST_GENERATOR_PANELS.has(panelId)) return true;
  // Local Studio still nests RSS Feed Preview under Setup & Settings.
  if (!demoMode && panelId === 'rss-preview') return true;
  return false;
}

export function shouldShowSelfHostGenerator(
  demoMode: boolean,
  advancedGitHubEnabled: boolean,
  hasGitHubUser: boolean,
): boolean {
  return !demoMode || advancedGitHubEnabled || hasGitHubUser;
}

export function getSidebarBrandSubtitle(demoMode: boolean): string {
  return demoMode ? 'X Spaces to Podcasts' : 'Audio Pipeline Generator';
}

export function getPanelDisplayLabel(
  panelId: string,
  demoMode: boolean,
  hasCloudUser: boolean,
  fallback: string,
): string {
  if (!demoMode) return fallback;
  switch (panelId) {
    case 'dashboard':
      return 'Home';
    case 'library':
      return 'Library';
    case 'submit-space':
      return 'Ingest & Auto-Watch';
    case 'batch':
      return 'Batch Submit';
    case 'live-queue':
      return 'Queue';
    case 'clips':
      return 'Clips';
    case 'rss-preview':
      return 'Podcast Feeds';
    case 'run-history':
      return hasCloudUser ? 'Download Activity' : 'Run History';
    case 'config':
      return 'Account & Settings';
    case 'features':
      return 'Self-Host Features';
    case 'deploy':
      return 'Deploy Wizard';
    case 'github':
      return 'GitHub Connection';
    default:
      return fallback;
  }
}
