import type { LaneBand } from '../components/transcript/SpeakerLane';
import { ClipItem, parseClipCatalog } from './contracts/clipCatalog';
import { fetchJsonCandidates } from './safeFetch';

export type { ClipItem };
export type CatalogClip = ClipItem;

let cached: Promise<ClipItem[]> | null = null;

/** Loads the static clip catalog once per page load. Empty/HTML failures do not poison the cache. */
export const loadClipCatalog = (): Promise<ClipItem[]> => {
  if (cached) return cached;
  const base = (import.meta.env.BASE_URL || '/') as string;
  const ts = Date.now();
  const candidates = [
    `./clips/clips_catalog.json?t=${ts}`,
    `/clips/clips_catalog.json?t=${ts}`,
    `${base}clips/clips_catalog.json?t=${ts}`.replace(/\/+/g, '/'),
  ];
  const pending = (async () => {
    const hit = await fetchJsonCandidates<any>(candidates, {
      cache: 'no-store',
      validate: d => Array.isArray(d) && d.length > 0,
    });
    if (!hit) {
      cached = null;
      return [];
    }
    const parsed = parseClipCatalog(hit.data);
    if (parsed.length === 0) {
      cached = null;
    }
    return parsed;
  })();
  cached = pending;
  return pending;
};

/** Clips belonging to one release; prefers canonical release_tag with legacy URL/episode fallback. */
export const clipBandsForRelease = (clips: ClipItem[], releaseTag: string | undefined, minScore = 7, maxLengthSec = Infinity): LaneBand[] => {
  if (!releaseTag) return [];
  const target = releaseTag.trim().toLowerCase();
  return clips
    .filter(c => {
      if (c.viral_score < minScore || (c.end_seconds - c.start_seconds) > maxLengthSec) return false;
      if (c.release_tag) return c.release_tag.trim().toLowerCase() === target;
      return (
        (c.source_release_url || '').toLowerCase().includes(target) ||
        (c.file_path || '').toLowerCase().includes(target) ||
        (c.download_url || '').toLowerCase().includes(target) ||
        (c.episode || '').toLowerCase().includes(target)
      );
    })
    .map(c => ({ startSec: c.start_seconds, endSec: c.end_seconds, score: c.viral_score }));
};
