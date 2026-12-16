/**
 * Controls which personal documentary or local-server-only tools are hidden on the
 * public GitHub Pages demo site while staying 100% available on localhost.
 *
 * Preview the exact public demo layout locally anytime by adding `?demo=1` to the URL
 * (or unlock full local-style views on a hosted build with `?studio=full`).
 */
export function isPublicDemoMode(): boolean {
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
 * Panels hidden on the public demo website because they are either personal
 * documentary workspaces or require the local Vite/Python dev backend.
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
]);

export function isPanelVisibleInCurrentMode(panelId: string, demoMode = isPublicDemoMode()): boolean {
  if (!demoMode) return true;
  if (panelId.startsWith('file:')) return false;
  return !PUBLIC_DEMO_HIDDEN_PANELS.has(panelId);
}
