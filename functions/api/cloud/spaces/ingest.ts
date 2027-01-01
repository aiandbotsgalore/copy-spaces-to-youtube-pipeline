/**
 * POST /api/cloud/spaces/ingest
 * Queues a public URL Space download on the shared Modal worker:
 *   - Validates auth + SSRF URL allowlist
 *   - Returns existing active Space if already downloaded/queued
 *   - Unlimited concurrent & daily downloads per user
 *   - Atomically reserves accounting buffer on `users` and `global_stats`
 *   - Passes `max_allowed_bytes` + HMAC + timestamp to Modal webhook
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { redactAlertText, sendFailureAlert } from '../../../_shared/cloudAlerts';
import { signHmacSha256 } from '../../../_shared/cloudCrypto';
import {
  DEFAULT_INGEST_RESERVATION_BYTES,
  releaseReservedQuotaAtomic,
  reserveQuotaAtomic,
} from '../../../_shared/cloudQuota';
import { tryInstantClonePublicSpace } from '../../../_shared/cloudDedupe';
import { LIVE_WAIT_MAX_HOURS, LIVE_WAIT_POLL_MINUTES } from '../../../_shared/cloudRetry';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';
import { validatePublicIngestUrl } from '../../../_shared/cloudUrlPolicy';
import { probeSpaceZeroCookie } from '../../../_shared/cloudWatcherCore';

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) {
    return jsonResponse({ ok: false, error: 'Cloud storage is not configured yet.' }, 503);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);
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

  let body: { url?: unknown };
  try {
    const parsed = await context.request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
    }
    body = parsed as { url?: unknown };
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const check = validatePublicIngestUrl(typeof body.url === 'string' ? body.url : '');
  if (!check.ok) {
    return jsonResponse({ ok: false, error: check.error }, 400);
  }

  // Return existing active Space immediately if user already saved this Space ID
  if (check.sourceId) {
    const existing = await db
      .prepare(
        `SELECT id, title, status FROM spaces
          WHERE user_id = ? AND source_id = ? AND status NOT IN ('failed', 'deleting')
          LIMIT 1`
      )
      .bind(user.id, check.sourceId)
      .first<{ id: string; title: string; status: string }>();
    if (existing) {
      return jsonResponse(
        {
          ok: true,
          duplicate: true,
          spaceId: existing.id,
          status: existing.status,
          message: 'This Space is already in your archive.',
        },
        200
      );
    }
  }

  // Fast pre-flight check for X Spaces: grab fresh public title/host + detect live/expired status
  let preProbe: Awaited<ReturnType<typeof probeSpaceZeroCookie>> | null = null;
  if (check.sourceId?.startsWith('xspace:')) {
    try {
      preProbe = await probeSpaceZeroCookie(check.sourceId.slice(7));
    } catch {
      preProbe = null;
    }
  }

  // Instant-clone deduplication: if another user already archived this public Space ID
  // on spacepipe.app, copy raw audio (+ sanitized base transcript) inside R2 at $0 GPU cost!
  // Checked BEFORE expired-replay rejection so previously archived Spaces stay recoverable.
  const requestOrigin = new URL(context.request.url).origin;
  if (check.sourceId && context.env.CLOUD_R2) {
    const cloned = await tryInstantClonePublicSpace({
      env: context.env,
      origin: requestOrigin,
      userId: user.id,
      sourceId: check.sourceId,
      sourceUrl: check.normalizedUrl,
      preferredTitle: preProbe?.title,
      preferredHostHandle: preProbe?.uploaderId,
      enqueueTranscriptIfMissing: true,
      waitUntil: p => context.waitUntil(p),
    });
    if (cloned.quotaError) {
      return jsonResponse({ ok: false, error: cloned.quotaError }, 403);
    }
    if (cloned.cloned && cloned.spaceId) {
      return jsonResponse(
        {
          ok: true,
          cloned: true,
          jobId: cloned.jobId,
          spaceId: cloned.spaceId,
          status: 'ready',
          hasTranscript: Boolean(cloned.hasTranscript),
          message: cloned.hasTranscript
            ? 'Ready instantly in your library (audio + transcript)!'
            : 'Audio ready instantly in your library — transcription started!',
        },
        200
      );
    }
  }

  if (preProbe?.ok && preProbe.liveStatus === 'canceled') {
    return jsonResponse(
      { ok: false, error: 'This Space was canceled by the host.' },
      400
    );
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

  // Atomic reservation on both users and global_stats
  const reserve = await reserveQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES);
  if (!reserve.ok) {
    return jsonResponse({ ok: false, error: reserve.message }, 403);
  }

  const maxAllowedBytes =
    Math.min(reserve.userRemainingBytes, reserve.globalRemainingBytes) +
    DEFAULT_INGEST_RESERVATION_BYTES;

  const spaceId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const fallbackTitle = (
    preProbe?.title ||
    (check.sourceId?.startsWith('xspace:') ? `X Space ${check.sourceId.slice(7)}` : 'Queued Space')
  ).slice(0, 160);
  const hostHandle = (preProbe?.uploaderId || '').slice(0, 60);

  if (isLiveWait) {
    const nextPollIso = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
    const waitUntilIso = new Date(nowMs + LIVE_WAIT_MAX_HOURS * 60 * 60 * 1000).toISOString();
    try {
      await db.batch([
        db
          .prepare(
            `INSERT INTO spaces (
               id, user_id, source_url, source_id, title, host_handle, description,
               recorded_at, duration_sec, status, live_wait_until, youtube_status,
               total_bytes, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, '', ?, 0, 'queued', ?, 'approved', 0, ?, ?)`
          )
          .bind(spaceId, user.id, check.normalizedUrl, check.sourceId, fallbackTitle, hostHandle, nowIso, waitUntilIso, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO ingest_jobs (
               id, user_id, space_id, job_type, status, stage_label, progress_pct,
               reserved_bytes, failure_category, next_retry_at, attempts, created_at
             ) VALUES (?, ?, ?, 'url_ingest', 'queued', 'Space is live on X — waiting to auto-save when it ends…', 5, ?, 'live_wait', ?, 1, ?)`
          )
          .bind(jobId, user.id, spaceId, DEFAULT_INGEST_RESERVATION_BYTES, nextPollIso, nowIso),
      ]);
      return jsonResponse(
        {
          ok: true,
          jobId,
          spaceId,
          status: 'queued',
          liveWait: true,
          message:
            'This Space is live right now — SpacePipe is watching it and will automatically download and transcribe it as soon as it ends.',
        },
        202
      );
    } catch (err) {
      await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
      const msg = String((err as Error)?.message || '');
      if (/UNIQUE/i.test(msg)) {
        return jsonResponse({ ok: false, error: 'This Space is already being watched in your account.' }, 409);
      }
      return jsonResponse({ ok: false, error: 'Could not save live Space watcher.' }, 500);
    }
  }

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO spaces (
             id, user_id, source_url, source_id, title, host_handle, description,
             recorded_at, duration_sec, status, youtube_status, total_bytes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, '', ?, 0, 'queued', 'approved', 0, ?, ?)`
        )
        .bind(spaceId, user.id, check.normalizedUrl, check.sourceId, fallbackTitle, hostHandle, nowIso, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ingest_jobs (
             id, user_id, space_id, job_type, status, stage_label, progress_pct,
             reserved_bytes, attempts, started_at, created_at
           ) VALUES (?, ?, ?, 'url_ingest', 'queued', 'Queued', 5, ?, 1, ?, ?)`
        )
        .bind(jobId, user.id, spaceId, DEFAULT_INGEST_RESERVATION_BYTES, nowIso, nowIso),
    ]);
  } catch (err) {
    await releaseReservedQuotaAtomic(db, user.id, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
    const msg = String((err as Error)?.message || '');
    if (/UNIQUE/i.test(msg)) {
      return jsonResponse(
        { ok: false, error: 'This Space is already being downloaded in your account.' },
        409
      );
    }
    return jsonResponse({ ok: false, error: 'Could not queue download.' }, 500);
  }

  const origin = new URL(context.request.url).origin;
  const payload = {
    job_id: jobId,
    space_id: spaceId,
    user_id: user.id,
    source_url: check.normalizedUrl,
    max_allowed_bytes: maxAllowedBytes,
    callback_url: `${origin}/api/cloud/internal/job-callback`,
  };
  const rawPayload = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256(workerSecret, ts, rawPayload);

  const controller = new AbortController();
  const dispatchTimer = setTimeout(() => controller.abort(), 15_000);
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
    const rawDetail = isAbort
      ? 'Cloud downloader dispatch timed out after 15s.'
      : (err as Error)?.message || 'Could not reach cloud downloader worker.';
    const detail = redactAlertText(rawDetail, 600);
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
        title: 'Downloader dispatch delayed — auto-retry scheduled',
        message: detail,
        spaceId,
        jobId,
        userId: user.id,
        sourceUrl: check.normalizedUrl,
      })
    );
    return jsonResponse(
      {
        ok: true,
        jobId,
        spaceId,
        status: 'queued',
        message: 'Download queued — retrying automatically in the background.',
      },
      202
    );
  } finally {
    clearTimeout(dispatchTimer);
  }

  return jsonResponse(
    {
      ok: true,
      jobId,
      spaceId,
      status: 'queued',
    },
    202
  );
};
