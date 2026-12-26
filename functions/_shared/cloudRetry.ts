/**
 * Self-healing retry engine, plain-English error sanitizer, and live-Space auto-wait
 * processor for `spacepipe.app`.
 *
 * Uses existing D1 CHECK-constrained statuses (`queued`, `downloading`, `splitting`,
 * `ready`, `failed`) and tracks retry scheduling via `next_retry_at`, `max_attempts`,
 * `failure_category`, `internal_error`, and `spaces.live_wait_until`.
 */
import { sendFailureAlert } from './cloudAlerts';
import { signHmacSha256 } from './cloudCrypto';
import { releaseReservedQuotaAtomic } from './cloudQuota';
import type { CloudEnv, CloudIngestJobRow, CloudSpacePartRow, CloudSpaceRow } from './cloudTypes';
import { probeSpaceZeroCookie } from './cloudWatcherCore';

export const RETRY_BACKOFF_MINUTES = [2, 10, 30] as const;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const LIVE_WAIT_POLL_MINUTES = 5;
export const LIVE_WAIT_MAX_HOURS = 36;

export type JobFailureCategory = 'transient' | 'live_wait' | 'permanent' | 'quota';

const TECHNICAL_ERROR_RE =
  /array is too big|soundfile|libcublas|cudnn|yt-dlp|command\s+'\[|traceback|deserializ|cuda|out of memory|sigkill|enomem|exception|http\s*5\d\d|module\s+'[^']+'\s+is not available|remote exception/i;

export function sanitizeUserFacingError(
  rawError: string | null | undefined,
  jobType: 'url_ingest' | 'local_upload' | 'transcribe',
  failureCategory?: string | null
): string {
  const raw = String(rawError || '').trim();
  const cat = String(failureCategory || '').trim().toLowerCase();

  if (cat === 'live_wait' || /still live on x|space is live/i.test(raw)) {
    return 'This Space is live right now — SpacePipe will automatically download and transcribe it once it ends.';
  }
  if (cat === 'quota' || /storage limit|storage full|quota exceeded/i.test(raw)) {
    return 'Storage limit reached while finishing this Space.';
  }
  if (/replay is disabled|replays turned off|no longer available/i.test(raw)) {
    return 'This Space ended with replays turned off by the host.';
  }
  if (/space not found/i.test(raw)) {
    return 'Space not found. Double-check the link and try again.';
  }
  if (/stayed live longer than/i.test(raw)) {
    return 'Space stayed live longer than 36 hours. Paste the link again once it finishes.';
  }
  if (/no decodable speech/i.test(raw)) {
    return 'This audio file did not contain any decodable speech.';
  }
  if (!raw || TECHNICAL_ERROR_RE.test(raw)) {
    return jobType === 'transcribe'
      ? 'We hit a temporary transcription issue. Our system has been notified — click Retry to try again.'
      : 'We hit a temporary download issue. Try again in a moment or upload an .mp3/.m4a file.';
  }
  return raw.slice(0, 240);
}

export function computeNextRetryIso(
  attempts: number,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
  failureCategory?: string | null,
  nowMs: number = Date.now()
): string | null {
  const cat = String(failureCategory || 'transient').trim().toLowerCase();
  if (cat === 'permanent' || cat === 'quota') return null;
  if (cat === 'live_wait') {
    return new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
  }
  const safeAttempts = Math.max(1, Math.floor(attempts || 1));
  const safeMax = Math.max(1, Math.floor(maxAttempts || DEFAULT_MAX_ATTEMPTS));
  if (safeAttempts >= safeMax) return null;
  const idx = Math.min(RETRY_BACKOFF_MINUTES.length - 1, safeAttempts - 1);
  return new Date(nowMs + RETRY_BACKOFF_MINUTES[idx] * 60 * 1000).toISOString();
}

export async function dispatchAutoHealWorkflow(
  env: Partial<CloudEnv>,
  details: {
    jobId: string;
    spaceId: string;
    jobType: string;
    errorMessage: string;
  }
): Promise<boolean> {
  const token = (env.GITHUB_AUTO_HEAL_TOKEN || '').trim();
  const repo = (env.GITHUB_AUTO_HEAL_REPO || '').trim();
  if (!token || !repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) return false;

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'SpacePipe-AutoHeal/1.0',
      },
      body: JSON.stringify({
        event_type: 'spacepipe_auto_heal',
        client_payload: {
          job_id: details.jobId,
          space_id: details.spaceId,
          job_type: details.jobType,
          error_message: details.errorMessage.slice(0, 600),
          triggered_at: new Date().toISOString(),
        },
      }),
    });
    return res.ok || res.status === 204;
  } catch {
    return false;
  }
}

export interface SelfHealingSummary {
  retriedDownloads: number;
  retriedTranscripts: number;
  liveSpacesReady: number;
  liveSpacesStillLive: number;
  liveSpacesClosed: number;
}

interface PendingLiveWaitRow extends CloudIngestJobRow {
  source_url: string | null;
  source_id: string | null;
  live_wait_until: string | null;
  storage_bytes_used?: number;
  storage_bytes_reserved?: number;
  storage_quota_bytes?: number;
}

interface PendingRetryRow extends CloudIngestJobRow {
  source_url: string | null;
  space_duration_sec: number;
}

/**
 * Processes due `live_wait` checks and scheduled `transient` auto-retries.
 * Designed to run every 2 minutes inside `cloudflare/public-watcher-worker`.
 */
export async function processSelfHealingRetries(
  env: CloudEnv,
  callbackOrigin: string
): Promise<SelfHealingSummary> {
  const summary: SelfHealingSummary = {
    retriedDownloads: 0,
    retriedTranscripts: 0,
    liveSpacesReady: 0,
    liveSpacesStillLive: 0,
    liveSpacesClosed: 0,
  };

  const db = env.CLOUD_DB;
  const workerUrl = env.INGEST_WORKER_URL?.trim();
  const workerSecret = env.INGEST_WORKER_SECRET?.trim();
  if (!db || !workerUrl || !workerSecret) return summary;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const origin = callbackOrigin.replace(/\/+$/, '');
  const ingestEndpoint = workerUrl.replace(/\/+$/, '');
  const transcribeEndpoint = `${ingestEndpoint}/transcribe`;

  // A. Check live-waiting X Spaces
  const liveRows = await db
    .prepare(
      `SELECT j.*, s.source_url, s.source_id, s.live_wait_until,
              u.storage_bytes_used, u.storage_bytes_reserved, u.storage_quota_bytes
         FROM ingest_jobs j
         JOIN spaces s ON s.id = j.space_id
         JOIN users u ON u.id = j.user_id
        WHERE j.status = 'queued'
          AND j.failure_category = 'live_wait'
          AND j.next_retry_at IS NOT NULL
          AND j.next_retry_at <= ?
        ORDER BY j.next_retry_at ASC
        LIMIT 15`
    )
    .bind(nowIso)
    .all<PendingLiveWaitRow>();

  for (const row of liveRows.results || []) {
    const expired = Boolean(row.live_wait_until && Date.parse(row.live_wait_until) < nowMs);
    if (expired) {
      await releaseReservedQuotaAtomic(db, row.user_id, row.reserved_bytes || 0).catch(() => {});
      const msg = 'Space stayed live longer than 36 hours. Paste the link again once it finishes.';
      await db.batch([
        db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'failed', stage_label = 'Expired', reserved_bytes = 0,
                    failure_category = 'permanent', next_retry_at = NULL,
                    error_message = ?, finished_at = ?
              WHERE id = ?`
          )
          .bind(msg, nowIso, row.id),
        db
          .prepare(
            `UPDATE spaces
                SET status = 'failed', error_message = ?, live_wait_until = NULL, updated_at = ?
              WHERE id = ?`
          )
          .bind(msg, nowIso, row.space_id),
      ]);
      summary.liveSpacesClosed++;
      continue;
    }

    const rawSpaceId = (row.source_id || '').replace(/^xspace:/i, '').trim();
    if (!rawSpaceId || !row.source_url) {
      const nextIso = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
      await db.prepare('UPDATE ingest_jobs SET next_retry_at = ? WHERE id = ?').bind(nextIso, row.id).run();
      summary.liveSpacesStillLive++;
      continue;
    }

    const probe = await probeSpaceZeroCookie(rawSpaceId);
    if (probe.ok && (probe.liveStatus === 'was_live' || probe.liveStatus === 'post_live') && probe.isReplayAvailable) {
      const userQuota = Number(row.storage_quota_bytes || 1099511627776);
      const userUsed = Number(row.storage_bytes_used || 0);
      const userReserved = Number(row.storage_bytes_reserved || 0);
      const maxAllowedBytes = Math.max(0, userQuota - userUsed - userReserved) + (row.reserved_bytes || 0);
      const payload = {
        job_id: row.id,
        space_id: row.space_id,
        user_id: row.user_id,
        source_url: row.source_url,
        max_allowed_bytes: maxAllowedBytes,
        callback_url: `${origin}/api/cloud/internal/job-callback`,
      };
      const rawPayload = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await signHmacSha256(workerSecret, ts, rawPayload);

      try {
        const res = await fetch(ingestEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-SpacePipe-Timestamp': ts,
            'X-SpacePipe-Signature': `sha256=${sig}`,
          },
          body: rawPayload,
        });
        if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);
        await db.batch([
          db
            .prepare(
              `UPDATE ingest_jobs
                  SET failure_category = NULL, next_retry_at = NULL,
                      stage_label = 'Space ended — starting automatic download…',
                      progress_pct = 10, error_message = NULL
                WHERE id = ?`
            )
            .bind(row.id),
          db
            .prepare(
              `UPDATE spaces
                  SET status = 'queued', title = CASE WHEN ? != '' THEN ? ELSE title END,
                      live_wait_until = NULL, error_message = NULL, updated_at = ?
                WHERE id = ?`
            )
            .bind((probe.title || '').slice(0, 160), (probe.title || '').slice(0, 160), nowIso, row.space_id),
        ]);
        summary.liveSpacesReady++;
      } catch {
        const nextIso = new Date(nowMs + 2 * 60 * 1000).toISOString();
        await db.prepare('UPDATE ingest_jobs SET next_retry_at = ? WHERE id = ?').bind(nextIso, row.id).run();
      }
      continue;
    }

    if (
      probe.ok &&
      (((probe.liveStatus === 'was_live' || probe.liveStatus === 'post_live') && probe.isReplayAvailable === false) ||
        probe.liveStatus === 'canceled')
    ) {
      await releaseReservedQuotaAtomic(db, row.user_id, row.reserved_bytes || 0).catch(() => {});
      const msg =
        probe.liveStatus === 'canceled'
          ? 'This Space was canceled by the host.'
          : 'This Space ended with replays turned off by the host.';
      await db.batch([
        db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'failed', stage_label = 'Unavailable', reserved_bytes = 0,
                    failure_category = 'permanent', next_retry_at = NULL,
                    error_message = ?, finished_at = ?
              WHERE id = ?`
          )
          .bind(msg, nowIso, row.id),
        db
          .prepare(
            `UPDATE spaces
                SET status = 'failed', error_message = ?, live_wait_until = NULL, updated_at = ?
              WHERE id = ?`
          )
          .bind(msg, nowIso, row.space_id),
      ]);
      summary.liveSpacesClosed++;
      continue;
    }

    const nextPollIso = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
    await db
      .prepare(
        `UPDATE ingest_jobs
            SET next_retry_at = ?,
                stage_label = 'Space is live on X — waiting to auto-save when it ends…'
          WHERE id = ?`
      )
      .bind(nextPollIso, row.id)
      .run();
    summary.liveSpacesStillLive++;
  }

  // B. Dispatch due transient retries
  const retryRows = await db
    .prepare(
      `SELECT j.*, s.source_url, s.duration_sec AS space_duration_sec
         FROM ingest_jobs j
         JOIN spaces s ON s.id = j.space_id
        WHERE j.status = 'queued'
          AND j.failure_category = 'transient'
          AND j.next_retry_at IS NOT NULL
          AND j.next_retry_at <= ?
        ORDER BY j.next_retry_at ASC
        LIMIT 10`
    )
    .bind(nowIso)
    .all<PendingRetryRow>();

  for (const job of retryRows.results || []) {
    const nextAttempt = (job.attempts || 1) + 1;
    const maxAttempts = job.max_attempts || DEFAULT_MAX_ATTEMPTS;

    try {
      if (job.job_type === 'transcribe') {
        const partsRes = await db
          .prepare(
            'SELECT part_number, r2_key, start_sec, duration_sec FROM space_parts WHERE space_id = ? ORDER BY part_number ASC'
          )
          .bind(job.space_id)
          .all<Pick<CloudSpacePartRow, 'part_number' | 'r2_key' | 'start_sec' | 'duration_sec'>>();
        const parts = partsRes.results || [];
        if (parts.length === 0) {
          throw new Error('No audio parts found for transcription retry.');
        }

        const payload = {
          job_id: job.id,
          space_id: job.space_id,
          user_id: job.user_id,
          callback_url: `${origin}/api/cloud/internal/job-callback`,
          parts: parts.map(p => ({
            part_number: p.part_number,
            r2_key: p.r2_key,
            start_sec: p.start_sec || 0,
            duration_sec: p.duration_sec || 0,
          })),
        };
        const rawPayload = JSON.stringify(payload);
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = await signHmacSha256(workerSecret, ts, rawPayload);
        const res = await fetch(transcribeEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-SpacePipe-Timestamp': ts,
            'X-SpacePipe-Signature': `sha256=${sig}`,
          },
          body: rawPayload,
        });
        if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);

        await db
          .prepare(
            `UPDATE ingest_jobs
                SET attempts = ?, next_retry_at = NULL, completion_id = NULL,
                    stage_label = ?, progress_pct = 8, error_message = NULL
              WHERE id = ?`
          )
          .bind(nextAttempt, `Retrying transcription automatically (${nextAttempt}/${maxAttempts})…`, job.id)
          .run();
        summary.retriedTranscripts++;
      } else if (job.job_type === 'url_ingest' && job.source_url) {
        const userRow = await db
          .prepare('SELECT storage_bytes_used, storage_bytes_reserved, storage_quota_bytes FROM users WHERE id = ? LIMIT 1')
          .bind(job.user_id)
          .first<{ storage_bytes_used: number; storage_bytes_reserved: number; storage_quota_bytes: number }>();
        const maxAllowedBytes =
          Math.max(
            0,
            Number(userRow?.storage_quota_bytes || 1099511627776) -
              Number(userRow?.storage_bytes_used || 0) -
              Number(userRow?.storage_bytes_reserved || 0)
          ) + (job.reserved_bytes || 0);

        const payload = {
          job_id: job.id,
          space_id: job.space_id,
          user_id: job.user_id,
          source_url: job.source_url,
          max_allowed_bytes: maxAllowedBytes,
          callback_url: `${origin}/api/cloud/internal/job-callback`,
        };
        const rawPayload = JSON.stringify(payload);
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = await signHmacSha256(workerSecret, ts, rawPayload);
        const res = await fetch(ingestEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-SpacePipe-Timestamp': ts,
            'X-SpacePipe-Signature': `sha256=${sig}`,
          },
          body: rawPayload,
        });
        if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);

        await db.batch([
          db
            .prepare(
              `UPDATE ingest_jobs
                  SET attempts = ?, next_retry_at = NULL, completion_id = NULL,
                      stage_label = ?, progress_pct = 8, error_message = NULL
                WHERE id = ?`
            )
            .bind(nextAttempt, `Retrying download automatically (${nextAttempt}/${maxAttempts})…`, job.id),
          db
            .prepare(`UPDATE spaces SET status = 'queued', error_message = NULL, updated_at = ? WHERE id = ?`)
            .bind(nowIso, job.space_id),
        ]);
        summary.retriedDownloads++;
      }
    } catch (err) {
      const detail = (err as Error)?.message || 'Retry dispatch failed';
      const nextRetry = computeNextRetryIso(nextAttempt, maxAttempts, 'transient', nowMs);
      if (nextRetry) {
        await db
          .prepare(
            `UPDATE ingest_jobs
                SET attempts = ?, next_retry_at = ?, internal_error = ?,
                    stage_label = 'Waiting to retry automatically…'
              WHERE id = ?`
          )
          .bind(nextAttempt, nextRetry, detail.slice(0, 600), job.id)
          .run();
      } else {
        if (job.job_type === 'url_ingest' && job.reserved_bytes > 0) {
          await releaseReservedQuotaAtomic(db, job.user_id, job.reserved_bytes).catch(() => {});
        }
        const cleanMsg = sanitizeUserFacingError(detail, job.job_type, 'transient');
        await db.batch([
          db
            .prepare(
              `UPDATE ingest_jobs
                  SET status = 'failed', attempts = ?, next_retry_at = NULL, reserved_bytes = 0,
                      stage_label = 'Failed', error_message = ?, internal_error = ?, finished_at = ?
                WHERE id = ?`
            )
            .bind(nextAttempt, cleanMsg, detail.slice(0, 600), nowIso, job.id),
          ...(job.job_type === 'url_ingest'
            ? [
                db
                  .prepare(`UPDATE spaces SET status = 'failed', error_message = ?, internal_error = ?, updated_at = ? WHERE id = ?`)
                  .bind(cleanMsg, detail.slice(0, 600), nowIso, job.space_id),
              ]
            : []),
        ]);
        await Promise.allSettled([
          sendFailureAlert(env, {
            category: job.job_type === 'transcribe' ? 'transcription' : 'download',
            title: `Auto-retry exhausted (${nextAttempt}/${maxAttempts})`,
            message: detail,
            spaceId: job.space_id,
            jobId: job.id,
            userId: job.user_id,
          }),
          dispatchAutoHealWorkflow(env, {
            jobId: job.id,
            spaceId: job.space_id,
            jobType: job.job_type,
            errorMessage: detail,
          }),
        ]);
      }
    }
  }

  return summary;
}
