/**
 * Standalone daily cleanup Cron Worker for `spacepipe.app` public accounts.
 * Runs at 04:00 UTC daily (Cloudflare Pages cannot run Cron Triggers).
 *
 * Performs 4 idempotent sweeps:
 *   1. 60-day inactivity audio sweep (clears raw Space & clip audio; keeps transcripts forever)
 *   2. Stuck-delete sweep (finishes deleting `status = 'deleting'` spaces & users)
 *   3. Stuck-job (>90 min: queued/downloading/splitting) & abandoned-upload (>2h) sweep
 *   4. Global counter reconciliation (`global_stats` = true SUM across active `users`)
 */
import type {
  CloudClipRow,
  CloudEnv,
  CloudIngestJobRow,
  CloudPendingUploadRow,
  CloudSpacePartRow,
  CloudSpaceRow,
} from '../../../functions/_shared/cloudTypes';
import {
  decrementUsedQuotaAtomic,
  reconcileGlobalStats,
  releaseReservedQuotaAtomic,
} from '../../../functions/_shared/cloudQuota';
import { sendDailySummary, sendFailureAlert } from '../../../functions/_shared/cloudAlerts';

const INACTIVITY_DAYS = 60;
const STUCK_JOB_MINUTES = 120;
const DEFAULT_RUM_SITE_TAG = '9ade4873806245c89f5f5486d7ebe9ae';

interface PublicCleanupEnv extends CloudEnv {
  /** Opt-in toggle; disabled by default so saved cloud audio is kept permanently like transcripts. */
  ENABLE_INACTIVITY_AUDIO_SWEEP?: string;
  /** Optional read-only Cloudflare Analytics API token for including RUM visit counts in the daily digest. */
  CF_ANALYTICS_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_RUM_SITE_TAG?: string;
}

interface ScheduledEventLike {
  scheduledTime: number;
  cron: string;
}

interface WorkerCtxLike {
  waitUntil(promise: Promise<unknown>): void;
}

async function deleteAllUserObjects(r2: NonNullable<CloudEnv['CLOUD_R2']>, userId: string): Promise<void> {
  // Sweep canonical `u/{user_id}/` plus legacy `users/{user_id}/` keys from before the dedupe prefix fix
  for (const prefix of [`u/${userId}/`, `users/${userId}/`]) {
    let cursor: string | undefined;
    do {
      const listed = await r2.list({ prefix, cursor, limit: 500 });
      const keys = listed.objects.map(o => o.key);
      if (keys.length > 0) {
        await r2.delete(keys);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
}

async function runDailyCleanup(env: PublicCleanupEnv): Promise<void> {
  const db = env.CLOUD_DB;
  const r2 = env.CLOUD_R2;
  if (!db || !r2) {
    console.warn('[public-cleanup] Missing CLOUD_DB or CLOUD_R2 binding; skipping.');
    return;
  }

  const nowIso = new Date().toISOString();
  const inactivityCutoffIso = new Date(Date.now() - INACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const stuckJobCutoffIso = new Date(Date.now() - STUCK_JOB_MINUTES * 60 * 1000).toISOString();

  // 1. Optional inactivity audio sweep (disabled by default so cloud audio stays saved permanently)
  const inactiveUsers =
    env.ENABLE_INACTIVITY_AUDIO_SWEEP === 'true'
      ? await db
          .prepare(
            `SELECT id FROM users
              WHERE status = 'active'
                AND last_login_at < ?
                AND storage_bytes_used > 0`
          )
          .bind(inactivityCutoffIso)
          .all<{ id: string }>()
      : { results: [] as Array<{ id: string }> };

  for (const u of inactiveUsers.results || []) {
    try {
      const [partsRes, clipsRes] = await Promise.all([
        db
          .prepare(
            `SELECT p.id, p.space_id, p.r2_key, p.size_bytes
               FROM space_parts p
               JOIN spaces s ON s.id = p.space_id
              WHERE s.user_id = ? AND s.audio_cleared_at IS NULL`
          )
          .bind(u.id)
          .all<Pick<CloudSpacePartRow, 'id' | 'space_id' | 'r2_key' | 'size_bytes'>>(),
        db
          .prepare(
            `SELECT id, r2_key, size_bytes
               FROM clips
              WHERE user_id = ? AND audio_cleared_at IS NULL`
          )
          .bind(u.id)
          .all<Pick<CloudClipRow, 'id' | 'r2_key' | 'size_bytes'>>(),
      ]);

      const keysToDelete: string[] = [];
      let freedBytes = 0;

      for (const p of partsRes.results || []) {
        if (p.r2_key) keysToDelete.push(p.r2_key);
        freedBytes += Math.max(0, p.size_bytes || 0);
      }
      for (const c of clipsRes.results || []) {
        if (c.r2_key) keysToDelete.push(c.r2_key);
        freedBytes += Math.max(0, c.size_bytes || 0);
      }

      if (keysToDelete.length > 0) {
        for (let i = 0; i < keysToDelete.length; i += 500) {
          await r2.delete(keysToDelete.slice(i, i + 500));
        }
      }

      await db.batch([
        db
          .prepare(
            `UPDATE space_parts SET size_bytes = 0
              WHERE space_id IN (SELECT id FROM spaces WHERE user_id = ? AND audio_cleared_at IS NULL)`
          )
          .bind(u.id),
        db
          .prepare(
            `UPDATE spaces
                SET audio_cleared_at = ?, total_bytes = 0, updated_at = ?
              WHERE user_id = ? AND audio_cleared_at IS NULL`
          )
          .bind(nowIso, nowIso, u.id),
        db
          .prepare(
            `UPDATE clips
                SET audio_cleared_at = ?, size_bytes = 0
              WHERE user_id = ? AND audio_cleared_at IS NULL`
          )
          .bind(nowIso, u.id),
      ]);

      if (freedBytes > 0) {
        await decrementUsedQuotaAtomic(db, u.id, freedBytes);
      }
    } catch (err) {
      console.error(`[public-cleanup] Inactivity sweep failed for user ${u.id}:`, err);
    }
  }

  // 2. Stuck-delete sweep for spaces and users stuck in `status = 'deleting'`
  const deletingSpaces = await db
    .prepare(`SELECT id, user_id, transcript_r2_key FROM spaces WHERE status = 'deleting' LIMIT 100`)
    .all<Pick<CloudSpaceRow, 'id' | 'user_id' | 'transcript_r2_key'>>();

  for (const s of deletingSpaces.results || []) {
    try {
      const [partsRes, clipsRes, reservedRow] = await Promise.all([
        db.prepare('SELECT r2_key, size_bytes FROM space_parts WHERE space_id = ?').bind(s.id).all<Pick<CloudSpacePartRow, 'r2_key' | 'size_bytes'>>(),
        db.prepare('SELECT r2_key, size_bytes FROM clips WHERE space_id = ?').bind(s.id).all<Pick<CloudClipRow, 'r2_key' | 'size_bytes'>>(),
        db.prepare('SELECT COALESCE(SUM(reserved_bytes), 0) AS total_reserved FROM ingest_jobs WHERE space_id = ?').bind(s.id).first<{ total_reserved: number }>(),
      ]);
      const keys: string[] = [];
      let freed = 0;
      for (const p of partsRes.results || []) {
        if (p.r2_key) keys.push(p.r2_key);
        freed += Math.max(0, p.size_bytes || 0);
      }
      for (const c of clipsRes.results || []) {
        if (c.r2_key) keys.push(c.r2_key);
        freed += Math.max(0, c.size_bytes || 0);
      }
      if (s.transcript_r2_key) {
        keys.push(s.transcript_r2_key);
        keys.push(`${s.transcript_r2_key}.search.json`);
      }
      for (let i = 0; i < keys.length; i += 500) {
        await r2.delete(keys.slice(i, i + 500));
      }

      const reservedToRefund = Math.max(0, Math.floor(Number(reservedRow?.total_reserved || 0)));
      const batchRes = await db.batch([
        db.prepare('DELETE FROM clips WHERE space_id = ?').bind(s.id),
        db.prepare('DELETE FROM space_parts WHERE space_id = ?').bind(s.id),
        db.prepare('DELETE FROM ingest_jobs WHERE space_id = ?').bind(s.id),
        db.prepare('DELETE FROM spaces WHERE id = ?').bind(s.id),
      ]);
      const deletedSpaceChanges = batchRes[3]?.meta?.changes;
      if (typeof deletedSpaceChanges === 'number' && deletedSpaceChanges === 0) {
        continue;
      }
      if (reservedToRefund > 0) await releaseReservedQuotaAtomic(db, s.user_id, reservedToRefund);
      if (freed > 0) await decrementUsedQuotaAtomic(db, s.user_id, freed);
    } catch (err) {
      console.error(`[public-cleanup] Stuck space delete failed for ${s.id}:`, err);
    }
  }

  const deletingUsers = await db
    .prepare(`SELECT id FROM users WHERE status = 'deleting' LIMIT 50`)
    .all<{ id: string }>();

  for (const u of deletingUsers.results || []) {
    try {
      await deleteAllUserObjects(r2, u.id);
      await db.prepare('DELETE FROM users WHERE id = ?').bind(u.id).run();
    } catch (err) {
      console.error(`[public-cleanup] Stuck user delete failed for ${u.id}:`, err);
    }
  }

  // 3a. Stuck ingest jobs (>120 min since started_at/created_at), excluding live_wait and pending retries
  const stuckJobs = await db
    .prepare(
      `SELECT id, user_id, space_id, job_type, reserved_bytes
         FROM ingest_jobs
        WHERE status IN ('queued', 'downloading', 'splitting')
          AND COALESCE(failure_category, '') != 'live_wait'
          AND next_retry_at IS NULL
          AND COALESCE(started_at, created_at) < ?
        LIMIT 200`
    )
    .bind(stuckJobCutoffIso)
    .all<Pick<CloudIngestJobRow, 'id' | 'user_id' | 'space_id' | 'job_type' | 'reserved_bytes'>>();

  let stuckTimedOutCount = 0;
  for (const j of stuckJobs.results || []) {
    try {
      const timeoutMsg =
        j.job_type === 'transcribe'
          ? 'Transcription timed out before finishing. Click Retry to try again.'
          : 'Download timed out after 120 minutes. You can retry this link.';
      // Claim the still-stuck job first so we never overwrite a job that just finished or double-release quota
      const claimJobRes = await db
        .prepare(
          `UPDATE ingest_jobs
              SET status = 'failed', stage_label = 'Timed Out', reserved_bytes = 0,
                  error_message = ?,
                  finished_at = ?
            WHERE id = ?
              AND status IN ('queued', 'downloading', 'splitting')
              AND COALESCE(failure_category, '') != 'live_wait'
              AND next_retry_at IS NULL`
        )
        .bind(timeoutMsg, nowIso, j.id)
        .run();
      if (typeof claimJobRes.meta?.changes === 'number' && claimJobRes.meta.changes === 0) {
        continue;
      }

      if ((j.reserved_bytes || 0) > 0) {
        await releaseReservedQuotaAtomic(db, j.user_id, j.reserved_bytes || 0);
      }
      if (j.job_type !== 'transcribe') {
        await db
          .prepare(
            `UPDATE spaces
                SET status = 'failed',
                    error_message = ?,
                    updated_at = ?
              WHERE id = ? AND status IN ('queued', 'downloading', 'splitting')`
          )
          .bind(timeoutMsg, nowIso, j.space_id)
          .run();
      } else {
        await db
          .prepare(
            `UPDATE spaces
                SET status = 'ready',
                    updated_at = ?
              WHERE id = ? AND status = 'transcribing'`
          )
          .bind(nowIso, j.space_id)
          .run();
      }
      stuckTimedOutCount++;
    } catch (err) {
      console.error(`[public-cleanup] Stuck job cleanup failed for ${j.id}:`, err);
    }
  }
  if (stuckTimedOutCount > 0) {
    await sendFailureAlert(env, {
      category: 'cleanup',
      severity: 'warning',
      title: `${stuckTimedOutCount} stuck job(s) timed out`,
      message: `Daily cleanup marked ${stuckTimedOutCount} stuck job(s) older than ${STUCK_JOB_MINUTES} minutes as failed.`,
      extra: { timedOutJobs: stuckTimedOutCount },
    });
  }

  // 3b. Abandoned pending uploads (>2 hours old) — claim row first so we never race with complete-upload
  const expiredUploads = await db
    .prepare(
      `SELECT id, user_id, r2_key, expected_size_bytes
         FROM pending_uploads
        WHERE status = 'pending' AND expires_at < ?
        LIMIT 200`
    )
    .bind(nowIso)
    .all<Pick<CloudPendingUploadRow, 'id' | 'user_id' | 'r2_key' | 'expected_size_bytes'>>();

  for (const up of expiredUploads.results || []) {
    try {
      const expireRes = await db
        .prepare(`UPDATE pending_uploads SET status = 'expired' WHERE id = ? AND status = 'pending'`)
        .bind(up.id)
        .run();
      if (typeof expireRes.meta?.changes === 'number' && expireRes.meta.changes === 0) {
        continue;
      }
      try {
        await r2.delete(up.r2_key);
      } catch (delErr) {
        // Revert so the next daily run retries deleting the orphaned R2 object before refunding quota
        await db
          .prepare(`UPDATE pending_uploads SET status = 'pending' WHERE id = ? AND status = 'expired'`)
          .bind(up.id)
          .run()
          .catch(() => {});
        throw delErr;
      }
      await releaseReservedQuotaAtomic(db, up.user_id, up.expected_size_bytes || 0);
    } catch (err) {
      console.error(`[public-cleanup] Expired upload cleanup failed for ${up.id}:`, err);
    }
  }

  // 3c. Prune expired sessions
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowIso).run().catch(() => {});

  // 4. Reconcile global_stats against true SUM of active users
  await reconcileGlobalStats(db);

  // 5. Send daily summary digest (if Discord webhook or Resend email is configured)
  try {
    const dayAgoIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const summaryRow = await db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM users WHERE status = 'active') AS total_users,
          (SELECT COUNT(*) FROM users WHERE status = 'active' AND created_at >= ?) AS new_users,
          (SELECT COUNT(*) FROM spaces WHERE status != 'deleting') AS total_spaces,
          (SELECT COUNT(*) FROM spaces WHERE status != 'deleting' AND created_at >= ?) AS new_spaces,
          (SELECT COUNT(*) FROM ingest_jobs WHERE job_type = 'transcribe' AND status = 'ready' AND created_at >= ?) AS transcripts_24h,
          (SELECT COUNT(*) FROM ingest_jobs WHERE status = 'failed' AND created_at >= ?) AS failed_24h,
          (SELECT COALESCE(SUM(storage_bytes_used), 0) FROM users WHERE status = 'active') AS total_storage_bytes`
      )
      .bind(dayAgoIso, dayAgoIso, dayAgoIso, dayAgoIso)
      .first<{
        total_users: number;
        new_users: number;
        total_spaces: number;
        new_spaces: number;
        transcripts_24h: number;
        failed_24h: number;
        total_storage_bytes: number;
      }>();

    let visits: number | null = null;
    let pageViews: number | null = null;
    if (env.CF_ANALYTICS_API_TOKEN && env.CF_ACCOUNT_ID) {
      const rumController = new AbortController();
      const rumTimer = setTimeout(() => rumController.abort(), 8000);
      try {
        const rumRes = await fetch('https://api.cloudflare.com/client/v4/graphql', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.CF_ANALYTICS_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query: `query($a:string!,$s:string!,$g:Time!,$l:Time!){viewer{accounts(filter:{accountTag:$a}){rumPageloadEventsAdaptiveGroups(limit:1,filter:{datetime_geq:$g,datetime_leq:$l,siteTag:$s}){count sum{visits}}}}}`,
            variables: {
              a: env.CF_ACCOUNT_ID,
              s: env.CF_RUM_SITE_TAG || DEFAULT_RUM_SITE_TAG,
              g: dayAgoIso,
              l: nowIso,
            },
          }),
          signal: rumController.signal,
        });
        if (rumRes.ok) {
          const json = (await rumRes.json().catch(() => null)) as {
            data?: {
              viewer?: {
                accounts?: Array<{
                  rumPageloadEventsAdaptiveGroups?: Array<{
                    count?: number;
                    sum?: { visits?: number };
                  }>;
                }>;
              };
            };
          } | null;
          const row = json?.data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups?.[0];
          if (row) {
            const rawVisits = Number(row.sum?.visits ?? 0);
            const rawViews = Number(row.count ?? 0);
            visits = Number.isFinite(rawVisits) ? rawVisits : 0;
            pageViews = Number.isFinite(rawViews) ? rawViews : 0;
          }
        } else {
          await rumRes.body?.cancel().catch(() => {});
        }
      } catch {
        // Optional RUM telemetry failure should never break the daily summary
      } finally {
        clearTimeout(rumTimer);
      }
    }

    await sendDailySummary(env, {
      windowLabel: 'Last 24 hours',
      visits,
      pageViews,
      newUsers: Number(summaryRow?.new_users || 0),
      totalUsers: Number(summaryRow?.total_users || 0),
      newSpaces: Number(summaryRow?.new_spaces || 0),
      totalSpaces: Number(summaryRow?.total_spaces || 0),
      transcriptionsCompleted: Number(summaryRow?.transcripts_24h || 0),
      failedJobs: Number(summaryRow?.failed_24h || 0),
      totalStorageBytes: Number(summaryRow?.total_storage_bytes || 0),
    });
  } catch (err) {
    console.error('[public-cleanup] Daily summary failed:', err);
  }
}

export default {
  async scheduled(_event: ScheduledEventLike, env: CloudEnv, ctx: WorkerCtxLike): Promise<void> {
    ctx.waitUntil(runDailyCleanup(env));
  },
  async fetch(): Promise<Response> {
    return new Response('SpacePipe public cleanup worker is running.', { status: 200 });
  },
};
