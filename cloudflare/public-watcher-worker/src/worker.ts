/**
 * SpacePipe Public Cloud — 10-Minute Zero-Cookie X List Watcher Cron Worker.
 *
 * Strictly isolated to `spacepipe-public-db` and the public Modal ingest worker.
 * Never reads or uses any X cookies or personal SpacePipe resources.
 * Polls enabled watchers for active accounts,
 * deduplicating syndication list fetches and AudioSpaceById probes across users.
 */
import type { CloudEnv, CloudWatcherRow } from '../../../functions/_shared/cloudTypes';
import {
  DEFAULT_TICK_SUBREQUEST_BUDGET,
  processSelfHealingRetries,
  type SubrequestBudget,
} from '../../../functions/_shared/cloudRetry';
import { runPublicHealthWatchdog } from '../../../functions/_shared/cloudRollback';
import { MAX_WATCHER_SUBREQUESTS_PER_TICK, scanWatchersBatch } from '../../../functions/_shared/cloudWatcherCore';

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

async function runPublicWatcherTick(env: PublicWatcherEnv, maxSubrequests: number): Promise<void> {
  if (maxSubrequests < 4) return;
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
  const summary = await scanWatchersBatch(env, watchers, origin, maxSubrequests);
  console.log('[public-watcher] scan complete:', JSON.stringify(summary));
}

async function runScheduledTick(event: ScheduledEventLike, env: PublicWatcherEnv): Promise<void> {
  const origin = (env.PUBLIC_APP_ORIGIN || 'https://spacepipe.app').replace(/\/+$/, '');

  // 1. Every 2 minutes: run health watchdog FIRST so site health & 3s rollback always have guaranteed subrequest headroom
  try {
    const health = await runPublicHealthWatchdog(env, origin);
    if (!health.healthy) {
      console.warn('[public-watcher] health watchdog alert:', JSON.stringify(health));
    }
  } catch (err) {
    console.error('[public-watcher] health watchdog error:', err);
  }

  // Shared budget keeps total external fetch() calls strictly under Cloudflare Workers' 50-subrequest limit
  const tickBudget: SubrequestBudget = { used: 0, limit: DEFAULT_TICK_SUBREQUEST_BUDGET };

  // 2. Every 2 minutes: process live-Space auto-wait checks, transient retries & stuck-job recovery
  try {
    const retrySummary = await processSelfHealingRetries(env, origin, tickBudget);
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

  // 3. Every 10 minutes: scan Public X List watchers using remaining subrequest budget
  const minute = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
  if (minute % 10 === 0) {
    const remainingBudget = Math.min(
      MAX_WATCHER_SUBREQUESTS_PER_TICK,
      Math.max(0, tickBudget.limit - tickBudget.used)
    );
    try {
      await runPublicWatcherTick(env, remainingBudget);
    } catch (err) {
      console.error('[public-watcher] watcher scan error:', err);
    }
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
