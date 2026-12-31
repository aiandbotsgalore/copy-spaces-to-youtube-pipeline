export const DEFAULT_CLOUD_SEARCH_URL = __PUBLIC_BUILD__
  ? ''
  : 'https://spacepipe-search.edge-slicer.workers.dev';

export const CLOUD_SEARCH_API_URL = (
  ((import.meta as any).env?.VITE_CLOUD_SEARCH_URL as string) || DEFAULT_CLOUD_SEARCH_URL
).trim().replace(/\/+$/, '');

export interface CloudSearchParams {
  query?: string;
  host?: string;
  speaker?: string;
  tag?: string;
  category?: string;
  mention?: string;
  limit?: number;
}

export function isLocalDevEnvironment(): boolean {
  if (typeof window === 'undefined' || !window.location?.hostname) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(window.location.hostname);
}

export function buildCloudSearchUrl(baseUrl: string, params: CloudSearchParams): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const qs = new URLSearchParams();
  const q = (params.query || '').trim();
  if (q) qs.set('q', q);

  const host = (params.host || '').trim().replace(/^@/, '');
  if (host && host.toUpperCase() !== 'ALL') {
    qs.set('host', host);
  }

  const speaker = (params.speaker || '').trim();
  if (speaker && speaker.toUpperCase() !== 'ALL') {
    qs.set('speaker', speaker);
  }

  const tag = (params.tag || '').trim();
  if (tag && tag.toUpperCase() !== 'ALL') {
    qs.set('tag', tag);
  }

  const category = (params.category || '').trim();
  if (category && category.toUpperCase() !== 'ALL') {
    qs.set('category', category);
  }

  const mention = (params.mention || '').trim();
  if (mention && mention.toUpperCase() !== 'ALL') {
    qs.set('mention', mention);
  }

  const rawLimit = params.limit ?? 200;
  const clampedLimit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(1, Math.floor(rawLimit)), 300)
    : 200;
  qs.set('limit', String(clampedLimit));

  return `${cleanBase}/search?${qs.toString()}`;
}
