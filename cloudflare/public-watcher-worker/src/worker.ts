/**
 * SpacePipe Public Cloud — 10-Minute Zero-Cookie X List Watcher Cron Worker.
 *
 * Strictly isolated to `spacepipe-public-db` and the public Modal ingest worker.
 * Never reads or uses any X cookies or personal SpacePipe resources.
 * Polls enabled watchers only for active users (logged in within the last 60 days),
 * deduplicating syndication list fetches and AudioSpaceById probes across users.
 */
import type { CloudEnv, CloudWatcherRow } from '../../../functions/_shared/cloudTypes';
import { processSelfHealingRetries } from '../../../functions/_shared/cloudRetry';
import { runPublicHealthWatchdog } from '../../../functions/_shared/cloudRollback';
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

async function runScheduledTick(event: ScheduledEventLike, env: PublicWatcherEnv): Promise<void> {
  const origin = (env.PUBLIC_APP_ORIGIN || 'https://spacepipe.app').replace(/\/+$/, '');

  // 1. Every 2 minutes: process live-Space auto-wait checks & scheduled transient retries
  try {
    const retrySummary = await processSelfHealingRetries(env, origin);
    if (
      retrySummary.retriedDownloads ||
      retrySummary.retriedTranscripts ||
      retrySummary.liveSpacesReady ||
      retrySummary.liveSpacesClosed ||
      retrySummary.stuckJobsRecovered
    ) {
      console.log('[public-watcher] self-healing retries:', JSON.stringify(retrySummary));
    }
  } catch (err) {
    console.error('[public-watcher] self-healing retry error:', err);
  }

  // 2. Every 2 minutes: health watchdog + 3-second rollback if configured
  try {
    const health = await runPublicHealthWatchdog(env, origin);
    if (!health.healthy) {
      console.warn('[public-watcher] health watchdog alert:', JSON.stringify(health));
    }
  } catch (err) {
    console.error('[public-watcher] health watchdog error:', err);
  }

  // 3. Every 10 minutes: scan Public X List watchers
  const minute = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
  if (minute % 10 === 0) {
    await runPublicWatcherTick(env);
  }
}

export default {
  async scheduled(event: ScheduledEventLike, env: PublicWatcherEnv, ctx: WorkerCtxLike): Promise<void> {
    ctx.waitUntil(runScheduledTick(event, env));
  },
  async fetch(): Promise<Response> {
    return new Response('SpacePipe zero-cookie public watcher & self-healing scheduler is running.', { status: 200 });
  },
};
