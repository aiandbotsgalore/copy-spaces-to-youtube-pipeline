import { describe, it, expect } from 'vitest';
import {
  formatDailySummaryText,
  redactAlertText,
  sendDailySummary,
  sendFailureAlert,
} from '../../functions/_shared/cloudAlerts';

describe('cloudAlerts', () => {
  it('redacts accidental secrets and truncates long strings safely', () => {
    expect(redactAlertText('Authorization: Bearer supersecret_token_12345 failed')).toBe(
      'Authorization: [REDACTED] failed'
    );
    expect(redactAlertText('Key gsk_abc123456789xyz and whsec_9876543210abc leaked')).toBe(
      'Key [REDACTED] and [REDACTED] leaked'
    );
    expect(
      redactAlertText(
        'Gemini https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyDummyKey123456789012345 & github_pat_11ABCDEF0123456789 and ak-1234567890abcdef12'
      )
    ).toBe(
      'Gemini https://generativelanguage.googleapis.com/v1beta/models?key=[REDACTED] & [REDACTED] and [REDACTED]'
    );
    expect(
      redactAlertText(
        'HF hf_abcdefghijklmnopqrstuvwxyz1234 webhook https://discord.com/api/webhooks/999/SecretHookTok and INGEST_WORKER_SECRET=mysecret12345'
      )
    ).toBe(
      'HF [REDACTED] webhook https://discord.com/api/webhooks/999/[REDACTED] and INGEST_WORKER_SECRET=[REDACTED]'
    );
  });

  it('no-ops cleanly when no alert channels are configured', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    const res = await sendFailureAlert(
      {},
      { category: 'download', title: 'Test', message: 'Failed' },
      fetchImpl
    );
    expect(res).toEqual({ discordSent: false, emailSent: false });
    expect(calls).toBe(0);
  });

  it('sends formatted Discord embed and Resend email alerts in parallel', async () => {
    const requests: Array<{ url: string; body: any; auth?: string }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body || '{}')),
        auth: headers.Authorization,
      });
      return new Response('{"id":"ok"}', { status: 200 });
    }) as typeof fetch;

    const res = await sendFailureAlert(
      {
        ALERT_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/12345/abcde',
        RESEND_API_KEY: 're_test_1234567890',
        ALERT_EMAIL_TO: 'owner@spacepipe.app',
      },
      {
        category: 'billing',
        title: 'Stripe webhook signature failed',
        message: 'Invalid signature for whsec_secret_123456789',
        spaceId: 'sp_1',
        jobId: 'job_1',
      },
      fetchImpl
    );

    expect(res).toEqual({ discordSent: true, emailSent: true });
    expect(requests).toHaveLength(2);
    const discordReq = requests.find(r => r.url.includes('discord.com'))!;
    expect(discordReq.body.embeds[0].title).toContain('Billing / Payment');
    expect(discordReq.body.embeds[0].description).toContain('[REDACTED]');
    const emailReq = requests.find(r => r.url.includes('api.resend.com'))!;
    expect(emailReq.body.to).toEqual(['owner@spacepipe.app']);
    expect(emailReq.body.html).toContain('[REDACTED]');
  });

  it('swallows network errors without throwing', async () => {
    const fetchImpl = (async () => {
      throw new Error('network down');
    }) as typeof fetch;

    const res = await sendFailureAlert(
      { ALERT_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/12345/abcde' },
      { category: 'transcription', title: 'Modal down', message: 'HTTP 502' },
      fetchImpl
    );
    expect(res).toEqual({ discordSent: false, emailSent: false });
  });

  it('formats and sends daily summary digests to Discord and email', async () => {
    const metrics = {
      windowLabel: 'Last 24 hours',
      visits: 48,
      pageViews: 96,
      newUsers: 2,
      totalUsers: 7,
      newSpaces: 4,
      totalSpaces: 14,
      transcriptionsCompleted: 4,
      failedJobs: 0,
      totalStorageBytes: 125 * 1024 * 1024,
    };
    const preview = formatDailySummaryText(metrics);
    expect(preview).toContain('48 visits (96 page views)');
    expect(preview).toContain('+2 new (7 total)');
    expect(preview).toContain('125.0 MB');

    const sentUrls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      sentUrls.push(String(input));
      return new Response('{"id":"ok"}', { status: 200 });
    }) as typeof fetch;

    const res = await sendDailySummary(
      {
        ALERT_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/12345/abcde',
        RESEND_API_KEY: 're_test_1234567890',
        ALERT_EMAIL_TO: 'owner@spacepipe.app',
      },
      metrics,
      fetchImpl
    );
    expect(res).toEqual({ discordSent: true, emailSent: true });
    expect(sentUrls).toHaveLength(2);
  });
});
