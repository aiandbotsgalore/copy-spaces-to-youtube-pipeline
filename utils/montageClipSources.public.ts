/**
 * Public-build clip sources & presets for Montage Studio on spacepipe.app.
 * Swapped in at compile time via Vite's `public-build-module-swap` plugin so zero
 * private documentary files, names, or paths ever enter `dist-public/`.
 */
import type { MontageClipItem } from '../contexts/MontageContext';
import type { CanonicalClip as RawCatalogClip } from '../types';
import type { PreCutClip } from './masterClipsSeed';
import { fetchJsonCandidates } from './safeFetch';
import { listCloudClips, listCloudSpaces, type CloudSpace } from './cloudApi';
import { isStandaloneClipUrl } from '../components/clips/clipUtils';
import { getClipRecordedDate } from './dates';

export interface MontageCategoryPreset {
  id: string;
  label: string;
  match: (categoryLower: string) => boolean;
}

export const MONTAGE_IS_PUBLIC_EDITION = true;
export const MONTAGE_SUPPORTS_CONTRADICTION_REEL = false;
export const MONTAGE_ESCALATION_TOOLTIP =
  'Curate clips into a rising narrative arc from setup to peak moments';
export const MONTAGE_SEARCH_PLACEHOLDER =
  'Search clip titles, transcripts, speakers, or keywords…';
export const MONTAGE_EXACT_PLACEHOLDER =
  'Paste quotes in order, e.g. “Welcome everyone to tonight’s Space.” “Here is the key turning point in our discussion.”';
export const MONTAGE_CREATIVE_PLACEHOLDER =
  'Describe the montage you want, e.g. “60-second highlight reel with the sharpest takeaways and best back-and-forth”.';
export const MONTAGE_EXACT_EXAMPLE_PROMPT =
  'BUILD A MONTAGE USING THESE QUOTES\n“Welcome everyone to tonight’s Space.”\n“Here is why this moment mattered most.”\n“Let’s wrap up with the biggest takeaway.”';
export const MONTAGE_EXACT_EMPTY_HINT =
  'If these quotes are inside a longer Space recording, open the Transcripts panel to find the timestamp and save a standalone clip first. Exact Quotes Mode pulls from your saved clip library.';

export const MONTAGE_CATEGORY_PRESETS: MontageCategoryPreset[] = [
  { id: 'ALL', label: 'All Clips', match: () => true },
  {
    id: 'highlights',
    label: 'Highlights',
    match: cat => cat.includes('highlight') || cat.includes('key') || cat.includes('cloud'),
  },
  {
    id: 'quotes',
    label: 'Key Quotes',
    match: cat => cat.includes('quote') || cat.includes('story') || cat.includes('insight'),
  },
  {
    id: 'debate',
    label: 'Debate & Q&A',
    match: cat => cat.includes('debate') || cat.includes('rant') || cat.includes('exchange') || cat.includes('q&a'),
  },
  {
    id: 'humor',
    label: 'Humor & Banter',
    match: cat => cat.includes('humor') || cat.includes('banter') || cat.includes('funny'),
  },
];

export interface LoadMontageClipsOptions {
  owner: string;
  repo: string;
  signal: AbortSignal;
  cloudUserId?: string | null;
  useDemoFallback?: boolean;
}

export interface LoadMontageClipsResult {
  clips: MontageClipItem[];
  sourceKind: 'local' | 'cloud' | 'demo';
}

async function loadPublicDemoClips(signal: AbortSignal): Promise<MontageClipItem[]> {
  const combined: MontageClipItem[] = [];
  const seen = new Set<string>();
  try {
    const catHit = await fetchJsonCandidates<RawCatalogClip[]>(
      ['clips/clips_catalog.json', '/clips/clips_catalog.json'],
      { cache: 'no-store', signal, validate: d => Array.isArray(d) }
    );
    if (catHit?.data) {
      catHit.data.forEach((c, idx) => {
        const quoteKey = (c.transcript_snippet || c.title || '').trim().toLowerCase();
        if (quoteKey && seen.has(quoteKey)) return;
        if (quoteKey) seen.add(quoteKey);
        const audioUrl = c.download_url || c.file_path;
        const isStandalone = Boolean(audioUrl && isStandaloneClipUrl(audioUrl));
        const clipDur =
          c.duration && c.duration > 0
            ? c.duration
            : Math.max(1, (c.end_seconds || 0) - (c.start_seconds || 0));
        const recordedDate = c.episode_date || getClipRecordedDate(c as any).rawDateStr || '2026-01-01';
        combined.push({
          id: `demo_${idx}_${c.start_seconds || 0}`,
          title: c.title,
          quote: c.transcript_snippet || c.title,
          speaker: (c.speakers && c.speakers[0]) || 'Speaker',
          sourceTitle: c.episode || 'Demo Space',
          sourceTag: c.release_tag || c.episode,
          sourceDate: recordedDate,
          audioUrl,
          startSec: isStandalone ? 0 : c.start_seconds || 0,
          endSec: isStandalone ? clipDur : c.end_seconds || clipDur,
          ...(isStandalone
            ? {
                origStartSec: 0,
                origEndSec: clipDur,
                episodeStartSec: c.start_seconds,
                episodeEndSec: c.end_seconds,
                sourceDurationSec: clipDur,
                windowVerified: true,
              }
            : {}),
          category: c.category || 'Highlights',
          severity: c.viral_score || 7,
          status: 'EXISTS',
          isExcluded: false,
        });
      });
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
  }
  return combined;
}

export async function loadMontageAvailableClips(
  opts: LoadMontageClipsOptions
): Promise<LoadMontageClipsResult> {
  const { signal, cloudUserId, useDemoFallback } = opts;

  if (cloudUserId && !useDemoFallback) {
    const [cloudClips, cloudSpaces] = await Promise.all([
      listCloudClips().catch(() => []),
      listCloudSpaces().catch(() => [] as CloudSpace[]),
    ]);
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const spaceById = new Map<string, CloudSpace>();
    for (const sp of cloudSpaces) {
      spaceById.set(sp.id, sp);
    }

    const mapped: MontageClipItem[] = cloudClips.map(c => {
      const parentSpace = c.spaceId ? spaceById.get(c.spaceId) : undefined;
      const clipDur = Math.max(1, (c.endSec || 0) - (c.startSec || 0) || 15);
      const sourceDate = (parentSpace?.recordedAt || c.createdAt || '').slice(0, 10) || undefined;
      return {
        id: `cloud_clip_${c.id}`,
        title: c.title || 'Saved Clip',
        quote: c.title || 'Saved Clip',
        speaker: parentSpace?.hostHandle
          ? `@${parentSpace.hostHandle.replace(/^@/, '')}`
          : 'Speaker',
        sourceTitle: parentSpace?.title || 'Cloud Clip',
        sourceTag: parentSpace?.id || c.spaceId || undefined,
        sourceDate,
        audioUrl: c.mediaUrl,
        startSec: 0,
        endSec: clipDur,
        origStartSec: 0,
        origEndSec: clipDur,
        episodeStartSec: c.startSec,
        episodeEndSec: c.endSec,
        sourceDurationSec: clipDur,
        windowVerified: true,
        category: 'Highlights',
        severity: 7,
        status: 'EXISTS',
        isExcluded: false,
      };
    });

    return { clips: mapped, sourceKind: 'cloud' };
  }

  const demoClips = await loadPublicDemoClips(signal);
  return { clips: demoClips, sourceKind: 'demo' };
}

export async function fetchLocalPreCutManifest(): Promise<PreCutClip[]> {
  return [];
}

export async function loadCuratedContradictionClips(): Promise<MontageClipItem[] | null> {
  return null;
}
