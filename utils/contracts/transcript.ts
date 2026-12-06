import { z } from 'zod';

/**
 * Upper bound for a plausible single-recording timestamp in seconds (7 days = 604,800s).
 * Real Twitter Spaces marathons in the archive exceed 24h (up to ~54h / ~194,000s), so the
 * old 86,400s heuristic corrupted 24h+ episodes; anything above 7 days without an explicit
 * scale is unambiguously milliseconds.
 */
const MAX_PLAUSIBLE_SECONDS_TIMESTAMP = 604_800;

function parseRawTimestampNumber(val: unknown): number {
  if (val === undefined || val === null || val === '') return NaN;
  return typeof val === 'number' ? val : parseFloat(String(val).replace(/[^\d.-]/g, ''));
}

/**
 * Normalizes timestamps to float seconds.
 * Safeguards against legacy millisecond outputs from Whisper/Kaggle workers without
 * corrupting real 24h+ marathon recordings.
 */
export function normalizeTimestampToSeconds(val: unknown, referenceScale?: 1 | 1000): number {
  const num = parseRawTimestampNumber(val);
  if (!Number.isFinite(num)) return 0;

  // Explicit scale passed in
  if (referenceScale === 1000) return num / 1000;
  if (referenceScale === 1) return num;

  // Standalone fallback: only auto-divide unambiguously millisecond magnitudes (> 7 days)
  if (num > MAX_PLAUSIBLE_SECONDS_TIMESTAMP) {
    return num / 1000;
  }
  return num;
}

/**
 * Detects whether a transcript segment array uses seconds (1) or legacy milliseconds (1000)
 * by sampling the beginning and end of the episode.
 */
export function detectTranscriptTimestampScale(rawSegments: unknown[]): 1 | 1000 {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) return 1;

  const sampleIndices = new Set<number>();
  const headCount = Math.min(50, rawSegments.length);
  for (let i = 0; i < headCount; i++) sampleIndices.add(i);
  const tailStart = Math.max(0, rawSegments.length - 50);
  for (let i = tailStart; i < rawSegments.length; i++) sampleIndices.add(i);

  let maxTs = 0;
  let hasFractional = false;
  const durations: number[] = [];

  for (const idx of sampleIndices) {
    const item = rawSegments[idx] as { start?: unknown; end?: unknown } | null;
    if (!item || typeof item !== 'object') continue;
    const s = parseRawTimestampNumber(item.start);
    const e = parseRawTimestampNumber(item.end);
    if (Number.isFinite(s) && s >= 0) {
      if (s > maxTs) maxTs = s;
      if (!Number.isInteger(s)) hasFractional = true;
    }
    if (Number.isFinite(e) && e >= 0) {
      if (e > maxTs) maxTs = e;
      if (!Number.isInteger(e)) hasFractional = true;
    }
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      durations.push(e - s);
    }
  }

  if (maxTs > MAX_PLAUSIBLE_SECONDS_TIMESTAMP) return 1000;

  // Short legacy millisecond files (< 10 min) have integer timestamps and median turn durations >= 500ms
  if (!hasFractional && durations.length > 0) {
    durations.sort((a, b) => a - b);
    const median = durations[Math.floor(durations.length / 2)];
    if (median >= 500) return 1000;
  }

  return 1;
}

function createTranscriptSegmentSchema(referenceScale?: 1 | 1000) {
  const wordSchema = z.object({
    word: z.preprocess(v => String(v || '').trim(), z.string()),
    start: z.preprocess(v => normalizeTimestampToSeconds(v, referenceScale), z.number().nonnegative()),
    end: z.preprocess(v => normalizeTimestampToSeconds(v, referenceScale), z.number().nonnegative()),
    confidence: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().optional()),
    speaker: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  });

  return z.object({
    start: z.preprocess(v => normalizeTimestampToSeconds(v, referenceScale), z.number().nonnegative()),
    end: z.preprocess(v => normalizeTimestampToSeconds(v, referenceScale), z.number().nonnegative()),
    speaker: z.preprocess(v => String(v || '').trim() || 'Speaker', z.string()),
    text: z.preprocess(v => String(v || '').trim(), z.string()),
    words: z.array(wordSchema).optional(),
  });
}

export const TranscriptWordSchema = z.object({
  word: z.preprocess(v => String(v || '').trim(), z.string()),
  start: z.preprocess(v => normalizeTimestampToSeconds(v), z.number().nonnegative()),
  end: z.preprocess(v => normalizeTimestampToSeconds(v), z.number().nonnegative()),
  confidence: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().optional()),
  speaker: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSegmentSchema = z.object({
  start: z.preprocess(v => normalizeTimestampToSeconds(v), z.number().nonnegative()),
  end: z.preprocess(v => normalizeTimestampToSeconds(v), z.number().nonnegative()),
  speaker: z.preprocess(v => String(v || '').trim() || 'Speaker', z.string()),
  text: z.preprocess(v => String(v || '').trim(), z.string()),
  words: z.array(TranscriptWordSchema).optional(),
});

export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

export const AudioPartSchema = z.object({
  part: z.number(),
  label: z.string(),
  audio_url: z.string(),
  name: z.string().optional(),
  size: z.number().optional(),
  start_sec: z.number(),
  end_sec: z.number().nullable(),
  duration_sec: z.number(),
});

export const EpisodeSummarySchema = z.object({
  release_id: z.preprocess(v => Number(v) || 0, z.number()),
  release_tag: z.preprocess(v => String(v || '').trim(), z.string()),
  title: z.preprocess(v => String(v || '').trim() || 'Untitled Space', z.string()),
  published_at: z.preprocess(v => String(v || '').trim(), z.string()),
  episode_date: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  audio_url: z.preprocess(v => String(v || '').trim(), z.string()),
  segment_count: z.preprocess(v => Number(v) || 0, z.number().nonnegative()),
  body: z.preprocess(v => (v ? String(v) : undefined), z.string().optional()),
  duration_sec: z.preprocess(
    v => (v !== undefined && v !== null && v !== '' ? normalizeTimestampToSeconds(v) : undefined),
    z.number().nonnegative().optional()
  ),
  host_handle: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  speakers: z.preprocess(v => (Array.isArray(v) ? v.map(String) : []), z.array(z.string())),
  audio_parts: z.array(AudioPartSchema).optional(),
});

export type EpisodeSummary = z.infer<typeof EpisodeSummarySchema>;

export const EpisodeSummaryListSchema = z.array(EpisodeSummarySchema);

export function parseEpisodeSummaries(raw: unknown): EpisodeSummary[] {
  if (!Array.isArray(raw)) return [];
  const list: EpisodeSummary[] = [];
  for (const item of raw) {
    const res = EpisodeSummarySchema.safeParse(item);
    if (res.success) list.push(res.data);
  }
  return list;
}

export function parseTranscriptSegments(raw: unknown, referenceScale?: 1 | 1000): TranscriptSegment[] {
  if (!Array.isArray(raw)) return [];
  const scale = referenceScale ?? detectTranscriptTimestampScale(raw);
  const schema = createTranscriptSegmentSchema(scale);
  const segments: TranscriptSegment[] = [];
  for (const item of raw) {
    const res = schema.safeParse(item);
    if (res.success) segments.push(res.data);
  }
  return segments;
}
