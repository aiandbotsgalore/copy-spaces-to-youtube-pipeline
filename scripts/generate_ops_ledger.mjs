#!/usr/bin/env node
/**
 * SpacePipe Full App Operations & Cost Ledger Generator (Local Admin Only)
 *
 * Strictly read-only, secret-safe, and never bundled into `spacepipe.app` / `__PUBLIC_BUILD__`.
 * Collects live telemetry from:
 *   1. Cloudflare D1 (`spacepipe-public-db`) via REST API (read-only SELECTs)
 *   2. Cloudflare GraphQL Analytics (Web RUM + D1 + R2 Storage/Ops + Workers + Pages Functions)
 *   3. GitHub Actions API (workflow runs, retries, failures, runner minutes)
 *   4. Local personal-archive manifests (`public/transcripts/*`, `public/clips/*`, `public/pipeline_health.json`)
 *
 * Outputs a plain-English Markdown ledger with every number explicitly labeled
 * `[ACTUAL]`, `[ESTIMATED]`, or `[MISSING]`, keeping `spacepipe.app` public cloud
 * strictly separated from personal archive & CI costs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_RUM_SITE_TAG = '9ade4873806245c89f5f5486d7ebe9ae';
const DEFAULT_GH_REPO = 'aiandbotsgalore/copy-spaces-to-youtube-pipeline';

// Published list pricing used ONLY for `[ESTIMATED]` modeling (never passed off as `[ACTUAL]`)
export const PRICING = {
  // Modal GPU: L4 ($0.80/hr) primary with A10G ($1.10/hr) overflow -> blended $0.85/hr
  modalPublicGpuPerSec: 0.85 / 3600,
  // Modal CPU ingest: 8 vCPU + 8 GiB RAM (~$0.00040/sec on Modal)
  modalCpuIngestPerSec: 0.0004,
  // Modal personal transcribe: L4/A10G/T4 pool (~$0.80/hr blended)
  modalPersonalGpuPerSec: 0.8 / 3600,
  // Faster-Whisper large-v3-turbo + PyAnnote on L4/A10G runs ~22x realtime + ~20s overhead per 15m chunk
  gpuTranscribeSpeedRatio: 22,
  gpuChunkSec: 900,
  gpuChunkOverheadSec: 20,
  // Inception Mercury Prompt Director ($0.10/1M in, $0.35/1M out; ~3,500 in + 1,000 out per unit)
  directorEstUsdPerUnit: (3500 / 1_000_000) * 0.1 + (1000 / 1_000_000) * 0.35,
  // Auto-healer (Groq / Gemini fallback average per run)
  autoHealerEstUsdPerRun: 0.003,
  // Cloudflare published paid-tier unit rates (after free-tier allowances)
  cfWorkersPaidBaseMonthly: 5.0,
  cfWorkersReqPerMillion: 0.3,
  cfWorkersFreeReqMonthly: 10_000_000,
  cfR2StoragePerGbMonth: 0.015,
  cfR2FreeGb: 10,
  cfR2ClassAPerMillion: 4.5,
  cfR2ClassAFreeMonthly: 1_000_000,
  cfR2ClassBPerMillion: 0.36,
  cfR2ClassBFreeMonthly: 10_000_000,
  cfD1RowsReadPerMillion: 0.001,
  cfD1FreeRowsReadMonthly: 25_000_000_000,
  cfD1RowsWrittenPerMillion: 1.0,
  cfD1FreeRowsWrittenMonthly: 50_000_000,
};

const R2_CLASS_A_ACTIONS = new Set([
  'ListBuckets',
  'PutBucket',
  'ListObjects',
  'ListObjectsV2',
  'PutObject',
  'CopyObject',
  'CompleteMultipartUpload',
  'CreateMultipartUpload',
  'ListMultipartUploads',
  'UploadPart',
  'UploadPartCopy',
  'ListParts',
  'PutBucketEncryption',
  'PutBucketCors',
  'PutBucketLifecycleConfiguration',
]);

const SECRET_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]'],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\b(?:gsk|sk|rk|pk|whsec|re|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/\b(?:ak|as)-[A-Za-z0-9]{16,}\b/g, '[REDACTED]'],
  [/GOCSPX-[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  [/(https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi, '$1[REDACTED]'],
  [/([?&](?:key|api_key|token|access_token|secret|signature|X-Amz-Signature)=)[^&\s#]+/gi, '$1[REDACTED]'],
];

export function redactSensitive(text, maxLen = 220) {
  let clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (const [re, repl] of SECRET_PATTERNS) {
    clean = clean.replace(re, repl);
  }
  if (maxLen > 0 && clean.length > maxLen) {
    return `${clean.slice(0, maxLen - 1)}…`;
  }
  return clean;
}

export function anonymizeUserId(id, rankIndex) {
  const clean = String(id || '').replace(/[^a-zA-Z0-9]/g, '');
  const prefix = clean.slice(0, 6) || 'anon';
  return `User #${rankIndex + 1} (\`${prefix}…\`)`;
}

export function parseCliArgs(argv) {
  const opts = {
    days: 30,
    out: path.join(ROOT, 'reports', 'spacepipe_full_ledger.md'),
    csvOut: null,
    snapshot: false,
    monthlyRevenueUsd: null,
    modalActualUsd: null,
    modalPersonalActualUsd: null,
    aiActualUsd: null,
    cfActualUsd: null,
    targetPriceUsd: 15,
    offline: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--days' && next) {
      const n = Math.floor(Number(next));
      if (Number.isFinite(n) && n >= 1 && n <= 90) opts.days = n;
      i++;
    } else if (arg === '--out' && next) {
      opts.out = path.isAbsolute(next) ? next : path.resolve(ROOT, next);
      i++;
    } else if (arg === '--csv' && next) {
      opts.csvOut = path.isAbsolute(next) ? next : path.resolve(ROOT, next);
      i++;
    } else if (arg === '--snapshot') {
      opts.snapshot = true;
    } else if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--monthly-revenue' && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0) opts.monthlyRevenueUsd = n;
      i++;
    } else if (arg === '--modal-actual-usd' && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0) opts.modalActualUsd = n;
      i++;
    } else if (arg === '--modal-personal-actual-usd' && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0) opts.modalPersonalActualUsd = n;
      i++;
    } else if (arg === '--ai-actual-usd' && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0) opts.aiActualUsd = n;
      i++;
    } else if (arg === '--cf-actual-usd' && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0) opts.cfActualUsd = n;
      i++;
    } else if (arg === '--target-price' && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n > 0) opts.targetPriceUsd = n;
      i++;
    }
  }
  return opts;
}

export function loadMergedEnvFiles(rootDir = ROOT) {
  const merged = {};
  for (const rel of ['.env', '.env.local', '.env.public-cloud.local']) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    try {
      for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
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
    } catch {
      // Ignore unreadable env file
    }
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v && !merged[k]) merged[k] = String(v);
  }
  return merged;
}

export function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return Math.round(v).toLocaleString('en-US');
}

export function fmtDec(n, digits = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtBytes(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${Math.round(b)} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (b < 1024 ** 4) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  return `${(b / 1024 ** 4).toFixed(2)} TB`;
}

export function fmtHours(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  return `${(s / 3600).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}h`;
}

export function fmtPct(ratio) {
  const v = Number(ratio);
  if (!Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function isCachedJob(stageLabel) {
  return /cached|instantly/i.test(String(stageLabel || ''));
}

export function estimateTranscribeGpuSeconds(audioDurationSec, attempts = 1, stageLabel = '') {
  if (isCachedJob(stageLabel)) return 0;
  const dur = Math.max(0, Number(audioDurationSec) || 0);
  if (dur <= 0) return 0;
  const chunks = Math.max(1, Math.ceil(dur / PRICING.gpuChunkSec));
  const perAttemptSec = dur / PRICING.gpuTranscribeSpeedRatio + chunks * PRICING.gpuChunkOverheadSec;
  return perAttemptSec * Math.max(1, Number(attempts) || 1);
}

export function estimateIngestCpuSeconds(startedAt, finishedAt, attempts = 1, stageLabel = '') {
  if (isCachedJob(stageLabel)) return 0;
  const startMs = Date.parse(String(startedAt || ''));
  const endMs = Date.parse(String(finishedAt || ''));
  let wallSec = 45;
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
    wallSec = Math.min(3600, Math.max(10, (endMs - startMs) / 1000));
  }
  return wallSec * Math.max(1, Number(attempts) || 1);
}

export function estimateCloudflareMonthlyCost({
  storageGb = 0,
  classAOpsMonthly = 0,
  classBOpsMonthly = 0,
  workersRequestsMonthly = 0,
  d1RowsReadMonthly = 0,
  d1RowsWrittenMonthly = 0,
  includeBasePlan = true,
}) {
  const basePlan = includeBasePlan ? PRICING.cfWorkersPaidBaseMonthly : 0;
  const r2Storage = Math.max(0, storageGb - PRICING.cfR2FreeGb) * PRICING.cfR2StoragePerGbMonth;
  const r2ClassA =
    (Math.max(0, classAOpsMonthly - PRICING.cfR2ClassAFreeMonthly) / 1_000_000) * PRICING.cfR2ClassAPerMillion;
  const r2ClassB =
    (Math.max(0, classBOpsMonthly - PRICING.cfR2ClassBFreeMonthly) / 1_000_000) * PRICING.cfR2ClassBPerMillion;
  const workers =
    (Math.max(0, workersRequestsMonthly - PRICING.cfWorkersFreeReqMonthly) / 1_000_000) * PRICING.cfWorkersReqPerMillion;
  const d1Read =
    (Math.max(0, d1RowsReadMonthly - PRICING.cfD1FreeRowsReadMonthly) / 1_000_000) * PRICING.cfD1RowsReadPerMillion;
  const d1Write =
    (Math.max(0, d1RowsWrittenMonthly - PRICING.cfD1FreeRowsWrittenMonthly) / 1_000_000) *
    PRICING.cfD1RowsWrittenPerMillion;

  const total = basePlan + r2Storage + r2ClassA + r2ClassB + workers + d1Read + d1Write;
  return {
    basePlan,
    r2Storage,
    r2ClassA,
    r2ClassB,
    workers,
    d1Read,
    d1Write,
    total,
  };
}

export function computeThreeBucketScoreboard({
  monthlyRevenueUsd,
  publicModalUsd,
  personalModalUsd,
  modalTag,
  publicAiUsd,
  personalAiUsd,
  aiTag,
  publicCfUsd,
  personalCfUsd,
  cfTag,
  activeUsersMonthly,
}) {
  const modalTotal = publicModalUsd + personalModalUsd;
  const aiTotal = publicAiUsd + personalAiUsd;
  const cfTotal = publicCfUsd + personalCfUsd;
  const publicTotal = publicModalUsd + publicAiUsd + publicCfUsd;
  const personalTotal = personalModalUsd + personalAiUsd + personalCfUsd;
  const combinedTotal = modalTotal + aiTotal + cfTotal;

  const hasRev = typeof monthlyRevenueUsd === 'number' && Number.isFinite(monthlyRevenueUsd);
  const combinedPctOfRev = hasRev && monthlyRevenueUsd > 0 ? combinedTotal / monthlyRevenueUsd : null;
  const publicPctOfRev = hasRev && monthlyRevenueUsd > 0 ? publicTotal / monthlyRevenueUsd : null;
  const remainingProfitBuffer = hasRev ? monthlyRevenueUsd - combinedTotal : null;
  const publicProfitBuffer = hasRev ? monthlyRevenueUsd - publicTotal : null;

  const active = Math.max(0, Number(activeUsersMonthly) || 0);
  const estCostPerActiveCustomer = active > 0 ? publicTotal / active : null;

  return {
    monthlyRevenueUsd: hasRev ? monthlyRevenueUsd : null,
    revenueTag: hasRev ? '[ACTUAL]' : '[MISSING]',
    buckets: {
      modal: { publicUsd: publicModalUsd, personalUsd: personalModalUsd, totalUsd: modalTotal, tag: modalTag },
      ai: { publicUsd: publicAiUsd, personalUsd: personalAiUsd, totalUsd: aiTotal, tag: aiTag },
      cloudflare: { publicUsd: publicCfUsd, personalUsd: personalCfUsd, totalUsd: cfTotal, tag: cfTag },
    },
    publicTotalUsd: publicTotal,
    personalTotalUsd: personalTotal,
    combinedTotalUsd: combinedTotal,
    combinedPctOfRev,
    publicPctOfRev,
    remainingProfitBuffer,
    publicProfitBuffer,
    estCostPerActiveCustomer,
  };
}

async function runD1Query(token, accountId, databaseId, sql, params = [], fetchImpl = fetch) {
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
  if (!res.ok) throw new Error(`D1 API HTTP ${res.status}`);
  const data = await res.json();
  if (data?.success === false) {
    throw new Error(data?.errors?.[0]?.message || 'D1 query failed');
  }
  return data?.result?.[0]?.results || [];
}

async function fetchPublicD1Ledger(env, days, fetchImpl = fetch) {
  const token = env.CLOUDFLARE_API_TOKEN || '';
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || '';
  const databaseId = env.PUBLIC_D1_DATABASE_ID || '';
  if (!token || !accountId || !databaseId) {
    return {
      ok: false,
      error: 'Missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, or PUBLIC_D1_DATABASE_ID in local env files.',
    };
  }

  const nowMs = Date.now();
  const windowSinceIso = new Date(nowMs - days * 864e5).toISOString();
  const windowSinceDay = windowSinceIso.slice(0, 10);
  const sevenDaysAgoIso = new Date(nowMs - 7 * 864e5).toISOString();
  const thirtyDaysAgoIso = new Date(nowMs - 30 * 864e5).toISOString();

  const q = (sql, params = []) => runD1Query(token, accountId, databaseId, sql, params, fetchImpl);

  try {
    const [
      overviewRows,
      globalStatsRows,
      spacesStatusRows,
      jobsByTypeRows,
      jobsWindowDetailRows,
      failureCategoryRows,
      pendingUploadsRows,
      watchersRows,
      clipsRows,
      directorSummaryRows,
      directorIdemRows,
      autoHealRows,
      topUsersRows,
    ] = await Promise.all([
      q(
        `SELECT
          (SELECT COUNT(*) FROM users WHERE status = 'active') AS total_users,
          (SELECT COUNT(*) FROM users WHERE status = 'active' AND created_at >= ?) AS new_users_window,
          (SELECT COUNT(*) FROM users WHERE status = 'active' AND last_login_at >= ?) AS active_users_7d,
          (SELECT COUNT(*) FROM users WHERE status = 'active' AND last_login_at >= ?) AS active_users_30d,
          (SELECT COUNT(*) FROM users WHERE status = 'deleting') AS deleting_users,
          (SELECT COUNT(*) FROM spaces WHERE status != 'deleting') AS total_spaces,
          (SELECT COUNT(*) FROM spaces WHERE status != 'deleting' AND created_at >= ?) AS new_spaces_window,
          (SELECT COUNT(*) FROM spaces WHERE status = 'ready') AS ready_spaces,
          (SELECT COUNT(*) FROM spaces WHERE transcript_r2_key IS NOT NULL AND transcript_r2_key != '') AS transcribed_spaces,
          (SELECT COUNT(*) FROM spaces WHERE audio_cleared_at IS NOT NULL) AS audio_cleared_spaces,
          (SELECT COUNT(*) FROM spaces WHERE live_wait_until IS NOT NULL AND status = 'queued') AS live_wait_spaces,
          (SELECT COALESCE(SUM(duration_sec), 0) FROM spaces WHERE status = 'ready') AS ready_audio_sec_total,
          (SELECT COALESCE(SUM(duration_sec), 0) FROM spaces WHERE status = 'ready' AND created_at >= ?) AS ready_audio_sec_window,
          (SELECT COALESCE(SUM(total_bytes), 0) FROM spaces WHERE status != 'deleting') AS spaces_total_bytes,
          (SELECT COUNT(*) FROM space_parts) AS total_parts,
          (SELECT COALESCE(SUM(size_bytes), 0) FROM space_parts) AS parts_total_bytes`,
        [windowSinceIso, sevenDaysAgoIso, thirtyDaysAgoIso, windowSinceIso, windowSinceIso]
      ),
      q(`SELECT total_bytes_used, total_bytes_reserved, global_quota_bytes, updated_at FROM global_stats WHERE id = 1`),
      q(`SELECT status, COUNT(*) AS cnt, COALESCE(SUM(total_bytes), 0) AS bytes FROM spaces GROUP BY status`),
      q(
        `SELECT
           job_type,
           status,
           COUNT(*) AS cnt,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS cnt_window,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN attempts ELSE 0 END), 0) AS attempts_window,
           COALESCE(SUM(CASE WHEN created_at >= ? AND attempts > 1 THEN attempts - 1 ELSE 0 END), 0) AS retries_window,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN audio_duration_sec ELSE 0 END), 0) AS audio_sec_window,
           COALESCE(SUM(CASE WHEN created_at >= ? AND (LOWER(stage_label) LIKE '%cached%' OR LOWER(stage_label) LIKE '%instantly%') THEN 1 ELSE 0 END), 0) AS cached_window
         FROM ingest_jobs
         GROUP BY job_type, status`,
        [windowSinceIso, windowSinceIso, windowSinceIso, windowSinceIso, windowSinceIso]
      ),
      q(
        `SELECT
           id, user_id, space_id, job_type, status, stage_label,
           audio_duration_sec, attempts, max_attempts, failure_category,
           started_at, finished_at, created_at
         FROM ingest_jobs
         WHERE created_at >= ?
         ORDER BY created_at DESC
         LIMIT 1000`,
        [windowSinceIso]
      ),
      q(
        `SELECT
           COALESCE(failure_category, 'uncategorized') AS failure_category,
           job_type,
           COUNT(*) AS total_cnt,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS window_cnt,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN attempts ELSE 0 END), 0) AS window_attempts
         FROM ingest_jobs
         WHERE status = 'failed' OR (status = 'queued' AND next_retry_at IS NOT NULL)
         GROUP BY COALESCE(failure_category, 'uncategorized'), job_type`,
        [windowSinceIso, windowSinceIso]
      ),
      q(
        `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(expected_size_bytes), 0) AS expected_bytes
         FROM pending_uploads
         GROUP BY status`
      ),
      q(
        `SELECT
           COUNT(*) AS total_watchers,
           SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled_watchers,
           COALESCE(SUM(spaces_queued_count), 0) AS total_spaces_queued,
           SUM(CASE WHEN last_error IS NOT NULL AND last_error != '' THEN 1 ELSE 0 END) AS watchers_with_errors
         FROM cloud_watchers`
      ),
      q(
        `SELECT
           COUNT(*) AS total_clips,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_clips_window,
           SUM(CASE WHEN audio_cleared_at IS NOT NULL THEN 1 ELSE 0 END) AS cleared_clips,
           COALESCE(SUM(size_bytes), 0) AS total_clip_bytes
         FROM clips`,
        [windowSinceIso]
      ),
      q(
        `SELECT
           COALESCE(SUM(requests_used), 0) AS total_units_all,
           COALESCE(SUM(CASE WHEN day_utc >= ? THEN requests_used ELSE 0 END), 0) AS total_units_window,
           COUNT(DISTINCT CASE WHEN day_utc >= ? AND requests_used > 0 THEN day_utc END) AS active_days_window
         FROM director_global_daily`,
        [windowSinceDay, windowSinceDay]
      ).catch(() => []),
      q(
        `SELECT
           status,
           COUNT(*) AS req_count,
           COALESCE(SUM(units), 0) AS units_sum
         FROM director_idempotency
         WHERE created_at >= ?
         GROUP BY status`,
        [windowSinceIso]
      ).catch(() => []),
      q(
        `SELECT
           category, action_taken, status,
           COUNT(*) AS total_cnt,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS window_cnt
         FROM auto_heal_events
         GROUP BY category, action_taken, status`,
        [windowSinceIso]
      ).catch(() => []),
      q(
        `SELECT
           u.id,
           u.storage_bytes_used,
           u.storage_bytes_reserved,
           u.created_at,
           u.last_login_at,
           (SELECT COUNT(*) FROM spaces s WHERE s.user_id = u.id AND s.status != 'deleting') AS space_count,
           (SELECT COALESCE(SUM(s.duration_sec), 0) FROM spaces s WHERE s.user_id = u.id AND s.status = 'ready') AS audio_sec,
           (SELECT COUNT(*) FROM ingest_jobs j WHERE j.user_id = u.id AND j.created_at >= ?) AS jobs_window,
           (SELECT COUNT(*) FROM ingest_jobs j WHERE j.user_id = u.id AND j.status = 'failed' AND j.created_at >= ?) AS failed_jobs_window,
           (SELECT COALESCE(SUM(d.requests_used), 0) FROM director_usage_daily d WHERE d.user_id = u.id AND d.day_utc >= ?) AS director_units_window
         FROM users u
         WHERE u.status = 'active'
         ORDER BY u.storage_bytes_used DESC, audio_sec DESC, jobs_window DESC
         LIMIT 10`,
        [windowSinceIso, windowSinceIso, windowSinceDay]
      ).catch(() => []),
    ]);

    return {
      ok: true,
      overview: overviewRows[0] || {},
      globalStats: globalStatsRows[0] || {},
      spacesByStatus: spacesStatusRows,
      jobsByType: jobsByTypeRows,
      jobsWindowDetail: jobsWindowDetailRows,
      failureCategories: failureCategoryRows,
      pendingUploads: pendingUploadsRows,
      watchers: watchersRows[0] || {},
      clips: clipsRows[0] || {},
      directorSummary: directorSummaryRows[0] || {},
      directorIdempotency: directorIdemRows,
      autoHealEvents: autoHealRows,
      topUsers: topUsersRows,
    };
  } catch (err) {
    return { ok: false, error: redactSensitive(err?.message || String(err), 200) };
  }
}

async function fetchCloudflareAnalytics(env, days, fetchImpl = fetch) {
  const token = env.CLOUDFLARE_API_TOKEN || '';
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || '';
  const siteTag = env.CLOUDFLARE_RUM_SITE_TAG || DEFAULT_RUM_SITE_TAG;
  if (!token || !accountId) {
    return { ok: false, error: 'Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID.' };
  }

  const now = new Date();
  const since = new Date(now.getTime() - days * 864e5).toISOString();
  const until = now.toISOString();
  const sd = since.slice(0, 10);
  const ud = until.slice(0, 10);

  async function gql(query, variables) {
    const res = await fetchImpl('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Cloudflare GraphQL HTTP ${res.status}`);
    const json = await res.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      throw new Error(String(json.errors[0]?.message || 'Cloudflare GraphQL error'));
    }
    return json?.data?.viewer?.accounts?.[0] || {};
  }

  const out = {
    ok: true,
    rum: { ok: false, visits: 0, pageViews: 0, topPaths: [], referrers: [], devices: [], error: null },
    d1: { ok: false, rows: [], error: null },
    r2Storage: { ok: false, rows: [], error: null },
    r2Ops: { ok: false, rows: [], error: null },
    workers: { ok: false, rows: [], error: null },
    pages: { ok: false, rows: [], error: null },
  };

  const results = await Promise.allSettled([
    gql(
      `query($acc: string!, $siteTag: string!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $acc }) {
            totals: rumPageloadEventsAdaptiveGroups(limit: 1, filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }) {
              count sum { visits }
            }
            byPath: rumPageloadEventsAdaptiveGroups(limit: 8, orderBy: [sum_visits_DESC], filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }) {
              dimensions { requestPath } count sum { visits }
            }
            byReferer: rumPageloadEventsAdaptiveGroups(limit: 6, orderBy: [sum_visits_DESC], filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }) {
              dimensions { refererHost } sum { visits }
            }
            byDevice: rumPageloadEventsAdaptiveGroups(limit: 5, orderBy: [sum_visits_DESC], filter: { datetime_geq: $since, datetime_leq: $until, siteTag: $siteTag }) {
              dimensions { deviceType } sum { visits }
            }
          }
        }
      }`,
      { acc: accountId, siteTag, since, until }
    ),
    gql(
      `query($acc: string!, $sd: Date!, $ud: Date!) {
        viewer {
          accounts(filter: { accountTag: $acc }) {
            rows: d1AnalyticsAdaptiveGroups(limit: 20, filter: { date_geq: $sd, date_leq: $ud }) {
              dimensions { databaseId }
              sum { readQueries writeQueries rowsRead rowsWritten }
            }
          }
        }
      }`,
      { acc: accountId, sd, ud }
    ),
    gql(
      `query($acc: string!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $acc }) {
            rows: r2StorageAdaptiveGroups(limit: 20, filter: { datetime_geq: $since, datetime_leq: $until }) {
              dimensions { bucketName }
              max { payloadSize metadataSize objectCount }
            }
          }
        }
      }`,
      { acc: accountId, since, until }
    ),
    gql(
      `query($acc: string!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $acc }) {
            rows: r2OperationsAdaptiveGroups(limit: 100, filter: { datetime_geq: $since, datetime_leq: $until }) {
              dimensions { bucketName actionType }
              sum { requests responseObjectSize }
            }
          }
        }
      }`,
      { acc: accountId, since, until }
    ),
    gql(
      `query($acc: string!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $acc }) {
            rows: workersInvocationsAdaptive(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until }) {
              dimensions { scriptName }
              sum { requests errors subrequests }
              quantiles { cpuTimeP50 }
            }
          }
        }
      }`,
      { acc: accountId, since, until }
    ),
    gql(
      `query($acc: string!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $acc }) {
            rows: pagesFunctionsInvocationsAdaptiveGroups(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until }) {
              dimensions { scriptName }
              sum { requests errors subrequests }
            }
          }
        }
      }`,
      { acc: accountId, since, until }
    ),
  ]);

  if (results[0].status === 'fulfilled') {
    const a = results[0].value;
    out.rum = {
      ok: true,
      visits: Number(a.totals?.[0]?.sum?.visits || 0),
      pageViews: Number(a.totals?.[0]?.count || 0),
      topPaths: (a.byPath || []).map(r => ({
        path: String(r?.dimensions?.requestPath || '/'),
        visits: Number(r?.sum?.visits || 0),
        pageViews: Number(r?.count || 0),
      })),
      referrers: (a.byReferer || [])
        .map(r => ({
          host: String(r?.dimensions?.refererHost || '').trim() || 'Direct / Bookmark',
          visits: Number(r?.sum?.visits || 0),
        }))
        .filter(r => r.visits > 0),
      devices: (a.byDevice || []).map(r => ({
        device: String(r?.dimensions?.deviceType || 'unknown'),
        visits: Number(r?.sum?.visits || 0),
      })),
      error: null,
    };
  } else {
    out.rum.error = redactSensitive(results[0].reason?.message || 'RUM query failed', 160);
  }

  const mapRows = (idx, key) => {
    if (results[idx].status === 'fulfilled') {
      out[key] = { ok: true, rows: results[idx].value.rows || [], error: null };
    } else {
      out[key].error = redactSensitive(results[idx].reason?.message || `${key} query failed`, 160);
    }
  };
  mapRows(1, 'd1');
  mapRows(2, 'r2Storage');
  mapRows(3, 'r2Ops');
  mapRows(4, 'workers');
  mapRows(5, 'pages');

  return out;
}

async function fetchGitHubActionsLedger(env, days, fetchImpl = fetch) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN || '';
  const repo = env.GITHUB_REPOSITORY || DEFAULT_GH_REPO;
  if (!token) {
    return { ok: false, error: 'Missing GH_TOKEN / GITHUB_TOKEN in local env files.' };
  }

  const sinceDate = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'SpacePipe-OpsLedger/1.0',
  };

  try {
    const allRuns = [];
    // Fetch up to 6 pages (600 most recent runs in window) to stay fast & polite on API rate limits
    let totalCount = 0;
    for (let page = 1; page <= 6; page++) {
      const url = `https://api.github.com/repos/${repo}/actions/runs?per_page=100&page=${page}&created=%3E%3D${sinceDate}`;
      const res = await fetchImpl(url, { headers });
      if (!res.ok) throw new Error(`GitHub Actions API HTTP ${res.status}`);
      const json = await res.json();
      totalCount = Number(json.total_count || 0);
      const batch = Array.isArray(json.workflow_runs) ? json.workflow_runs : [];
      allRuns.push(...batch);
      if (batch.length < 100 || allRuns.length >= totalCount) break;
    }

    // Fetch repo visibility + release count (1 cheap request each)
    const [repoRes, relRes] = await Promise.all([
      fetchImpl(`https://api.github.com/repos/${repo}`, { headers }).catch(() => null),
      fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=1`, { headers }).catch(() => null),
    ]);
    let isPrivateRepo = false;
    if (repoRes && repoRes.ok) {
      const rj = await repoRes.json().catch(() => ({}));
      isPrivateRepo = Boolean(rj.private);
    }
    let releaseCountEstimate = null;
    if (relRes && relRes.ok) {
      const link = relRes.headers.get('link') || '';
      const m = link.match(/page=(\d+)>;\s*rel="last"/);
      if (m) releaseCountEstimate = Number(m[1]);
      else {
        const arr = await relRes.json().catch(() => []);
        releaseCountEstimate = Array.isArray(arr) ? arr.length : null;
      }
    }

    return {
      ok: true,
      isPrivateRepo,
      totalCountInWindow: totalCount,
      sampledCount: allRuns.length,
      truncated: totalCount > allRuns.length,
      releaseCountEstimate,
      runs: allRuns,
    };
  } catch (err) {
    return { ok: false, error: redactSensitive(err?.message || String(err), 200) };
  }
}

function readLocalArchiveManifests(rootDir = ROOT) {
  const safeJson = rel => {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) return null;
    try {
      return JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch {
      return null;
    }
  };

  const txStatus = safeJson('public/transcripts/transcription_status.json');
  const health = safeJson('public/pipeline_health.json');
  const summaryIndex = safeJson('public/transcripts/transcripts_summary_index.json');
  const clipsCatalog = safeJson('public/clips/clips_catalog.json');
  const r2Streams = safeJson('public/r2_audio_streams.json');

  const clipsList = Array.isArray(clipsCatalog)
    ? clipsCatalog
    : Array.isArray(clipsCatalog?.clips)
      ? clipsCatalog.clips
      : [];
  const summaryList = Array.isArray(summaryIndex) ? summaryIndex : [];
  const r2StreamCount = Array.isArray(r2Streams)
    ? r2Streams.length
    : r2Streams && typeof r2Streams === 'object'
      ? Object.keys(r2Streams).length
      : 0;

  let archiveAudioSec = 0;
  for (const ep of summaryList) {
    archiveAudioSec += Math.max(0, Number(ep?.duration_sec || ep?.duration || 0));
  }

  return {
    txStatus,
    health,
    indexedEpisodesCount: summaryList.length,
    indexedAudioSec: archiveAudioSec,
    clipsCount: clipsList.length,
    r2StreamCount,
    hasClipsXml: fs.existsSync(path.join(rootDir, 'public/clips.xml')),
  };
}

function isPublicBucket(name, env) {
  const pubName = String(env.PUBLIC_R2_BUCKET || 'spacepipe-public-spaces').toLowerCase();
  const n = String(name || '').toLowerCase();
  return n === pubName || n.includes('spacepipe-public');
}

function isPublicWorker(scriptName) {
  const n = String(scriptName || '').toLowerCase();
  return n.startsWith('spacepipe-public') || n.startsWith('pages-worker--');
}

export function buildLedgerModel({
  days,
  opts,
  env,
  d1,
  cf,
  gh,
  localArchive,
  generatedAtIso = new Date().toISOString(),
}) {
  const monthlyScale = 30 / Math.max(1, days);

  // --- 1. Public Cloud D1 & Modal Compute ---
  const ov = d1?.ok ? d1.overview : {};
  const gs = d1?.ok ? d1.globalStats : {};
  const jobsDetail = d1?.ok && Array.isArray(d1.jobsWindowDetail) ? d1.jobsWindowDetail : [];

  let pubTranscribeJobs = 0;
  let pubTranscribeCached = 0;
  let pubIngestUrlJobs = 0;
  let pubIngestCached = 0;
  let pubLocalUploadJobs = 0;
  let pubGpuSecEst = 0;
  let pubGpuSecWastedEst = 0;
  let pubCpuSecEst = 0;
  let pubCpuSecWastedEst = 0;
  let pubDedupeSavedGpuSec = 0;
  let pubDedupeSavedCpuSec = 0;
  let pubTotalRetriesWindow = 0;
  let pubFailedJobsWindow = 0;

  const userGpuSecWindow = new Map();

  for (const j of jobsDetail) {
    const jType = String(j.job_type || '');
    const status = String(j.status || '');
    const attempts = Math.max(1, Number(j.attempts || 1));
    const retries = Math.max(0, attempts - 1);
    const cached = isCachedJob(j.stage_label);
    const durSec = Math.max(0, Number(j.audio_duration_sec || 0));

    pubTotalRetriesWindow += retries;
    if (status === 'failed') pubFailedJobsWindow++;

    if (jType === 'transcribe') {
      pubTranscribeJobs++;
      if (cached) {
        pubTranscribeCached++;
        pubDedupeSavedGpuSec += estimateTranscribeGpuSeconds(durSec, 1, '');
      } else {
        const gpuSec = estimateTranscribeGpuSeconds(durSec, attempts, j.stage_label);
        pubGpuSecEst += gpuSec;
        if (j.user_id) {
          userGpuSecWindow.set(j.user_id, (userGpuSecWindow.get(j.user_id) || 0) + gpuSec);
        }
        if (status === 'failed') {
          pubGpuSecWastedEst += gpuSec;
        } else if (retries > 0) {
          pubGpuSecWastedEst += (gpuSec * retries) / attempts;
        }
      }
    } else if (jType === 'url_ingest') {
      pubIngestUrlJobs++;
      if (cached) {
        pubIngestCached++;
        pubDedupeSavedCpuSec += 45;
      } else {
        const cpuSec = estimateIngestCpuSeconds(j.started_at, j.finished_at, attempts, j.stage_label);
        pubCpuSecEst += cpuSec;
        if (status === 'failed') {
          pubCpuSecWastedEst += cpuSec;
        } else if (retries > 0) {
          pubCpuSecWastedEst += (cpuSec * retries) / attempts;
        }
      }
    } else if (jType === 'local_upload') {
      pubLocalUploadJobs++;
    }
  }

  const pubModalWindowUsdEst =
    pubGpuSecEst * PRICING.modalPublicGpuPerSec + pubCpuSecEst * PRICING.modalCpuIngestPerSec;
  const pubModalWastedUsdEst =
    pubGpuSecWastedEst * PRICING.modalPublicGpuPerSec + pubCpuSecWastedEst * PRICING.modalCpuIngestPerSec;
  const pubDedupeSavedUsdEst =
    pubDedupeSavedGpuSec * PRICING.modalPublicGpuPerSec + pubDedupeSavedCpuSec * PRICING.modalCpuIngestPerSec;

  const pubModalMonthlyUsd =
    opts.modalActualUsd !== null ? opts.modalActualUsd : pubModalWindowUsdEst * monthlyScale;
  const modalPublicTag = opts.modalActualUsd !== null ? '[ACTUAL]' : '[ESTIMATED]';

  // --- 2. GitHub Actions & Personal Archive Modal/Kaggle/AI ---
  const ghRuns = gh?.ok && Array.isArray(gh.runs) ? gh.runs : [];
  const wfStats = new Map();
  let ghTotalMinutes = 0;
  let ghFailedMinutes = 0;
  let ghFailedRuns = 0;
  let ghRetriedRuns = 0;
  let personalModalSuccessRuns = 0;
  let personalModalFailedRuns = 0;
  let personalModalSuccessWallSec = 0;
  let kaggleSuccess = 0;
  let kaggleFailed = 0;
  let clipsSuccess = 0;
  let clipsFailed = 0;
  let healerSuccess = 0;
  let healerFailed = 0;
  let watchdogRuns = 0;
  let watchdogFailed = 0;

  const WORKFLOW_LABELS = {
    '.github/workflows/generate_missing_clips.yml': 'Generate & Sync Best Saved Clips',
    '.github/workflows/batch_transcribe_kaggle.yml': 'Batch Transcribe Queue (Kaggle GPU T4 x2)',
    '.github/workflows/transcribe_episode.yml': 'Transcribe or Re-Diarize Episode',
    '.github/workflows/ingest.yml': 'Ingest Space',
    '.github/workflows/auto_detect_spaces.yml': 'Auto-Detect & Ingest Spaces',
    '.github/workflows/update_rss.yml': 'Update RSS Feed & Deploy Web App',
    '.github/workflows/ai_auto_healer.yml': 'Gated AI Auto-Healer',
    '.github/workflows/public_health_rollback.yml': 'Public Health Watchdog & Auto-Rollback',
    '.github/workflows/transcript-workbench.yml': 'Transcript Workbench Validation',
    '.github/workflows/health_sentinel.yml': 'SpacePipe Health Sentinel',
    '.github/workflows/dlq_retry.yml': 'DLQ Automated Retry & Self-Healing Resolver',
    '.github/workflows/transcode_r2_streams.yml': 'Transcode Archive to R2 Fast-Start M4A',
  };

  for (const r of ghRuns) {
    const wfPath = String(r.path || '').toLowerCase();
    const rawName = String(r.name || 'Unknown Workflow');
    const wfName = WORKFLOW_LABELS[wfPath] || rawName;
    const title = String(r.display_title || rawName || '');
    const concl = String(r.conclusion || r.status || 'unknown');
    const attempt = Math.max(1, Number(r.run_attempt || 1));
    const startMs = Date.parse(String(r.run_started_at || r.created_at || ''));
    const endMs = Date.parse(String(r.updated_at || ''));
    const durMin =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
        ? Math.min(360, (endMs - startMs) / 60000)
        : 0;

    ghTotalMinutes += durMin;
    if (concl === 'failure') {
      ghFailedRuns++;
      ghFailedMinutes += durMin;
    }
    if (attempt > 1) ghRetriedRuns++;

    const cur = wfStats.get(wfName) || {
      name: wfName,
      total: 0,
      success: 0,
      failure: 0,
      other: 0,
      retries: 0,
      minutes: 0,
      failedMinutes: 0,
    };
    cur.total++;
    if (concl === 'success') cur.success++;
    else if (concl === 'failure') {
      cur.failure++;
      cur.failedMinutes += durMin;
    } else cur.other++;
    if (attempt > 1) cur.retries++;
    cur.minutes += durMin;
    wfStats.set(wfName, cur);

    if ((wfPath.endsWith('/transcribe_episode.yml') || /transcribe/i.test(wfName)) && /via modal/i.test(title)) {
      if (concl === 'success') {
        personalModalSuccessRuns++;
        personalModalSuccessWallSec += durMin * 60;
      } else if (concl === 'failure') {
        personalModalFailedRuns++;
      }
    }
    if (wfPath.endsWith('/batch_transcribe_kaggle.yml') || /kaggle/i.test(wfName)) {
      if (concl === 'success') kaggleSuccess++;
      else if (concl === 'failure') kaggleFailed++;
    }
    if (wfPath.endsWith('/generate_missing_clips.yml') || /best saved clips|clips missing/i.test(wfName)) {
      if (concl === 'success') clipsSuccess++;
      else if (concl === 'failure') clipsFailed++;
    }
    if (wfPath.endsWith('/ai_auto_healer.yml') || /auto-healer/i.test(wfName)) {
      if (concl === 'success') healerSuccess++;
      else if (concl === 'failure') healerFailed++;
    }
    if (wfPath.endsWith('/public_health_rollback.yml') || /watchdog/i.test(wfName)) {
      watchdogRuns++;
      if (concl === 'failure') watchdogFailed++;
    }
  }

  // Personal Modal GPU estimate: only successful runs incur GPU billing (spend-limit failures are rejected pre-GPU)
  // Average ~4 parallel GPU containers active for ~40% of runner wall time (rest is checkout/pip/ffmpeg/index)
  const personalModalGpuSecEst = personalModalSuccessWallSec * 0.4 * 4;
  const personalModalWindowUsdEst = personalModalGpuSecEst * PRICING.modalPersonalGpuPerSec;
  const personalModalMonthlyUsd =
    opts.modalPersonalActualUsd !== null ? opts.modalPersonalActualUsd : personalModalWindowUsdEst * monthlyScale;
  const modalTag =
    opts.modalActualUsd !== null && opts.modalPersonalActualUsd !== null ? '[ACTUAL]' : '[ESTIMATED]';

  // --- 3. AI / LLM APIs ---
  const directorUnitsWindow = Number(d1?.directorSummary?.total_units_window || 0);
  const directorUnitsAll = Number(d1?.directorSummary?.total_units_all || 0);
  const publicAiWindowUsdEst = directorUnitsWindow * PRICING.directorEstUsdPerUnit;
  // Personal clips run on free-tier Gemini ($0); auto-healer uses Groq/Gemini (~$0.003/run)
  const personalAiWindowUsdEst = (healerSuccess + healerFailed) * PRICING.autoHealerEstUsdPerRun;

  const publicAiMonthlyUsd = opts.aiActualUsd !== null ? opts.aiActualUsd : publicAiWindowUsdEst * monthlyScale;
  const personalAiMonthlyUsd = personalAiWindowUsdEst * monthlyScale;
  const aiTag = opts.aiActualUsd !== null ? '[ACTUAL]' : '[ESTIMATED]';

  // --- 4. Cloudflare Storage, D1, Workers & Pages (Split Public vs. Personal) ---
  const pubDbId = String(env.PUBLIC_D1_DATABASE_ID || '').toLowerCase();
  const cfSplit = {
    public: {
      storageBytes: 0,
      objects: 0,
      classAOps: 0,
      classBOps: 0,
      egressBytes: 0,
      workerRequests: 0,
      workerErrors: 0,
      workerSubrequests: 0,
      d1Reads: 0,
      d1Writes: 0,
      d1RowsRead: 0,
      d1RowsWritten: 0,
      buckets: [],
      workers: [],
    },
    personal: {
      storageBytes: 0,
      objects: 0,
      classAOps: 0,
      classBOps: 0,
      egressBytes: 0,
      workerRequests: 0,
      workerErrors: 0,
      workerSubrequests: 0,
      d1Reads: 0,
      d1Writes: 0,
      d1RowsRead: 0,
      d1RowsWritten: 0,
      buckets: [],
      workers: [],
    },
  };

  if (cf?.r2Storage?.ok) {
    for (const row of cf.r2Storage.rows) {
      const bName = String(row?.dimensions?.bucketName || 'unknown');
      const target = isPublicBucket(bName, env) ? cfSplit.public : cfSplit.personal;
      const bytes = Number(row?.max?.payloadSize || 0) + Number(row?.max?.metadataSize || 0);
      const objs = Number(row?.max?.objectCount || 0);
      target.storageBytes += bytes;
      target.objects += objs;
      target.buckets.push({ name: bName, bytes, objects: objs });
    }
  } else if (d1?.ok) {
    // Fallback to D1 storage accounting if GraphQL R2 unavailable
    cfSplit.public.storageBytes = Number(gs.total_bytes_used || ov.spaces_total_bytes || 0);
  }

  if (cf?.r2Ops?.ok) {
    for (const row of cf.r2Ops.rows) {
      const bName = String(row?.dimensions?.bucketName || 'unknown');
      const act = String(row?.dimensions?.actionType || '');
      const reqs = Number(row?.sum?.requests || 0);
      const outBytes = Number(row?.sum?.responseObjectSize || 0);
      const target = isPublicBucket(bName, env) ? cfSplit.public : cfSplit.personal;
      if (R2_CLASS_A_ACTIONS.has(act)) target.classAOps += reqs;
      else target.classBOps += reqs;
      target.egressBytes += outBytes;
    }
  }

  if (cf?.d1?.ok) {
    for (const row of cf.d1.rows) {
      const dbId = String(row?.dimensions?.databaseId || '').toLowerCase();
      const target = pubDbId && dbId === pubDbId ? cfSplit.public : cfSplit.personal;
      target.d1Reads += Number(row?.sum?.readQueries || 0);
      target.d1Writes += Number(row?.sum?.writeQueries || 0);
      target.d1RowsRead += Number(row?.sum?.rowsRead || 0);
      target.d1RowsWritten += Number(row?.sum?.rowsWritten || 0);
    }
  }

  const addWorkerRows = rows => {
    for (const row of rows || []) {
      const sName = String(row?.dimensions?.scriptName || 'unknown');
      const target = isPublicWorker(sName) ? cfSplit.public : cfSplit.personal;
      const reqs = Number(row?.sum?.requests || 0);
      const errs = Number(row?.sum?.errors || 0);
      const subs = Number(row?.sum?.subrequests || 0);
      const cpuP50Us = Number(row?.quantiles?.cpuTimeP50 || 0);
      target.workerRequests += reqs;
      target.workerErrors += errs;
      target.workerSubrequests += subs;
      target.workers.push({ name: sName, requests: reqs, errors: errs, subrequests: subs, cpuP50Us });
    }
  };
  if (cf?.workers?.ok) addWorkerRows(cf.workers.rows);
  if (cf?.pages?.ok) addWorkerRows(cf.pages.rows);

  const pubCfCost = estimateCloudflareMonthlyCost({
    storageGb: cfSplit.public.storageBytes / 1024 ** 3,
    classAOpsMonthly: cfSplit.public.classAOps * monthlyScale,
    classBOpsMonthly: cfSplit.public.classBOps * monthlyScale,
    workersRequestsMonthly: cfSplit.public.workerRequests * monthlyScale,
    d1RowsReadMonthly: cfSplit.public.d1RowsRead * monthlyScale,
    d1RowsWrittenMonthly: cfSplit.public.d1RowsWritten * monthlyScale,
    includeBasePlan: true,
  });

  const personalCfCost = estimateCloudflareMonthlyCost({
    storageGb: cfSplit.personal.storageBytes / 1024 ** 3,
    classAOpsMonthly: cfSplit.personal.classAOps * monthlyScale,
    classBOpsMonthly: cfSplit.personal.classBOps * monthlyScale,
    workersRequestsMonthly: cfSplit.personal.workerRequests * monthlyScale,
    d1RowsReadMonthly: cfSplit.personal.d1RowsRead * monthlyScale,
    d1RowsWrittenMonthly: cfSplit.personal.d1RowsWritten * monthlyScale,
    includeBasePlan: false,
  });

  const publicCfMonthlyUsd = opts.cfActualUsd !== null ? opts.cfActualUsd : pubCfCost.total;
  const personalCfMonthlyUsd = personalCfCost.total;
  const cfTag = opts.cfActualUsd !== null ? '[ACTUAL]' : '[ESTIMATED]';

  // --- 5. Scoreboard & Risks ---
  const activeUsers30d = Number(ov.active_users_30d || ov.active_users_7d || 0);
  const scoreboard = computeThreeBucketScoreboard({
    monthlyRevenueUsd: opts.monthlyRevenueUsd,
    publicModalUsd: pubModalMonthlyUsd,
    personalModalUsd: personalModalMonthlyUsd,
    modalTag,
    publicAiUsd: publicAiMonthlyUsd,
    personalAiUsd: personalAiMonthlyUsd,
    aiTag,
    publicCfUsd: publicCfMonthlyUsd,
    personalCfUsd: personalCfMonthlyUsd,
    cfTag,
    activeUsersMonthly: activeUsers30d,
  });

  const risks = [];
  if (opts.monthlyRevenueUsd === null) {
    risks.push(
      '**No billing/revenue tracking wired yet (`[MISSING]`):** `spacepipe.app` has no Stripe/plan tables in D1, so you cannot automatically compare per-customer compute spend against subscription revenue until payments or plan tiers are stored.'
    );
  }
  if (personalModalFailedRuns > 0 || kaggleFailed > 0) {
    risks.push(
      `**Shared Modal & Kaggle queue pressure (\`[ACTUAL]\`):** Over the last ${days}d, Kaggle recorded **${kaggleFailed} failed run(s)** and personal Modal recorded **${personalModalFailedRuns} failed run(s)**. Keeping customer jobs on a dedicated Modal workspace/budget prevents personal archive backlogs from tripping the live site's spend limit.`
    );
  }
  const pubTotalJobsWindow = jobsDetail.length;
  const pubFailRate = pubTotalJobsWindow > 0 ? pubFailedJobsWindow / pubTotalJobsWindow : 0;
  if (pubFailRate >= 0.1 || pubFailedJobsWindow >= 3) {
    risks.push(
      `**Public cloud job failure/retry rate (\`[ACTUAL]\`):** **${pubFailedJobsWindow}/${pubTotalJobsWindow}** public jobs (${fmtPct(pubFailRate)}) failed in the last ${days}d with **${pubTotalRetriesWindow} retry attempt(s)** (~${fmtUsd(pubModalWastedUsdEst)} \`[ESTIMATED]\` compute waste).`
    );
  }
  if (clipsFailed >= 3) {
    risks.push(
      `**Personal clip workflow failures (\`[ACTUAL]\`):** \`Generate & Sync Best Saved Clips\` had **${clipsFailed} failed run(s)** in the last ${days}d (wasting GitHub Actions minutes and delaying clip updates).`
    );
  }
  if (ghFailedMinutes >= 60) {
    risks.push(
      `**CI runner waste (\`[ACTUAL]\`):** **${fmtDec(ghFailedMinutes, 1)} min** of GitHub Actions runtime went to failed workflow runs in the last ${days}d (${fmtPct(ghTotalMinutes > 0 ? ghFailedMinutes / ghTotalMinutes : 0)} of total CI runtime).`
    );
  }
  while (risks.length < 3) {
    if (!risks.some(r => r.includes('Modal per-job'))) {
      risks.push(
        '**Modal GPU cost visibility (`[MISSING]`):** `job-callback.ts` does not save exact Modal GPU-seconds or dollar cost per job, so GPU spend must be estimated from audio hours until per-job telemetry is added.'
      );
    } else if (!risks.some(r => r.includes('token counts'))) {
      risks.push(
        '**AI token logging gap (`[MISSING]`):** Prompt Director tracks request units in D1 but discards `prompt_tokens`/`completion_tokens` after each call, leaving AI spend estimated.'
      );
    } else {
      break;
    }
  }

  return {
    generatedAtIso,
    days,
    monthlyScale,
    opts,
    d1,
    cf,
    gh,
    localArchive,
    scoreboard,
    risks: risks.slice(0, 3),
    publicCloud: {
      overview: ov,
      globalStats: gs,
      jobsCountWindow: pubTotalJobsWindow,
      transcribeJobs: pubTranscribeJobs,
      transcribeCached: pubTranscribeCached,
      ingestUrlJobs: pubIngestUrlJobs,
      ingestCached: pubIngestCached,
      localUploadJobs: pubLocalUploadJobs,
      gpuSecEst: pubGpuSecEst,
      gpuSecWastedEst: pubGpuSecWastedEst,
      cpuSecEst: pubCpuSecEst,
      cpuSecWastedEst: pubCpuSecWastedEst,
      modalWindowUsdEst: pubModalWindowUsdEst,
      modalMonthlyUsd: pubModalMonthlyUsd,
      modalPublicTag,
      modalWastedUsdEst: pubModalWastedUsdEst,
      dedupeSavedUsdEst: pubDedupeSavedUsdEst,
      dedupeSavedGpuSec: pubDedupeSavedGpuSec,
      retriesWindow: pubTotalRetriesWindow,
      failedJobsWindow: pubFailedJobsWindow,
      failRate: pubFailRate,
      directorUnitsWindow,
      directorUnitsAll,
      aiWindowUsdEst: publicAiWindowUsdEst,
      aiMonthlyUsd: publicAiMonthlyUsd,
      cfStats: cfSplit.public,
      cfCost: pubCfCost,
      userGpuSecWindow,
    },
    personal: {
      ghTotalMinutes,
      ghFailedMinutes,
      ghFailedRuns,
      ghRetriedRuns,
      wfStats: [...wfStats.values()].sort((a, b) => b.minutes - a.minutes),
      modalSuccessRuns: personalModalSuccessRuns,
      modalFailedRuns: personalModalFailedRuns,
      modalGpuSecEst: personalModalGpuSecEst,
      modalWindowUsdEst: personalModalWindowUsdEst,
      modalMonthlyUsd: personalModalMonthlyUsd,
      kaggleSuccess,
      kaggleFailed,
      clipsSuccess,
      clipsFailed,
      healerSuccess,
      healerFailed,
      watchdogRuns,
      watchdogFailed,
      aiWindowUsdEst: personalAiWindowUsdEst,
      aiMonthlyUsd: personalAiMonthlyUsd,
      cfStats: cfSplit.personal,
      cfCost: personalCfCost,
    },
  };
}

export function renderLedgerMarkdown(m) {
  const { days, generatedAtIso, scoreboard: sb, publicCloud: pc, personal: pa, d1, cf, gh, localArchive: la, opts } = m;
  const ov = pc.overview;
  const gs = pc.globalStats;
  const lines = [];

  lines.push('# SpacePipe Full App Operations & Cost Ledger');
  lines.push('');
  lines.push(`- **Generated:** \`${generatedAtIso}\` | **Reporting Window:** Last **${days} day(s)** (monthly rates normalized to 30 days)`);
  lines.push('- **Scope:** Private local-only report separating **`spacepipe.app` (Public Cloud)** from **Personal Archive & GitHub CI**.');
  lines.push('- **Data Integrity Tags:** Every number is tagged **`[ACTUAL]`** (directly measured), **`[ESTIMATED]`** (modeled from real usage & published rates), or **`[MISSING]`** (not logged/wired yet). Zero numbers are fabricated.');
  lines.push('');

  // =========================================================================
  // SECTION 1: EXECUTIVE SNAPSHOT + MONTHLY 3-BUCKET SCOREBOARD AT TOP
  // =========================================================================
  lines.push('## 1. Executive Snapshot (Plain English)');
  lines.push('');
  lines.push('### Monthly 3-Bucket Scoreboard (Revenue vs. Infrastructure)');
  lines.push('');
  lines.push('Compare what customers pay each month against the only three bills that matter: **Modal GPUs**, **AI/API calls**, and **Cloudflare hosting/storage**. Target: keep total infrastructure at **20%–40% of monthly revenue**.');
  lines.push('');
  lines.push('| Monthly Bucket | `spacepipe.app` (Customers) | Personal Archive & CI | Combined Monthly Total | Data Tag |');
  lines.push('|---|---:|---:|---:|---|');
  lines.push(
    `| **1. GPU Compute (Modal)** | ${fmtUsd(sb.buckets.modal.publicUsd)} ${pc.modalPublicTag} | ${fmtUsd(sb.buckets.modal.personalUsd)} ${opts.modalPersonalActualUsd !== null ? '[ACTUAL]' : '[ESTIMATED]'} | **${fmtUsd(sb.buckets.modal.totalUsd)}** | ${sb.buckets.modal.tag} |`
  );
  lines.push(
    `| **2. AI / API Calls (Director, Gemini, Groq)** | ${fmtUsd(sb.buckets.ai.publicUsd)} ${sb.buckets.ai.tag} | ${fmtUsd(sb.buckets.ai.personalUsd)} [ESTIMATED] | **${fmtUsd(sb.buckets.ai.totalUsd)}** | ${sb.buckets.ai.tag} |`
  );
  lines.push(
    `| **3. Storage & Hosting (Cloudflare R2 + Workers/Pages/D1)** | ${fmtUsd(sb.buckets.cloudflare.publicUsd)} ${sb.buckets.cloudflare.tag} | ${fmtUsd(sb.buckets.cloudflare.personalUsd)} [ESTIMATED] | **${fmtUsd(sb.buckets.cloudflare.totalUsd)}** | ${sb.buckets.cloudflare.tag} |`
  );
  lines.push(
    `| **Total 3-Bucket Infra Spend** | **${fmtUsd(sb.publicTotalUsd)}** | **${fmtUsd(sb.personalTotalUsd)}** | **${fmtUsd(sb.combinedTotalUsd)}** | [ESTIMATED] |`
  );
  lines.push(
    `| **Monthly Customer Revenue** | ${sb.monthlyRevenueUsd !== null ? `**${fmtUsd(sb.monthlyRevenueUsd)}**` : '_Not tracked yet_'} | — | ${sb.monthlyRevenueUsd !== null ? `**${fmtUsd(sb.monthlyRevenueUsd)}**` : '_Not tracked yet_'} | ${sb.revenueTag} |`
  );
  lines.push(
    `| **Infra % of Monthly Revenue (Target: 20%–40%)** | ${sb.publicPctOfRev !== null ? fmtPct(sb.publicPctOfRev) : '_Needs revenue_'} | — | ${sb.combinedPctOfRev !== null ? fmtPct(sb.combinedPctOfRev) : '_Needs revenue_'} | ${sb.combinedPctOfRev !== null ? '[ESTIMATED]' : '[MISSING]'} |`
  );
  lines.push(
    `| **Estimated Cost per Active Customer (30d)** | ${sb.estCostPerActiveCustomer !== null ? fmtUsd(sb.estCostPerActiveCustomer) : '_0 active users_'} | — | ${sb.estCostPerActiveCustomer !== null ? fmtUsd(sb.estCostPerActiveCustomer) : '_0 active users_'} | ${sb.estCostPerActiveCustomer !== null ? '[ESTIMATED]' : '[MISSING]'} |`
  );
  lines.push(
    `| **Remaining Profit / Safety Buffer** | ${sb.publicProfitBuffer !== null ? fmtUsd(sb.publicProfitBuffer) : '_Needs revenue_'} | — | ${sb.remainingProfitBuffer !== null ? fmtUsd(sb.remainingProfitBuffer) : '_Needs revenue_'} | ${sb.remainingProfitBuffer !== null ? '[ESTIMATED]' : '[MISSING]'} |`
  );
  lines.push('');
  if (sb.monthlyRevenueUsd === null) {
    lines.push('> **Tip:** Re-run with `npm run ledger -- --monthly-revenue 250 --modal-actual-usd 30` anytime to plug in real monthly revenue and Modal invoices.');
    lines.push('');
  }

  lines.push('### One-Page Health & Activity Summary');
  lines.push('');
  lines.push('| Metric | `spacepipe.app` (Public Cloud) | Personal Archive & CI | Tag |');
  lines.push('|---|---:|---:|---|');
  lines.push(
    `| Active / Total Accounts | **${fmtNum(ov.active_users_30d || 0)}** active (30d) / ${fmtNum(ov.total_users || 0)} total | 1 owner workspace | [ACTUAL] |`
  );
  lines.push(
    `| Spaces / Episodes Ready | **${fmtNum(ov.ready_spaces || 0)}** ready (${fmtNum(ov.total_spaces || 0)} total) | **${fmtNum(la.txStatus?.transcribed_count ?? la.indexedEpisodesCount)}** transcribed (${fmtNum(la.txStatus?.total_episodes_with_audio ?? la.indexedEpisodesCount)} total) | [ACTUAL] |`
  );
  lines.push(
    `| Audio Hours Processed | **${fmtHours(ov.ready_audio_sec_window || 0)}** (${days}d) / ${fmtHours(ov.ready_audio_sec_total || 0)} all-time | **${fmtHours(la.indexedAudioSec)}** indexed all-time | [ACTUAL] |`
  );
  lines.push(
    `| Cloud Storage Used (R2) | **${fmtBytes(pc.cfStats.storageBytes)}** (${fmtNum(pc.cfStats.objects)} objects) | **${fmtBytes(pa.cfStats.storageBytes)}** (${fmtNum(pa.cfStats.objects)} objects) | ${cf?.r2Storage?.ok ? '[ACTUAL]' : '[ESTIMATED]'} |`
  );
  lines.push(
    `| Failure / Retry Rate (${days}d) | **${fmtPct(pc.failRate)}** failed (${fmtNum(pc.failedJobsWindow)}/${fmtNum(pc.jobsCountWindow)} jobs, ${fmtNum(pc.retriesWindow)} retries) | **${fmtPct(gh?.ok && gh.runs.length ? pa.ghFailedRuns / gh.runs.length : 0)}** CI failed (${fmtNum(pa.ghFailedRuns)}/${fmtNum(gh?.runs?.length || 0)} runs) | [ACTUAL] |`
  );
  lines.push(
    `| Monthly Run-Rate Spend | **${fmtUsd(sb.publicTotalUsd)}** / mo | **${fmtUsd(sb.personalTotalUsd)}** / mo | [ESTIMATED] |`
  );
  lines.push(
    `| Gross Margin | ${sb.publicPctOfRev !== null ? `**${fmtPct(1 - sb.publicPctOfRev)}**` : '_Requires monthly revenue_'} | N/A (personal archive) | ${sb.publicPctOfRev !== null ? '[ESTIMATED]' : '[MISSING]'} |`
  );
  lines.push('');

  lines.push('### Top 3 Cost & Reliability Risks Right Now');
  lines.push('');
  for (let i = 0; i < m.risks.length; i++) {
    lines.push(`${i + 1}. ${m.risks[i]}`);
  }
  lines.push('');

  // =========================================================================
  // SECTION 2: EVERYTHING COMING IN
  // =========================================================================
  lines.push('## 2. Everything Coming In (Inbound Traffic, Uploads & Revenue)');
  lines.push('');
  lines.push('What arrived at the front door of `spacepipe.app` and your GitHub pipeline over the last **' + days + ' day(s)**:');
  lines.push('');
  lines.push('| Inbound Stream | Count / Volume | Notes | Tag |');
  lines.push('|---|---:|---|---|');
  lines.push(
    `| Website Visits & Page Views (\`spacepipe.app\`) | **${fmtNum(cf?.rum?.visits || 0)}** visits / **${fmtNum(cf?.rum?.pageViews || 0)}** views | Cloudflare Web Analytics RUM | ${cf?.rum?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| New Signups / Active Users (7d / 30d) | **+${fmtNum(ov.new_users_window || 0)}** new / ${fmtNum(ov.active_users_7d || 0)} (7d) / ${fmtNum(ov.active_users_30d || 0)} (30d) | Total active accounts: ${fmtNum(ov.total_users || 0)} | ${d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| X Space / URL Ingest Jobs (\`url_ingest\`) | **${fmtNum(pc.ingestUrlJobs)}** total (**${fmtNum(pc.ingestCached)}** instant-cloned, **${fmtNum(pc.ingestUrlJobs - pc.ingestCached)}** fresh) | Deduplication saved ~${fmtUsd(pc.dedupeSavedUsdEst)} \`[ESTIMATED]\` | ${d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Local Audio File Uploads (\`local_upload\`) | **${fmtNum(pc.localUploadJobs)}** completed jobs | Private uploads are never cross-user deduplicated | ${d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Cloud Auto-Watchers (\`cloud_watchers\`) | **${fmtNum(d1?.watchers?.enabled_watchers || 0)}** enabled / ${fmtNum(d1?.watchers?.total_watchers || 0)} total | **${fmtNum(d1?.watchers?.total_spaces_queued || 0)}** Spaces queued all-time (${fmtNum(d1?.watchers?.watchers_with_errors || 0)} with errors) | ${d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| AI Prompt Director Requests | **${fmtNum(pc.directorUnitsWindow)}** units (${days}d) / ${fmtNum(pc.directorUnitsAll)} all-time | Active days in window: ${fmtNum(d1?.directorSummary?.active_days_window || 0)} | ${d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Cloudflare Pages + Worker API Requests | **${fmtNum(pc.cfStats.workerRequests)}** public / **${fmtNum(pa.cfStats.workerRequests)}** personal | Errors: ${fmtNum(pc.cfStats.workerErrors)} public, ${fmtNum(pa.cfStats.workerErrors)} personal | ${cf?.workers?.ok || cf?.pages?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  const expiredUp = (d1?.pendingUploads || []).find(r => r.status === 'expired');
  lines.push(
    `| Abandoned / Expired Uploads | **${fmtNum(expiredUp?.cnt || 0)}** expired (${fmtBytes(expiredUp?.expected_bytes || 0)}) | Cleaned up automatically after 2 hours | ${d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Pre-DB Rejected / Blocked API Requests | _Not logged_ | 400/401/413/429 rejections before D1 writes | [MISSING] |`
  );
  lines.push(
    `| GitHub Actions Workflow Triggers (${days}d) | **${fmtNum(gh?.totalCountInWindow || 0)}** runs${gh?.truncated ? ` (analyzed latest ${gh.sampledCount})` : ''} | Personal archive ingest, transcribe, clips, CI | ${gh?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Customer Subscription / Credit Revenue | ${sb.monthlyRevenueUsd !== null ? fmtUsd(sb.monthlyRevenueUsd) : '_Not wired up yet (no Stripe/plan tables in D1)_'} | Add Stripe webhook + \`subscriptions\` table to track | ${sb.revenueTag} |`
  );
  lines.push('');

  if (cf?.rum?.ok && (cf.rum.topPaths.length > 0 || cf.rum.referrers.length > 0)) {
    const topPathsStr = cf.rum.topPaths
      .slice(0, 5)
      .map(p => `\`${p.path}\` (${fmtNum(p.visits)})`)
      .join(', ');
    const topRefsStr = cf.rum.referrers
      .slice(0, 5)
      .map(r => `${r.host} (${fmtNum(r.visits)})`)
      .join(', ');
    lines.push(`- **Top Pages \`[ACTUAL]\`:** ${topPathsStr || 'None'}`);
    lines.push(`- **Top Referrers \`[ACTUAL]\`:** ${topRefsStr || 'None'}`);
    lines.push('');
  }

  // =========================================================================
  // SECTION 3: EVERYTHING GOING OUT
  // =========================================================================
  lines.push('## 3. Everything Going Out (Outputs, Storage & Delivery)');
  lines.push('');
  lines.push('Every finished file, stored byte, and delivered stream, separated between customer cloud and your personal archive:');
  lines.push('');
  lines.push('| Output / Storage Item | `spacepipe.app` (Public Cloud) | Personal Archive & Pipeline | Tag |');
  lines.push('|---|---:|---:|---|');
  lines.push(
    `| Finished Transcripts | **${fmtNum(ov.transcribed_spaces || 0)}** Spaces (${fmtNum(pc.transcribeJobs)} jobs in ${days}d; **${fmtNum(pc.transcribeCached)}** instant-cached) | **${fmtNum(la.txStatus?.transcribed_count ?? la.indexedEpisodesCount)}** episodes (${fmtDec(la.txStatus?.percent_complete ?? 100, 1)}% complete) | [ACTUAL] |`
  );
  lines.push(
    `| Highlight / Saved Clips | **${fmtNum(d1?.clips?.total_clips || 0)}** clips (+${fmtNum(d1?.clips?.new_clips_window || 0)} in ${days}d; ${fmtBytes(d1?.clips?.total_clip_bytes || 0)}) | **${fmtNum(la.clipsCount)}** verified catalog clips (${la.hasClipsXml ? '`clips.xml` active' : 'no `clips.xml`'}) | [ACTUAL] |`
  );
  lines.push(
    `| Montage Studio Exports | _Rendered in browser (not logged)_ | Local studio only | [MISSING] |`
  );
  lines.push(
    `| R2 Storage Stored Right Now | **${fmtBytes(pc.cfStats.storageBytes)}** across **${fmtNum(pc.cfStats.objects)}** objects | **${fmtBytes(pa.cfStats.storageBytes)}** across **${fmtNum(pa.cfStats.objects)}** objects | ${cf?.r2Storage?.ok ? '[ACTUAL]' : '[ESTIMATED]'} |`
  );
  lines.push(
    `| R2 Operations (${days}d: Class A Writes / Class B Reads) | **${fmtNum(pc.cfStats.classAOps)}** writes / **${fmtNum(pc.cfStats.classBOps)}** reads | **${fmtNum(pa.cfStats.classAOps)}** writes / **${fmtNum(pa.cfStats.classBOps)}** reads | ${cf?.r2Ops?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| R2 Egress Delivered (${days}d) | **${fmtBytes(pc.cfStats.egressBytes)}** ($0.00 egress fee) | **${fmtBytes(pa.cfStats.egressBytes)}** ($0.00 egress fee) | ${cf?.r2Ops?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Cleanup Worker Savings | **${fmtNum(ov.audio_cleared_spaces || 0)}** Spaces + **${fmtNum(d1?.clips?.cleared_clips || 0)}** clips audio-cleared *(freed bytes not logged)* | N/A | [ACTUAL] / [MISSING] |`
  );
  lines.push(
    `| Audio Streams / GitHub Releases | Hosted privately in \`spacepipe-public-spaces\` R2 | **${fmtNum(la.r2StreamCount)}** fast-start R2 streams; **${gh?.releaseCountEstimate !== null ? fmtNum(gh.releaseCountEstimate) : '—'}** GitHub Releases | [ACTUAL] |`
  );
  lines.push('');

  if (cf?.r2Storage?.ok) {
    lines.push('**R2 Bucket Inventory `[ACTUAL]`:**');
    for (const b of [...pc.cfStats.buckets.map(x => ({ ...x, side: 'spacepipe.app' })), ...pa.cfStats.buckets.map(x => ({ ...x, side: 'Personal Archive' }))]) {
      lines.push(`- \`${b.name}\` (${b.side}): **${fmtBytes(b.bytes)}** across **${fmtNum(b.objects)}** objects`);
    }
    lines.push('');
  }

  // =========================================================================
  // SECTION 4: EVERY JOB & COMPUTE COST BREAKDOWN
  // =========================================================================
  lines.push('## 4. Every Job & Compute Cost Breakdown (Actual vs. Estimated)');
  lines.push('');

  lines.push('### 4A. Modal GPU & CPU Compute (Separated: Customers vs. Personal Archive)');
  lines.push('');
  lines.push('| Environment | GPU / Machine Pool | Jobs (${days}d) | Est. Compute Time | Window Spend | Monthly Run-Rate | Spend Limit Status |'.replace('${days}', String(days)));
  lines.push('|---|---|---:|---:|---:|---:|---|');
  lines.push(
    `| **\`spacepipe.app\` (Public Cloud)** | \`L4\` / \`A10G\` (up to 32 GPUs) + 8-CPU ingest | **${fmtNum(pc.transcribeJobs)}** transcribe (${fmtNum(pc.transcribeCached)} cached) + **${fmtNum(pc.ingestUrlJobs)}** ingest (${fmtNum(pc.ingestCached)} cached) \`[ACTUAL]\` | **${fmtDec(pc.gpuSecEst, 0)}s** GPU + **${fmtDec(pc.cpuSecEst, 0)}s** CPU \`[ESTIMATED]\` | ${fmtUsd(pc.modalWindowUsdEst)} \`[ESTIMATED]\` | **${fmtUsd(pc.modalMonthlyUsd)}** ${pc.modalPublicTag} | Exact remaining cap \`[MISSING]\` |`
  );
  lines.push(
    `| **Personal Archive (GitHub → Modal)** | \`L4\` / \`A10G\` / \`T4\` fallback | **${fmtNum(pa.modalSuccessRuns)}** succeeded, **${fmtNum(pa.modalFailedRuns)}** failed \`[ACTUAL]\` | **${fmtDec(pa.modalGpuSecEst, 0)}s** GPU \`[ESTIMATED]\` | ${fmtUsd(pa.modalWindowUsdEst)} \`[ESTIMATED]\` | **${fmtUsd(pa.modalMonthlyUsd)}** ${opts.modalPersonalActualUsd !== null ? '[ACTUAL]' : '[ESTIMATED]'} | Hit spend limit on recent runs \`[ACTUAL]\` |`
  );
  lines.push('');
  lines.push(`- **Public Retry & Failure Compute Waste \`[ESTIMATED]\`:** **${fmtDec(pc.gpuSecWastedEst, 0)}s** GPU + **${fmtDec(pc.cpuSecWastedEst, 0)}s** CPU (~**${fmtUsd(pc.modalWastedUsdEst)}** over ${days}d).`);
  lines.push(`- **Cross-User Deduplication Savings \`[ESTIMATED]\`:** **${fmtDec(pc.dedupeSavedGpuSec, 0)}s** GPU saved (~**${fmtUsd(pc.dedupeSavedUsdEst)}** saved in ${days}d by instant-cloning already-processed public Spaces).`);
  lines.push('');

  lines.push('### 4B. Kaggle Free GPU (Personal Archive Primary)');
  lines.push('');
  lines.push(`- **Runs in last ${days}d \`[ACTUAL]\`:** **${fmtNum(pa.kaggleSuccess)}** succeeded, **${fmtNum(pa.kaggleFailed)}** failed (cost: **$0.00** free tier \`[ACTUAL]\`).`);
  lines.push('- **Live Weekly GPU Quota (30h/week free):** `[MISSING]` locally because `KAGGLE_API_TOKEN` is stored only in GitHub Actions Secrets (not `.env*`). Check latest Kaggle workflow log or add a read-only `KAGGLE_API_TOKEN` locally to pull live remaining hours.');
  lines.push('');

  lines.push('### 4C. AI / LLM APIs (By Feature & Provider)');
  lines.push('');
  lines.push('| Feature | Scope | Provider / Models | Volume (${days}d) | Rate-Limit (`429`/`503`) | Est. Monthly Cost | Tag |'.replace('${days}', String(days)));
  lines.push('|---|---|---|---:|---|---:|---|');
  lines.push(
    `| **AI Prompt Director** | \`spacepipe.app\` | Inception Mercury | **${fmtNum(pc.directorUnitsWindow)}** units \`[ACTUAL]\` | Not logged separately \`[MISSING]\` | **${fmtUsd(pc.aiMonthlyUsd)}** | ${sb.buckets.ai.tag} |`
  );
  lines.push(
    `| **Highlight Clip Discovery & Judge** | Personal Archive | Gemini Free Tier (\`gemini-4-hydrogen\`, \`3.8/3.6-flash\`, \`decision-2\`) | **${fmtNum(pa.clipsSuccess + pa.clipsFailed)}** runs (${fmtNum(pa.clipsFailed)} failed) \`[ACTUAL]\` | Frequent \`429\` (20/day free cap on hydrogen) & \`503\` bursts | **$0.00** | [ESTIMATED] |`
  );
  lines.push(
    `| **Gated AI Auto-Healer** | Public Ops CI | Groq (\`gpt-oss-120b\`) + Gemini fallback | **${fmtNum(pa.healerSuccess + pa.healerFailed)}** runs (${fmtNum(pa.healerSuccess)} ok) \`[ACTUAL]\` | Not aggregated \`[MISSING]\` | **${fmtUsd(pa.aiMonthlyUsd)}** | [ESTIMATED] |`
  );
  lines.push('');

  lines.push('### 4D. Cloudflare Infrastructure (D1 + R2 + Workers + Pages Functions)');
  lines.push('');
  lines.push('| Resource | `spacepipe.app` (Public Cloud) | Personal Archive | Tag |');
  lines.push('|---|---:|---:|---|');
  lines.push(
    `| D1 Queries (${days}d: Reads / Writes) | **${fmtNum(pc.cfStats.d1Reads)}** / **${fmtNum(pc.cfStats.d1Writes)}** | **${fmtNum(pa.cfStats.d1Reads)}** / **${fmtNum(pa.cfStats.d1Writes)}** | ${cf?.d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| D1 Rows (${days}d: Read / Written) | **${fmtNum(pc.cfStats.d1RowsRead)}** / **${fmtNum(pc.cfStats.d1RowsWritten)}** | **${fmtNum(pa.cfStats.d1RowsRead)}** / **${fmtNum(pa.cfStats.d1RowsWritten)}** | ${cf?.d1?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| R2 Storage + Ops (${days}d) | **${fmtBytes(pc.cfStats.storageBytes)}** · ${fmtNum(pc.cfStats.classAOps)} A / ${fmtNum(pc.cfStats.classBOps)} B | **${fmtBytes(pa.cfStats.storageBytes)}** · ${fmtNum(pa.cfStats.classAOps)} A / ${fmtNum(pa.cfStats.classBOps)} B | ${cf?.r2Storage?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Workers & Pages Requests (${days}d) | **${fmtNum(pc.cfStats.workerRequests)}** reqs (**${fmtNum(pc.cfStats.workerErrors)}** err) | **${fmtNum(pa.cfStats.workerRequests)}** reqs (**${fmtNum(pa.cfStats.workerErrors)}** err) | ${cf?.workers?.ok || cf?.pages?.ok ? '[ACTUAL]' : '[MISSING]'} |`
  );
  lines.push(
    `| Estimated Monthly Cloudflare Bill | **${fmtUsd(sb.buckets.cloudflare.publicUsd)}** (includes $5 Workers Paid base) | **${fmtUsd(sb.buckets.cloudflare.personalUsd)}** (marginal above free tier) | ${sb.buckets.cloudflare.tag} |`
  );
  lines.push('');

  lines.push('### 4E. GitHub Actions Runner Minutes & Waste');
  lines.push('');
  const ghCostNote = gh?.isPrivateRepo
    ? `Private repo Linux rate (~$0.008/min over 2,000 free min/mo -> ${fmtUsd(Math.max(0, pa.ghTotalMinutes * m.monthlyScale - 2000) * 0.008)}/mo \`[ESTIMATED]\`)`
    : 'Public repo (**$0.00** standard GitHub-hosted runners `[ACTUAL]`)';
  lines.push(`- **Total Runner Time (${days}d) \`[ACTUAL]\`:** **${fmtDec(pa.ghTotalMinutes, 1)} min** across **${fmtNum(gh?.runs?.length || 0)}** analyzed runs (**${fmtDec(pa.ghFailedMinutes, 1)} min** wasted on failed runs; **${fmtNum(pa.ghRetriedRuns)}** Attempt #2+ retries). ${ghCostNote}.`);
  lines.push('');
  if (pa.wfStats.length > 0) {
    lines.push('| Top Workflows by Runner Time | Runs | Passed | Failed | Retries | Total Min | Failed Min |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const w of pa.wfStats.slice(0, 10)) {
      lines.push(
        `| ${w.name} | ${fmtNum(w.total)} | ${fmtNum(w.success)} | ${fmtNum(w.failure)} | ${fmtNum(w.retries)} | ${fmtDec(w.minutes, 1)} | ${fmtDec(w.failedMinutes, 1)} |`
      );
    }
    lines.push('');
  }

  // =========================================================================
  // SECTION 5: FAILURES, RETRIES, SELF-HEALING & WASTE
  // =========================================================================
  lines.push('## 5. Failures, Retries, Self-Healing & Waste');
  lines.push('');
  lines.push('### Public Cloud (`spacepipe.app`) Job Failures by Category `[ACTUAL]`');
  lines.push('');
  const failCats = d1?.ok && Array.isArray(d1.failureCategories) ? d1.failureCategories : [];
  if (failCats.length > 0) {
    lines.push('| Failure Category | Job Type | Failed/Queued (${days}d) | All-Time | Attempts (${days}d) | Meaning |'.replace(/\$\{days\}/g, String(days)));
    lines.push('|---|---|---:|---:|---:|---|');
    const catMeanings = {
      transient: 'Temporary network/worker/API snag (auto-retried up to 3×)',
      live_wait: 'X Space was still live; queued to auto-save when finished',
      permanent: 'Unfixable Space/user limitation (replay off, deleted, private)',
      quota: 'Storage or daily limit hit',
      uncategorized: 'Older/unclassified failure',
    };
    for (const fc of failCats) {
      const key = String(fc.failure_category || 'uncategorized');
      lines.push(
        `| \`${key}\` | \`${fc.job_type}\` | ${fmtNum(fc.window_cnt)} | ${fmtNum(fc.total_cnt)} | ${fmtNum(fc.window_attempts)} | ${catMeanings[key] || 'Worker failure'} |`
      );
    }
  } else {
    lines.push(`- **0** failed or retrying public cloud jobs recorded in D1.`);
  }
  lines.push('');

  lines.push('### Self-Healing, Auto-Healer & Watchdog Activity `[ACTUAL]`');
  lines.push('');
  const healEvents = d1?.ok && Array.isArray(d1.autoHealEvents) ? d1.autoHealEvents : [];
  if (healEvents.length > 0) {
    lines.push('| Event Category | Action | Status | Count (${days}d) | All-Time |'.replace('${days}', String(days)));
    lines.push('|---|---|---|---:|---:|');
    for (const ev of healEvents) {
      lines.push(
        `| \`${ev.category}\` | \`${ev.action_taken}\` | \`${ev.status}\` | ${fmtNum(ev.window_cnt)} | ${fmtNum(ev.total_cnt)} |`
      );
    }
  } else {
    lines.push('- **0** rows in `auto_heal_events` (no auto-heal dispatches or production rollbacks recorded in D1 yet).');
  }
  lines.push('');
  lines.push(`- **Public Health Watchdog Runs (${days}d) \`[ACTUAL]\`:** **${fmtNum(pa.watchdogRuns)}** total (**${fmtNum(pa.watchdogFailed)}** failed).`);
  lines.push(`- **Gated AI Auto-Healer Workflow Runs (${days}d) \`[ACTUAL]\`:** **${fmtNum(pa.healerSuccess)}** succeeded, **${fmtNum(pa.healerFailed)}** failed.`);
  lines.push(`- **Estimated Wasted Spend on Failed/Retried Jobs (${days}d) \`[ESTIMATED]\`:** **${fmtUsd(pc.modalWastedUsdEst)}** on public Modal compute + **${fmtDec(pa.ghFailedMinutes, 1)} min** of failed GitHub Actions CI time.`);
  lines.push('');

  // =========================================================================
  // SECTION 6: PER-USER & UNIT ECONOMICS
  // =========================================================================
  lines.push('## 6. Per-User & Unit Economics (`spacepipe.app`)');
  lines.push('');
  lines.push('User identities are strictly anonymized (zero emails or personal names).');
  lines.push('');
  const topUsers = d1?.ok && Array.isArray(d1.topUsers) ? d1.topUsers : [];
  if (topUsers.length > 0) {
    lines.push('| Anonymized User | Spaces `[ACTUAL]` | Audio Hours `[ACTUAL]` | Storage `[ACTUAL]` | Est. GPU Sec (${days}d) `[ESTIMATED]` | Director Calls (${days}d) `[ACTUAL]` | Job Fail Rate (${days}d) `[ACTUAL]` |'.replace(/\$\{days\}/g, String(days)));
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    topUsers.forEach((u, idx) => {
      const jobsW = Number(u.jobs_window || 0);
      const failW = Number(u.failed_jobs_window || 0);
      const gpuSec = pc.userGpuSecWindow.get(u.id) || 0;
      lines.push(
        `| ${anonymizeUserId(u.id, idx)} | ${fmtNum(u.space_count)} | ${fmtHours(u.audio_sec)} | ${fmtBytes(u.storage_bytes_used)} | ${fmtDec(gpuSec, 0)}s | ${fmtNum(u.director_units_window)} | ${jobsW > 0 ? fmtPct(failW / jobsW) : '0.0%'} |`
      );
    });
    lines.push('');
  } else {
    lines.push('- No active users found in public D1 yet.');
    lines.push('');
  }

  // Unit economics calculations
  const totalUsers = Math.max(0, Number(ov.total_users || 0));
  const active30 = Math.max(0, Number(ov.active_users_30d || 0));
  const avgStoragePerUser = totalUsers > 0 ? Number(gs.total_bytes_used || 0) / totalUsers : 0;
  const avgAudioHoursWindow = Number(ov.ready_audio_sec_window || 0) / 3600;
  const avgAudioHoursPerSpace =
    Number(ov.ready_spaces || 0) > 0 ? Number(ov.ready_audio_sec_total || 0) / 3600 / Number(ov.ready_spaces || 1) : 1.0;

  // Marginal cost per 1 audio hour (1h transcribe + ingest + 1 month R2 storage ~22MB at 48kbps)
  const marginalGpuPerAudioHr = estimateTranscribeGpuSeconds(3600, 1, '') * PRICING.modalPublicGpuPerSec;
  const marginalIngestPerAudioHr = 45 * PRICING.modalCpuIngestPerSec;
  const marginalR2PerAudioHrMo = (0.022) * PRICING.cfR2StoragePerGbMonth; // ~22 MB/hr at 48 kbps
  const marginalCostPerAudioHr = marginalGpuPerAudioHr + marginalIngestPerAudioHr + marginalR2PerAudioHrMo;
  const marginalCostPerAvgSpace = marginalCostPerAudioHr * Math.max(0.25, avgAudioHoursPerSpace);

  const observedCostPerActiveCustomer = active30 > 0 ? sb.publicTotalUsd / active30 : null;
  // Recommended price to keep infra at <=30% of revenue (70% gross margin) with 2x spike headroom
  const targetPrice = opts.targetPriceUsd;
  const maxAudioHoursAtTargetPrice = (targetPrice * 0.3) / Math.max(0.001, marginalCostPerAudioHr);

  lines.push('### Unit Economics & Pricing Safety Guide `[ESTIMATED]`');
  lines.push('');
  lines.push('| Unit Economics Metric | Value | Plain-English Meaning | Tag |');
  lines.push('|---|---:|---|---|');
  lines.push(
    `| Marginal Cost per 1 Audio Hour | **${fmtUsd(marginalCostPerAudioHr)}** | GPU transcription (~${fmtUsd(marginalGpuPerAudioHr)}) + CPU download (~${fmtUsd(marginalIngestPerAudioHr)}) + R2 storage | [ESTIMATED] |`
  );
  lines.push(
    `| Marginal Cost per Average Space (${fmtDec(avgAudioHoursPerSpace, 2)}h) | **${fmtUsd(marginalCostPerAvgSpace)}** | Cost to ingest + transcribe one typical customer Space | [ESTIMATED] |`
  );
  lines.push(
    `| Average Storage per Account | **${fmtBytes(avgStoragePerUser)}** | Across ${fmtNum(totalUsers)} active user(s) | [ACTUAL] |`
  );
  lines.push(
    `| Current Cost per Active Customer (30d) | ${observedCostPerActiveCustomer !== null ? `**${fmtUsd(observedCostPerActiveCustomer)}**` : '_0 active users_'} | Includes $5/mo Cloudflare fixed base spread across ${fmtNum(active30)} active user(s) | ${observedCostPerActiveCustomer !== null ? '[ESTIMATED]' : '[MISSING]'} |`
  );
  lines.push(
    `| Break-Even Safety Cap at **${fmtUsd(targetPrice)}/mo** Plan | **~${fmtNum(maxAudioHoursAtTargetPrice)} audio hrs/mo** per customer | Keeps infra at **<=30% of revenue** (70% gross margin) even before dedupe savings | [ESTIMATED] |`
  );
  lines.push(
    `| Recommended Monthly Modal Budget Rule | **2× expected customer GPU spend** | Dedicate a separate Modal workspace for \`spacepipe.app\` with alerts at 50% / 80% / 95% | [ESTIMATED] |`
  );
  lines.push('');

  // =========================================================================
  // SECTION 7: DATA INTEGRITY & "WHAT CAN'T BE MEASURED YET" AUDIT
  // =========================================================================
  lines.push('## 7. Data Integrity & "What Can\'t Be Measured Yet" Audit');
  lines.push('');
  lines.push('### Live Telemetry Connection Status');
  lines.push('');
  lines.push('| Source | Status | Coverage |');
  lines.push('|---|---|---|');
  lines.push(`| Cloudflare D1 (\`spacepipe-public-db\`) | ${d1?.ok ? 'Connected `[ACTUAL]`' : `Unavailable (${d1?.error || 'not configured'})`} | Users, Spaces, jobs, retries, watchers, Director units, auto-heal events |`);
  lines.push(`| Cloudflare Web Analytics (RUM) | ${cf?.rum?.ok ? 'Connected `[ACTUAL]`' : `Unavailable (${cf?.rum?.error || 'not configured'})`} | Visits, page views, top paths, referrers, devices |`);
  lines.push(`| Cloudflare Infra GraphQL (D1 / R2 / Workers / Pages) | ${cf?.r2Storage?.ok || cf?.workers?.ok ? 'Connected `[ACTUAL]`' : 'Partial / Unavailable'} | Exact R2 bytes & ops, D1 queries/rows, Worker/Pages requests & errors |`);
  lines.push(`| GitHub Actions API | ${gh?.ok ? 'Connected `[ACTUAL]`' : `Unavailable (${gh?.error || 'not configured'})`} | Workflow runs, failures, Attempt #2 retries, runner minutes, release count |`);
  lines.push(`| Local Archive Manifests | Connected \`[ACTUAL]\` | \`transcription_status.json\`, \`clips_catalog.json\`, \`r2_audio_streams.json\`, \`pipeline_health.json\` |`);
  lines.push('| Stripe / Subscriptions | `[MISSING]` | No payment provider or plan-tier tables exist in D1 yet |');
  lines.push('| Modal Billing API | `[MISSING]` | No per-job GPU-seconds or billing-cycle invoice API wired |');
  lines.push('| Kaggle Live Quota API | `[MISSING]` locally | `KAGGLE_API_TOKEN` is only in GitHub Actions Secrets, not `.env*` |');
  lines.push('');

  lines.push('### Prioritized Checklist: Smallest Logging Additions to Reach 100% `[ACTUAL]`');
  lines.push('');
  lines.push('Ordered by **highest business value for the smallest code change**:');
  lines.push('');
  lines.push('1. **Log exact Modal GPU/CPU seconds on `job-callback` (15 min):** Add `compute_seconds REAL` and `gpu_type TEXT` columns to `ingest_jobs`, have `scripts/modal_public_ingest.py` sum actual container `time.monotonic()` seconds across chunks, and send them in the completion/failure callback. Turns Modal GPU spend & retry waste from `[ESTIMATED]` → **`[ACTUAL]`**.');
  lines.push('2. **Persist Prompt Director token counts in D1 (10 min):** `functions/api/montage/direct/[[path]].ts` already receives `usage.prompt_tokens` and `usage.completion_tokens` from Inception Mercury—add `input_tokens` and `output_tokens` columns to `director_usage_daily` (and `director_global_daily`) and increment them inside the completion update. Turns Prompt Director AI spend from `[ESTIMATED]` → **`[ACTUAL]`**.');
  lines.push('3. **Add a `subscriptions` / `billing_events` table when wiring Stripe (30 min):** Store `user_id`, `plan_tier`, `status`, `monthly_price_cents`, and Stripe invoice webhooks in D1. Unlocks **`[ACTUAL]`** Monthly Revenue, Gross Margin, and ARPU automatically.');
  lines.push('4. **Log cleanup-worker freed bytes in `auto_heal_events` (5 min):** In `cloudflare/public-cleanup-worker/src/worker.ts`, insert one summary row into `auto_heal_events` (`category = \'cleanup\'`) with `freed_bytes` whenever audio or expired uploads are deleted. Turns R2 cleanup savings from `[MISSING]` → **`[ACTUAL]`**.');
  lines.push('5. **Add a tiny `ai_api_usage` log line in CI scripts (10 min):** Have `scripts/find_and_cut_best_clips.py` and `scripts/ai_auto_healer.py` emit a 1-line JSON summary (`provider`, `model`, `calls`, `rate_limits_429`, `errors_503`) to job logs or a JSONL artifact so Gemini/Groq rate limits and token costs become **`[ACTUAL]`**.');
  lines.push('6. **Optional: Fire-and-forget Montage export counter (5 min):** Add a 1-row counter in D1 (or Cloudflare Analytics Engine) when a user downloads a rendered Montage so client-side exports move from `[MISSING]` → **`[ACTUAL]`**.');
  lines.push('');

  return lines.join('\n');
}

export function escapeCsvCell(value) {
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  // Guard against spreadsheet formula injection on text cells (allow plain negative numbers)
  if (/^[=+@\t\r]/.test(str) || (/^-/.test(str) && !/^-\d+(\.\d+)?$/.test(str))) {
    str = `'${str}`;
  }
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function cleanTag(tag) {
  return String(tag || '').replace(/^\[|\]$/g, '');
}

function roundCsv(n, digits = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  return v.toFixed(digits);
}

export function renderLedgerCsv(m) {
  const { days, generatedAtIso, scoreboard: sb, publicCloud: pc, personal: pa, d1, cf, gh, localArchive: la, opts } = m;
  const ov = pc.overview;
  const gs = pc.globalStats;
  const rows = [];

  const add = (section, scope, category, metric, value, unit, monthlyUsd, tag, notes) => {
    rows.push([
      section,
      scope,
      category,
      metric,
      value,
      unit,
      monthlyUsd === '' || monthlyUsd === null || monthlyUsd === undefined ? '' : roundCsv(monthlyUsd, 2),
      cleanTag(tag),
      redactSensitive(notes || '', 260),
    ]);
  };

  // 1. Monthly 3-Bucket Scoreboard (Right at the top!)
  const s1 = '1. Monthly 3-Bucket Scoreboard';
  add(s1, 'spacepipe.app', 'GPU Compute (Modal)', 'Modal GPU + CPU Monthly Run-Rate', roundCsv(sb.buckets.modal.publicUsd), 'USD/mo', sb.buckets.modal.publicUsd, pc.modalPublicTag, `Window: ${days}d; L4/A10G + 8-CPU ingest`);
  add(s1, 'Personal Archive', 'GPU Compute (Modal)', 'Modal Personal Fallback Monthly Run-Rate', roundCsv(sb.buckets.modal.personalUsd), 'USD/mo', sb.buckets.modal.personalUsd, opts.modalPersonalActualUsd !== null ? 'ACTUAL' : 'ESTIMATED', `Window: ${days}d; ${pa.modalSuccessRuns} ok / ${pa.modalFailedRuns} failed`);
  add(s1, 'Combined', 'GPU Compute (Modal)', 'Combined Modal Monthly Total', roundCsv(sb.buckets.modal.totalUsd), 'USD/mo', sb.buckets.modal.totalUsd, sb.buckets.modal.tag, 'Bucket 1 of 3');

  add(s1, 'spacepipe.app', 'AI / API Calls', 'Prompt Director Monthly Run-Rate', roundCsv(sb.buckets.ai.publicUsd), 'USD/mo', sb.buckets.ai.publicUsd, sb.buckets.ai.tag, `${pc.directorUnitsWindow} units in ${days}d`);
  add(s1, 'Personal Archive', 'AI / API Calls', 'Clips (Gemini Free) + Auto-Healer Monthly Run-Rate', roundCsv(sb.buckets.ai.personalUsd), 'USD/mo', sb.buckets.ai.personalUsd, 'ESTIMATED', 'Clips on Gemini Free Tier ($0) + Groq/Gemini Auto-Healer');
  add(s1, 'Combined', 'AI / API Calls', 'Combined AI / API Monthly Total', roundCsv(sb.buckets.ai.totalUsd), 'USD/mo', sb.buckets.ai.totalUsd, sb.buckets.ai.tag, 'Bucket 2 of 3');

  add(s1, 'spacepipe.app', 'Storage & Hosting (Cloudflare)', 'Cloudflare R2 + Workers/Pages/D1 Monthly', roundCsv(sb.buckets.cloudflare.publicUsd), 'USD/mo', sb.buckets.cloudflare.publicUsd, sb.buckets.cloudflare.tag, 'Includes $5/mo Workers Paid base plan');
  add(s1, 'Personal Archive', 'Storage & Hosting (Cloudflare)', 'Cloudflare Personal R2 + Workers/D1 Marginal Monthly', roundCsv(sb.buckets.cloudflare.personalUsd), 'USD/mo', sb.buckets.cloudflare.personalUsd, 'ESTIMATED', `${fmtBytes(pa.cfStats.storageBytes)} stored across personal buckets`);
  add(s1, 'Combined', 'Storage & Hosting (Cloudflare)', 'Combined Cloudflare Monthly Total', roundCsv(sb.buckets.cloudflare.totalUsd), 'USD/mo', sb.buckets.cloudflare.totalUsd, sb.buckets.cloudflare.tag, 'Bucket 3 of 3');

  add(s1, 'spacepipe.app', 'Scoreboard Totals', 'Total spacepipe.app Monthly Infra Spend', roundCsv(sb.publicTotalUsd), 'USD/mo', sb.publicTotalUsd, 'ESTIMATED', 'Sum of all 3 customer buckets');
  add(s1, 'Personal Archive', 'Scoreboard Totals', 'Total Personal Archive Monthly Infra Spend', roundCsv(sb.personalTotalUsd), 'USD/mo', sb.personalTotalUsd, 'ESTIMATED', 'Sum of all 3 personal archive buckets');
  add(s1, 'Combined', 'Scoreboard Totals', 'Combined 3-Bucket Monthly Infra Spend', roundCsv(sb.combinedTotalUsd), 'USD/mo', sb.combinedTotalUsd, 'ESTIMATED', `Generated ${generatedAtIso}`);
  add(s1, 'spacepipe.app', 'Scoreboard Totals', 'Monthly Customer Revenue', sb.monthlyRevenueUsd !== null ? roundCsv(sb.monthlyRevenueUsd) : '', 'USD/mo', sb.monthlyRevenueUsd ?? '', sb.revenueTag, sb.monthlyRevenueUsd !== null ? 'Supplied via --monthly-revenue' : 'No Stripe/plan tables wired in D1 yet');
  add(s1, 'spacepipe.app', 'Scoreboard Totals', 'spacepipe.app Infra % of Revenue (Target 20%-40%)', sb.publicPctOfRev !== null ? roundCsv(sb.publicPctOfRev * 100, 1) : '', '%', '', sb.publicPctOfRev !== null ? 'ESTIMATED' : 'MISSING', 'Target range: 20% to 40% of revenue');
  add(s1, 'Combined', 'Scoreboard Totals', 'Combined Infra % of Revenue (Target 20%-40%)', sb.combinedPctOfRev !== null ? roundCsv(sb.combinedPctOfRev * 100, 1) : '', '%', '', sb.combinedPctOfRev !== null ? 'ESTIMATED' : 'MISSING', 'Includes personal archive + customer cloud');
  add(s1, 'spacepipe.app', 'Scoreboard Totals', 'Estimated Cost per Active Customer (30d)', sb.estCostPerActiveCustomer !== null ? roundCsv(sb.estCostPerActiveCustomer) : '', 'USD/customer/mo', sb.estCostPerActiveCustomer ?? '', sb.estCostPerActiveCustomer !== null ? 'ESTIMATED' : 'MISSING', `Based on ${ov.active_users_30d || 0} active user(s) in 30d`);
  add(s1, 'Combined', 'Scoreboard Totals', 'Remaining Profit / Safety Buffer', sb.remainingProfitBuffer !== null ? roundCsv(sb.remainingProfitBuffer) : '', 'USD/mo', sb.remainingProfitBuffer ?? '', sb.remainingProfitBuffer !== null ? 'ESTIMATED' : 'MISSING', 'Monthly revenue minus combined 3-bucket spend');

  // 2. Inbound Traffic, Uploads & Revenue
  const s2 = '2. Everything Coming In';
  add(s2, 'spacepipe.app', 'Web Traffic', `Website Visits (${days}d)`, cf?.rum?.visits || 0, 'visits', '', cf?.rum?.ok ? 'ACTUAL' : 'MISSING', 'Cloudflare Web Analytics RUM');
  add(s2, 'spacepipe.app', 'Web Traffic', `Website Page Views (${days}d)`, cf?.rum?.pageViews || 0, 'views', '', cf?.rum?.ok ? 'ACTUAL' : 'MISSING', 'Cloudflare Web Analytics RUM');
  add(s2, 'spacepipe.app', 'Accounts', 'Total Active User Accounts', ov.total_users || 0, 'users', '', d1?.ok ? 'ACTUAL' : 'MISSING', `+${ov.new_users_window || 0} new in ${days}d; ${ov.active_users_7d || 0} active 7d; ${ov.active_users_30d || 0} active 30d`);
  add(s2, 'spacepipe.app', 'Ingest', `URL Ingest Jobs (${days}d)`, pc.ingestUrlJobs, 'jobs', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${pc.ingestCached} instant-cloned, ${pc.ingestUrlJobs - pc.ingestCached} fresh`);
  add(s2, 'spacepipe.app', 'Ingest', `Local Audio Upload Jobs (${days}d)`, pc.localUploadJobs, 'jobs', '', d1?.ok ? 'ACTUAL' : 'MISSING', 'Never cross-user deduplicated');
  add(s2, 'spacepipe.app', 'Watchers', 'Enabled Cloud Watchers', d1?.watchers?.enabled_watchers || 0, 'watchers', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${d1?.watchers?.total_spaces_queued || 0} Spaces queued all-time`);
  add(s2, 'spacepipe.app', 'AI Requests', `Prompt Director Units (${days}d)`, pc.directorUnitsWindow, 'units', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${pc.directorUnitsAll} units all-time`);
  add(s2, 'spacepipe.app', 'API Traffic', `Pages + Worker Requests (${days}d)`, pc.cfStats.workerRequests, 'requests', '', cf?.workers?.ok || cf?.pages?.ok ? 'ACTUAL' : 'MISSING', `${pc.cfStats.workerErrors} errors`);
  add(s2, 'Personal Archive', 'API Traffic', `Personal Worker Requests (${days}d)`, pa.cfStats.workerRequests, 'requests', '', cf?.workers?.ok ? 'ACTUAL' : 'MISSING', `${pa.cfStats.workerErrors} errors`);
  const expiredUp = (d1?.pendingUploads || []).find(r => r.status === 'expired');
  add(s2, 'spacepipe.app', 'Rejected / Expired', 'Expired Pending Uploads', expiredUp?.cnt || 0, 'uploads', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${fmtBytes(expiredUp?.expected_bytes || 0)} cleaned after 2h`);
  add(s2, 'spacepipe.app', 'Rejected / Expired', 'Pre-DB Blocked API Calls (400/401/413/429)', '', 'requests', '', 'MISSING', 'Not logged before D1 writes');
  add(s2, 'Personal Archive', 'CI Triggers', `GitHub Actions Runs (${days}d)`, gh?.totalCountInWindow || 0, 'runs', '', gh?.ok ? 'ACTUAL' : 'MISSING', gh?.truncated ? `Analyzed latest ${gh.sampledCount} runs` : 'All runs in window analyzed');

  // 3. Outputs, Storage & Delivery
  const s3 = '3. Everything Going Out';
  add(s3, 'spacepipe.app', 'Transcripts', 'Finished Customer Transcripts (All-Time)', ov.transcribed_spaces || 0, 'spaces', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${pc.transcribeJobs} transcribe jobs in ${days}d (${pc.transcribeCached} cached)`);
  add(s3, 'Personal Archive', 'Transcripts', 'Finished Archive Transcripts (All-Time)', la.txStatus?.transcribed_count ?? la.indexedEpisodesCount, 'episodes', '', 'ACTUAL', `${roundCsv(la.indexedAudioSec / 3600, 1)} total audio hours indexed`);
  add(s3, 'spacepipe.app', 'Audio Hours', `Customer Audio Hours Ready (${days}d)`, roundCsv((ov.ready_audio_sec_window || 0) / 3600, 2), 'hours', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${roundCsv((ov.ready_audio_sec_total || 0) / 3600, 2)}h all-time`);
  add(s3, 'spacepipe.app', 'Clips', 'Customer Saved Clips (All-Time)', d1?.clips?.total_clips || 0, 'clips', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${fmtBytes(d1?.clips?.total_clip_bytes || 0)}`);
  add(s3, 'Personal Archive', 'Clips', 'Verified Archive Highlight Clips', la.clipsCount, 'clips', '', 'ACTUAL', la.hasClipsXml ? 'clips.xml active' : 'no clips.xml');
  add(s3, 'spacepipe.app', 'Exports', 'Montage Studio Exports', '', 'exports', '', 'MISSING', 'Rendered client-side in browser; not logged');
  add(s3, 'spacepipe.app', 'R2 Storage', 'Customer R2 Storage Used', roundCsv(pc.cfStats.storageBytes / 1024 ** 3, 3), 'GB', '', cf?.r2Storage?.ok ? 'ACTUAL' : 'ESTIMATED', `${pc.cfStats.objects} objects`);
  add(s3, 'Personal Archive', 'R2 Storage', 'Personal Archive R2 Storage Used', roundCsv(pa.cfStats.storageBytes / 1024 ** 3, 3), 'GB', '', cf?.r2Storage?.ok ? 'ACTUAL' : 'ESTIMATED', `${pa.cfStats.objects} objects`);
  add(s3, 'spacepipe.app', 'R2 Delivery', `Customer R2 Egress (${days}d)`, roundCsv(pc.cfStats.egressBytes / 1024 ** 3, 3), 'GB', 0, cf?.r2Ops?.ok ? 'ACTUAL' : 'MISSING', `${pc.cfStats.classAOps} writes / ${pc.cfStats.classBOps} reads ($0 egress)`);
  add(s3, 'Personal Archive', 'R2 Delivery', `Personal Archive R2 Egress (${days}d)`, roundCsv(pa.cfStats.egressBytes / 1024 ** 3, 3), 'GB', 0, cf?.r2Ops?.ok ? 'ACTUAL' : 'MISSING', `${pa.cfStats.classAOps} writes / ${pa.cfStats.classBOps} reads ($0 egress)`);
  add(s3, 'Personal Archive', 'Distribution', 'GitHub Releases + R2 Fast-Start Streams', gh?.releaseCountEstimate ?? '', 'releases', 0, gh?.ok ? 'ACTUAL' : 'MISSING', `${la.r2StreamCount} fast-start R2 streams`);

  // 4. Compute & Infra Breakdown
  const s4 = '4. Compute & Hosting Breakdown';
  add(s4, 'spacepipe.app', 'Modal GPU', `Public Modal GPU Seconds (${days}d)`, roundCsv(pc.gpuSecEst, 0), 'seconds', pc.gpuSecEst * PRICING.modalPublicGpuPerSec * m.monthlyScale, 'ESTIMATED', 'L4/A10G pool; actual per-job GPU seconds not logged yet');
  add(s4, 'spacepipe.app', 'Modal CPU', `Public Modal Ingest CPU Seconds (${days}d)`, roundCsv(pc.cpuSecEst, 0), 'seconds', pc.cpuSecEst * PRICING.modalCpuIngestPerSec * m.monthlyScale, 'ESTIMATED', '8 CPU / 8 GB RAM ingest containers');
  add(s4, 'spacepipe.app', 'Deduplication Savings', `Modal Savings from Instant-Clone Cache (${days}d)`, roundCsv(pc.dedupeSavedUsdEst, 2), 'USD saved', '', 'ESTIMATED', `${roundCsv(pc.dedupeSavedGpuSec, 0)}s GPU saved`);
  add(s4, 'Personal Archive', 'Modal GPU', `Personal Modal GPU Seconds (${days}d)`, roundCsv(pa.modalGpuSecEst, 0), 'seconds', pa.modalMonthlyUsd, 'ESTIMATED', `${pa.modalSuccessRuns} succeeded / ${pa.modalFailedRuns} failed runs`);
  add(s4, 'Personal Archive', 'Kaggle GPU', `Kaggle Free Dual-T4 Runs (${days}d)`, pa.kaggleSuccess + pa.kaggleFailed, 'runs', 0, 'ACTUAL', `${pa.kaggleSuccess} succeeded / ${pa.kaggleFailed} failed; live quota MISSING locally`);
  add(s4, 'Personal Archive', 'AI Clips', `Gemini Free-Tier Clip Runs (${days}d)`, pa.clipsSuccess + pa.clipsFailed, 'runs', 0, 'ACTUAL', `${pa.clipsSuccess} succeeded / ${pa.clipsFailed} failed`);
  add(s4, 'spacepipe.app', 'AI Auto-Healer', `Auto-Healer Runs (${days}d)`, pa.healerSuccess + pa.healerFailed, 'runs', pa.aiMonthlyUsd, 'ACTUAL', `${pa.healerSuccess} succeeded / ${pa.healerFailed} failed`);
  add(s4, 'spacepipe.app', 'Cloudflare D1', `Public D1 Rows Read / Written (${days}d)`, pc.cfStats.d1RowsRead, 'rows_read', '', cf?.d1?.ok ? 'ACTUAL' : 'MISSING', `${pc.cfStats.d1RowsWritten} rows written; ${pc.cfStats.d1Reads} read / ${pc.cfStats.d1Writes} write queries`);
  add(s4, 'Personal Archive', 'Cloudflare D1', `Personal D1 Rows Read / Written (${days}d)`, pa.cfStats.d1RowsRead, 'rows_read', '', cf?.d1?.ok ? 'ACTUAL' : 'MISSING', `${pa.cfStats.d1RowsWritten} rows written; ${pa.cfStats.d1Reads} read / ${pa.cfStats.d1Writes} write queries`);
  add(s4, 'Personal Archive', 'GitHub Actions', `Total CI Runner Minutes (${days}d)`, roundCsv(pa.ghTotalMinutes, 1), 'minutes', gh?.isPrivateRepo ? Math.max(0, pa.ghTotalMinutes * m.monthlyScale - 2000) * 0.008 : 0, 'ACTUAL', `${roundCsv(pa.ghFailedMinutes, 1)} min failed; ${pa.ghRetriedRuns} retries`);

  for (const w of pa.wfStats.slice(0, 12)) {
    add(s4, 'Personal Archive', 'GitHub Workflow', w.name, roundCsv(w.minutes, 1), 'minutes', '', 'ACTUAL', `${w.total} runs (${w.success} ok, ${w.failure} failed, ${w.retries} retries, ${roundCsv(w.failedMinutes, 1)}m failed)`);
  }

  // 5. Failures, Retries, Self-Healing & Waste
  const s5 = '5. Failures, Retries & Waste';
  add(s5, 'spacepipe.app', 'Job Failures', `Public Failed Jobs (${days}d)`, pc.failedJobsWindow, 'jobs', '', d1?.ok ? 'ACTUAL' : 'MISSING', `${roundCsv(pc.failRate * 100, 1)}% fail rate across ${pc.jobsCountWindow} jobs; ${pc.retriesWindow} retries`);
  add(s5, 'spacepipe.app', 'Failure Waste', `Estimated Wasted Modal Compute (${days}d)`, roundCsv(pc.modalWastedUsdEst, 2), 'USD', pc.modalWastedUsdEst * m.monthlyScale, 'ESTIMATED', `${roundCsv(pc.gpuSecWastedEst, 0)}s GPU + ${roundCsv(pc.cpuSecWastedEst, 0)}s CPU wasted`);
  add(s5, 'Personal Archive', 'CI Waste', `Failed GitHub Actions Minutes (${days}d)`, roundCsv(pa.ghFailedMinutes, 1), 'minutes', '', gh?.ok ? 'ACTUAL' : 'MISSING', `${pa.ghFailedRuns} failed runs`);
  add(s5, 'spacepipe.app', 'Watchdog', `Public Health Watchdog Runs (${days}d)`, pa.watchdogRuns, 'runs', '', gh?.ok ? 'ACTUAL' : 'MISSING', `${pa.watchdogFailed} failed`);
  for (const fc of d1?.ok && Array.isArray(d1.failureCategories) ? d1.failureCategories : []) {
    add(s5, 'spacepipe.app', 'Failure Category', `${fc.failure_category} (${fc.job_type})`, fc.window_cnt, 'jobs', '', 'ACTUAL', `${fc.total_cnt} all-time; ${fc.window_attempts} attempts in ${days}d`);
  }

  // 6. Per-User & Unit Economics
  const s6 = '6. Per-User & Unit Economics';
  const topUsers = d1?.ok && Array.isArray(d1.topUsers) ? d1.topUsers : [];
  topUsers.forEach((u, idx) => {
    const jobsW = Number(u.jobs_window || 0);
    const failW = Number(u.failed_jobs_window || 0);
    const gpuSec = pc.userGpuSecWindow.get(u.id) || 0;
    const estUserMonthlyUsd = gpuSec * PRICING.modalPublicGpuPerSec * m.monthlyScale;
    add(
      s6,
      'spacepipe.app',
      'Top User (Anonymized)',
      anonymizeUserId(u.id, idx).replace(/`/g, ''),
      roundCsv(Number(u.audio_sec || 0) / 3600, 2),
      'audio_hours',
      estUserMonthlyUsd,
      'ACTUAL',
      `${u.space_count} spaces; ${fmtBytes(u.storage_bytes_used)}; ${roundCsv(gpuSec, 0)}s est GPU; ${u.director_units_window} Director calls; ${jobsW > 0 ? roundCsv((failW / jobsW) * 100, 1) : '0.0'}% fail rate`
    );
  });

  const avgAudioHoursPerSpace =
    Number(ov.ready_spaces || 0) > 0 ? Number(ov.ready_audio_sec_total || 0) / 3600 / Number(ov.ready_spaces || 1) : 1.0;
  const marginalGpuPerAudioHr = estimateTranscribeGpuSeconds(3600, 1, '') * PRICING.modalPublicGpuPerSec;
  const marginalIngestPerAudioHr = 45 * PRICING.modalCpuIngestPerSec;
  const marginalR2PerAudioHrMo = 0.022 * PRICING.cfR2StoragePerGbMonth;
  const marginalCostPerAudioHr = marginalGpuPerAudioHr + marginalIngestPerAudioHr + marginalR2PerAudioHrMo;
  const marginalCostPerAvgSpace = marginalCostPerAudioHr * Math.max(0.25, avgAudioHoursPerSpace);
  const maxAudioHoursAtTargetPrice = (opts.targetPriceUsd * 0.3) / Math.max(0.001, marginalCostPerAudioHr);

  add(s6, 'spacepipe.app', 'Unit Economics', 'Marginal Cost per 1 Audio Hour', roundCsv(marginalCostPerAudioHr, 3), 'USD/hr', '', 'ESTIMATED', 'GPU transcribe + CPU ingest + 1 month R2 storage');
  add(s6, 'spacepipe.app', 'Unit Economics', `Marginal Cost per Average Space (${roundCsv(avgAudioHoursPerSpace, 2)}h)`, roundCsv(marginalCostPerAvgSpace, 2), 'USD/space', '', 'ESTIMATED', 'Typical customer Space ingest + transcribe');
  add(s6, 'spacepipe.app', 'Unit Economics', `Safe Monthly Audio Cap at $${roundCsv(opts.targetPriceUsd, 0)}/mo Plan`, Math.round(maxAudioHoursAtTargetPrice), 'audio_hours/mo', '', 'ESTIMATED', 'Keeps infra <=30% of revenue (70% gross margin)');

  // 7. Prioritized Logging Checklist
  const s7 = '7. Logging Upgrade Checklist';
  add(s7, 'spacepipe.app', 'Priority 1', 'Log exact Modal GPU/CPU seconds on job-callback', '15', 'min effort', '', 'MISSING', 'Turns Modal GPU spend & retry waste from ESTIMATED -> ACTUAL');
  add(s7, 'spacepipe.app', 'Priority 2', 'Persist Prompt Director prompt/completion tokens in D1', '10', 'min effort', '', 'MISSING', 'Turns Director AI spend from ESTIMATED -> ACTUAL');
  add(s7, 'spacepipe.app', 'Priority 3', 'Add subscriptions & billing_events tables with Stripe', '30', 'min effort', '', 'MISSING', 'Unlocks ACTUAL Monthly Revenue, Gross Margin, and ARPU');
  add(s7, 'spacepipe.app', 'Priority 4', 'Log cleanup-worker freed bytes in auto_heal_events', '5', 'min effort', '', 'MISSING', 'Turns R2 cleanup savings from MISSING -> ACTUAL');
  add(s7, 'Personal Archive', 'Priority 5', 'Emit 1-line JSON AI usage summary in clips & auto-healer CI', '10', 'min effort', '', 'MISSING', 'Tracks ACTUAL Gemini/Groq calls and 429/503 rate limits');
  add(s7, 'spacepipe.app', 'Priority 6', 'Add lightweight Montage export counter', '5', 'min effort', '', 'MISSING', 'Tracks client-side Montage downloads');

  const header = ['Section', 'Scope', 'Category', 'Metric', 'Value', 'Unit', 'Monthly_USD', 'Data_Tag', 'Notes'];
  const csvLines = [header.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    csvLines.push(row.map(escapeCsvCell).join(','));
  }
  // Prepend UTF-8 BOM so Microsoft Excel opens currency & punctuation cleanly
  return `\uFEFF${csvLines.join('\r\n')}\r\n`;
}

export async function generateOpsLedger(argv = process.argv.slice(2), fetchImpl = fetch) {
  const opts = parseCliArgs(argv);
  const env = loadMergedEnvFiles(ROOT);
  const localArchive = readLocalArchiveManifests(ROOT);

  let d1 = { ok: false, error: 'Offline mode (--offline)' };
  let cf = {
    ok: false,
    rum: { ok: false, visits: 0, pageViews: 0, topPaths: [], referrers: [], devices: [], error: 'Offline mode' },
    d1: { ok: false, rows: [], error: 'Offline mode' },
    r2Storage: { ok: false, rows: [], error: 'Offline mode' },
    r2Ops: { ok: false, rows: [], error: 'Offline mode' },
    workers: { ok: false, rows: [], error: 'Offline mode' },
    pages: { ok: false, rows: [], error: 'Offline mode' },
  };
  let gh = { ok: false, error: 'Offline mode (--offline)' };

  if (!opts.offline) {
    [d1, cf, gh] = await Promise.all([
      fetchPublicD1Ledger(env, opts.days, fetchImpl),
      fetchCloudflareAnalytics(env, opts.days, fetchImpl),
      fetchGitHubActionsLedger(env, opts.days, fetchImpl),
    ]);
  }

  const model = buildLedgerModel({
    days: opts.days,
    opts,
    env,
    d1,
    cf,
    gh,
    localArchive,
  });

  const markdown = renderLedgerMarkdown(model);
  const csv = renderLedgerCsv(model);
  const parsedOut = path.parse(opts.out);
  const csvPath = opts.csvOut || path.join(parsedOut.dir, `${parsedOut.name}.csv`);

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.mkdirSync(path.dirname(csvPath), { recursive: true });
  fs.writeFileSync(opts.out, markdown, 'utf8');
  fs.writeFileSync(csvPath, csv, 'utf8');

  let snapshotPath = null;
  let csvSnapshotPath = null;
  if (opts.snapshot) {
    const dateSlug = model.generatedAtIso.slice(0, 10);
    snapshotPath = path.join(parsedOut.dir, `${parsedOut.name}_${dateSlug}${parsedOut.ext}`);
    const parsedCsv = path.parse(csvPath);
    csvSnapshotPath = path.join(parsedCsv.dir, `${parsedCsv.name}_${dateSlug}${parsedCsv.ext}`);
    fs.writeFileSync(snapshotPath, markdown, 'utf8');
    fs.writeFileSync(csvSnapshotPath, csv, 'utf8');
  }

  return { opts, model, markdown, csv, outPath: opts.out, csvPath, snapshotPath, csvSnapshotPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  generateOpsLedger()
    .then(({ outPath, csvPath, snapshotPath, csvSnapshotPath, model }) => {
      const relOut = path.relative(ROOT, outPath).replace(/\\/g, '/');
      const relCsv = path.relative(ROOT, csvPath).replace(/\\/g, '/');
      console.log(`[ops-ledger] Wrote Markdown ledger to ${relOut}`);
      console.log(`[ops-ledger] Wrote spreadsheet CSV ledger to ${relCsv}`);
      if (snapshotPath) {
        console.log(`[ops-ledger] Wrote dated snapshots: ${path.relative(ROOT, snapshotPath).replace(/\\/g, '/')} & ${path.relative(ROOT, csvSnapshotPath).replace(/\\/g, '/')}`);
      }
      console.log(
        `[ops-ledger] Sources: D1=${model.d1?.ok ? 'ok' : 'unavailable'}, CF-RUM=${model.cf?.rum?.ok ? 'ok' : 'unavailable'}, CF-Infra=${model.cf?.r2Storage?.ok ? 'ok' : 'unavailable'}, GitHub=${model.gh?.ok ? 'ok' : 'unavailable'}`
      );
      console.log(
        `[ops-ledger] 3-Bucket Est. Monthly Spend: spacepipe.app=${fmtUsd(model.scoreboard.publicTotalUsd)} | personal=${fmtUsd(model.scoreboard.personalTotalUsd)} | combined=${fmtUsd(model.scoreboard.combinedTotalUsd)}`
      );
    })
    .catch(err => {
      console.error(`[ops-ledger] Failed: ${redactSensitive(err?.message || String(err), 300)}`);
      process.exit(1);
    });
}
