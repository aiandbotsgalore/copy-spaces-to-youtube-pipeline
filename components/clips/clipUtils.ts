import { getClipRecordedDate } from '../../utils/dates';
import { ClipItem } from '../../utils/contracts/clipCatalog';
import { toFetchableUrl, toSliceableUrl } from '../../utils/audioUrl';

export const CLOUDFLARE_R2_BASE_URL = __PUBLIC_BUILD__
  ? ''
  : 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev';

/** Stable unique identifier for a clip across playback, copy state, and React lists. */
export const getClipKey = (clip?: Partial<ClipItem> | null): string => {
  if (!clip) return '';
  if (clip.id) return clip.id;
  const fname = (clip.file_path || clip.download_url || '').split(/[\\/]/).pop()?.split('?')[0] || '';
  return `${clip.release_tag || clip.episode || 'clip'}::${Math.round((clip.start_seconds || 0) * 1000)}::${fname || clip.title || ''}`;
};

/** Canonical grouping key for an episode (prevents splitting the same Space under variant titles). */
export const getClipEpisodeKey = (clip?: Partial<ClipItem> | null): string => {
  if (!clip) return 'Unknown Space';
  return (clip.release_tag || clip.episode || 'Unknown Space').trim();
};

/** Formats seconds into HH:MM:SS or MM:SS for clip start timestamp display. */
export const formatClipTimestamp = (seconds?: number): string => {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
};

export const formatEpisodeTitle = (ep?: string): string => {
  if (!ep) return 'Unknown Space';
  let clean = ep.replace(/^20\d{6}_[a-zA-Z0-9]+_/, '');
  clean = clean.replace(/_/g, ' ').replace(/-/g, ' ').trim();
  return clean || ep;
};

export const normalizeCategory = (cat?: string): string => {
  const c = (cat || '').trim();
  const lower = c.toLowerCase();
  if (lower.includes('humor') || lower.includes('banter')) return 'Humor & Banter';
  if (lower.includes('story') || lower.includes('stories') || lower.includes('wild')) return 'Wild Stories';
  if (lower.includes('rant')) return 'Passionate Rants';
  if (lower.includes('quote') || lower.includes('golden')) return 'Golden Quotes';
  if (lower.includes('highlight')) return 'Highlights';
  return c || 'Highlights';
};

export const CANONICAL_CATEGORY_ORDER = [
  'ALL',
  'Humor & Banter',
  'Wild Stories',
  'Passionate Rants',
  'Golden Quotes',
  'Highlights'
];

export const getCategoryColor = (cat: string) => {
  const canonical = normalizeCategory(cat);
  const c = canonical.toLowerCase();
  const dot =
    c.includes('rant') ? 'bg-rose-400'
    : c.includes('humor') || c.includes('banter') ? 'bg-amber-400'
    : c.includes('story') || c.includes('wild') ? 'bg-indigo-400'
    : c.includes('quote') || c.includes('golden') ? 'bg-slate-400'
    : 'bg-emerald-400';
  return {
    badge: 'bg-slate-800 text-slate-300 border-transparent',
    pill: 'text-slate-300 bg-slate-800 border-transparent',
    dot,
    icon: ''
  };
};

const STANDALONE_CLIP_NAME_RE = /^(?:(?:\d+h)?\d+m\d+s_|clip_)/i;

export function isStandaloneClipUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    // ignore malformed URI encoding
  }
  const cleanPath = decoded.replace(/\\/g, '/');
  const fileName = cleanPath.split('/').pop()?.split('?')[0]?.trim() || '';
  if (!fileName) return false;
  return (
    (cleanPath.includes('.r2.dev/') && !cleanPath.includes('/streams/')) ||
    cleanPath.includes('/clips/') ||
    cleanPath.includes('best_saved_clips/') ||
    STANDALONE_CLIP_NAME_RE.test(fileName)
  );
}

export const getAudioUrl = (clip: ClipItem): string => {
  const rawUrl = clip.download_url || clip.file_path || '';
  if (
    rawUrl &&
    !isStandaloneClipUrl(rawUrl) &&
    clip.start_seconds !== undefined &&
    clip.end_seconds !== undefined &&
    clip.end_seconds > clip.start_seconds
  ) {
    const sliced = toSliceableUrl(rawUrl, clip.start_seconds, clip.end_seconds, clip.duration);
    if (sliced) return sliced;
  }
  // Route standalone clip MP3s through Cloudflare R2 directly so we never seek
  // past EOF on pre-cut clip files and avoid GitHub COEP/CORS stalls.
  if (rawUrl) {
    let decoded = rawUrl;
    try {
      decoded = decodeURIComponent(rawUrl);
    } catch {
      // ignore malformed URI encoding
    }
    const cleanPath = decoded.replace(/\\/g, '/');
    const cleanFn = cleanPath.split('/').pop()?.split('?')[0]?.trim() || '';
    if (
      CLOUDFLARE_R2_BASE_URL &&
      cleanFn &&
      (cleanFn.toLowerCase().endsWith('.mp3') || cleanFn.toLowerCase().endsWith('.wav'))
    ) {
      return `${CLOUDFLARE_R2_BASE_URL}/${encodeURIComponent(cleanFn)}`;
    }
    if (rawUrl.startsWith('http')) return toFetchableUrl(rawUrl);
    const base = ((import.meta as any).env?.BASE_URL || '/').replace(/\/$/, '');
    const relClean = rawUrl.replace(/\\/g, '/').replace(/^\.?\/?public\//, '').replace(/^\.?\//, '');
    return `${base}/${relClean}`.replace(/\/{2,}/g, '/');
  }
  if (clip.file_path && !clip.file_path.startsWith('http')) {
    const base = ((import.meta as any).env?.BASE_URL || '/').replace(/\/$/, '');
    const cleanPath = clip.file_path.replace(/\\/g, '/').replace(/^\.?\/?public\//, '').replace(/^\.?\//, '');
    return `${base}/${cleanPath}`;
  }
  return '';
};
