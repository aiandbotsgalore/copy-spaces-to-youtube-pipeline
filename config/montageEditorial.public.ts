/**
 * Public-build editorial configuration for Montage Studio and the Prompt Director.
 * Swapped in at compile time via Vite's `public-build-module-swap` plugin so no private
 * documentary charter phrases ship in `dist-public/`.
 */
export interface MontageEditorialConfig {
  hardExcludePhrase: string;
}

export const MONTAGE_EDITORIAL_CONFIG: MontageEditorialConfig = {
  hardExcludePhrase: '',
};

export function containsHardExcludePhrase(
  text: string | null | undefined,
  config: MontageEditorialConfig = MONTAGE_EDITORIAL_CONFIG
): boolean {
  const phrase = config.hardExcludePhrase.trim().toLowerCase();
  if (!phrase || !text) return false;
  return text.toLowerCase().includes(phrase);
}
