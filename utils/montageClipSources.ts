/**
 * Local-studio clip sources & editorial presets for Montage Studio.
 * Replaced at compile time with `utils/montageClipSources.public.ts` in `__PUBLIC_BUILD__`.
 */
import type { MontageClipItem } from '../contexts/MontageContext';
import type { CanonicalClip as RawCatalogClip, ManifestClip as RawManifestClip } from '../types';
import type { PreCutClip } from './masterClipsSeed';
import { HARD_EXCLUDE_PHRASE } from '../contexts/MontageContext';
import { fetchJsonCandidates } from './safeFetch';
import { buildClipsCatalogCandidates } from '../hooks/useClipsCatalog';
import { isStandaloneClipUrl } from '../components/clips/clipUtils';
import { getClipRecordedDate } from './dates';

interface AuditCueItem {
  cue_id: string;
  category: string;
  quote_id: string;
  status: 'EXISTS' | 'READY_FOR_EXTRACTION' | 'SOURCE_NOT_AVAILABLE';
  episode_key: string;
  episode_id: string;
  speaker: string;
  filename: string | null;
  audio_url: string | null;
  start_seconds?: number | null;
  end_seconds?: number | null;
  duration?: number;
  verbatim: string;
  note: string;
}

export interface MontageCategoryPreset {
  id: string;
  label: string;
  match: (categoryLower: string) => boolean;
}

export const MONTAGE_IS_PUBLIC_EDITION = false;
export const MONTAGE_SUPPORTS_CONTRADICTION_REEL = true;
export const MONTAGE_ESCALATION_TOOLTIP =
  'Curate by Dramatic Escalation: Context -> Core Allegations -> Retaliation/Disclosures';
export const MONTAGE_SEARCH_PLACEHOLDER =
  'Search transcripts, speakers, quote IDs (e.g. D02, R02, AQ-0002), or keywords…';
export const MONTAGE_EXACT_PLACEHOLDER =
  'Paste your quotes here, e.g. “People sat in spaces fantasizing about different ways to murder me.” “Coming from a man who said he wanted to bash my skull in.”';
export const MONTAGE_CREATIVE_PLACEHOLDER =
  'Describe the montage you want, e.g. “90 seconds, chronological, from the first trust-building statements to the public reversal”.';
export const MONTAGE_EXACT_EXAMPLE_PROMPT =
  'BUILD A MONTAGE USING THESE QUOTES\n“People sat in spaces fantasizing about different ways to murder me.”\n“Coming from a man who said he wanted to bash my skull in.”\n“You don\'t get to step on my neck.”\n“I won\'t give an inch.”\n“I\'ve already filed. I\'m not afraid.”\n“I\'m declaring war.”';
export const MONTAGE_EXACT_EMPTY_HINT =
  'If these quotes are from raw space episodes (e.g. Sept 30 Space), use the Transcript Search panel to locate the spoken turns and click "Send to Montage" to create audio clips. Exact Quotes Mode only pulls from indexed audio clips in your library.';

export const MONTAGE_CATEGORY_PRESETS: MontageCategoryPreset[] = [
  { id: 'ALL', label: 'All Categories', match: () => true },
  {
    id: 'allegations',
    label: 'Direct Allegations',
    match: cat => cat.includes('allegation') || cat.includes('predator') || cat.includes('abuse'),
  },
  {
    id: 'retaliation',
    label: 'Retaliation & Disclosures',
    match: cat => cat.includes('retaliation') || cat.includes('threat') || cat.includes('doxx') || cat.includes('lawsuit'),
  },
  {
    id: 'evidence',
    label: 'Evidence & Archives',
    match: cat => cat.includes('evidence') || cat.includes('method') || cat.includes('archive'),
  },
  {
    id: 'humor',
    label: 'Humor & Banter',
    match: cat => cat.includes('humor') || cat.includes('banter'),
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

export async function loadMontageAvailableClips(
  opts: LoadMontageClipsOptions
): Promise<LoadMontageClipsResult> {
  const { owner, repo, signal } = opts;
  const combined: MontageClipItem[] = [];
  const seenQuotes = new Set<string>();

  // 1. Fetch cue_sheet_audit_results.json if generated
  try {
    const auditHit = await fetchJsonCandidates<AuditCueItem[]>(
      [
        'cue_sheet_audit_results.json',
        '/cue_sheet_audit_results.json',
        ...(owner && repo
          ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/cue_sheet_audit_results.json`]
          : []),
      ],
      { signal, validate: d => Array.isArray(d) }
    );
    if (auditHit?.data) {
      auditHit.data.forEach(item => {
        const quoteText = item.verbatim || '';
        seenQuotes.add(quoteText.trim().toLowerCase());
        combined.push({
          id: `cue_${item.cue_id}_${item.quote_id}`,
          title: `${item.cue_id}: ${item.quote_id} (${item.category})`,
          quote: quoteText,
          speaker: item.speaker || 'Angela Maggard',
          sourceTitle: item.episode_key.replace(/_/g, ' '),
          sourceTag: item.episode_id,
          sourceDate: item.episode_id.startsWith('2026')
            ? item.episode_id.slice(0, 8).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
            : '2026-09-18',
          audioUrl: item.audio_url || undefined,
          startSec: item.start_seconds || 0,
          endSec: item.end_seconds || (item.start_seconds ? item.start_seconds + (item.duration || 15) : 30),
          windowPlaceholder: item.start_seconds == null && item.end_seconds == null,
          category: item.category,
          severity: item.category.includes('Allegation') ? 9 : 8,
          quoteId: item.quote_id,
          status: item.status,
          isExcluded:
            Boolean(HARD_EXCLUDE_PHRASE) &&
            item.verbatim.toLowerCase().includes(HARD_EXCLUDE_PHRASE.toLowerCase()),
        });
      });
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    console.warn('Notice: cue_sheet_audit_results.json not yet generated or loaded:', err);
  }

  // 2. Fetch local/raw Angela clips manifest
  try {
    const manHit = await fetchJsonCandidates<RawManifestClip[]>(
      [
        'clips/angela/manifest.json',
        '/clips/angela/manifest.json',
        ...(owner && repo
          ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/clips/angela/manifest.json`]
          : []),
      ],
      { signal, validate: d => Array.isArray(d) }
    );
    if (manHit?.data) {
      manHit.data.forEach(m => {
        const quoteKey = (m.quote || m.title).trim().toLowerCase();
        if (!seenQuotes.has(quoteKey)) {
          seenQuotes.add(quoteKey);
          const isHardExcluded =
            Boolean(HARD_EXCLUDE_PHRASE) && quoteKey.includes(HARD_EXCLUDE_PHRASE.toLowerCase());
          const clipDur = m.duration || 30;
          combined.push({
            id: `man_${m.id}`,
            title: m.title,
            quote: m.quote,
            speaker: m.speaker || 'Angela Maggard',
            sourceTitle: m.space_title || 'Twitter Space Archive',
            sourceTag: m.space_tag,
            sourceDate: m.space_tag?.startsWith('2026')
              ? m.space_tag.slice(0, 8).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
              : '2026-09-18',
            audioUrl: m.url || `clips/angela/${m.filename}`,
            startSec: 0,
            endSec: clipDur,
            sourceDurationSec: m.duration,
            windowPlaceholder: !m.duration,
            windowVerified: !!m.duration,
            category:
              m.category ||
              (m.title.toLowerCase().includes('predator') || m.title.toLowerCase().includes('abuse')
                ? 'Direct Allegation'
                : 'Retaliation & Disclosure'),
            severity: 8,
            quoteId: m.quote_id,
            status: 'EXISTS',
            isExcluded: isHardExcluded,
          });
        }
      });
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    console.warn('Notice: clips/angela/manifest.json fetch skipped:', err);
  }

  // 3. Fetch clips_catalog.json (Releases catalog) with content-type validation
  try {
    const catHit = await fetchJsonCandidates<RawCatalogClip[]>(
      buildClipsCatalogCandidates(owner, repo),
      { cache: 'no-store', signal, validate: d => Array.isArray(d) }
    );
    if (catHit?.data) {
      catHit.data.forEach((c, idx) => {
        const quoteKey = (c.transcript_snippet || c.title).trim().toLowerCase();
        if (!seenQuotes.has(quoteKey)) {
          seenQuotes.add(quoteKey);
          const isHardExcluded =
            Boolean(HARD_EXCLUDE_PHRASE) && quoteKey.includes(HARD_EXCLUDE_PHRASE.toLowerCase());
          const audioUrl = c.download_url || c.file_path;
          const isStandalone = Boolean(audioUrl && isStandaloneClipUrl(audioUrl));
          const clipDur =
            c.duration && c.duration > 0
              ? c.duration
              : Math.max(1, (c.end_seconds || 0) - (c.start_seconds || 0));
          const recordedDate = c.episode_date || getClipRecordedDate(c as any).rawDateStr || '2026-09-08';
          combined.push({
            id: `cat_${idx}_${c.start_seconds}`,
            title: c.title,
            quote: c.transcript_snippet || c.title,
            speaker: (c.speakers && c.speakers[0]) || 'Speaker',
            sourceTitle: c.episode || 'Twitter Space',
            sourceTag: c.release_tag || c.episode,
            sourceDate: recordedDate,
            audioUrl,
            startSec: isStandalone ? 0 : c.start_seconds,
            endSec: isStandalone ? clipDur : c.end_seconds,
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
            isExcluded: isHardExcluded,
          });
        }
      });
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    console.warn('Notice: clips_catalog.json fetch skipped:', err);
  }

  return { clips: combined, sourceKind: 'local' };
}

export async function fetchLocalPreCutManifest(): Promise<PreCutClip[]> {
  try {
    const res = await fetch('/clips/angela/manifest.json');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data as PreCutClip[];
    }
  } catch {}
  return [];
}

export async function loadCuratedContradictionClips(): Promise<MontageClipItem[] | null> {
  try {
    const hit = await fetchJsonCandidates<any>(
      ['/transcripts/investigative_knowledge_graph.json', './transcripts/investigative_knowledge_graph.json'],
      { validate: d => Boolean(d && Array.isArray(d.contradiction_pairings)) }
    );
    if (!hit) return null;
    const pairs = hit.data.contradiction_pairings || [];
    if (pairs.length === 0) return null;
    const pair = pairs[0];
    const preClip: MontageClipItem = {
      id: `reel_pre_${Date.now()}`,
      title: `${pair.title} (Pre-Fallout)`,
      quote: pair.pre_fallout?.verbatim || pair.title,
      speaker: 'Angela',
      sourceTitle: 'Pre-Fallout Record',
      sourceTag: pair.pre_fallout?.episode_tag,
      startSec: pair.pre_fallout?.start_sec || 10,
      endSec: pair.pre_fallout?.end_sec || 25,
      category: 'Contradiction',
      severity: 9,
    };
    const postClip: MontageClipItem = {
      id: `reel_post_${Date.now() + 1}`,
      title: `${pair.title} (Post-Fallout)`,
      quote: pair.post_fallout?.verbatim || pair.title,
      speaker: 'Angela',
      sourceTitle: 'Post-Fallout Record',
      sourceTag: pair.post_fallout?.episode_tag,
      startSec: pair.post_fallout?.start_sec || 45,
      endSec: pair.post_fallout?.end_sec || 65,
      category: 'Contradiction',
      severity: 10,
    };
    return [preClip, postClip];
  } catch {
    return null;
  }
}
