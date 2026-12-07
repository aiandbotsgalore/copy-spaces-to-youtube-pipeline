import { z } from 'zod';
import { toPosixPath } from '../posixUtils';
import { normalizeClipSpeakers, normalizeViralScore } from '../clipScore';

/**
 * Universal Clip Item Schema
 * Bridges Python pipeline outputs (clips_catalog.json, *_clips.json, cue sheets)
 * with frontend Studios (ClipsPanel, MontageStudio, ScriptStudio).
 */
import type { ManifestClip, CanonicalClip } from '../../types';

export const ClipItemSchema = z.object({
  id: z.string().optional(),
  schema_version: z.number().int().positive().optional(),
  release_tag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  episode_date: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  part_index: z.preprocess(v => {
    if (v === undefined || v === null || v === '') return undefined;
    const num = Number(v);
    return Number.isInteger(num) && num > 0 ? num : undefined;
  }, z.number().int().positive().optional()),
  part_offset_sec: z.preprocess(v => {
    if (v === undefined || v === null || v === '') return undefined;
    const num = Number(v);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }, z.number().nonnegative().optional()),
  pre_roll_seconds: z.preprocess(v => {
    if (v === undefined || v === null || v === '') return undefined;
    const num = Number(v);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }, z.number().nonnegative().optional()),
  clip_start_seconds: z.preprocess(v => {
    if (v === undefined || v === null || v === '') return undefined;
    const num = Number(v);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }, z.number().nonnegative().optional()),
  clip_end_seconds: z.preprocess(v => {
    if (v === undefined || v === null || v === '') return undefined;
    const num = Number(v);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }, z.number().nonnegative().optional()),
  source_release_url: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  needs_regeneration: z.boolean().optional(),
  title: z.preprocess(v => String(v || '').trim() || 'Untitled Moment', z.string()),
  category: z.preprocess(v => String(v || '').trim() || 'Highlights', z.string()),
  start_seconds: z.preprocess(v => {
    const num = Number(v);
    return Number.isFinite(num) ? Math.max(0, num) : 0;
  }, z.number().nonnegative()),
  end_seconds: z.preprocess(v => {
    const num = Number(v);
    return Number.isFinite(num) ? Math.max(0, num) : 0;
  }, z.number().nonnegative()),
  duration: z.preprocess(v => {
    if (v === undefined || v === null || v === '') return undefined;
    const num = Number(v);
    return Number.isFinite(num) && num > 0 ? num : undefined;
  }, z.number().positive().optional()),
  speakers: z.preprocess(v => {
    return normalizeClipSpeakers(v);
  }, z.array(z.string())),
  viral_score: z.preprocess(v => {
    return normalizeViralScore(v);
  }, z.number().min(0).max(10)),
  reason: z.preprocess(v => String(v || '').trim(), z.string()),
  junk_suspect: z.boolean().optional(),
  junk_score: z.number().min(0).max(1).optional(),
  junk_reason: z.string().optional(),
  transcript_snippet: z.preprocess((v, ctx) => {
    if (typeof v === 'string' && v.trim()) return v.trim();
    // Fallback: check if 'quote' was passed (common in montage manifests)
    const rawObj = ctx as any;
    if (rawObj && typeof rawObj.quote === 'string' && rawObj.quote.trim()) {
      return rawObj.quote.trim();
    }
    return '';
  }, z.string()),
  episode: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  file_path: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  download_url: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  source_duration_sec: z.preprocess(v => {
    const num = Number(v);
    return Number.isFinite(num) && num > 0 ? num : undefined;
  }, z.number().positive().optional()),
  quote: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).transform((clip): CanonicalClip => {
  const calculatedDuration = Math.max(0, clip.end_seconds - clip.start_seconds);
  const filePath = clip.file_path ? toPosixPath(clip.file_path) : undefined;
  const downloadUrl = clip.download_url ? toPosixPath(clip.download_url) : undefined;
  const fileBase = (filePath || downloadUrl || '').split('/').pop()?.split('?')[0] || '';
  const fallbackId = `${clip.release_tag || clip.episode || 'clip'}::${Math.round(clip.start_seconds * 1000)}::${fileBase || clip.title}`;
  return {
    ...clip,
    id: clip.id || fallbackId,
    file_path: filePath,
    download_url: downloadUrl,
    duration: clip.duration ?? (calculatedDuration > 0 ? calculatedDuration : undefined),
    quote: clip.quote || clip.transcript_snippet,
  };
});

export type ClipItem = z.infer<typeof ClipItemSchema>;

/** Converts an extracted manifest clip (e.g. clips/angela/manifest.json) into a canonical ClipItem */
export function manifestClipToClipItem(manifest: ManifestClip): ClipItem {
  const dur = manifest.duration || 30;
  const quote = (manifest.quote || manifest.title || '').trim();
  return {
    id: manifest.id,
    title: manifest.title || 'Extracted Clip',
    category: manifest.category || 'Highlights',
    start_seconds: 0,
    end_seconds: dur,
    duration: dur,
    speakers: manifest.speaker ? [manifest.speaker] : [],
    viral_score: 8,
    reason: manifest.title || '',
    transcript_snippet: quote,
    quote,
    episode: manifest.space_tag,
    file_path: manifest.url || manifest.filename,
    download_url: manifest.url,
    source_duration_sec: manifest.duration,
  };
}

export const ClipCatalogSchema = z.array(ClipItemSchema);

/**
 * Parses and validates an individual clip, returning null if structurally unrecoverable.
 */
export function parseClipItem(raw: unknown): ClipItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const result = ClipItemSchema.safeParse(raw);
  if (result.success) {
    // Basic invariant check: end_seconds should strictly exceed start_seconds if both exist
    if (result.data.end_seconds > result.data.start_seconds) {
      return result.data;
    }
  }
  return null;
}

/**
 * Safely parses an entire array of clips from JSON (e.g. clips_catalog.json).
 * Skips corrupt items instead of failing the entire catalog load.
 */
export function parseClipCatalog(raw: unknown): ClipItem[] {
  if (!Array.isArray(raw)) return [];
  const valid: ClipItem[] = [];
  for (const item of raw) {
    const parsed = parseClipItem(item);
    if (parsed) valid.push(parsed);
  }
  return valid;
}
