/**
 * Lightweight, non-blocking failure alert helper for `spacepipe.app` cloud workers.
 * Supports Discord webhooks (`ALERT_DISCORD_WEBHOOK_URL`) and Resend email alerts
 * (`RESEND_API_KEY` + `ALERT_EMAIL_TO`). Never throws or blocks user responses.
 */
import type { CloudEnv } from './cloudTypes';

export type FailureAlertCategory = 'download' | 'transcription' | 'billing' | 'cleanup' | 'system';

export interface FailureAlertPayload {
  category: FailureAlertCategory;
  title: string;
  message: string;
  severity?: 'warning' | 'error';
  spaceId?: string;
  jobId?: string;
  userId?: string;
  sourceUrl?: string;
  extra?: Record<string, string | number | boolean | null | undefined>;
}

export interface FailureAlertResult {
  discordSent: boolean;
  emailSent: boolean;
}

const CATEGORY_LABELS: Record<FailureAlertCategory, string> = {
  download: 'Download',
  transcription: 'Transcription',
  billing: 'Billing / Payment',
  cleanup: 'Daily Cleanup',
  system: 'System',
};

const ALERT_FETCH_TIMEOUT_MS = 8_000;

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = ALERT_FETCH_TIMEOUT_MS
): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

const SECRET_PATTERNS: Array<{ re: RegExp; repl: string }> = [
  { re: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, repl: '[REDACTED]' },
  { re: /\b(sp_session=)[^;\s]+/gi, repl: '$1[REDACTED]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, repl: '[REDACTED]' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, repl: '[REDACTED]' },
  { re: /\bhf_[A-Za-z0-9]{16,}\b/g, repl: '[REDACTED]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, repl: '[REDACTED]' },
  { re: /\b(?:gsk|sk|rk|pk|whsec|re|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{8,}\b/g, repl: '[REDACTED]' },
  { re: /\b(?:ak|as)-[A-Za-z0-9]{16,}\b/g, repl: '[REDACTED]' },
  { re: /GOCSPX-[A-Za-z0-9_-]{8,}/g, repl: '[REDACTED]' },
  {
    re: /(https:\/\/(?:discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi,
    repl: '$1[REDACTED]',
  },
  {
    re: /((?:x-goog-api-key|x-spacepipe-signature)\s*[:=]\s*)(?:sha256=)?[A-Za-z0-9._~+/=-]{8,}/gi,
    repl: '$1[REDACTED]',
  },
  {
    re: /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD|ACCESS_KEY)[A-Za-z0-9_]*\s*=\s*)['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi,
    repl: '$1[REDACTED]',
  },
  {
    re: /([?&](?:key|api_key|token|access_token|secret|signature|X-Amz-Signature)=)[^&\s#]+/gi,
    repl: '$1[REDACTED]',
  },
];

export function redactAlertText(input: string, maxLen = 400): string {
  const safeMax = Math.max(1, Math.floor(maxLen));
  let clean = String(input || '').trim();
  for (const { re, repl } of SECRET_PATTERNS) {
    clean = clean.replace(re, repl);
  }
  if (clean.length > safeMax) {
    return safeMax === 1 ? '…' : `${clean.slice(0, safeMax - 1)}…`;
  }
  return clean;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildDetailPairs(payload: FailureAlertPayload): Array<{ label: string; value: string }> {
  const pairs: Array<{ label: string; value: string }> = [];
  if (payload.spaceId) pairs.push({ label: 'Space ID', value: redactAlertText(payload.spaceId, 80) });
  if (payload.jobId) pairs.push({ label: 'Job ID', value: redactAlertText(payload.jobId, 80) });
  if (payload.userId) pairs.push({ label: 'User ID', value: redactAlertText(payload.userId, 80) });
  if (payload.sourceUrl) pairs.push({ label: 'Source URL', value: redactAlertText(payload.sourceUrl, 200) });
  if (payload.extra) {
    for (const [k, v] of Object.entries(payload.extra)) {
      if (v === undefined || v === null || v === '') continue;
      pairs.push({ label: redactAlertText(k, 80), value: redactAlertText(String(v), 180) });
    }
  }
  return pairs.slice(0, 25);
}

/**
 * Dispatches failure alerts to any configured channel (Discord webhook and/or Resend email).
 * Always resolves cleanly without throwing so it is safe inside `context.waitUntil(...)`.
 */
export async function sendFailureAlert(
  env: Partial<CloudEnv> | undefined,
  payload: FailureAlertPayload,
  fetchImpl: typeof fetch = fetch
): Promise<FailureAlertResult> {
  if (!env) return { discordSent: false, emailSent: false };

  const discordUrl = (env.ALERT_DISCORD_WEBHOOK_URL || '').trim();
  const resendKey = (env.RESEND_API_KEY || '').trim();
  const emailRecipients = (env.ALERT_EMAIL_TO || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const emailFrom = (env.ALERT_EMAIL_FROM || 'SpacePipe Alerts <alerts@spacepipe.app>').trim();

  if (!discordUrl && !(resendKey && emailRecipients.length > 0)) {
    return { discordSent: false, emailSent: false };
  }

  const categoryLabel = CATEGORY_LABELS[payload.category] || 'System';
  const severity = payload.severity || 'error';
  const cleanTitle = redactAlertText(payload.title, 120);
  const cleanMessage = redactAlertText(payload.message, 600);
  const details = buildDetailPairs(payload);
  const nowIso = new Date().toISOString();

  let discordSent = false;
  let emailSent = false;
  const tasks: Promise<void>[] = [];

  if (discordUrl && /^https:\/\/(?:discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\//i.test(discordUrl)) {
    const embedColor = severity === 'warning' ? 0xf59e0b : 0xef4444;
    const body = {
      username: 'SpacePipe Alerts',
      embeds: [
        {
          title: `[SpacePipe · ${categoryLabel}] ${cleanTitle}`,
          description: cleanMessage,
          color: embedColor,
          fields: details.map(d => ({
            name: d.label || 'Detail',
            value: `\`${d.value.replace(/`/g, "'")}\``,
            inline: d.value.length < 40,
          })),
          footer: { text: 'spacepipe.app' },
          timestamp: nowIso,
        },
      ],
    };
    tasks.push(
      fetchWithTimeout(fetchImpl, discordUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
        .then(res => {
          discordSent = res.ok;
          res.body?.cancel?.().catch(() => {});
        })
        .catch(() => {})
    );
  }

  if (resendKey && emailRecipients.length > 0) {
    const htmlRows = details
      .map(
        d =>
          `<tr><td style="padding:4px 10px 4px 0;color:#64748b;font-weight:600;">${escapeHtml(d.label)}</td><td style="padding:4px 0;font-family:monospace;">${escapeHtml(d.value)}</td></tr>`
      )
      .join('');
    const html = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;color:#0f172a;">
        <h2 style="margin:0 0 8px;color:${severity === 'warning' ? '#b45309' : '#b91c1c'};">
          [SpacePipe · ${escapeHtml(categoryLabel)}] ${escapeHtml(cleanTitle)}
        </h2>
        <p style="margin:0 0 14px;line-height:1.5;">${escapeHtml(cleanMessage)}</p>
        ${htmlRows ? `<table style="border-collapse:collapse;font-size:13px;">${htmlRows}</table>` : ''}
        <p style="margin:16px 0 0;font-size:12px;color:#64748b;">Sent automatically by spacepipe.app at ${escapeHtml(nowIso)}</p>
      </div>
    `.trim();

    tasks.push(
      fetchWithTimeout(fetchImpl, 'https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: emailFrom,
          to: emailRecipients,
          subject: `[SpacePipe ${categoryLabel}] ${cleanTitle}`,
          html,
        }),
      })
        .then(res => {
          emailSent = res.ok;
          res.body?.cancel?.().catch(() => {});
        })
        .catch(() => {})
    );
  }

  await Promise.allSettled(tasks);
  return { discordSent, emailSent };
}

export interface DailySummaryMetrics {
  windowLabel: string;
  visits?: number | null;
  pageViews?: number | null;
  newUsers: number;
  totalUsers: number;
  newSpaces: number;
  totalSpaces: number;
  transcriptionsCompleted: number;
  failedJobs: number;
  totalStorageBytes: number;
}

export function formatBytesShort(bytes: number): string {
  const num = Number(bytes);
  const b = Number.isFinite(num) && num > 0 ? num : 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDailySummaryText(m: DailySummaryMetrics): string {
  const visitPart =
    typeof m.visits === 'number'
      ? `${m.visits.toLocaleString()} visits (${(m.pageViews ?? 0).toLocaleString()} page views)`
      : 'Web Analytics visits: view in Studio or Cloudflare';
  return [
    `SpacePipe Daily Summary (${m.windowLabel})`,
    `• Traffic: ${visitPart}`,
    `• Users: +${m.newUsers} new (${m.totalUsers} total)`,
    `• Spaces: +${m.newSpaces} saved (${m.totalSpaces} total, ${formatBytesShort(m.totalStorageBytes)} stored)`,
    `• Transcripts completed: ${m.transcriptionsCompleted}`,
    `• Failed jobs: ${m.failedJobs}`,
  ].join('\n');
}

/**
 * Sends a clean daily summary report to Discord and/or Resend email.
 * Safe to call inside a Cloudflare Cron worker or local test trigger.
 */
export async function sendDailySummary(
  env: Partial<CloudEnv> | undefined,
  metrics: DailySummaryMetrics,
  fetchImpl: typeof fetch = fetch
): Promise<FailureAlertResult> {
  if (!env) return { discordSent: false, emailSent: false };

  const discordUrl = (env.ALERT_DISCORD_WEBHOOK_URL || '').trim();
  const resendKey = (env.RESEND_API_KEY || '').trim();
  const emailRecipients = (env.ALERT_EMAIL_TO || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const emailFrom = (env.ALERT_EMAIL_FROM || 'SpacePipe Daily <alerts@spacepipe.app>').trim();

  if (!discordUrl && !(resendKey && emailRecipients.length > 0)) {
    return { discordSent: false, emailSent: false };
  }

  const nowIso = new Date().toISOString();
  const summaryText = formatDailySummaryText(metrics);
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (typeof metrics.visits === 'number') {
    fields.push({
      name: 'Visits / Page Views',
      value: `**${metrics.visits.toLocaleString()}** / ${(metrics.pageViews ?? 0).toLocaleString()}`,
      inline: true,
    });
  }
  fields.push(
    { name: 'Users', value: `+${metrics.newUsers} new (${metrics.totalUsers} total)`, inline: true },
    { name: 'Spaces Saved', value: `+${metrics.newSpaces} new (${metrics.totalSpaces} total)`, inline: true },
    { name: 'Transcripts', value: `${metrics.transcriptionsCompleted} completed`, inline: true },
    { name: 'Failed Jobs', value: `${metrics.failedJobs}`, inline: true },
    { name: 'Cloud Storage', value: formatBytesShort(metrics.totalStorageBytes), inline: true }
  );

  let discordSent = false;
  let emailSent = false;
  const tasks: Promise<void>[] = [];

  if (discordUrl && /^https:\/\/(?:discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\//i.test(discordUrl)) {
    const color = metrics.failedJobs > 0 ? 0xf59e0b : 0x6366f1;
    tasks.push(
      fetchWithTimeout(fetchImpl, discordUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'SpacePipe Daily',
          embeds: [
            {
              title: `SpacePipe Daily Digest · ${metrics.windowLabel}`,
              description:
                metrics.failedJobs > 0
                  ? `Heads up: ${metrics.failedJobs} failed job(s) recorded in the last window.`
                  : 'All systems running smoothly on spacepipe.app.',
              color,
              fields,
              footer: { text: 'spacepipe.app · Daily Summary' },
              timestamp: nowIso,
            },
          ],
        }),
      })
        .then(res => {
          discordSent = res.ok;
          res.body?.cancel?.().catch(() => {});
        })
        .catch(() => {})
    );
  }

  if (resendKey && emailRecipients.length > 0) {
    const htmlRows = fields
      .map(
        f =>
          `<tr><td style="padding:6px 14px 6px 0;color:#64748b;font-weight:600;">${escapeHtml(f.name)}</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(f.value.replace(/\*\*/g, ''))}</td></tr>`
      )
      .join('');
    const html = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;color:#0f172a;">
        <h2 style="margin:0 0 8px;color:#4f46e5;">SpacePipe Daily Digest (${escapeHtml(metrics.windowLabel)})</h2>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0;">${htmlRows}</table>
        <pre style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;font-size:12px;white-space:pre-wrap;">${escapeHtml(summaryText)}</pre>
        <p style="margin:14px 0 0;font-size:12px;color:#64748b;">Sent automatically from spacepipe.app at ${escapeHtml(nowIso)}</p>
      </div>
    `.trim();
    tasks.push(
      fetchWithTimeout(fetchImpl, 'https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: emailFrom,
          to: emailRecipients,
          subject: `SpacePipe Daily Digest (${metrics.windowLabel})`,
          html,
        }),
      })
        .then(res => {
          emailSent = res.ok;
          res.body?.cancel?.().catch(() => {});
        })
        .catch(() => {})
    );
  }

  await Promise.allSettled(tasks);
  return { discordSent, emailSent };
}
