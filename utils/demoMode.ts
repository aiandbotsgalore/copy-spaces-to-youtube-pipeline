/**
 * Controls which personal documentary or local-server-only tools are hidden on the
 * public demo site while staying 100% available on localhost.
 *
 * When compiled with `VITE_PUBLIC_BUILD=1` (`__PUBLIC_BUILD__ === true`), public demo
 * mode is locked on at compile time so URL parameters like `?studio=full` cannot unlock
 * excluded panels and Vite/Rollup tree-shakes their code out of the bundle completely.
 */
export const IS_PUBLIC_BUILD: boolean =
  typeof __PUBLIC_BUILD__ !== 'undefined' && __PUBLIC_BUILD__ === true;

export function isPublicDemoMode(): boolean {
  if (IS_PUBLIC_BUILD) return true;
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('demo') === '1') return true;
    if (params.get('studio') === 'full') return false;
  } catch {}
  const host = (window.location?.hostname || '').toLowerCase();
  if (!host) return false;
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  return !isLocal;
}

/**
 * Panels explicitly allowed on the public website (`spacepipe.app`).
 * Using a compile-time allowlist in `__PUBLIC_BUILD__` ensures future local-only
 * panels are excluded by default and no private panel IDs ship in `dist-public/`.
 */
export const PUBLIC_ALLOWED_PANELS = new Set<string>([
  'dashboard',
  'library',
  'transcripts',
  'clips',
  'submit-space',
  'batch',
  'live-queue',
  'montage',
  'config',
  'features',
  'rss-preview',
  'run-history',
  'github',
  'deploy',
]);

/**
 * Panels excluded when previewing demo mode locally (`?demo=1`).
 */
export const PUBLIC_DEMO_HIDDEN_PANELS = __PUBLIC_BUILD__
  ? new Set<string>()
  : new Set<string>([
      'logan',
      'script-studio',
      'vox-studio',
      'avatar-studio',
      'investigative-radar',
      'voice-profiles',
      'ai-copilot',
      'site-analytics',
    ]);

export function isPanelVisibleInCurrentMode(panelId: string, demoMode = isPublicDemoMode()): boolean {
  if (!demoMode) return true;
  if (panelId.startsWith('file:')) return false;
  if (__PUBLIC_BUILD__) return PUBLIC_ALLOWED_PANELS.has(panelId);
  return !PUBLIC_DEMO_HIDDEN_PANELS.has(panelId);
}
