/**
 * Shared Cloud GPU Transcription dispatcher (unlimited per-user concurrency & hours).
 */
import { signHmacSha256 } from './cloudCrypto';
import { redactAlertText, sendFailureAlert } from './cloudAlerts';
import { isDeduplicatablePublicSourceId, tryCloneTranscriptFromCache } from './cloudDedupe';
import type { CloudEnv, CloudSpacePartRow, CloudSpaceRow } from './cloudTypes';

export const DAILY_TRANSCRIBE_LIMIT_SECONDS = Number.MAX_SAFE_INTEGER;
const TRANSCRIBE_DISPATCH_TIMEOUT_MS = 15_000;

function safeNonNegativeDuration(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

export interface EnqueueTranscribeResult {
  ok: boolean;
  jobId?: string;
  cloned?: boolean;
  reason?: string;
  message: string;
  remainingSecondsToday?: number;
}

export async function enqueueCloudTranscription(params: {
  env: CloudEnv;
  origin: string;
  userId: string;
  space: Pick<CloudSpaceRow, 'id' | 'duration_sec' | 'status' | 'audio_cleared_at'> & {
    source_id?: string | null;
  };
  parts: Array<Pick<CloudSpacePartRow, 'part_number' | 'r2_key' | 'start_sec' | 'duration_sec'>>;
}): Promise<EnqueueTranscribeResult> {
  const { env, origin, userId, space, parts } = params;
  const db = env.CLOUD_DB;
  const workerUrl = env.INGEST_WORKER_URL?.trim();
  const workerSecret = env.INGEST_WORKER_SECRET?.trim();

  if (!db || !workerUrl || !workerSecret) {
    return { ok: false, reason: 'not_configured', message: 'Cloud transcription is not configured yet.' };
  }
  if (space.status !== 'ready' || space.audio_cleared_at || parts.length === 0) {
    return { ok: false, reason: 'no_audio', message: 'Audio must be ready before transcribing.' };
  }

  const existingSpaceJob = await db
    .prepare(
      `SELECT id FROM ingest_jobs
        WHERE user_id = ? AND space_id = ? AND job_type = 'transcribe'
          AND status IN ('queued', 'downloading', 'splitting')
        LIMIT 1`
    )
    .bind(userId, space.id)
    .first<{ id: string }>();

  if (existingSpaceJob) {
    return {
      ok: true,
      jobId: existingSpaceJob.id,
      reason: 'already_running',
      message: 'Transcription is already running for this Space.',
    };
  }

  // Zero-GPU shortcut: if another user already transcribed this exact public Space ID,
  // copy a sanitized neutral transcript straight from R2 instead of running Modal GPU.
  if (env.CLOUD_R2) {
    let sourceId = space.source_id;
    if (sourceId === undefined) {
      const row = await db
        .prepare('SELECT source_id FROM spaces WHERE id = ? AND user_id = ? LIMIT 1')
        .bind(space.id, userId)
        .first<{ source_id: string | null }>();
      sourceId = row?.source_id ?? null;
    }
    if (isDeduplicatablePublicSourceId(sourceId)) {
      const cached = await tryCloneTranscriptFromCache({
        env,
        userId,
        spaceId: space.id,
        sourceId,
      });
      if (cached.cloned) {
        return {
          ok: true,
          jobId: cached.jobId,
          cloned: true,
          remainingSecondsToday: DAILY_TRANSCRIBE_LIMIT_SECONDS,
          message: 'Transcript ready instantly from cloud cache!',
        };
      }
    }
  }

  const partsTotalDuration = parts.reduce((sum, p) => sum + safeNonNegativeDuration(p.duration_sec), 0);
  const spaceDuration = safeNonNegativeDuration(space.duration_sec);
  const estDuration = Math.max(60, Math.round(spaceDuration || partsTotalDuration));

  const jobId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO ingest_jobs (
         id, user_id, space_id, job_type, status, stage_label, progress_pct,
         reserved_bytes, audio_duration_sec, attempts, started_at, created_at
       ) VALUES (?, ?, ?, 'transcribe', 'queued', 'Queued for transcription', 5, 0, ?, 1, ?, ?)`
    )
    .bind(jobId, userId, space.id, estDuration, nowIso, nowIso)
    .run();

  const transcribeEndpoint = `${workerUrl.replace(/\/+$/, '')}/transcribe`;
  const payload = {
    job_id: jobId,
    space_id: space.id,
    user_id: userId,
    callback_url: `${origin}/api/cloud/internal/job-callback`,
    parts: [...parts]
      .sort((a, b) => a.part_number - b.part_number)
      .map(p => ({
        part_number: p.part_number,
        r2_key: p.r2_key,
        start_sec: safeNonNegativeDuration(p.start_sec),
        duration_sec: safeNonNegativeDuration(p.duration_sec),
      })),
  };
  const rawPayload = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256(workerSecret, ts, rawPayload);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TRANSCRIBE_DISPATCH_TIMEOUT_MS);
  try {
    const res = await fetch(transcribeEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SpacePipe-Timestamp': ts,
        'X-SpacePipe-Signature': `sha256=${sig}`,
      },
      body: rawPayload,
      signal: controller.signal,
    });
    await res.body?.cancel?.().catch(() => {});
    if (!res.ok && res.status !== 202) {
      throw new Error(`HTTP ${res.status}`);
    }
    return {
      ok: true,
      jobId,
      remainingSecondsToday: DAILY_TRANSCRIBE_LIMIT_SECONDS,
      message: 'Transcription with speaker labels started! It will appear in Transcripts automatically.',
    };
  } catch (err) {
    const rawMsg =
      (err as Error)?.name === 'AbortError'
        ? `Transcription service timed out after ${TRANSCRIBE_DISPATCH_TIMEOUT_MS / 1000}s.`
        : (err as Error)?.message || 'Could not reach the transcription service.';
    const detail = redactAlertText(rawMsg, 600);
    const retryAtIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'queued', stage_label = 'Retrying transcription automatically…',
                failure_category = 'transient', next_retry_at = ?, internal_error = ?
          WHERE id = ? AND status NOT IN ('ready', 'failed')`
      )
      .bind(retryAtIso, detail, jobId)
      .run();
    await sendFailureAlert(env, {
      category: 'transcription',
      severity: 'warning',
      title: 'Transcription dispatch delayed — auto-retry scheduled',
      message: detail,
      spaceId: space.id,
      jobId,
      userId,
    });
    return {
      ok: true,
      jobId,
      remainingSecondsToday: DAILY_TRANSCRIBE_LIMIT_SECONDS,
      message: 'Transcription queued — retrying automatically in the background.',
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
