/**
 * GET /api/cloud/search
 * Authenticated cross-space transcript search scoped strictly to the signed-in user's Spaces.
 *
 * Modes:
 *   - `?mode=index`: returns lightweight EpisodeSummary[] metadata (segment counts + speaker lists)
 *   - Default (`?q=...&host=...&speaker=...&tag=...&limit=200`): searches across matching Spaces
 *     using stripped `.search.json` R2 caches (no `.words` bloat) and Google-style query syntax.
 */
import * as Sentry from '@sentry/cloudflare';
import { getAuthenticatedUser, jsonResponse } from '../../_shared/cloudAuth';
import {
  compileCloudQuery,
  getOrBuildCompactTranscript,
  parseCloudSearchQuery,
  searchCompactTranscript,
  stableNumericId,
} from '../../_shared/cloudTranscriptSearch';
import type { CloudEnv, PagesEventContext, StoredAudioMime } from '../../_shared/cloudTypes';
import { extensionForMime } from '../../_shared/cloudUrlPolicy';

const MAX_SPACES_PER_SCAN = 40;
const R2_CONCURRENCY = 6;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 300;

interface SearchSpaceRow {
  id: string;
  title: string;
  host_handle: string;
  recorded_at: string;
  created_at: string;
  transcript_r2_key: string;
  audio_cleared_at: string | null;
}

interface SearchPartRow {
  space_id: string;
  part_number: number;
  part_token: string;
  mime_type: StoredAudioMime;
  is_archive_only: number;
}

interface CloudSummaryEntry {
  release_id: number;
  release_tag: string;
  space_id: string;
  title: string;
  host_handle: string;
  published_at: string;
  episode_date: string;
  audio_url: string;
  segment_count: number;
  speakers: string[];
}

interface CloudHitEntry {
  releaseId: number;
  releaseTag: string;
  spaceId: string;
  episodeTitle: string;
  hostHandle: string;
  publishedAt: string;
  audioUrl: string;
  startSec: number;
  endSec: number | null;
  speaker: string;
  text: string;
  matchType: 'keyword';
}

function normalizeHost(raw?: string | null): string {
  return (raw || '').trim().replace(/^@+/, '').toLowerCase();
}

function clampLimit(raw: string | null): number {
  if (!raw) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

function reportSearchError(env: CloudEnv, err: unknown): void {
  if (!env.SENTRY_DSN?.trim()) return;
  try {
    Sentry.withScope(scope => {
      scope.setTag('route', 'cloud_search');
      scope.setLevel('error');
      Sentry.captureException(err);
    });
  } catch {
    // Never mask API response if Sentry throws
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runnerCount = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: runnerCount }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) {
    return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
  }

  const url = new URL(context.request.url);
  const mode = (url.searchParams.get('mode') || 'search').trim().toLowerCase();
  const isIndexMode = mode === 'index';
  const rawQuery = url.searchParams.get('q') || '';
  const hostFilterRaw = (url.searchParams.get('host') || '').trim();
  const hostFilterNorm = hostFilterRaw && hostFilterRaw.toUpperCase() !== 'ALL'
    ? normalizeHost(hostFilterRaw)
    : '';
  const speakerFilterRaw = (url.searchParams.get('speaker') || '').trim();
  const tagFilterRaw = (url.searchParams.get('tag') || '').trim();
  const tagFilter = tagFilterRaw && tagFilterRaw.toUpperCase() !== 'ALL' ? tagFilterRaw : '';
  const limit = clampLimit(url.searchParams.get('limit'));

  let spaces: SearchSpaceRow[];
  let parts: SearchPartRow[];
  try {
    const [spacesRes, partsRes] = await Promise.all([
      db
        .prepare(
          `SELECT id, title, host_handle, recorded_at, created_at, transcript_r2_key, audio_cleared_at
             FROM spaces
            WHERE user_id = ?
              AND status != 'deleting'
              AND transcript_r2_key IS NOT NULL
              AND transcript_r2_key != ''
            ORDER BY recorded_at DESC`
        )
        .bind(user.id)
        .all<SearchSpaceRow>(),
      db
        .prepare(
          `SELECT p.space_id, p.part_number, p.part_token, p.mime_type, p.is_archive_only
             FROM space_parts p
             JOIN spaces s ON s.id = p.space_id
            WHERE s.user_id = ?
              AND s.status != 'deleting'
              AND s.transcript_r2_key IS NOT NULL
              AND s.transcript_r2_key != ''
            ORDER BY p.part_number ASC`
        )
        .bind(user.id)
        .all<SearchPartRow>(),
    ]);
    spaces = spacesRes.results || [];
    parts = partsRes.results || [];
  } catch (err) {
    reportSearchError(context.env, err);
    return jsonResponse({ ok: false, error: 'Could not search transcripts right now. Please try again.' }, 503);
  }

  const origin = url.origin;
  const primaryAudioBySpace = new Map<string, string>();
  for (const p of parts) {
    if (!p.part_token) continue;
    if (p.is_archive_only === 1 && primaryAudioBySpace.has(p.space_id)) continue;
    if (!primaryAudioBySpace.has(p.space_id)) {
      primaryAudioBySpace.set(
        p.space_id,
        `${origin}/media/${encodeURIComponent(p.part_token)}${extensionForMime(p.mime_type)}`
      );
    }
  }

  const filteredSpaces = isIndexMode
    ? spaces
    : spaces.filter(s => {
        const tag = `cloud-${s.id}`;
        if (tagFilter && tag !== tagFilter && s.id !== tagFilter) return false;
        if (hostFilterNorm && normalizeHost(s.host_handle) !== hostFilterNorm) return false;
        return true;
      });

  const totalSpaces = filteredSpaces.length;
  const partial = totalSpaces > MAX_SPACES_PER_SCAN;
  const scanSpaces = partial ? filteredSpaces.slice(0, MAX_SPACES_PER_SCAN) : filteredSpaces;

  if (scanSpaces.length === 0) {
    return jsonResponse({
      ok: true,
      results: [],
      summaries: [],
      totalMatches: 0,
      totalSegments: 0,
      partial: false,
      scannedSpaces: 0,
      totalSpaces: 0,
    });
  }

  const parsedQuery = parseCloudSearchQuery(rawQuery);
  const compiled = compileCloudQuery(parsedQuery, speakerFilterRaw);

  const loadedDocs = await mapWithConcurrency(scanSpaces, R2_CONCURRENCY, async space => {
    const doc = await getOrBuildCompactTranscript(r2, space.transcript_r2_key, user.id);
    return { space, doc };
  });

  const summaries: CloudSummaryEntry[] = [];
  const results: CloudHitEntry[] = [];
  let totalSegments = 0;
  let totalMatches = 0;

  for (const { space, doc } of loadedDocs) {
    if (!doc) continue;
    const releaseId = stableNumericId(space.id);
    const releaseTag = `cloud-${space.id}`;
    const audioUrl = space.audio_cleared_at ? '' : (primaryAudioBySpace.get(space.id) || '');
    const publishedAt = space.created_at || space.recorded_at || '';
    const episodeDate = space.recorded_at || space.created_at || '';
    totalSegments += doc.segmentCount;

    summaries.push({
      release_id: releaseId,
      release_tag: releaseTag,
      space_id: space.id,
      title: space.title,
      host_handle: space.host_handle || '',
      published_at: publishedAt,
      episode_date: episodeDate,
      audio_url: audioUrl,
      segment_count: doc.segmentCount,
      speakers: doc.speakers,
    });

    if (isIndexMode) continue;

    const remaining = Math.max(0, limit - results.length);
    const found = searchCompactTranscript(doc, compiled, remaining);
    totalMatches += found.totalMatches;

    for (const hit of found.hits) {
      results.push({
        releaseId,
        releaseTag,
        spaceId: space.id,
        episodeTitle: space.title,
        hostHandle: space.host_handle || '',
        publishedAt,
        audioUrl,
        startSec: hit.startSec,
        endSec: hit.endSec,
        speaker: hit.speaker,
        text: hit.text,
        matchType: 'keyword',
      });
    }
  }

  return jsonResponse({
    ok: true,
    results,
    summaries,
    totalMatches,
    totalSegments,
    partial,
    scannedSpaces: scanSpaces.length,
    totalSpaces,
  });
};
