/**
 * GET /api/health
 * Lightweight public health check used by the 2-minute Cloudflare watchdog,
 * preview smoke tests, and post-deploy verification.
 */
import { jsonResponse } from '../_shared/cloudAuth';
import type { CloudEnv, PagesEventContext } from '../_shared/cloudTypes';

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2Present = Boolean(context.env.CLOUD_R2);
  let dbOk = false;
  let recentFailures15m = 0;

  if (db) {
    try {
      await db.prepare('SELECT 1 AS ok').first();
      dbOk = true;
      const sinceIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM ingest_jobs
            WHERE status = 'failed'
              AND COALESCE(failure_category, 'transient') = 'transient'
              AND finished_at >= ?`
        )
        .bind(sinceIso)
        .first<{ cnt: number }>();
      recentFailures15m = Number(row?.cnt || 0);
    } catch {
      dbOk = false;
    }
  }

  const healthy = dbOk && r2Present;
  return jsonResponse(
    {
      ok: healthy,
      db: dbOk,
      r2: r2Present,
      recentFailures15m,
      checkedAt: new Date().toISOString(),
    },
    healthy ? 200 : 503
  );
};
