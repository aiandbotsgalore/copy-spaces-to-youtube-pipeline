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
 * Panels excluded from the public website v1 launch.
 */
export const PUBLIC_DEMO_HIDDEN_PANELS = new Set<string>([
  'logan',
  'script-studio',
  'vox-studio',
  'avatar-studio',
  'investigative-radar',
  'montage',
  'voice-profiles',
  'ai-copilot',
  'site-analytics',
]);

export function isPanelVisibleInCurrentMode(panelId: string, demoMode = isPublicDemoMode()): boolean {
  if (!demoMode) return true;
  if (panelId.startsWith('file:')) return false;
  return !PUBLIC_DEMO_HIDDEN_PANELS.has(panelId);
}
