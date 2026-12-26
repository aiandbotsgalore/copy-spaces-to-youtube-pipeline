/**
 * Local-only admin analytics middleware for SpacePipe Studio (`http://localhost:5000`).
 * Never bundled or exposed on `spacepipe.app`.
 *
 * Queries:
 *   1. Cloudflare Web Analytics GraphQL API (visits, page views, daily trend, top paths, countries, devices, referrers)
 *   2. Cloudflare D1 (`spacepipe-public-db`) for signed-up users, saved Spaces, storage used, and recent failed jobs
 *   3. Optional test trigger for sending the daily summary to Discord / Resend email
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  formatDailySummaryText,
  sendDailySummary,
  type DailySummaryMetrics,
} from '../functions/_shared/cloudAlerts';
import { signHmacSha256 } from '../functions/_shared/cloudCrypto';
import { LIVE_WAIT_MAX_HOURS, LIVE_WAIT_POLL_MINUTES } from '../functions/_shared/cloudRetry';
import { probeSpaceZeroCookie } from '../functions/_shared/cloudWatcherCore';

const DEFAULT_RUM_SITE_TAG = '9ade4873806245c89f5f5486d7ebe9ae';

export interface SiteAnalyticsResponse {
  ok: boolean;
  days: number;
  generatedAt: string;
  rumConfigured: boolean;
  d1Configured: boolean;
  rumError?: string;
  d1Error?: string;
  traffic: {
    visits: number;
    pageViews: number;
    daily: Array<{ date: string; visits: number; pageViews: number }>;
    topPaths: Array<{ path: string; visits: number; pageViews: number }>;
    topCountries: Array<{ country: string; visits: number }>;
    devices: Array<{ device: string; visits: number }>;
    referrers: Array<{ host: string; visits: number }>;
  };
  cloud: {
    totalUsers: number;
    newUsers: number;
    activeUsers7d: number;
    totalSpaces: number;
    newSpaces: number;
    readySpaces: number;
    inFlightJobs: number;
    transcriptionsCompleted: number;
    failedJobsWindow: number;
    totalFailedJobs: number;
    pendingRetriesCount: number;
    liveWaitCount: number;
    totalStorageBytes: number;
    recentUsers: Array<{
      id: string;
      displayName: string;
      email: string;
      spaceCount: number;
      storageBytes: number;
      createdAt: string;
      lastLoginAt: string;
    }>;
    recentFailedJobs: Array<{
      id: string;
      jobType: string;
      spaceId: string;
      spaceTitle: string;
      errorMessage: string;
      failureCategory: string;
      retryable: boolean;
      createdAt: string;
    }>;
  };
  alertsConfigured: {
    discord: boolean;
    email: boolean;
  };
  digestPreview: string;
}

function isLoopback(addr?: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function loadMergedEnvFiles(rootDir: string): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const rel of ['.env', '.env.local', '.env.public-cloud.local']) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    try {
      const lines = fs.readFileSync(full, 'utf-8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed
          .slice(eq + 1)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (key && val) merged[key] = val;
      }
    } catch {}
  }
  for (const key of [
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'PUBLIC_D1_DATABASE_ID',
    'CLOUDFLARE_RUM_SITE_TAG',
    'ALERT_DISCORD_WEBHOOK_URL',
    'RESEND_API_KEY',
    'ALERT_EMAIL_TO',
    'ALERT_EMAIL_FROM',
    'INGEST_WORKER_URL',
    'INGEST_WORKER_SECRET',
  ]) {
    if (process.env[key]) merged[key] = String(process.env[key]);
  }
  return merged;
}

async function queryCloudflareRum(
  token: string,
  accountId: string,
  siteTag: string,
  days: number,
  fetchImpl: typeof fetch = fetch
): Promise<{
  ok: boolean;
  error?: string;
  traffic: SiteAnalyticsResponse['traffic'];
}> {
  const empty: SiteAnalyticsResponse['traffic'] = {
    visits: 0,
    pageViews: 0,
    daily: [],
    topPaths: [],
    topCountries: [],
    devices: [],
    referrers: [],
  };

  const now = new Date();
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const until = now.toISOString();

  const query = `
    query($accountTag: string!, $siteTag: string!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          totals: rumPageloadEventsAdaptiveGroups(
            limit: 1
            filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }
          ) {
            count
            sum { visits }
          }
          byDate: rumPageloadEventsAdaptiveGroups(
            limit: 60
            orderBy: [date_ASC]
            filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }
          ) {
            dimensions { date }
            count
            sum { visits }
          }
          byPath: rumPageloadEventsAdaptiveGroups(
            limit: 10
            orderBy: [sum_visits_DESC]
            filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }
          ) {
            dimensions { requestPath }
            count
            sum { visits }
          }
          byCountry: rumPageloadEventsAdaptiveGroups(
            limit: 8
            orderBy: [sum_visits_DESC]
            filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }
          ) {
            dimensions { countryName }
            sum { visits }
          }
          byDevice: rumPageloadEventsAdaptiveGroups(
            limit: 6
            orderBy: [sum_visits_DESC]
            filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }
          ) {
            dimensions { deviceType }
            sum { visits }
          }
          byReferer: rumPageloadEventsAdaptiveGroups(
            limit: 8
            orderBy: [sum_visits_DESC]
            filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }
          ) {
            dimensions { refererHost }
            sum { visits }
          }
        }
      }
    }
  `;

  try {
    const res = await fetchImpl('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: { accountTag: accountId, siteTag, since, until },
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `Cloudflare Analytics API returned HTTP ${res.status}`, traffic: empty };
    }
    const json = (await res.json()) as any;
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      return {
        ok: false,
        error: String(json.errors[0]?.message || 'Cloudflare GraphQL error'),
        traffic: empty,
      };
    }
    const acct = json?.data?.viewer?.accounts?.[0];
    if (!acct) return { ok: true, traffic: empty };

    const totalRow = acct.totals?.[0];
    const visits = Number(totalRow?.sum?.visits || 0);
    const pageViews = Number(totalRow?.count || 0);

    const daily = (acct.byDate || []).map((r: any) => ({
      date: String(r?.dimensions?.date || ''),
      visits: Number(r?.sum?.visits || 0),
      pageViews: Number(r?.count || 0),
    }));

    const topPaths = (acct.byPath || []).map((r: any) => ({
      path: String(r?.dimensions?.requestPath || '/'),
      visits: Number(r?.sum?.visits || 0),
      pageViews: Number(r?.count || 0),
    }));

    const topCountries = (acct.byCountry || [])
      .map((r: any) => ({
        country: String(r?.dimensions?.countryName || 'Unknown'),
        visits: Number(r?.sum?.visits || 0),
      }))
      .filter((c: { visits: number }) => c.visits > 0);

    const devices = (acct.byDevice || [])
      .map((r: any) => ({
        device: String(r?.dimensions?.deviceType || 'unknown'),
        visits: Number(r?.sum?.visits || 0),
      }))
      .filter((d: { visits: number }) => d.visits > 0);

    const referrers = (acct.byReferer || [])
      .map((r: any) => ({
        host: String(r?.dimensions?.refererHost || '').trim() || 'Direct / Bookmark',
        visits: Number(r?.sum?.visits || 0),
      }))
      .filter((r: { visits: number }) => r.visits > 0);

    return {
      ok: true,
      traffic: { visits, pageViews, daily, topPaths, topCountries, devices, referrers },
    };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error)?.message || 'Could not reach Cloudflare Analytics API.',
      traffic: empty,
    };
  }
}

async function runD1Query(
  token: string,
  accountId: string,
  databaseId: string,
  sql: string,
  params: unknown[] = [],
  fetchImpl: typeof fetch = fetch
): Promise<any[]> {
  const res = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    }
  );
  if (!res.ok) throw new Error(`D1 API returned HTTP ${res.status}`);
  const data = (await res.json()) as any;
  if (data?.success === false) {
    throw new Error(data?.errors?.[0]?.message || 'D1 query failed');
  }
  return data?.result?.[0]?.results || [];
}

async function queryPublicD1Stats(
  token: string,
  accountId: string,
  databaseId: string,
  days: number,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string; cloud: SiteAnalyticsResponse['cloud'] }> {
  const empty: SiteAnalyticsResponse['cloud'] = {
    totalUsers: 0,
    newUsers: 0,
    activeUsers7d: 0,
    totalSpaces: 0,
    newSpaces: 0,
    readySpaces: 0,
    inFlightJobs: 0,
    transcriptionsCompleted: 0,
    failedJobsWindow: 0,
    totalFailedJobs: 0,
    pendingRetriesCount: 0,
    liveWaitCount: 0,
    totalStorageBytes: 0,
    recentUsers: [],
    recentFailedJobs: [],
  };

  const windowSince = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  try {
    const [summaryRows, userRows, failedRows] = await Promise.all([
      runD1Query(
        token,
        accountId,
        databaseId,
        `SELECT
          (SELECT COUNT(*) FROM users WHERE status = 'active') AS total_users,
          (SELECT COUNT(*) FROM users WHERE status = 'active' AND created_at >= ?) AS new_users,
          (SELECT COUNT(*) FROM users WHERE status = 'active' AND last_login_at >= ?) AS active_users_7d,
          (SELECT COUNT(*) FROM spaces WHERE status != 'deleting') AS total_spaces,
          (SELECT COUNT(*) FROM spaces WHERE status != 'deleting' AND created_at >= ?) AS new_spaces,
          (SELECT COUNT(*) FROM spaces WHERE status = 'ready') AS ready_spaces,
          (SELECT COUNT(*) FROM ingest_jobs WHERE status IN ('queued', 'downloading', 'splitting')) AS in_flight_jobs,
          (SELECT COUNT(*) FROM ingest_jobs WHERE job_type = 'transcribe' AND status = 'ready' AND created_at >= ?) AS transcripts_window,
          (SELECT COUNT(*) FROM ingest_jobs WHERE status = 'failed' AND created_at >= ?) AS failed_window,
          (SELECT COUNT(*) FROM ingest_jobs WHERE status = 'failed') AS total_failed,
          (SELECT COUNT(*) FROM ingest_jobs WHERE status = 'queued' AND failure_category = 'transient' AND next_retry_at IS NOT NULL) AS pending_retries,
          (SELECT COUNT(*) FROM ingest_jobs WHERE status = 'queued' AND failure_category = 'live_wait') AS live_waits,
          (SELECT COALESCE(SUM(storage_bytes_used), 0) FROM users WHERE status = 'active') AS total_storage_bytes`,
        [windowSince, sevenDaysAgo, windowSince, windowSince, windowSince],
        fetchImpl
      ),
      runD1Query(
        token,
        accountId,
        databaseId,
        `SELECT
           u.id, u.display_name, u.email, u.storage_bytes_used, u.created_at, u.last_login_at,
           (SELECT COUNT(*) FROM spaces s WHERE s.user_id = u.id AND s.status != 'deleting') AS space_count
         FROM users u
         WHERE u.status = 'active'
         ORDER BY u.last_login_at DESC
         LIMIT 20`,
        [],
        fetchImpl
      ),
      runD1Query(
        token,
        accountId,
        databaseId,
        `SELECT
           j.id, j.job_type, j.space_id,
           COALESCE(s.title, 'Space') AS space_title,
           COALESCE(j.internal_error, j.error_message, 'Unknown error') AS error_message,
           COALESCE(j.failure_category, 'transient') AS failure_category,
           s.status AS space_status,
           s.transcript_r2_key IS NOT NULL AS space_has_tr,
           (SELECT COUNT(*) FROM space_parts p WHERE p.space_id = j.space_id) AS part_count,
           j.created_at
         FROM ingest_jobs j
         LEFT JOIN spaces s ON s.id = j.space_id
         WHERE j.status = 'failed'
         ORDER BY j.created_at DESC
         LIMIT 20`,
        [],
        fetchImpl
      ),
    ]);

    const s = summaryRows[0] || {};
    return {
      ok: true,
      cloud: {
        totalUsers: Number(s.total_users || 0),
        newUsers: Number(s.new_users || 0),
        activeUsers7d: Number(s.active_users_7d || 0),
        totalSpaces: Number(s.total_spaces || 0),
        newSpaces: Number(s.new_spaces || 0),
        readySpaces: Number(s.ready_spaces || 0),
        inFlightJobs: Number(s.in_flight_jobs || 0),
        transcriptionsCompleted: Number(s.transcripts_window || 0),
        failedJobsWindow: Number(s.failed_window || 0),
        totalFailedJobs: Number(s.total_failed || 0),
        pendingRetriesCount: Number(s.pending_retries || 0),
        liveWaitCount: Number(s.live_waits || 0),
        totalStorageBytes: Number(s.total_storage_bytes || 0),
        recentUsers: userRows.map((u: any) => ({
          id: String(u.id || ''),
          displayName: String(u.display_name || 'User'),
          email: String(u.email || ''),
          spaceCount: Number(u.space_count || 0),
          storageBytes: Number(u.storage_bytes_used || 0),
          createdAt: String(u.created_at || ''),
          lastLoginAt: String(u.last_login_at || ''),
        })),
        recentFailedJobs: failedRows.map((j: any) => {
          const jType = String(j.job_type || 'url_ingest');
          const hasTr = Number(j.space_has_tr || 0) === 1;
          const partCount = Number(j.part_count || 0);
          const spStatus = String(j.space_status || '');
          const retryable =
            jType === 'transcribe'
              ? !hasTr && partCount > 0 && spStatus === 'ready'
              : jType === 'url_ingest' && spStatus === 'failed';
          return {
            id: String(j.id || ''),
            jobType: jType,
            spaceId: String(j.space_id || ''),
            spaceTitle: String(j.space_title || 'Space'),
            errorMessage: String(j.error_message || 'Failed'),
            failureCategory: String(j.failure_category || 'transient'),
            retryable,
            createdAt: String(j.created_at || ''),
          };
        }),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error)?.message || 'Could not query public D1 database.',
      cloud: empty,
    };
  }
}

export async function collectSiteAnalytics(
  rootDir: string,
  days: number,
  fetchImpl: typeof fetch = fetch
): Promise<SiteAnalyticsResponse> {
  const safeDays = days === 1 ? 1 : days === 30 ? 30 : 7;
  const env = loadMergedEnvFiles(rootDir);
  const token = env.CLOUDFLARE_API_TOKEN || '';
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || '';
  const d1Id = env.PUBLIC_D1_DATABASE_ID || '';
  const siteTag = env.CLOUDFLARE_RUM_SITE_TAG || DEFAULT_RUM_SITE_TAG;

  const rumConfigured = Boolean(token && accountId);
  const d1Configured = Boolean(token && accountId && d1Id);

  const [rumRes, d1Res] = await Promise.all([
    rumConfigured
      ? queryCloudflareRum(token, accountId, siteTag, safeDays, fetchImpl)
      : Promise.resolve({
          ok: false,
          error: 'Cloudflare API token or account ID missing in .env.local.',
          traffic: { visits: 0, pageViews: 0, daily: [], topPaths: [], topCountries: [], devices: [], referrers: [] },
        }),
    d1Configured
      ? queryPublicD1Stats(token, accountId, d1Id, safeDays, fetchImpl)
      : Promise.resolve({
          ok: false,
          error: 'PUBLIC_D1_DATABASE_ID missing in .env.public-cloud.local.',
          cloud: {
            totalUsers: 0,
            newUsers: 0,
            activeUsers7d: 0,
            totalSpaces: 0,
            newSpaces: 0,
            readySpaces: 0,
            inFlightJobs: 0,
            transcriptionsCompleted: 0,
            failedJobsWindow: 0,
            totalFailedJobs: 0,
            pendingRetriesCount: 0,
            liveWaitCount: 0,
            totalStorageBytes: 0,
            recentUsers: [],
            recentFailedJobs: [],
          },
        }),
  ]);

  const windowLabel = safeDays === 1 ? 'Last 24 hours' : `Last ${safeDays} days`;
  const digestMetrics: DailySummaryMetrics = {
    windowLabel,
    visits: rumRes.ok ? rumRes.traffic.visits : null,
    pageViews: rumRes.ok ? rumRes.traffic.pageViews : null,
    newUsers: d1Res.cloud.newUsers,
    totalUsers: d1Res.cloud.totalUsers,
    newSpaces: d1Res.cloud.newSpaces,
    totalSpaces: d1Res.cloud.totalSpaces,
    transcriptionsCompleted: d1Res.cloud.transcriptionsCompleted,
    failedJobs: d1Res.cloud.failedJobsWindow,
    totalStorageBytes: d1Res.cloud.totalStorageBytes,
  };

  return {
    ok: rumRes.ok || d1Res.ok,
    days: safeDays,
    generatedAt: new Date().toISOString(),
    rumConfigured,
    d1Configured,
    ...(rumRes.ok ? {} : { rumError: rumRes.error }),
    ...(d1Res.ok ? {} : { d1Error: d1Res.error }),
    traffic: rumRes.traffic,
    cloud: d1Res.cloud,
    alertsConfigured: {
      discord: Boolean(env.ALERT_DISCORD_WEBHOOK_URL),
      email: Boolean(env.RESEND_API_KEY && env.ALERT_EMAIL_TO),
    },
    digestPreview: formatDailySummaryText(digestMetrics),
  };
}

export function createSiteAnalyticsMiddleware(rootDir: string) {
  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const reqUrl = req.url || '/';
    if (!isLoopback(req.socket?.remoteAddress)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
      return;
    }

    const parsed = new URL(reqUrl, 'http://localhost:5000');

    if (req.method === 'POST' && parsed.pathname === '/send-digest') {
      try {
        const env = loadMergedEnvFiles(rootDir);
        const snapshot = await collectSiteAnalytics(rootDir, 1);
        const result = await sendDailySummary(env, {
          windowLabel: 'Last 24 hours',
          visits: snapshot.rumError ? null : snapshot.traffic.visits,
          pageViews: snapshot.rumError ? null : snapshot.traffic.pageViews,
          newUsers: snapshot.cloud.newUsers,
          totalUsers: snapshot.cloud.totalUsers,
          newSpaces: snapshot.cloud.newSpaces,
          totalSpaces: snapshot.cloud.totalSpaces,
          transcriptionsCompleted: snapshot.cloud.transcriptionsCompleted,
          failedJobs: snapshot.cloud.failedJobsWindow,
          totalStorageBytes: snapshot.cloud.totalStorageBytes,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            ok: result.discordSent || result.emailSent,
            ...result,
            preview: snapshot.digestPreview,
            message:
              result.discordSent || result.emailSent
                ? 'Daily summary sent!'
                : 'No Discord webhook or email key configured yet — copy the summary preview or add ALERT_DISCORD_WEBHOOK_URL.',
          })
        );
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: (err as Error)?.message || 'Digest failed' }));
      }
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/retry-failed') {
      try {
        const rawBody = await new Promise<string>((resolve) => {
          let buf = '';
          req.on('data', (chunk) => { buf += chunk; });
          req.on('end', () => resolve(buf));
        });
        const body = rawBody ? (JSON.parse(rawBody) as { spaceId?: string }) : {};
        const targetSpaceId = (body.spaceId || '').trim();
        const env = loadMergedEnvFiles(rootDir);
        const token = env.CLOUDFLARE_API_TOKEN || '';
        const accountId = env.CLOUDFLARE_ACCOUNT_ID || '';
        const d1Id = env.PUBLIC_D1_DATABASE_ID || '';
        const workerUrl = (env.INGEST_WORKER_URL || '').trim().replace(/\/+$/, '');
        const workerSecret = (env.INGEST_WORKER_SECRET || '').trim();
        if (!token || !accountId || !d1Id || !workerUrl || !workerSecret) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: 'Cloud D1 or Modal worker env vars missing locally.' }));
          return;
        }

        const results: Array<{ spaceId: string; title: string; action: string; ok: boolean; detail: string }> = [];
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const callbackUrl = 'https://spacepipe.app/api/cloud/internal/job-callback';

        // 1. Rescue ready Spaces missing transcripts that had failed transcription jobs
        const trSpaces = await runD1Query(
          token,
          accountId,
          d1Id,
          targetSpaceId
            ? `SELECT id, user_id, title, duration_sec FROM spaces
                WHERE id = ? AND status = 'ready' AND transcript_r2_key IS NULL AND audio_cleared_at IS NULL`
            : `SELECT DISTINCT s.id, s.user_id, s.title, s.duration_sec
                 FROM spaces s
                 JOIN ingest_jobs j ON j.space_id = s.id
                WHERE s.status = 'ready'
                  AND s.transcript_r2_key IS NULL
                  AND s.audio_cleared_at IS NULL
                  AND j.job_type = 'transcribe'
                  AND j.status = 'failed'`,
          targetSpaceId ? [targetSpaceId] : []
        );

        for (const sp of trSpaces) {
          const parts = await runD1Query(
            token,
            accountId,
            d1Id,
            `SELECT part_number, r2_key, start_sec, duration_sec FROM space_parts WHERE space_id = ? ORDER BY part_number ASC`,
            [sp.id]
          );
          if (!parts.length) continue;

          const activeCheck = await runD1Query(
            token,
            accountId,
            d1Id,
            `SELECT id FROM ingest_jobs WHERE space_id = ? AND job_type = 'transcribe' AND status IN ('queued', 'downloading', 'splitting') LIMIT 1`,
            [sp.id]
          );
          if (activeCheck.length) {
            results.push({ spaceId: String(sp.id), title: String(sp.title), action: 'transcribe', ok: true, detail: 'Already running' });
            continue;
          }

          const jobId = crypto.randomUUID();
          await runD1Query(
            token,
            accountId,
            d1Id,
            `INSERT INTO ingest_jobs (id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, audio_duration_sec, attempts, max_attempts, created_at)
             VALUES (?, ?, ?, 'transcribe', 'queued', 'Retrying transcription…', 5, 0, ?, 1, 3, ?)`,
            [jobId, sp.user_id, sp.id, Math.max(60, Math.round(Number(sp.duration_sec || 0))), nowIso]
          );
          const payload = JSON.stringify({
            job_id: jobId,
            space_id: sp.id,
            user_id: sp.user_id,
            callback_url: callbackUrl,
            parts: parts.map((p: any) => ({
              part_number: Number(p.part_number || 1),
              r2_key: String(p.r2_key),
              start_sec: Number(p.start_sec || 0),
              duration_sec: Number(p.duration_sec || 0),
            })),
          });
          const ts = String(Math.floor(Date.now() / 1000));
          const sig = await signHmacSha256(workerSecret, ts, payload);
          const resp = await fetch(`${workerUrl}/transcribe`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-SpacePipe-Timestamp': ts,
              'X-SpacePipe-Signature': `sha256=${sig}`,
            },
            body: payload,
          });
          results.push({
            spaceId: String(sp.id),
            title: String(sp.title),
            action: 'transcribe',
            ok: resp.ok || resp.status === 202,
            detail: resp.ok || resp.status === 202 ? 'Dispatched transcription retry' : `HTTP ${resp.status}`,
          });
        }

        // 2. Rescue failed url_ingest Spaces (probing X Space status first)
        const dlSpaces = await runD1Query(
          token,
          accountId,
          d1Id,
          targetSpaceId
            ? `SELECT id, user_id, title, source_url, source_id FROM spaces WHERE id = ? AND status = 'failed' AND source_url IS NOT NULL`
            : `SELECT id, user_id, title, source_url, source_id FROM spaces WHERE status = 'failed' AND source_url IS NOT NULL`,
          targetSpaceId ? [targetSpaceId] : []
        );

        for (const sp of dlSpaces) {
          try {
            if (sp.source_id) {
              const dupCheck = await runD1Query(
                token,
                accountId,
                d1Id,
                `SELECT id, title, status FROM spaces WHERE user_id = ? AND source_id = ? AND id != ? AND status NOT IN ('failed', 'deleting') LIMIT 1`,
                [sp.user_id, sp.source_id, sp.id]
              );
              if (dupCheck.length) {
                results.push({
                  spaceId: String(sp.id),
                  title: String(sp.title),
                  action: 'skip',
                  ok: true,
                  detail: `Already ${String(dupCheck[0].status || 'active')} as "${String(dupCheck[0].title || dupCheck[0].id)}"`,
                });
                continue;
              }
            }
            const rawId = String(sp.source_id || '').replace(/^xspace:/i, '').trim();
            const probe = rawId ? await probeSpaceZeroCookie(rawId) : null;
            if (probe?.ok && (probe.liveStatus === 'is_live' || probe.liveStatus === 'is_upcoming')) {
              const jobId = crypto.randomUUID();
              const nextPoll = new Date(nowMs + LIVE_WAIT_POLL_MINUTES * 60 * 1000).toISOString();
              const waitUntil = new Date(nowMs + LIVE_WAIT_MAX_HOURS * 60 * 60 * 1000).toISOString();
              await runD1Query(
                token,
                accountId,
                d1Id,
                `UPDATE spaces SET status = 'queued', error_message = NULL, live_wait_until = ?, updated_at = ? WHERE id = ?`,
                [waitUntil, nowIso, sp.id]
              );
              await runD1Query(
                token,
                accountId,
                d1Id,
                `INSERT INTO ingest_jobs (id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, failure_category, next_retry_at, attempts, max_attempts, created_at)
                 VALUES (?, ?, ?, 'url_ingest', 'queued', 'Space is live on X — waiting to auto-save when it ends…', 5, 0, 'live_wait', ?, 1, 3, ?)`,
                [jobId, sp.user_id, sp.id, nextPoll, nowIso]
              );
              results.push({ spaceId: String(sp.id), title: String(sp.title), action: 'live_wait', ok: true, detail: 'Still live — switched to auto-wait' });
              continue;
            }
            if (probe?.ok && ((probe.liveStatus === 'was_live' || probe.liveStatus === 'post_live') && probe.isReplayAvailable === false)) {
              results.push({ spaceId: String(sp.id), title: String(sp.title), action: 'skip', ok: false, detail: 'Replay turned off by host' });
              continue;
            }
            const jobId = crypto.randomUUID();
            await runD1Query(
              token,
              accountId,
              d1Id,
              `UPDATE spaces SET status = 'queued', error_message = NULL, updated_at = ? WHERE id = ?`,
              [nowIso, sp.id]
            );
            await runD1Query(
              token,
              accountId,
              d1Id,
              `INSERT INTO ingest_jobs (id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, attempts, max_attempts, created_at)
               VALUES (?, ?, ?, 'url_ingest', 'queued', 'Retrying download…', 8, 0, 1, 3, ?)`,
              [jobId, sp.user_id, sp.id, nowIso]
            );
            const payload = JSON.stringify({
              job_id: jobId,
              space_id: sp.id,
              user_id: sp.user_id,
              source_url: sp.source_url,
              max_allowed_bytes: 524288000 * 4,
              callback_url: callbackUrl,
            });
            const ts = String(Math.floor(Date.now() / 1000));
            const sig = await signHmacSha256(workerSecret, ts, payload);
            const resp = await fetch(workerUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-SpacePipe-Timestamp': ts,
                'X-SpacePipe-Signature': `sha256=${sig}`,
              },
              body: payload,
            });
            results.push({
              spaceId: String(sp.id),
              title: String(sp.title),
              action: 'url_ingest',
              ok: resp.ok || resp.status === 202,
              detail: resp.ok || resp.status === 202 ? 'Dispatched download retry' : `HTTP ${resp.status}`,
            });
          } catch (itemErr) {
            results.push({
              spaceId: String(sp.id),
              title: String(sp.title),
              action: 'url_ingest',
              ok: false,
              detail: (itemErr as Error)?.message || 'Retry item failed',
            });
          }
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: true, retried: results.length, results }));
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: (err as Error)?.message || 'Retry failed' }));
      }
      return;
    }

    if (req.method === 'GET' && (parsed.pathname === '/' || parsed.pathname === '')) {
      try {
        const days = Number(parsed.searchParams.get('days') || '7');
        const payload = await collectSiteAnalytics(rootDir, days);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: (err as Error)?.message || 'Analytics query failed' }));
      }
      return;
    }

    next();
  };
}
