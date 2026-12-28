import type { Release } from '../types';
import { getEpisodeRecordedDate, type EpisodeDateInfo } from './dates';
import type { EpisodeSummary, GlobalSearchResult } from './transcriptData';

export type GlobalSearchSortMode = 'relevance' | 'air-date-desc' | 'air-date-asc';

/**
 * Resolves the true original episode air date for a GlobalSearchResult by
 * checking indexed `episode_date`, full release metadata (`METADATA::EPISODE_DATE::`),
 * `YYYYMMDD` tag prefix, title date, and finally `published_at`.
 */
export function getGlobalResultAirDate(
  res: Pick<GlobalSearchResult, 'release_id' | 'release_tag' | 'title' | 'published_at'>,
  summaryIndexMap?: Map<string | number, EpisodeSummary>,
  releaseByTag?: Map<string, Release>
): EpisodeDateInfo {
  const sum = summaryIndexMap?.get(res.release_tag) ?? summaryIndexMap?.get(res.release_id);
  const rel = releaseByTag?.get(res.release_tag);
  return getEpisodeRecordedDate({
    episode_date: sum?.episode_date ?? rel?.episode_date,
    body: rel?.body ?? null,
    tag_name: res.release_tag || rel?.tag_name,
    name: res.title || rel?.name,
    published_at: res.published_at || rel?.published_at,
  });
}

/**
 * Sorts "Search All Transcripts" matches by relevance (preserving incoming rank)
 * or by original episode air date (newest or oldest first), keeping spoken turns
 * within the same episode in chronological timestamp order.
 */
export function sortGlobalSearchResults(
  results: GlobalSearchResult[],
  sortMode: GlobalSearchSortMode,
  getAirDateMs: (res: GlobalSearchResult) => number
): GlobalSearchResult[] {
  if (sortMode === 'relevance' || results.length <= 1) {
    return results;
  }

  const direction = sortMode === 'air-date-desc' ? -1 : 1;
  const dateCache = new Map<string, number>();
  const resolveMs = (item: GlobalSearchResult): number => {
    const key = item.release_tag || String(item.release_id);
    let ms = dateCache.get(key);
    if (ms === undefined) {
      ms = getAirDateMs(item);
      dateCache.set(key, ms);
    }
    return ms;
  };

  return [...results].sort((a, b) => {
    const diff = (resolveMs(a) - resolveMs(b)) * direction;
    if (diff !== 0) return diff;
    if (a.release_tag !== b.release_tag) {
      return a.release_tag.localeCompare(b.release_tag) * direction;
    }
    return (a.segment.start ?? 0) - (b.segment.start ?? 0);
  });
}
