/**
 * POST /api/cloud/spaces/:id/retry
 * Retries a failed Cloud Space download in-place (no duplicate Space rows!)
 * or retries a failed transcription job for an already-downloaded Space.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../../_shared/cloudAuth';
import { redactAlertText, sendFailureAlert } from '../../../../_shared/cloudAlerts';
import { signHmacSha256 } from '../../../../_shared/cloudCrypto';
import {
  DEFAULT_INGEST_RESERVATION_BYTES,
  releaseReservedQuotaAtomic,
  reserveQuotaAtomic,
} from '../../../../_shared/cloudQuota';
import { LIVE_WAIT_MAX_HOURS, LIVE_WAIT_POLL_MINUTES } from '../../../../_shared/cloudRetry';
import { enqueueCloudTranscription } from '../../../../_shared/cloudTranscribe';
import type {
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  PagesEventContext,
} from '../../../../_shared/cloudTypes';
import { validatePublicIngestUrl } from '../../../../_shared/cloudUrlPolicy';
import { probeSpaceZeroCookie } from '../../../../_shared/cloudWatcherCore';

const DISPATCH_TIMEOUT_MS = 15_000;

export const onRequestPost = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) {
    return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
  }

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) {
    return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);
  }

  let requestedJobType: 'url_ingest' | 'transcribe' | null = null;
  try {
    const rawText = await context.request.text();
    if (rawText.trim()) {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
      }
      const jt = (parsed as { jobType?: unknown }).jobType;
      if (jt === 'url_ingest' || jt === 'transcribe') {
        requestedJobType = jt;
      }
    }
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const space = await db
    .prepare(`SELECT * FROM spaces WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`)
    .bind(spaceId, user.id)
    .first<CloudSpaceRow>();

  if (!space) {
    return jsonResponse({ ok: false, error: 'Space not found.' }, 404);
  }

  const wantsTranscribe =
    requestedJobType === 'transcribe' ||
    (requestedJobType === null &&
      space.status === 'ready' &&
      !space.transcript_r2_key &&
      !space.audio_cleared_at);

  if (wantsTranscribe) {
    if (space.transcript_r2_key) {
      return jsonResponse({ ok: true, alreadyTranscribed: true, message: 'Transcript is already ready.' });
    }
    const partsRes = await db
      .prepare(
        'SELECT part_number, r2_key, start_sec, duration_sec FROM space_parts WHERE space_id = ? ORDER BY part_number ASC'
      )
      .bind(space.id)
      .all<Pick<CloudSpacePartRow, 'part_number' | 'r2_key' | 'start_sec' | 'duration_sec'>>();
    const origin = new URL(context.request.url).origin;
    const result = await enqueueCloudTranscription({
      env: context.env,
      origin,
      userId: user.id,
      space,
      parts: partsRes.results || [],
    });
    if (!result.ok) {
      const status =
        result.reason === 'daily_limit' || result.reason === 'max_active'
          ? 429
          : result.reason === 'no_audio'
            ? 400
            : 503;
      return jsonResponse({ ok: false, error: result.message, reason: result.reason }, status);
    }
    return jsonResponse(
      { ok: true, jobId: result.jobId, spaceId: space.id, jobType: 'transcribe', message: result.message },
      202
    );
  }

  if (space.status !== 'failed') {
    return jsonResponse(
      {
        ok: false,
        error:
          space.status === 'ready'
            ? 'This Space is already saved in your library.'
            : 'This Space is already queued or downloading.',
      },
      409
    );
  }

  const workerUrl = context.env.INGEST_WORKER_URL?.trim();
  const workerSecret = context.env.INGEST_WORKER_SECRET?.trim();
  if (!workerUrl || !workerSecret) {
    return jsonResponse(
      {
        ok: false,
        error:
          'Cloud downloader worker is not connected yet. You can still upload an .mp3 or .m4a file directly.',
      },
      503
    );
  }

  const check = validatePublicIngestUrl(space.source_url || '');
  if (!check.ok) {
    return jsonResponse(
      { ok: false, error: check.error || 'No valid source URL found to retry.' },
      400
    );
  }

  let preProbe: Awaited<ReturnType<typeof probeSpaceZeroCookie>> | null = null;
  if (check.sourceId?.startsWith('xspace:')) {
    try {
      preProbe = await probeSpaceZeroCookie(check.sourceId.slice(7));
    } catch {
      preProbe = null;
    }
  }

  if (preProbe?.ok && preProbe.liveStatus === 'canceled') {
    return jsonResponse({ ok: false, error: 'This Space was canceled by the host.' }, 400);
  }
  if (
    preProbe?.ok &&
    (preProbe.liveStatus === 'was_live' || preProbe.liveStatus === 'post_live') &&
    preProbe.isReplayAvailable === false
  ) {
    return jsonResponse(
      { ok: false, error: 'This Space ended with replays turned off by the host.' },
      400
    );
  }

  const isLiveWait = Boolean(
    preProbe?.ok && (preProbe.liveStatus === 'is_live' || preProbe.liveStatus === 'is_upcoming')
  );

  const reserve = await reserveQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES);
  if (!reserve.ok) {
    return jsonResponse({ ok: false, error: reserve.message }, 403);
  }

  const maxAllowedBytes =
    Math.min(reserve.userRemainingBytes, reserve.globalRemainingBytes) +
    DEFAULT_INGEST_RESERVATION_BYTES;

  const jobId = crypto.randomUUID();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextTitle = (preProbe?.title || space.title || 'Queued Space').slice(0, 160);
  const nextHost = (preProbe?.uploaderId || space.host_handle || '').slice(0, 60);

  // Atomically claim the failed Space row so concurrent retry clicks cannot spawn duplicate jobs.
  const claimRes = await db
    .prepare(
      `UPDATE spaces
          SET status = 'queued',
              title = ?,
              host_handle = ?,
              error_message = NULL,
              internal_error = NULL,
              live_wait_until = ?,
              updated_at = ?
        WHERE id = ? AND user_id = ? AND status = 'failed'`
    )
    .bind(
      nextTitle,
      nextHost,
      isLiveWait ? new Date(nowMs + LIVE_WAIT_MAX_HOURS * 60 * 60 * 1000).toISOString() : null,
      nowIso,
      space.id,
      user.id
    )
    .run();

  if (typeof claimRes?.meta?.changes === 'number' && claimRes.meta.changes === 0) {
    await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
    return jsonResponse({ ok: false, error: 'This Space is already retrying.' }, 409);
  }

  if (isLiveWait) {
    const nextPollIso = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
    try {
      await db
        .prepare(
          `INSERT INTO ingest_jobs (
             id, user_id, space_id, job_type, status, stage_label, progress_pct,
             reserved_bytes, failure_category, next_retry_at, attempts, created_at
           ) VALUES (?, ?, ?, 'url_ingest', 'queued', 'Space is still live — auto-retrying when it ends', 5, ?, 'live_wait', ?, 1, ?)`
        )
        .bind(jobId, user.id, space.id, DEFAULT_INGEST_RESERVATION_BYTES, nextPollIso, nowIso)
        .run();
    } catch {
      await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
      await db
        .prepare(`UPDATE spaces SET status = 'failed', live_wait_until = NULL, updated_at = ? WHERE id = ? AND status = 'queued'`)
        .bind(nowIso, space.id)
        .run()
        .catch(() => {});
      return jsonResponse({ ok: false, error: 'Could not save live Space watcher.' }, 500);
    }
    return jsonResponse(
      {
        ok: true,
        jobId,
        spaceId: space.id,
        status: 'queued',
        liveWait: true,
        message: 'Space is still live — auto-retrying when it ends.',
      },
      202
    );
  }

  try {
    await db
      .prepare(
        `INSERT INTO ingest_jobs (
           id, user_id, space_id, job_type, status, stage_label, progress_pct,
           reserved_bytes, attempts, started_at, created_at
         ) VALUES (?, ?, ?, 'url_ingest', 'queued', 'Queued', 5, ?, 1, ?, ?)`
      )
      .bind(jobId, user.id, space.id, DEFAULT_INGEST_RESERVATION_BYTES, nowIso, nowIso)
      .run();
  } catch {
    await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
    await db
      .prepare(`UPDATE spaces SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'queued'`)
      .bind(nowIso, space.id)
      .run()
      .catch(() => {});
    return jsonResponse({ ok: false, error: 'Could not queue retry.' }, 500);
  }

  const origin = new URL(context.request.url).origin;
  const payload = {
    job_id: jobId,
    space_id: space.id,
    user_id: user.id,
    source_url: check.normalizedUrl,
    max_allowed_bytes: maxAllowedBytes,
    callback_url: `${origin}/api/cloud/internal/job-callback`,
  };
  const rawPayload = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256(workerSecret, ts, rawPayload);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISPATCH_TIMEOUT_MS);
  try {
    const dispatchRes = await fetch(workerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SpacePipe-Timestamp': ts,
        'X-SpacePipe-Signature': `sha256=${sig}`,
      },
      body: rawPayload,
      signal: controller.signal,
    });
    await dispatchRes.body?.cancel().catch(() => {});
    if (!dispatchRes.ok && dispatchRes.status !== 202) {
      throw new Error(`Worker returned HTTP ${dispatchRes.status}`);
    }
  } catch (err) {
    const isAbort = (err as Error)?.name === 'AbortError';
    const detail = redactAlertText(
      isAbort
        ? 'Cloud downloader dispatch timed out after 15s.'
        : (err as Error)?.message || 'Could not reach cloud downloader worker.',
      600
    );
    const retryAtIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'queued', failure_category = 'transient', next_retry_at = ?,
                stage_label = 'Retrying automatically in 2 minutes…', internal_error = ?
          WHERE id = ? AND status NOT IN ('ready', 'failed')`
      )
      .bind(retryAtIso, detail, jobId)
      .run();
    context.waitUntil(
      sendFailureAlert(context.env, {
        category: 'download',
        severity: 'warning',
        title: 'Retry dispatch delayed — auto-retry scheduled',
        message: detail,
        spaceId: space.id,
        jobId,
        userId: user.id,
        sourceUrl: check.normalizedUrl,
      })
    );
    return jsonResponse(
      {
        ok: true,
        jobId,
        spaceId: space.id,
        status: 'queued',
        message: 'Retry queued — restarting automatically in the background.',
      },
      202
    );
  } finally {
    clearTimeout(timer);
  }

  return jsonResponse(
    {
      ok: true,
      jobId,
      spaceId: space.id,
      status: 'queued',
      message: 'Retry started in SpacePipe Cloud!',
    },
    202
  );
};
