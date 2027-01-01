/**
 * GET /api/cloud/spaces
 * Lists the authenticated user's Spaces chronologically by air date (`recorded_at DESC`)
 * with joined `space_parts` and permanent `/media/{part_token}.{ext}` URLs.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { sanitizeUserFacingError } from '../../../_shared/cloudRetry';
import { listUserSpaceSummariesMap } from '../../../_shared/cloudSummaries';
import type { CloudEnv, CloudSpacePartRow, CloudSpaceRow, PagesEventContext } from '../../../_shared/cloudTypes';
import { extensionForMime } from '../../../_shared/cloudUrlPolicy';

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) {
    return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);
  }
  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
  }

  const spacesRes = await db
    .prepare(
      `SELECT * FROM spaces
        WHERE user_id = ? AND status != 'deleting'
        ORDER BY recorded_at DESC`
    )
    .bind(user.id)
    .all<CloudSpaceRow>();

  const spaces = spacesRes.results || [];
  if (spaces.length === 0) {
    return jsonResponse({ ok: true, spaces: [] });
  }

  const [partsRes, jobsRes, summariesMap] = await Promise.all([
    db
      .prepare(
        `SELECT p.*
           FROM space_parts p
           JOIN spaces s ON s.id = p.space_id
          WHERE s.user_id = ? AND s.status != 'deleting'
          ORDER BY p.part_number ASC`
      )
      .bind(user.id)
      .all<CloudSpacePartRow>(),
    db
      .prepare(
        `SELECT space_id, job_type, status, stage_label, progress_pct, error_message, failure_category, next_retry_at, started_at, created_at
           FROM ingest_jobs
          WHERE user_id = ?
          ORDER BY created_at DESC`
      )
      .bind(user.id)
      .all<{
        space_id: string;
        job_type: string;
        status: string;
        stage_label: string;
        progress_pct: number;
        error_message: string | null;
        failure_category: string | null;
        next_retry_at: string | null;
        started_at: string | null;
        created_at: string;
      }>(),
    listUserSpaceSummariesMap(db, user.id),
  ]);

  type JobSummary = {
    job_type: string;
    status: string;
    stage_label: string;
    progress_pct: number;
    error_message: string | null;
    failure_category: string | null;
    next_retry_at: string | null;
    started_at: string | null;
    created_at: string;
  };

  const latestIngestJobBySpace = new Map<string, JobSummary>();
  const latestTrJobBySpace = new Map<string, JobSummary>();
  for (const j of jobsRes.results || []) {
    if (j.job_type === 'transcribe') {
      if (!latestTrJobBySpace.has(j.space_id)) {
        latestTrJobBySpace.set(j.space_id, j);
      }
    } else if (!latestIngestJobBySpace.has(j.space_id)) {
      latestIngestJobBySpace.set(j.space_id, j);
    }
  }

  const origin = new URL(context.request.url).origin;
  const partsBySpace = new Map<string, Array<Record<string, unknown>>>();
  for (const p of partsRes.results || []) {
    const ext = extensionForMime(p.mime_type);
    const list = partsBySpace.get(p.space_id) || [];
    list.push({
      id: p.id,
      partNumber: p.part_number,
      label: p.label,
      partToken: p.part_token,
      mimeType: p.mime_type,
      sizeBytes: p.size_bytes,
      durationSec: p.duration_sec,
      startSec: p.start_sec,
      endSec: p.end_sec,
      isArchiveOnly: p.is_archive_only === 1,
      mediaUrl: `${origin}/media/${encodeURIComponent(p.part_token)}${ext}`,
      downloadUrl: `${origin}/media/${encodeURIComponent(p.part_token)}${ext}?download=1`,
    });
    partsBySpace.set(p.space_id, list);
  }

  return jsonResponse({
    ok: true,
    spaces: spaces.map(s => {
      const hasTranscript = Boolean(s.transcript_r2_key);
      const ingestJob = latestIngestJobBySpace.get(s.id);
      const isIngestActive =
        s.status === 'queued' || s.status === 'downloading' || s.status === 'splitting';
      const isLiveWait =
        isIngestActive &&
        (ingestJob?.failure_category === 'live_wait' || Boolean(s.live_wait_until));
      const defaultIngestStage = isLiveWait
        ? 'Space is still live — auto-retrying when it ends'
        : s.status === 'queued'
          ? 'Queued for cloud download…'
          : s.status === 'splitting'
            ? 'Optimizing & saving audio…'
            : 'Downloading Space audio…';
      const defaultIngestPct = s.status === 'queued' ? 6 : s.status === 'splitting' ? 72 : 18;
      const rawIngestPct = ingestJob?.progress_pct;
      const ingestPct = isIngestActive
        ? Math.min(99, Math.max(5, Math.round(Number.isFinite(rawIngestPct) && (rawIngestPct as number) > 0 ? (rawIngestPct as number) : defaultIngestPct)))
        : 100;

      const trJob = latestTrJobBySpace.get(s.id);
      const audioCleared = Boolean(s.audio_cleared_at);
      const trActive =
        !hasTranscript &&
        !audioCleared &&
        Boolean(
          s.status === 'transcribing' ||
            (trJob && (trJob.status === 'queued' || trJob.status === 'downloading' || trJob.status === 'splitting'))
        );
      const trFailed = !hasTranscript && !audioCleared && trJob?.status === 'failed';
      const rawTrPct = trJob?.progress_pct;
      const ingestJobType = ingestJob?.job_type === 'local_upload' ? 'local_upload' : 'url_ingest';
      return {
        id: s.id,
        sourceUrl: s.source_url,
        sourceId: s.source_id,
        title: s.title,
        hostHandle: s.host_handle,
        description: s.description,
        recordedAt: s.recorded_at,
        durationSec: s.duration_sec,
        status: s.status,
        errorMessage: s.error_message
          ? sanitizeUserFacingError(s.error_message, ingestJobType, ingestJob?.failure_category)
          : null,
        youtubeStatus: s.youtube_status,
        liveWaitUntil: s.live_wait_until || null,
        ingestStage: isIngestActive ? (isLiveWait ? 'Space is still live — auto-retrying when it ends' : (ingestJob?.stage_label || defaultIngestStage)) : null,
        ingestProgressPct: ingestPct,
        ingestStartedAt: isIngestActive
          ? (ingestJob?.started_at || ingestJob?.created_at || s.created_at)
          : null,
        ingestFailureCategory: isIngestActive ? (ingestJob?.failure_category || (isLiveWait ? 'live_wait' : null)) : null,
        ingestNextRetryAt: isIngestActive ? (ingestJob?.next_retry_at || null) : null,
        hasTranscript,
        transcribeStatus: hasTranscript ? 'ready' : trActive ? 'transcribing' : trFailed ? 'failed' : null,
        transcribeStage: trActive ? (trJob?.stage_label || 'Transcribing & labeling speakers…') : null,
        transcribeProgressPct: hasTranscript
          ? 100
          : trActive
            ? Math.min(99, Math.max(5, Math.round(Number.isFinite(rawTrPct) && (rawTrPct as number) > 0 ? (rawTrPct as number) : 8)))
            : 0,
        transcribeStartedAt: trActive ? (trJob?.started_at || trJob?.created_at || s.created_at) : null,
        transcribeFailureCategory: trActive || trFailed ? (trJob?.failure_category || null) : null,
        transcribeNextRetryAt: trActive ? (trJob?.next_retry_at || null) : null,
        transcribeError:
          trFailed && trJob
            ? sanitizeUserFacingError(trJob.error_message, 'transcribe', trJob.failure_category)
            : null,
        audioClearedAt: s.audio_cleared_at,
        totalBytes: s.total_bytes,
        createdAt: s.created_at,
        summary: summariesMap.get(s.id) || null,
        parts: audioCleared ? [] : (partsBySpace.get(s.id) || []),
      };
    }),
  });
};
