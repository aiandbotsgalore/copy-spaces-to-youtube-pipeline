/**
 * SpacePipe Public Cloud — 10-Minute Zero-Cookie X List Watcher Cron Worker.
 *
 * Strictly isolated to `spacepipe-public-db` and the public Modal ingest worker.
 * Never reads or uses any X cookies or personal SpacePipe resources.
 * Polls enabled watchers only for active users (logged in within the last 60 days),
 * deduplicating syndication list fetches and AudioSpaceById probes across users.
 */
import type { CloudEnv, CloudWatcherRow } from '../../../functions/_shared/cloudTypes';
import { scanWatchersBatch } from '../../../functions/_shared/cloudWatcherCore';

interface PublicWatcherEnv extends CloudEnv {
  PUBLIC_APP_ORIGIN?: string;
}

interface ScheduledEventLike {
  scheduledTime: number;
  cron: string;
}

interface WorkerCtxLike {
  waitUntil(promise: Promise<unknown>): void;
}

async function runPublicWatcherTick(env: PublicWatcherEnv): Promise<void> {
  const db = env.CLOUD_DB;
  if (!db) {
    console.warn('[public-watcher] Missing CLOUD_DB binding; skipping.');
    return;
  }

  const activeCutoffIso = new Date(Date.now() - 3650 * 24 * 60 * 60 * 1000).toISOString();
  const res = await db
    .prepare(
      `SELECT w.*
         FROM cloud_watchers w
         JOIN users u ON u.id = w.user_id
        WHERE w.enabled = 1
          AND u.status = 'active'
          AND u.last_login_at >= ?
        ORDER BY COALESCE(w.last_checked_at, '') ASC
        LIMIT 500`
    )
    .bind(activeCutoffIso)
    .all<CloudWatcherRow>();

  const watchers = res.results || [];
  if (watchers.length === 0) return;

  const origin = (env.PUBLIC_APP_ORIGIN || 'https://spacepipe.app').replace(/\/+$/, '');
  const summary = await scanWatchersBatch(env, watchers, origin);
  console.log('[public-watcher] scan complete:', JSON.stringify(summary));
}

export default {
  async scheduled(_event: ScheduledEventLike, env: PublicWatcherEnv, ctx: WorkerCtxLike): Promise<void> {
    ctx.waitUntil(runPublicWatcherTick(env));
  },
  async fetch(): Promise<Response> {
    return new Response('SpacePipe zero-cookie public watcher is running.', { status: 200 });
  },
};
