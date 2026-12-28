export interface EpisodeDateInfo {
  dateObj: Date;
  timestampMs: number;
  displayDate: string; // e.g. "Aug 26, 2026"
  rawDateStr: string;   // e.g. "2026-08-26"
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Extracts the true live recorded date for an episode/release.
 * Prioritizes:
 *  1. METADATA::EPISODE_DATE:: in release body
 *  2. **Recorded:** field in release body
 *  3. YYYYMMDD prefix in release tag_name (e.g. 20260826_1AxRnZYBVdrxl)
 *  4. YYYY-MM-DD date found in release title/name
 *  5. Fallback to GitHub release published_at / created_at timestamp
 */
export function getEpisodeRecordedDate(release?: {
  body?: string | null;
  tag_name?: string;
  name?: string;
  published_at?: string;
  created_at?: string;
  episode_date?: string;
} | null): EpisodeDateInfo {
  const rel = release || {};

  // 0. Check explicit episode_date field (e.g. from index or metadata)
  if (rel.episode_date) {
    const epMatch = rel.episode_date.match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})/);
    if (epMatch) {
      const year = parseInt(epMatch[1], 10);
      const month = parseInt(epMatch[2], 10) - 1;
      const day = parseInt(epMatch[3], 10);
      if (year >= 2000 && year <= 2099 && month >= 0 && month < 12 && day >= 1 && day <= 31) {
        const dateObj = new Date(Date.UTC(year, month, day, 12, 0, 0));
        return {
          dateObj,
          timestampMs: dateObj.getTime(),
          displayDate: `${MONTH_NAMES[month] ?? '???'} ${day}, ${year}`,
          rawDateStr: `${epMatch[1]}-${epMatch[2]}-${epMatch[3]}`,
        };
      }
    }
  }

  // 1. Check body METADATA or Recorded field
  if (rel.body) {
    const metaMatch = rel.body.match(/METADATA::EPISODE_DATE::(\d{4})[-/]?(\d{2})[-/]?(\d{2})/);
    if (metaMatch) {
      const year = parseInt(metaMatch[1], 10);
      const month = parseInt(metaMatch[2], 10) - 1;
      const day = parseInt(metaMatch[3], 10);
      if (year >= 2000 && year <= 2099 && month >= 0 && month < 12 && day >= 1 && day <= 31) {
        const dateObj = new Date(Date.UTC(year, month, day, 12, 0, 0));
        return {
          dateObj,
          timestampMs: dateObj.getTime(),
          displayDate: `${MONTH_NAMES[month] ?? '???'} ${day}, ${year}`,
          rawDateStr: `${metaMatch[1]}-${metaMatch[2]}-${metaMatch[3]}`,
        };
      }
    }

    const recMatch = rel.body.match(/\*\*Recorded:\*\*\s*(\d{4})[-/]?(\d{2})[-/]?(\d{2})/);
    if (recMatch) {
      const year = parseInt(recMatch[1], 10);
      const month = parseInt(recMatch[2], 10) - 1;
      const day = parseInt(recMatch[3], 10);
      if (year >= 2000 && year <= 2099 && month >= 0 && month < 12 && day >= 1 && day <= 31) {
        const dateObj = new Date(Date.UTC(year, month, day, 12, 0, 0));
        return {
          dateObj,
          timestampMs: dateObj.getTime(),
          displayDate: `${MONTH_NAMES[month] ?? '???'} ${day}, ${year}`,
          rawDateStr: `${recMatch[1]}-${recMatch[2]}-${recMatch[3]}`,
        };
      }
    }
  }

  // 2. Check tag_name (e.g. 20260826_1AxRnZYBVdrxl)
  if (rel.tag_name) {
    const tagMatch = rel.tag_name.match(/^(?:v)?(\d{4})[-_]?(\d{2})[-_]?(\d{2})/);
    if (tagMatch) {
      const year = parseInt(tagMatch[1], 10);
      const month = parseInt(tagMatch[2], 10) - 1;
      const day = parseInt(tagMatch[3], 10);
      if (year >= 2000 && year <= 2099 && month >= 0 && month < 12 && day >= 1 && day <= 31) {
        const dateObj = new Date(Date.UTC(year, month, day, 12, 0, 0));
        return {
          dateObj,
          timestampMs: dateObj.getTime(),
          displayDate: `${MONTH_NAMES[month] ?? '???'} ${day}, ${year}`,
          rawDateStr: `${tagMatch[1]}-${tagMatch[2]}-${tagMatch[3]}`,
        };
      }
    }
  }

  // 3. Check release title/name for date (YYYY-MM-DD, YYYY/MM/DD, or leading YYYYMMDD)
  if (rel.name) {
    const nameMatch =
      rel.name.match(/\b(\d{4})[-/](\d{2})[-/](\d{2})\b/) ||
      rel.name.match(/^\s*(\d{4})(\d{2})(\d{2})(?:[\s_-]|$)/);
    if (nameMatch) {
      const year = parseInt(nameMatch[1], 10);
      const month = parseInt(nameMatch[2], 10) - 1;
      const day = parseInt(nameMatch[3], 10);
      if (year >= 2000 && year <= 2099 && month >= 0 && month < 12 && day >= 1 && day <= 31) {
        const dateObj = new Date(Date.UTC(year, month, day, 12, 0, 0));
        return {
          dateObj,
          timestampMs: dateObj.getTime(),
          displayDate: `${MONTH_NAMES[month] ?? '???'} ${day}, ${year}`,
          rawDateStr: `${nameMatch[1]}-${nameMatch[2]}-${nameMatch[3]}`,
        };
      }
    }
  }

  // 4. Fallback to GitHub published_at / created_at timestamp
  const fallbackStr = rel.published_at || (rel as any).created_at || new Date().toISOString();
  const parsed = new Date(fallbackStr);
  const valid = !isNaN(parsed.getTime());
  const dateObj = valid ? parsed : new Date();
  const y = dateObj.getUTCFullYear();
  const m = dateObj.getUTCMonth();
  const d = dateObj.getUTCDate();
  return {
    dateObj,
    timestampMs: dateObj.getTime(),
    displayDate: `${MONTH_NAMES[m] ?? '???'} ${d}, ${y}`,
    rawDateStr: `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
  };
}

export type EpisodeDateSortField = 'aired' | 'downloaded';

/**
 * Extracts the timestamp when an episode was downloaded / added into the app.
 * Prioritizes:
 *  1. `created_at` (Cloud Space creation timestamp or GitHub release creation timestamp)
 *  2. `published_at` (GitHub release publish/ingest timestamp)
 *  3. Fallback to `getEpisodeRecordedDate(release)` when neither is valid
 */
export function getEpisodeDownloadedDate(release?: {
  body?: string | null;
  tag_name?: string;
  name?: string;
  published_at?: string;
  created_at?: string;
  episode_date?: string;
} | null): EpisodeDateInfo {
  const rel = release || {};
  const raw = (rel.created_at || rel.published_at || '').trim();
  if (raw) {
    const parsed = new Date(raw);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getUTCFullYear();
      const m = parsed.getUTCMonth();
      const d = parsed.getUTCDate();
      return {
        dateObj: parsed,
        timestampMs: parsed.getTime(),
        displayDate: `${MONTH_NAMES[m] ?? '???'} ${d}, ${y}`,
        rawDateStr: `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      };
    }
  }
  return getEpisodeRecordedDate(rel);
}

/**
 * Sorts an array of releases by the date they were downloaded/added into the app (newest first by default).
 */
export function sortReleasesByDownloadedDate<T extends {
  body?: string | null;
  tag_name?: string;
  name?: string;
  published_at?: string;
  created_at?: string;
  episode_date?: string;
}>(releases: T[], order: 'desc' | 'asc' = 'desc'): T[] {
  if (!Array.isArray(releases)) return [];
  return [...releases].sort((a, b) => {
    const diff = getEpisodeDownloadedDate(b).timestampMs - getEpisodeDownloadedDate(a).timestampMs;
    if (diff !== 0) {
      return order === 'desc' ? diff : -diff;
    }
    const airedDiff = getEpisodeRecordedDate(b).timestampMs - getEpisodeRecordedDate(a).timestampMs;
    if (airedDiff !== 0) {
      return order === 'desc' ? airedDiff : -airedDiff;
    }
    return (b.tag_name || '').localeCompare(a.tag_name || '');
  });
}

/**
 * Sorts releases either by original air date ('aired') or by download/ingest date ('downloaded').
 */
export function sortReleasesByDateField<T extends {
  body?: string | null;
  tag_name?: string;
  name?: string;
  published_at?: string;
  created_at?: string;
  episode_date?: string;
}>(
  releases: T[],
  sortBy: EpisodeDateSortField = 'aired',
  order: 'desc' | 'asc' = 'desc'
): T[] {
  return sortBy === 'downloaded'
    ? sortReleasesByDownloadedDate(releases, order)
    : sortReleasesByRecordedDate(releases, order);
}

/**
 * Sorts an array of releases by true recorded air date (newest first by default).
 */
export function sortReleasesByRecordedDate<T extends {
  body?: string | null;
  tag_name?: string;
  name?: string;
  published_at?: string;
  created_at?: string;
  episode_date?: string;
}>(releases: T[], order: 'desc' | 'asc' = 'desc'): T[] {
  if (!Array.isArray(releases)) return [];
  return [...releases].sort((a, b) => {
    const diff = getEpisodeRecordedDate(b).timestampMs - getEpisodeRecordedDate(a).timestampMs;
    if (diff !== 0) {
      return order === 'desc' ? diff : -diff;
    }
    // Tie-breaker when two episodes share the exact same recorded date:
    // Sort by GitHub published_at / created_at timestamp
    const timeB = new Date(b.published_at || (b as any).created_at || 0).getTime();
    const timeA = new Date(a.published_at || (a as any).created_at || 0).getTime();
    const tieDiff = timeB - timeA;
    if (tieDiff !== 0) {
      return order === 'desc' ? tieDiff : -tieDiff;
    }
    return (b.tag_name || '').localeCompare(a.tag_name || '');
  });
}

/**
 * Extracts the true recorded air date for a ClipItem.
 * Priority:
 *  1. Explicit canonical clip.episode_date (YYYY-MM-DD)
 *  2. YYYYMMDD prefix on clip.release_tag
 *  3. Release tag YYYYMMDD in file_path, download_url, or source_release_url
 *  4. YYYYMMDD or YYYY-MM-DD inside clip.episode
 * Never falls back to Date.now() — undated clips return timestampMs=0 ("Date Unknown")
 * so old/undated items never float to the top of "Newest First".
 */
export function getClipRecordedDate(clip?: {
  episode?: string;
  episode_date?: string;
  release_tag?: string;
  file_path?: string;
  download_url?: string;
  source_release_url?: string;
} | null): EpisodeDateInfo {
  const unknownDate = (): EpisodeDateInfo => ({
    dateObj: new Date(0),
    timestampMs: 0,
    displayDate: 'Date Unknown',
    rawDateStr: '',
  });

  if (!clip) return unknownDate();

  const makeValidDate = (yStr: string, mStr: string, dStr: string): EpisodeDateInfo | null => {
    const year = parseInt(yStr, 10);
    const month = parseInt(mStr, 10) - 1;
    const day = parseInt(dStr, 10);
    if (year >= 2000 && year <= 2099 && month >= 0 && month < 12 && day >= 1 && day <= 31) {
      const dateObj = new Date(Date.UTC(year, month, day, 12, 0, 0));
      return {
        dateObj,
        timestampMs: dateObj.getTime(),
        displayDate: `${MONTH_NAMES[month] ?? '???'} ${day}, ${year}`,
        rawDateStr: `${yStr}-${mStr}-${dStr}`,
      };
    }
    return null;
  };

  // 1. Canonical episode_date field
  if (clip.episode_date) {
    const m = clip.episode_date.match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})/);
    if (m) {
      const hit = makeValidDate(m[1], m[2], m[3]);
      if (hit) return hit;
    }
  }

  // 2. Canonical release_tag prefix (e.g. 20260826_1AxRnZYBVdrxl)
  if (clip.release_tag) {
    const m = clip.release_tag.match(/^(?:v)?(\d{4})[-_]?(\d{2})[-_]?(\d{2})/);
    if (m) {
      const hit = makeValidDate(m[1], m[2], m[3]);
      if (hit) return hit;
    }
  }

  // 3. Release tag in URL fields
  for (const url of [clip.source_release_url, clip.file_path, clip.download_url]) {
    if (!url) continue;
    const urlMatch = url.match(/(?:releases\/download\/|\/)(\d{4})(\d{2})(\d{2})_/);
    if (urlMatch) {
      const hit = makeValidDate(urlMatch[1], urlMatch[2], urlMatch[3]);
      if (hit) return hit;
    }
  }

  // 4. Date prefix or inline YYYY-MM-DD in clip.episode
  if (clip.episode) {
    const epMatch = clip.episode.match(/^(?:v)?(\d{4})[-_]?(\d{2})[-_]?(\d{2})/);
    if (epMatch) {
      const hit = makeValidDate(epMatch[1], epMatch[2], epMatch[3]);
      if (hit) return hit;
    }
    const inlineMatch = clip.episode.match(/\b(\d{4})[-/](\d{2})[-/](\d{2})\b/);
    if (inlineMatch) {
      const hit = makeValidDate(inlineMatch[1], inlineMatch[2], inlineMatch[3]);
      if (hit) return hit;
    }
  }

  return unknownDate();
}

