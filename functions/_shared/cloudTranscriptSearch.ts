/**
 * Pure, dependency-free compact transcript search helpers for SpacePipe Public Cloud.
 * Strips word-level timing bloat into lightweight per-Space `.search.json` caches in R2
 * (strictly under the owning user's prefix) and evaluates Google-style search queries.
 */
import type { R2BucketLike } from './cloudTypes';
import { isSafeScopedR2Key } from './cloudUrlPolicy';

export interface CompactSearchSegment {
  start: number;
  end: number | null;
  speaker: string;
  text: string;
}

export interface CompactSearchDocument {
  v: 1;
  segmentCount: number;
  speakers: string[];
  segments: CompactSearchSegment[];
}

export interface ParsedCloudQuery {
  speaker?: string;
  exactPhrases: string[];
  mustTerms: string[];
  excludedTerms: string[];
  excludedPhrases: string[];
  orGroups: string[][];
}

export interface CloudTranscriptMatch {
  segmentIndex: number;
  startSec: number;
  endSec: number | null;
  speaker: string;
  text: string;
}

const MAX_SPEAKER_LEN = 80;
const MAX_SEARCH_CACHE_VERSION = 1;

export function transcriptSearchCacheKey(transcriptKey: string): string {
  return `${transcriptKey}.search.json`;
}

export function isSafeUserTranscriptKey(key: string, userId: string): boolean {
  return (
    isSafeScopedR2Key(key, `u/${userId}/`) ||
    isSafeScopedR2Key(key, `users/${userId}/`)
  );
}

/** Deterministic FNV-1a 32-bit ID matching `utils/cloudApi.ts#cloudSpaceToRelease`. */
export function stableNumericId(uuid: string): number {
  let h = 2166136261;
  for (let i = 0; i < uuid.length; i++) {
    h ^= uuid.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

function normalizeSpeaker(raw?: string | null): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPhraseRegex(phrase: string): RegExp {
  const escaped = escapeRegex(phrase).replace(/\s+/g, '[\\s,.:;!?\"\'\\-–—]+');
  const lead = /^\w/.test(phrase) ? '\\b' : '';
  const trail = /\w$/.test(phrase) ? '\\b' : '';
  return new RegExp(`${lead}${escaped}${trail}`, 'i');
}

function buildTermRegex(term: string): RegExp {
  const lead = /^\w/.test(term) ? '\\b' : '';
  const trail = /\w$/.test(term) ? '\\b' : '';
  return new RegExp(`${lead}${escapeRegex(term)}${trail}`, 'i');
}

export function compactTranscriptForSearch(rawDoc: unknown): CompactSearchDocument {
  const rawSegments: unknown[] = Array.isArray(rawDoc)
    ? rawDoc
    : (rawDoc && typeof rawDoc === 'object' && Array.isArray((rawDoc as { segments?: unknown }).segments)
        ? (rawDoc as { segments: unknown[] }).segments
        : []);

  const segments: CompactSearchSegment[] = [];
  const speakerSet = new Set<string>();

  for (const item of rawSegments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    if (!text) continue;

    const rawStart = Number(rec.start ?? rec.start_sec ?? rec.startSec ?? 0);
    const start = Number.isFinite(rawStart) && rawStart >= 0 ? Math.round(rawStart * 100) / 100 : 0;

    const hasEnd = rec.end !== undefined && rec.end !== null || rec.end_sec !== undefined && rec.end_sec !== null || rec.endSec !== undefined && rec.endSec !== null;
    const rawEnd = hasEnd ? Number(rec.end ?? rec.end_sec ?? rec.endSec) : Number.NaN;
    const end = Number.isFinite(rawEnd) && rawEnd >= start ? Math.round(rawEnd * 100) / 100 : null;

    const rawSpeaker = typeof rec.speaker === 'string' ? rec.speaker.trim() : '';
    const speaker = (rawSpeaker || 'Speaker 1').slice(0, MAX_SPEAKER_LEN);
    speakerSet.add(speaker);

    segments.push({ start, end, speaker, text });
  }

  return {
    v: MAX_SEARCH_CACHE_VERSION,
    segmentCount: segments.length,
    speakers: Array.from(speakerSet),
    segments,
  };
}

function isValidCompactDoc(raw: unknown): raw is CompactSearchDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const doc = raw as Record<string, unknown>;
  if (doc.v !== MAX_SEARCH_CACHE_VERSION) return false;
  if (!Array.isArray(doc.segments) || !Array.isArray(doc.speakers)) return false;
  return true;
}

export function parseCloudSearchQuery(rawQuery: string): ParsedCloudQuery {
  const ast: ParsedCloudQuery = {
    exactPhrases: [],
    mustTerms: [],
    excludedTerms: [],
    excludedPhrases: [],
    orGroups: [],
  };
  let trimmed = (typeof rawQuery === 'string' ? rawQuery : '').trim().slice(0, 500);
  if (!trimmed) return ast;

  const speakerPrefix = trimmed.match(/^(?:speaker|from):\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))\s*(.*)$/i);
  if (speakerPrefix) {
    const spk = (speakerPrefix[1] || speakerPrefix[2] || speakerPrefix[3] || '').trim();
    if (spk) {
      ast.speaker = spk;
      trimmed = (speakerPrefix[4] || '').trim();
    }
  }
  if (!trimmed) return ast;

  const excludedPhraseRegex = /-"([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = excludedPhraseRegex.exec(trimmed)) !== null) {
    const phrase = match[1].trim().toLowerCase();
    if (phrase) ast.excludedPhrases.push(phrase);
  }

  const exactPhraseRegex = /(?<!-)"([^"]+)"/g;
  while ((match = exactPhraseRegex.exec(trimmed)) !== null) {
    const phrase = match[1].trim().toLowerCase();
    if (phrase) ast.exactPhrases.push(phrase);
  }

  const unquoted = trimmed
    .replace(/-"[^"]+"/g, ' ')
    .replace(/"[^"]+"/g, ' ')
    .trim();

  if (!unquoted) return ast;

  const orSplit = unquoted.split(/\s+OR\s+|\s*\|\s*/i);
  if (orSplit.length > 1) {
    const group = orSplit.map(p => p.trim().toLowerCase()).filter(Boolean);
    if (group.length > 0) ast.orGroups.push(group);
    return ast;
  }

  for (const token of unquoted.split(/\s+/).filter(Boolean)) {
    if (token.startsWith('-') && token.length > 1) {
      ast.excludedTerms.push(token.slice(1).toLowerCase());
    } else {
      ast.mustTerms.push(token.toLowerCase());
    }
  }
  return ast;
}

export function hasActiveCloudQueryText(ast: ParsedCloudQuery): boolean {
  return (
    ast.exactPhrases.length > 0 ||
    ast.mustTerms.length > 0 ||
    ast.excludedTerms.length > 0 ||
    ast.excludedPhrases.length > 0 ||
    ast.orGroups.length > 0
  );
}

interface CompiledCloudQuery {
  speakerNorm: string;
  excludedPhraseRx: RegExp[];
  excludedTermRx: RegExp[];
  exactPhraseRx: RegExp[];
  orGroupRx: RegExp[][];
  mustTermRx: RegExp[];
  hasTextCriteria: boolean;
}

export function compileCloudQuery(ast: ParsedCloudQuery, explicitSpeaker?: string | null): CompiledCloudQuery {
  const spk = (explicitSpeaker && explicitSpeaker.trim().toUpperCase() !== 'ALL'
    ? explicitSpeaker
    : ast.speaker) || '';
  return {
    speakerNorm: normalizeSpeaker(spk),
    excludedPhraseRx: ast.excludedPhrases.map(buildPhraseRegex),
    excludedTermRx: ast.excludedTerms.map(buildTermRegex),
    exactPhraseRx: ast.exactPhrases.map(buildPhraseRegex),
    orGroupRx: ast.orGroups.map(group => group.map(buildPhraseRegex)),
    mustTermRx: ast.mustTerms.map(buildTermRegex),
    hasTextCriteria: hasActiveCloudQueryText(ast),
  };
}

export function matchesCompiledCloudQuery(
  speaker: string,
  text: string,
  compiled: CompiledCloudQuery
): boolean {
  if (compiled.speakerNorm && normalizeSpeaker(speaker) !== compiled.speakerNorm) {
    return false;
  }
  if (!compiled.hasTextCriteria) {
    return true;
  }
  const target = `${speaker}: ${text}`;
  for (const rx of compiled.excludedPhraseRx) {
    if (rx.test(target)) return false;
  }
  for (const rx of compiled.excludedTermRx) {
    if (rx.test(target)) return false;
  }
  for (const rx of compiled.exactPhraseRx) {
    if (!rx.test(target)) return false;
  }
  for (const group of compiled.orGroupRx) {
    if (!group.some(rx => rx.test(target))) return false;
  }
  for (const rx of compiled.mustTermRx) {
    if (!rx.test(target)) return false;
  }
  return true;
}

export function searchCompactTranscript(
  doc: CompactSearchDocument,
  compiled: CompiledCloudQuery,
  maxHits: number
): { hits: CloudTranscriptMatch[]; totalMatches: number } {
  const hits: CloudTranscriptMatch[] = [];
  let totalMatches = 0;
  for (let i = 0; i < doc.segments.length; i++) {
    const seg = doc.segments[i];
    if (!matchesCompiledCloudQuery(seg.speaker, seg.text, compiled)) continue;
    totalMatches += 1;
    if (hits.length < maxHits) {
      hits.push({
        segmentIndex: i,
        startSec: seg.start,
        endSec: seg.end,
        speaker: seg.speaker,
        text: seg.text,
      });
    }
  }
  return { hits, totalMatches };
}

export async function getOrBuildCompactTranscript(
  r2: R2BucketLike,
  transcriptKey: string,
  userId: string
): Promise<CompactSearchDocument | null> {
  if (!isSafeUserTranscriptKey(transcriptKey, userId)) {
    return null;
  }
  const cacheKey = transcriptSearchCacheKey(transcriptKey);
  if (!isSafeUserTranscriptKey(cacheKey, userId)) {
    return null;
  }

  // 1. Fast path: read stripped `.search.json` cache (no `.words` array)
  try {
    const cachedObj = await r2.get(cacheKey);
    if (cachedObj && cachedObj.body) {
      const parsed = JSON.parse(await new Response(cachedObj.body).text()) as unknown;
      if (isValidCompactDoc(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Cache miss or corrupt cache — rebuild from canonical transcript below
  }

  // 2. Fallback: read full transcript, compact it, and populate cache best-effort
  const rawObj = await r2.get(transcriptKey);
  if (!rawObj || !rawObj.body) {
    return null;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await new Response(rawObj.body).text()) as unknown;
  } catch {
    return null;
  }

  const compact = compactTranscriptForSearch(rawJson);
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(compact));
    await r2.put(cacheKey, bytes, {
      httpMetadata: {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'private, no-store',
      },
    });
  } catch {
    // Cache write failures must never break user search
  }
  return compact;
}
