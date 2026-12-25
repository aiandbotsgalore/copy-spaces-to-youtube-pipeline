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

const INACTIVITY_DAYS = 60;
const STUCK_JOB_MINUTES = 120;

interface PublicCleanupEnv extends CloudEnv {
  /** Opt-in toggle; disabled by default so saved cloud audio is kept permanently like transcripts. */
  ENABLE_INACTIVITY_AUDIO_SWEEP?: string;
}

interface ScheduledEventLike {
  scheduledTime: number;
  cron: string;
}

interface WorkerCtxLike {
  waitUntil(promise: Promise<unknown>): void;
}

async function deleteAllUserObjects(r2: NonNullable<CloudEnv['CLOUD_R2']>, userId: string): Promise<void> {
  const prefix = `u/${userId}/`;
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
      const [partsRes, clipsRes] = await Promise.all([
        db.prepare('SELECT r2_key, size_bytes FROM space_parts WHERE space_id = ?').bind(s.id).all<Pick<CloudSpacePartRow, 'r2_key' | 'size_bytes'>>(),
        db.prepare('SELECT r2_key, size_bytes FROM clips WHERE space_id = ?').bind(s.id).all<Pick<CloudClipRow, 'r2_key' | 'size_bytes'>>(),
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
      if (s.transcript_r2_key) keys.push(s.transcript_r2_key);
      if (keys.length > 0) await r2.delete(keys);

      await db.batch([
        db.prepare('DELETE FROM clips WHERE space_id = ?').bind(s.id),
        db.prepare('DELETE FROM space_parts WHERE space_id = ?').bind(s.id),
        db.prepare('DELETE FROM ingest_jobs WHERE space_id = ?').bind(s.id),
        db.prepare('DELETE FROM spaces WHERE id = ?').bind(s.id),
      ]);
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

  // 3a. Stuck ingest jobs (>90 min in queued/downloading/splitting)
  const stuckJobs = await db
    .prepare(
      `SELECT id, user_id, space_id, reserved_bytes
         FROM ingest_jobs
        WHERE status IN ('queued', 'downloading', 'splitting')
          AND created_at < ?
        LIMIT 200`
    )
    .bind(stuckJobCutoffIso)
    .all<Pick<CloudIngestJobRow, 'id' | 'user_id' | 'space_id' | 'reserved_bytes'>>();

  for (const j of stuckJobs.results || []) {
    try {
      await releaseReservedQuotaAtomic(db, j.user_id, j.reserved_bytes || 0);
      await db.batch([
        db
          .prepare(
            `UPDATE ingest_jobs
                SET status = 'failed', stage_label = 'Timed Out', reserved_bytes = 0,
                    error_message = 'Download timed out after 90 minutes. You can retry this link.',
                    finished_at = ?
              WHERE id = ?`
          )
          .bind(nowIso, j.id),
        db
          .prepare(
            `UPDATE spaces
                SET status = 'failed',
                    error_message = 'Download timed out after 90 minutes. You can retry this link.',
                    updated_at = ?
              WHERE id = ? AND status IN ('queued', 'downloading', 'splitting')`
          )
          .bind(nowIso, j.space_id),
      ]);
    } catch (err) {
      console.error(`[public-cleanup] Stuck job cleanup failed for ${j.id}:`, err);
    }
  }

  // 3b. Abandoned pending uploads (>2 hours old) — delete R2 bytes BEFORE expiring row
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
      await r2.delete(up.r2_key);
      await db
        .prepare(`UPDATE pending_uploads SET status = 'expired' WHERE id = ?`)
        .bind(up.id)
        .run();
      await releaseReservedQuotaAtomic(db, up.user_id, up.expected_size_bytes || 0);
    } catch (err) {
      console.error(`[public-cleanup] Expired upload cleanup failed for ${up.id}:`, err);
    }
  }

  // 3c. Prune expired sessions
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowIso).run().catch(() => {});

  // 4. Reconcile global_stats against true SUM of active users
  await reconcileGlobalStats(db);
}

export default {
  async scheduled(_event: ScheduledEventLike, env: CloudEnv, ctx: WorkerCtxLike): Promise<void> {
    ctx.waitUntil(runDailyCleanup(env));
  },
  async fetch(): Promise<Response> {
    return new Response('SpacePipe public cleanup worker is running.', { status: 200 });
  },
};
