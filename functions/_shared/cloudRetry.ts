/**
 * Self-healing retry engine, plain-English error sanitizer, and live-Space auto-wait
 * processor for `spacepipe.app`.
 *
 * Uses existing D1 CHECK-constrained statuses (`queued`, `downloading`, `splitting`,
 * `ready`, `failed`) and tracks retry scheduling via `next_retry_at`, `max_attempts`,
 * `failure_category`, `internal_error`, and `spaces.live_wait_until`.
 */
import { redactAlertText, sendFailureAlert } from './cloudAlerts';
import { signHmacSha256 } from './cloudCrypto';
import { DEFAULT_USER_QUOTA_BYTES, releaseReservedQuotaAtomic } from './cloudQuota';
import type { CloudEnv, CloudIngestJobRow, CloudSpacePartRow } from './cloudTypes';
import { probeSpaceZeroCookie } from './cloudWatcherCore';

export const RETRY_BACKOFF_MINUTES = [2, 10, 30] as const;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const LIVE_WAIT_POLL_MINUTES = 5;
export const LIVE_WAIT_MAX_HOURS = 36;
export const STUCK_QUEUED_MINUTES = 15;
export const STUCK_RUNNING_MINUTES = 100;
export const AUTO_HEAL_DISPATCH_COOLDOWN_MINUTES = 15;
export const MAX_AUTO_HEAL_ATTEMPTS_24H = 2;

export type JobFailureCategory = 'transient' | 'live_wait' | 'permanent' | 'quota';

const TECHNICAL_ERROR_RE =
  /array is too big|soundfile|libcublas|cudnn|yt-dlp|ffmpeg|ffprobe|boto3|botocore|whisper|pyannote|speechbrain|torch|numpy|modal|sqlite|d1_error|r2_error|command\s+'\[|traceback|deserializ|cuda|out of memory|sigkill|enomem|errno|\brc=\d+|\b[A-Z][A-Za-z0-9_]*(?:Error|Exception|Warning)\b|http\s*[45]\d\d|module\s+'[^']+'\s+is not available|remote exception|\/tmp\/|\/app\/|\/opt\/|\/models\/|[A-Za-z]:\\|\bat\s+async\b|file\s+"[^"]+",\s+line\s+\d+|\[REDACTED\]/i;

const SAFE_PASSTHROUGH_ERROR_RE =
  /^(?:Only https:\/\/ links are allowed\.|URLs with credentials are not allowed\.|Link must be a direct X Space URL\.|Unsupported host:[A-Za-z0-9._ -]{1,80}|This Space was canceled by the host\.|This audio file did not contain any decodable speech\.|Storage limit reached[^]{0,120}|Auto-watcher could not reach cloud downloader\.|Download timed out[^]{0,100}|Transcription timed out[^]{0,100})$/i;

export function sanitizeUserFacingError(
  rawError: string | null | undefined,
  jobType: 'url_ingest' | 'local_upload' | 'transcribe',
  failureCategory?: string | null
): string {
  const raw = redactAlertText(String(rawError || '').trim(), 300);
  const cat = String(failureCategory || '').trim().toLowerCase();

  if (cat === 'live_wait' || /still live on x|space is live/i.test(raw)) {
    return 'This Space is live right now — SpacePipe will automatically download and transcribe it once it ends.';
  }
  if (cat === 'quota' || /storage limit|storage full|quota exceeded/i.test(raw)) {
    if (/delete an older space/i.test(raw)) {
      return 'Storage limit reached while finishing download. Delete an older Space to free up room.';
    }
    return 'Storage limit reached while finishing this Space.';
  }
  if (/was canceled by the host/i.test(raw)) {
    return 'This Space was canceled by the host.';
  }
  if (/replay is disabled|replays disabled|replays turned off|no longer available/i.test(raw)) {
    return 'This Space ended with replays turned off by the host.';
  }
  if (/space not found/i.test(raw)) {
    return 'Space not found. Double-check the link and try again.';
  }
  if (/stayed live longer than/i.test(raw)) {
    return 'Space stayed live longer than 36 hours. Paste the link again once it finishes.';
  }
  if (/no decodable speech|not contain any decodable speech/i.test(raw)) {
    return 'This audio file did not contain any decodable speech.';
  }
  if (/only available to subscribers/i.test(raw) || /protected account/i.test(raw)) {
    return 'This Space is only available to subscribers or is from a protected account.';
  }
  if (/timed out/i.test(raw) && !TECHNICAL_ERROR_RE.test(raw)) {
    return jobType === 'transcribe'
      ? 'Transcription timed out before finishing. Click Retry to try again.'
      : 'Download timed out before finishing. You can retry this link.';
  }
  if (!raw || TECHNICAL_ERROR_RE.test(raw) || !SAFE_PASSTHROUGH_ERROR_RE.test(raw)) {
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

export async function computeAutoHealSignature(jobType: string, errorMessage: string): Promise<string> {
  const safeJob =
    String(jobType || 'job')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 16)
      .replace(/-+$/g, '') || 'job';
  const cleaned = String(errorMessage || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/g, '<uuid>')
    .replace(/\/tmp\/sp_[a-z0-9_]+/g, '/tmp/<tmp>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  const digestBuf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${safeJob}:${cleaned}`)
  );
  const hex = Array.from(new Uint8Array(digestBuf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 12);
  return `${safeJob}-${hex}`;
}

const WORKER_DISPATCH_TIMEOUT_MS = 15_000;
const AUTO_HEAL_DISPATCH_TIMEOUT_MS = 8_000;

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchAutoHealWorkflow(
  env: Partial<CloudEnv>,
  details: {
    jobId: string;
    spaceId: string;
    jobType: string;
    errorMessage: string;
  },
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  const token = (env.GITHUB_AUTO_HEAL_TOKEN || '').trim();
  const repo = (env.GITHUB_AUTO_HEAL_REPO || '').trim();
  if (!token || !repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) return false;

  const redactedError = redactAlertText(details.errorMessage, 600);
  const sig = await computeAutoHealSignature(details.jobType, redactedError);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Deduplicate & enforce circuit breaker in D1 before spawning GitHub Actions runs
  if (env.CLOUD_DB) {
    try {
      const dispatchCutoff = new Date(nowMs - AUTO_HEAL_DISPATCH_COOLDOWN_MINUTES * 60 * 1000).toISOString();
      const dayCutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      const row = await env.CLOUD_DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM auto_heal_events
             WHERE error_signature = ? AND category = 'dispatch_trigger' AND created_at >= ?) AS recent_dispatches,
           (SELECT COUNT(*) FROM auto_heal_events
             WHERE error_signature = ? AND category = 'auto_heal' AND created_at >= ?) AS day_attempts`
      )
        .bind(sig, dispatchCutoff, sig, dayCutoff)
        .first<{ recent_dispatches: number; day_attempts: number }>();
      if (
        Number(row?.recent_dispatches || 0) > 0 ||
        Number(row?.day_attempts || 0) >= MAX_AUTO_HEAL_ATTEMPTS_24H
      ) {
        return false;
      }
    } catch {
      // Proceed cautiously if D1 check is unavailable in isolated unit scenarios
    }
  }

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `https://api.github.com/repos/${repo}/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'SpacePipe-AutoHeal/1.0',
        },
        body: JSON.stringify({
          event_type: 'spacepipe_auto_heal',
          client_payload: {
            job_id: details.jobId,
            space_id: details.spaceId,
            job_type: details.jobType,
            error_message: redactedError,
            triggered_at: nowIso,
          },
        }),
      },
      AUTO_HEAL_DISPATCH_TIMEOUT_MS
    );
    const ok = res.ok || res.status === 204;
    await res.body?.cancel().catch(() => {});
    if (ok && env.CLOUD_DB) {
      await env.CLOUD_DB.prepare(
        `INSERT INTO auto_heal_events (id, error_signature, category, action_taken, status, details, created_at)
         VALUES (?, ?, 'dispatch_trigger', 'repository_dispatch', 'ok', ?, ?)`
      )
        .bind(crypto.randomUUID(), sig, `job=${details.jobId} space=${details.spaceId}`.slice(0, 200), nowIso)
        .run()
        .catch(() => {});
    }
    return ok;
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
  stuckJobsRecovered?: number;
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

export interface SubrequestBudget {
  used: number;
  limit: number;
}

export const DEFAULT_TICK_SUBREQUEST_BUDGET = 38;

/**
 * Processes due `live_wait` checks and scheduled `transient` auto-retries.
 * Designed to run every 2 minutes inside `cloudflare/public-watcher-worker`.
 */
export async function processSelfHealingRetries(
  env: CloudEnv,
  callbackOrigin: string,
  budget: SubrequestBudget = { used: 0, limit: DEFAULT_TICK_SUBREQUEST_BUDGET }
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

  // A. Check live-waiting X Spaces (capped to 6 per 2-min tick to stay well under Worker subrequest limits)
  const liveRows = await db
    .prepare(
      `SELECT j.*, s.source_url, s.source_id, s.live_wait_until,
              u.storage_bytes_used, u.storage_bytes_reserved, u.storage_quota_bytes
         FROM ingest_jobs j
         JOIN spaces s ON s.id = j.space_id
         JOIN users u ON u.id = j.user_id
        WHERE j.status = 'queued'
          AND s.status != 'deleting'
          AND u.status = 'active'
          AND j.failure_category = 'live_wait'
          AND j.next_retry_at IS NOT NULL
          AND j.next_retry_at <= ?
        ORDER BY j.next_retry_at ASC
        LIMIT 6`
    )
    .bind(nowIso)
    .all<PendingLiveWaitRow>();

  for (const row of liveRows.results || []) {
    if (budget.used >= budget.limit) break;
    const expired = Boolean(row.live_wait_until && Date.parse(row.live_wait_until) < nowMs);
    const safeReservedBytes = Math.max(0, Number(row.reserved_bytes || 0));
    if (expired) {
      const msg = 'Space stayed live longer than 36 hours. Paste the link again once it finishes.';
      const claimRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Expired', reserved_bytes = 0,
                  failure_category = 'permanent', next_retry_at = NULL,
                  error_message = ?, finished_at = ?
            WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'`
        )
        .bind(msg, nowIso, row.id)
        .run();
      if (typeof claimRes?.meta?.changes === 'number' && claimRes.meta.changes === 0) continue;
      if (safeReservedBytes > 0) {
        await releaseReservedQuotaAtomic(db, row.user_id, safeReservedBytes).catch(() => {});
      }
      await db
        .prepare(
          `UPDATE spaces
              SET status = 'failed', error_message = ?, live_wait_until = NULL, updated_at = ?
            WHERE id = ? AND status NOT IN ('ready', 'deleting')`
        )
        .bind(msg, nowIso, row.space_id)
        .run();
      summary.liveSpacesClosed++;
      continue;
    }

    const rawSpaceId = (row.source_id || '').replace(/^xspace:/i, '').trim();
    if (!rawSpaceId || !row.source_url) {
      const nextIso = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
      await db
        .prepare(
          `UPDATE ingest_jobs
              SET next_retry_at = ?
            WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'`
        )
        .bind(nextIso, row.id)
        .run();
      summary.liveSpacesStillLive++;
      continue;
    }

    const probe = await probeSpaceZeroCookie(rawSpaceId, count => {
      budget.used += count;
    });
    if (probe.ok && (probe.liveStatus === 'was_live' || probe.liveStatus === 'post_live') && probe.isReplayAvailable) {
      if (budget.used >= budget.limit) break;
      const userQuota = Math.max(DEFAULT_USER_QUOTA_BYTES, Number(row.storage_quota_bytes || 0));
      const userUsed = Number(row.storage_bytes_used || 0);
      const userReserved = Number(row.storage_bytes_reserved || 0);
      const maxAllowedBytes = Math.max(0, userQuota - userUsed - userReserved) + safeReservedBytes;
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
        budget.used++;
        const res = await fetchWithTimeout(
          fetch,
          ingestEndpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-SpacePipe-Timestamp': ts,
              'X-SpacePipe-Signature': `sha256=${sig}`,
            },
            body: rawPayload,
          },
          WORKER_DISPATCH_TIMEOUT_MS
        );
        await res.body?.cancel().catch(() => {});
        if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);
        const dispatchRes = await db.batch([
          db
            .prepare(
              `UPDATE ingest_jobs
                  SET failure_category = NULL, next_retry_at = NULL, started_at = ?,
                      stage_label = 'Space ended — starting automatic download…',
                      progress_pct = 10, error_message = NULL
                WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'`
            )
            .bind(nowIso, row.id),
          db
            .prepare(
              `UPDATE spaces
                  SET status = 'queued', title = CASE WHEN ? != '' THEN ? ELSE title END,
                      live_wait_until = NULL, error_message = NULL, updated_at = ?
                WHERE id = ? AND status NOT IN ('ready', 'deleting')
                  AND EXISTS (
                    SELECT 1 FROM ingest_jobs
                     WHERE id = ? AND status = 'queued' AND failure_category IS NULL AND next_retry_at IS NULL
                  )`
            )
            .bind((probe.title || '').slice(0, 160), (probe.title || '').slice(0, 160), nowIso, row.space_id, row.id),
        ]);
        const changes = dispatchRes?.[0]?.meta?.changes;
        if (typeof changes === 'number' && changes === 0) continue;
        summary.liveSpacesReady++;
      } catch {
        const nextIso = new Date(nowMs + 2 * 60 * 1000).toISOString();
        await db
          .prepare(
            `UPDATE ingest_jobs
                SET next_retry_at = ?
              WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'`
          )
          .bind(nextIso, row.id)
          .run();
      }
      continue;
    }

    if (
      probe.ok &&
      (((probe.liveStatus === 'was_live' || probe.liveStatus === 'post_live') && probe.isReplayAvailable === false) ||
        probe.liveStatus === 'canceled')
    ) {
      const msg =
        probe.liveStatus === 'canceled'
          ? 'This Space was canceled by the host.'
          : 'This Space ended with replays turned off by the host.';
      const claimRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Unavailable', reserved_bytes = 0,
                  failure_category = 'permanent', next_retry_at = NULL,
                  error_message = ?, finished_at = ?
            WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'`
        )
        .bind(msg, nowIso, row.id)
        .run();
      if (typeof claimRes?.meta?.changes === 'number' && claimRes.meta.changes === 0) continue;
      if (safeReservedBytes > 0) {
        await releaseReservedQuotaAtomic(db, row.user_id, safeReservedBytes).catch(() => {});
      }
      await db
        .prepare(
          `UPDATE spaces
              SET status = 'failed', error_message = ?, live_wait_until = NULL, updated_at = ?
            WHERE id = ? AND status NOT IN ('ready', 'deleting')`
        )
        .bind(msg, nowIso, row.space_id)
        .run();
      summary.liveSpacesClosed++;
      continue;
    }

    const nextPollIso = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
    await db
      .prepare(
        `UPDATE ingest_jobs
            SET next_retry_at = ?,
                stage_label = 'Space is live on X — waiting to auto-save when it ends…'
          WHERE id = ? AND status = 'queued' AND failure_category = 'live_wait'`
      )
      .bind(nextPollIso, row.id)
      .run();
    summary.liveSpacesStillLive++;
  }

  let alertsSentThisTick = 0;
  let autoHealsDispatchedThisTick = 0;

  // B. Dispatch due transient retries (capped to 6 per 2-min tick)
  const retryRows = await db
    .prepare(
      `SELECT j.*, s.source_url, s.duration_sec AS space_duration_sec
         FROM ingest_jobs j
         JOIN spaces s ON s.id = j.space_id
         JOIN users u ON u.id = j.user_id
        WHERE j.status = 'queued'
          AND s.status != 'deleting'
          AND u.status = 'active'
          AND j.failure_category = 'transient'
          AND j.next_retry_at IS NOT NULL
          AND j.next_retry_at <= ?
        ORDER BY j.next_retry_at ASC
        LIMIT 6`
    )
    .bind(nowIso)
    .all<PendingRetryRow>();

  for (const job of retryRows.results || []) {
    if (budget.used >= budget.limit) break;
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
          throw Object.assign(new Error('No audio parts found for transcription retry.'), { permanent: true });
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
        budget.used++;
        const res = await fetchWithTimeout(
          fetch,
          transcribeEndpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-SpacePipe-Timestamp': ts,
              'X-SpacePipe-Signature': `sha256=${sig}`,
            },
            body: rawPayload,
          },
          WORKER_DISPATCH_TIMEOUT_MS
        );
        await res.body?.cancel().catch(() => {});
        if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);

        const retryRes = await db
          .prepare(
            `UPDATE ingest_jobs
                SET attempts = ?, failure_category = NULL, next_retry_at = NULL,
                    completion_id = NULL, started_at = ?,
                    stage_label = ?, progress_pct = 8, error_message = NULL
              WHERE id = ? AND status = 'queued' AND failure_category = 'transient'`
          )
          .bind(nextAttempt, nowIso, `Retrying transcription automatically (${nextAttempt}/${maxAttempts})…`, job.id)
          .run();
        if (typeof retryRes?.meta?.changes === 'number' && retryRes.meta.changes === 0) continue;
        summary.retriedTranscripts++;
      } else if (job.job_type === 'url_ingest' && job.source_url) {
        const userRow = await db
          .prepare('SELECT storage_bytes_used, storage_bytes_reserved, storage_quota_bytes FROM users WHERE id = ? LIMIT 1')
          .bind(job.user_id)
          .first<{ storage_bytes_used: number; storage_bytes_reserved: number; storage_quota_bytes: number }>();
        const userQuota = Math.max(DEFAULT_USER_QUOTA_BYTES, Number(userRow?.storage_quota_bytes || 0));
        const safeJobReserved = Math.max(0, Number(job.reserved_bytes || 0));
        const maxAllowedBytes =
          Math.max(
            0,
            userQuota -
              Number(userRow?.storage_bytes_used || 0) -
              Number(userRow?.storage_bytes_reserved || 0)
          ) + safeJobReserved;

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
        budget.used++;
        const res = await fetchWithTimeout(
          fetch,
          ingestEndpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-SpacePipe-Timestamp': ts,
              'X-SpacePipe-Signature': `sha256=${sig}`,
            },
            body: rawPayload,
          },
          WORKER_DISPATCH_TIMEOUT_MS
        );
        await res.body?.cancel().catch(() => {});
        if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);

        const retryRes = await db.batch([
          db
            .prepare(
              `UPDATE ingest_jobs
                  SET attempts = ?, failure_category = NULL, next_retry_at = NULL,
                      completion_id = NULL, started_at = ?,
                      stage_label = ?, progress_pct = 8, error_message = NULL
                WHERE id = ? AND status = 'queued' AND failure_category = 'transient'`
            )
            .bind(nextAttempt, nowIso, `Retrying download automatically (${nextAttempt}/${maxAttempts})…`, job.id),
          db
            .prepare(
              `UPDATE spaces
                  SET status = 'queued', error_message = NULL, updated_at = ?
                WHERE id = ? AND status NOT IN ('ready', 'deleting')
                  AND EXISTS (
                    SELECT 1 FROM ingest_jobs
                     WHERE id = ? AND status = 'queued' AND failure_category IS NULL AND next_retry_at IS NULL
                  )`
            )
            .bind(nowIso, job.space_id, job.id),
        ]);
        const changes = retryRes?.[0]?.meta?.changes;
        if (typeof changes === 'number' && changes === 0) continue;
        summary.retriedDownloads++;
      } else {
        throw Object.assign(new Error('Job cannot be retried automatically (missing source URL or local upload).'), {
          permanent: true,
        });
      }
    } catch (err) {
      const detail = (err as Error)?.message || 'Retry dispatch failed';
      const isPermanent = Boolean((err as { permanent?: boolean })?.permanent);
      const nextRetry = isPermanent ? null : computeNextRetryIso(nextAttempt, maxAttempts, 'transient', nowMs);
      if (nextRetry) {
        await db
          .prepare(
            `UPDATE ingest_jobs
                SET attempts = ?, next_retry_at = ?, internal_error = ?,
                    stage_label = 'Waiting to retry automatically…'
              WHERE id = ? AND status = 'queued' AND failure_category = 'transient'`
          )
          .bind(nextAttempt, nextRetry, redactAlertText(detail, 600), job.id)
          .run();
      } else {
        const finalCat = isPermanent ? 'permanent' : 'transient';
        const cleanMsg = sanitizeUserFacingError(detail, job.job_type, finalCat);
        const safeInternal = redactAlertText(detail, 600);
        const claimRes = await db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'failed', attempts = ?, failure_category = ?, next_retry_at = NULL, reserved_bytes = 0,
                    stage_label = 'Failed', error_message = ?, internal_error = ?, finished_at = ?
              WHERE id = ? AND status = 'queued' AND failure_category = 'transient'`
          )
          .bind(nextAttempt, finalCat, cleanMsg, safeInternal, nowIso, job.id)
          .run();
        if (typeof claimRes?.meta?.changes === 'number' && claimRes.meta.changes === 0) continue;
        const safeJobReserved = Math.max(0, Number(job.reserved_bytes || 0));
        if (safeJobReserved > 0) {
          await releaseReservedQuotaAtomic(db, job.user_id, safeJobReserved).catch(() => {});
        }
        if (job.job_type !== 'transcribe') {
          await db
            .prepare(
              `UPDATE spaces
                  SET status = 'failed', error_message = ?, internal_error = ?, updated_at = ?
                WHERE id = ? AND status NOT IN ('ready', 'deleting')`
            )
            .bind(cleanMsg, safeInternal, nowIso, job.space_id)
            .run();
        }
        const followups: Promise<unknown>[] = [];
        if (alertsSentThisTick < 2 && budget.used + 2 <= budget.limit) {
          alertsSentThisTick++;
          budget.used += 2;
          followups.push(
            sendFailureAlert(env, {
              category: job.job_type === 'transcribe' ? 'transcription' : 'download',
              title: `Auto-retry exhausted (${nextAttempt}/${maxAttempts})`,
              message: safeInternal,
              spaceId: job.space_id,
              jobId: job.id,
              userId: job.user_id,
            })
          );
        }
        if (!isPermanent && autoHealsDispatchedThisTick < 1 && budget.used + 1 <= budget.limit) {
          autoHealsDispatchedThisTick++;
          budget.used += 1;
          followups.push(
            dispatchAutoHealWorkflow(env, {
              jobId: job.id,
              spaceId: job.space_id,
              jobType: job.job_type,
              errorMessage: safeInternal,
            })
          );
        }
        if (followups.length > 0) await Promise.allSettled(followups);
      }
    }
  }

  // C. Recover frozen/stuck jobs (Modal OOM/SIGKILL/timeout where job-callback never arrived)
  const stuckQueuedCutoffIso = new Date(nowMs - STUCK_QUEUED_MINUTES * 60 * 1000).toISOString();
  const stuckRunningCutoffIso = new Date(nowMs - STUCK_RUNNING_MINUTES * 60 * 1000).toISOString();
  const stuckRows = await db
    .prepare(
      `SELECT j.*
         FROM ingest_jobs j
         JOIN spaces s ON s.id = j.space_id
        WHERE j.next_retry_at IS NULL
          AND s.status != 'deleting'
          AND COALESCE(j.failure_category, '') != 'live_wait'
          AND (
            (j.status = 'queued' AND COALESCE(j.started_at, j.created_at) <= ?)
            OR (j.status IN ('downloading', 'splitting') AND COALESCE(j.started_at, j.created_at) <= ?)
          )
        ORDER BY COALESCE(j.started_at, j.created_at) ASC
        LIMIT 6`
    )
    .bind(stuckQueuedCutoffIso, stuckRunningCutoffIso)
    .all<CloudIngestJobRow>();

  for (const stuck of stuckRows.results || []) {
    const attempts = stuck.attempts || 1;
    const maxAttempts = stuck.max_attempts || DEFAULT_MAX_ATTEMPTS;
    const internalDetail = `Worker heartbeat timed out in status=${stuck.status} (attempt ${attempts}/${maxAttempts}).`;
    const canRetry = stuck.job_type !== 'local_upload';
    const nextRetry = canRetry ? computeNextRetryIso(attempts, maxAttempts, 'transient', nowMs) : null;

    if (nextRetry) {
      const recoverRes = await db.batch([
        db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'queued', failure_category = 'transient', next_retry_at = ?,
                    completion_id = NULL, internal_error = ?, error_message = NULL,
                    progress_pct = 8,
                    stage_label = ?
              WHERE id = ?
                AND status IN ('queued', 'downloading', 'splitting')
                AND next_retry_at IS NULL
                AND COALESCE(failure_category, '') != 'live_wait'`
          )
          .bind(
            nextRetry,
            internalDetail,
            stuck.job_type === 'transcribe'
              ? 'Worker timed out — retrying transcription automatically…'
              : 'Worker timed out — retrying download automatically…',
            stuck.id
          ),
        ...(stuck.job_type !== 'transcribe'
          ? [
              db
                .prepare(
                  `UPDATE spaces
                      SET status = 'queued', error_message = NULL, internal_error = ?, updated_at = ?
                    WHERE id = ? AND status NOT IN ('ready', 'deleting')
                      AND EXISTS (
                        SELECT 1 FROM ingest_jobs
                         WHERE id = ? AND status = 'queued' AND failure_category = 'transient' AND next_retry_at = ?
                      )`
                )
                .bind(internalDetail, nowIso, stuck.space_id, stuck.id, nextRetry),
            ]
          : []),
      ]);
      const changes = recoverRes?.[0]?.meta?.changes;
      if (typeof changes === 'number' && changes === 0) continue;
    } else {
      const timeoutMsg =
        stuck.job_type === 'transcribe'
          ? 'Transcription timed out before finishing. Click Retry to try again.'
          : 'Download timed out before finishing. You can retry this link.';
      const claimRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Timed Out', progress_pct = 0,
                  reserved_bytes = 0, failure_category = 'transient', next_retry_at = NULL,
                  error_message = ?, internal_error = ?, finished_at = ?
            WHERE id = ?
              AND status IN ('queued', 'downloading', 'splitting')
              AND next_retry_at IS NULL
              AND COALESCE(failure_category, '') != 'live_wait'`
        )
        .bind(timeoutMsg, internalDetail, nowIso, stuck.id)
        .run();
      if (typeof claimRes?.meta?.changes === 'number' && claimRes.meta.changes === 0) continue;
      const safeStuckReserved = Math.max(0, Number(stuck.reserved_bytes || 0));
      if (safeStuckReserved > 0) {
        await releaseReservedQuotaAtomic(db, stuck.user_id, safeStuckReserved).catch(() => {});
      }
      if (stuck.job_type !== 'transcribe') {
        await db
          .prepare(
            `UPDATE spaces SET status = 'failed', error_message = ?, internal_error = ?, updated_at = ?
              WHERE id = ? AND status IN ('queued', 'downloading', 'splitting')`
          )
          .bind(timeoutMsg, internalDetail, nowIso, stuck.space_id)
          .run();
      } else {
        await db
          .prepare(`UPDATE spaces SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'transcribing'`)
          .bind(nowIso, stuck.space_id)
          .run();
      }
      const followups: Promise<unknown>[] = [];
      if (alertsSentThisTick < 2 && budget.used + 2 <= budget.limit) {
        alertsSentThisTick++;
        budget.used += 2;
        followups.push(
          sendFailureAlert(env, {
            category: stuck.job_type === 'transcribe' ? 'transcription' : 'download',
            title: `Stuck ${stuck.job_type} job timed out (${attempts}/${maxAttempts})`,
            message: internalDetail,
            spaceId: stuck.space_id,
            jobId: stuck.id,
            userId: stuck.user_id,
          })
        );
      }
      if (canRetry && autoHealsDispatchedThisTick < 1 && budget.used + 1 <= budget.limit) {
        autoHealsDispatchedThisTick++;
        budget.used += 1;
        followups.push(
          dispatchAutoHealWorkflow(env, {
            jobId: stuck.id,
            spaceId: stuck.space_id,
            jobType: stuck.job_type,
            errorMessage: internalDetail,
          })
        );
      }
      if (followups.length > 0) await Promise.allSettled(followups);
    }
    summary.stuckJobsRecovered = (summary.stuckJobsRecovered || 0) + 1;
  }

  return summary;
}
