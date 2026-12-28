import { describe, expect, it } from 'vitest';
import {
  anonymizeUserId,
  buildLedgerModel,
  computeThreeBucketScoreboard,
  escapeCsvCell,
  estimateCloudflareMonthlyCost,
  estimateTranscribeGpuSeconds,
  parseCliArgs,
  redactSensitive,
  renderLedgerCsv,
  renderLedgerMarkdown,
} from '../../scripts/generate_ops_ledger.mjs';

describe('SpacePipe Full App Operations & Cost Ledger', () => {
  it('redacts tokens, API keys, webhooks, query secrets, and raw emails', () => {
    const raw =
      'Bearer secret_token_12345678 gsk_abcdefgh12345 AIzaSyA123456789012345678901 user@example.com ?api_key=mysecret123';
    const cleaned = redactSensitive(raw, 400);
    expect(cleaned).not.toContain('secret_token_12345678');
    expect(cleaned).not.toContain('gsk_abcdefgh12345');
    expect(cleaned).not.toContain('AIzaSyA123456789012345678901');
    expect(cleaned).not.toContain('user@example.com');
    expect(cleaned).not.toContain('mysecret123');
    expect(cleaned).toContain('[REDACTED_EMAIL]');
    expect(cleaned).toContain('[REDACTED]');
  });

  it('anonymizes user IDs cleanly without leaking personal info', () => {
    expect(anonymizeUserId('a1b2c3d4-9999-xxxx', 0)).toBe('User #1 (`a1b2c3…`)');
    expect(anonymizeUserId('', 4)).toBe('User #5 (`anon…`)');
  });

  it('returns 0 GPU seconds for deduplicated cached transcription jobs and scales attempts', () => {
    expect(estimateTranscribeGpuSeconds(3600, 1, 'Ready instantly (transcript cached)')).toBe(0);
    const fresh = estimateTranscribeGpuSeconds(3600, 1, 'Transcribed');
    const retried = estimateTranscribeGpuSeconds(3600, 3, 'Transcribed');
    expect(fresh).toBeGreaterThan(200);
    expect(retried).toBeCloseTo(fresh * 3, 5);
  });

  it('computes Cloudflare monthly estimates respecting free-tier thresholds', () => {
    const small = estimateCloudflareMonthlyCost({
      storageGb: 2,
      classAOpsMonthly: 5000,
      classBOpsMonthly: 50000,
      workersRequestsMonthly: 100000,
      d1RowsReadMonthly: 1_000_000,
      d1RowsWrittenMonthly: 50_000,
      includeBasePlan: true,
    });
    expect(small.total).toBe(5.0);

    const large = estimateCloudflareMonthlyCost({
      storageGb: 110, // 100 GB above 10 GB free -> $1.50
      classAOpsMonthly: 2_000_000, // 1M above free -> $4.50
      classBOpsMonthly: 10_000_000, // at free cap -> $0
      workersRequestsMonthly: 10_000_000,
      d1RowsReadMonthly: 25_000_000_000,
      d1RowsWrittenMonthly: 50_000_000,
      includeBasePlan: true,
    });
    expect(large.r2Storage).toBeCloseTo(1.5, 4);
    expect(large.r2ClassA).toBeCloseTo(4.5, 4);
    expect(large.total).toBeCloseTo(11.0, 4);
  });

  it('computes the Monthly 3-Bucket Scoreboard accurately with and without revenue', () => {
    const noRev = computeThreeBucketScoreboard({
      monthlyRevenueUsd: null,
      publicModalUsd: 12,
      personalModalUsd: 8,
      modalTag: '[ESTIMATED]',
      publicAiUsd: 2,
      personalAiUsd: 0.5,
      aiTag: '[ESTIMATED]',
      publicCfUsd: 5,
      personalCfUsd: 0.5,
      cfTag: '[ESTIMATED]',
      activeUsersMonthly: 10,
    });
    expect(noRev.revenueTag).toBe('[MISSING]');
    expect(noRev.publicTotalUsd).toBeCloseTo(19, 4);
    expect(noRev.personalTotalUsd).toBeCloseTo(9, 4);
    expect(noRev.combinedTotalUsd).toBeCloseTo(28, 4);
    expect(noRev.combinedPctOfRev).toBeNull();
    expect(noRev.estCostPerActiveCustomer).toBeCloseTo(1.9, 4);

    const withRev = computeThreeBucketScoreboard({
      monthlyRevenueUsd: 100,
      publicModalUsd: 12,
      personalModalUsd: 8,
      modalTag: '[ACTUAL]',
      publicAiUsd: 2,
      personalAiUsd: 0.5,
      aiTag: '[ESTIMATED]',
      publicCfUsd: 5,
      personalCfUsd: 0.5,
      cfTag: '[ESTIMATED]',
      activeUsersMonthly: 10,
    });
    expect(withRev.revenueTag).toBe('[ACTUAL]');
    expect(withRev.publicPctOfRev).toBeCloseTo(0.19, 4);
    expect(withRev.combinedPctOfRev).toBeCloseTo(0.28, 4);
    expect(withRev.remainingProfitBuffer).toBeCloseTo(72, 4);
  });

  it('renders all 7 required sections with clear public vs personal separation and never leaks emails', () => {
    const opts = parseCliArgs(['--days', '30', '--target-price', '15']);
    const model = buildLedgerModel({
      days: 30,
      opts,
      env: { PUBLIC_R2_BUCKET: 'spacepipe-public-spaces', PUBLIC_D1_DATABASE_ID: 'pub-db-1' },
      d1: {
        ok: true,
        overview: {
          total_users: 4,
          new_users_window: 2,
          active_users_7d: 3,
          active_users_30d: 4,
          total_spaces: 10,
          new_spaces_window: 6,
          ready_spaces: 9,
          transcribed_spaces: 8,
          audio_cleared_spaces: 1,
          ready_audio_sec_total: 18000,
          ready_audio_sec_window: 10800,
          spaces_total_bytes: 500_000_000,
        },
        globalStats: { total_bytes_used: 500_000_000, total_bytes_reserved: 0 },
        jobsWindowDetail: [
          {
            id: 'j1',
            user_id: 'usr12345678',
            space_id: 'sp1',
            job_type: 'transcribe',
            status: 'ready',
            stage_label: 'Transcribed',
            audio_duration_sec: 3600,
            attempts: 1,
          },
          {
            id: 'j2',
            user_id: 'usr12345678',
            space_id: 'sp2',
            job_type: 'transcribe',
            status: 'ready',
            stage_label: 'Ready instantly (transcript cached)',
            audio_duration_sec: 3600,
            attempts: 1,
          },
          {
            id: 'j3',
            user_id: 'usr12345678',
            space_id: 'sp3',
            job_type: 'url_ingest',
            status: 'failed',
            stage_label: 'Failed',
            audio_duration_sec: 0,
            attempts: 3,
            failure_category: 'transient',
            started_at: '2026-12-20T00:00:00Z',
            finished_at: '2026-12-20T00:01:00Z',
          },
        ],
        failureCategories: [
          { failure_category: 'transient', job_type: 'url_ingest', window_cnt: 1, total_cnt: 1, window_attempts: 3 },
        ],
        pendingUploads: [{ status: 'expired', cnt: 2, expected_bytes: 1048576 }],
        watchers: { total_watchers: 2, enabled_watchers: 2, total_spaces_queued: 5, watchers_with_errors: 0 },
        clips: { total_clips: 3, new_clips_window: 2, cleared_clips: 0, total_clip_bytes: 2_000_000 },
        directorSummary: { total_units_all: 25, total_units_window: 20, active_days_window: 4 },
        directorIdempotency: [{ status: 'completed', req_count: 10, units_sum: 20 }],
        autoHealEvents: [{ category: 'auto_heal', action_taken: 'patch_verified', status: 'ok', window_cnt: 1, total_cnt: 1 }],
        topUsers: [
          {
            id: 'usr12345678',
            storage_bytes_used: 250_000_000,
            space_count: 5,
            audio_sec: 7200,
            jobs_window: 3,
            failed_jobs_window: 1,
            director_units_window: 12,
          },
        ],
      },
      cf: {
        ok: true,
        rum: { ok: true, visits: 120, pageViews: 340, topPaths: [{ path: '/', visits: 90 }], referrers: [], devices: [] },
        d1: {
          ok: true,
          rows: [
            { dimensions: { databaseId: 'pub-db-1' }, sum: { readQueries: 1000, writeQueries: 100, rowsRead: 5000, rowsWritten: 200 } },
            { dimensions: { databaseId: 'pers-db-2' }, sum: { readQueries: 400, writeQueries: 50, rowsRead: 2000, rowsWritten: 100 } },
          ],
        },
        r2Storage: {
          ok: true,
          rows: [
            { dimensions: { bucketName: 'spacepipe-public-spaces' }, max: { payloadSize: 500_000_000, metadataSize: 1000, objectCount: 12 } },
            { dimensions: { bucketName: 'documentary-audio-clips' }, max: { payloadSize: 1_500_000_000, metadataSize: 5000, objectCount: 400 } },
          ],
        },
        r2Ops: { ok: true, rows: [] },
        workers: {
          ok: true,
          rows: [
            { dimensions: { scriptName: 'spacepipe-public-watcher' }, sum: { requests: 500, errors: 0, subrequests: 200 }, quantiles: { cpuTimeP50: 3000 } },
          ],
        },
        pages: {
          ok: true,
          rows: [
            { dimensions: { scriptName: 'pages-worker--123-production' }, sum: { requests: 2000, errors: 1, subrequests: 50 } },
          ],
        },
      },
      gh: {
        ok: true,
        isPrivateRepo: false,
        totalCountInWindow: 15,
        sampledCount: 15,
        truncated: false,
        releaseCountEstimate: 100,
        runs: [
          {
            path: '.github/workflows/batch_transcribe_kaggle.yml',
            name: 'Kaggle GPU T4 x2 Batch (All Queued)',
            display_title: 'All Queued',
            conclusion: 'failure',
            run_attempt: 1,
            run_started_at: '2026-12-26T00:00:00Z',
            updated_at: '2026-12-26T00:02:00Z',
          },
          {
            path: '.github/workflows/generate_missing_clips.yml',
            name: 'Clips missing (15 episodes)',
            display_title: 'Clips missing (15 episodes)',
            conclusion: 'failure',
            run_attempt: 2,
            run_started_at: '2026-12-26T01:00:00Z',
            updated_at: '2026-12-26T01:20:00Z',
          },
        ],
      },
      localArchive: {
        txStatus: { total_episodes_with_audio: 1090, transcribed_count: 1090, percent_complete: 100 },
        indexedEpisodesCount: 1090,
        indexedAudioSec: 360000,
        clipsCount: 500,
        r2StreamCount: 200,
        hasClipsXml: true,
      },
    });

    const md = renderLedgerMarkdown(model);
    expect(md).toContain('### Monthly 3-Bucket Scoreboard (Revenue vs. Infrastructure)');
    expect(md).toContain('## 2. Everything Coming In');
    expect(md).toContain('## 3. Everything Going Out');
    expect(md).toContain('## 4. Every Job & Compute Cost Breakdown');
    expect(md).toContain('## 5. Failures, Retries, Self-Healing & Waste');
    expect(md).toContain('## 6. Per-User & Unit Economics');
    expect(md).toContain('## 7. Data Integrity & "What Can\'t Be Measured Yet" Audit');
    expect(md).toContain('Prioritized Checklist: Smallest Logging Additions');
    expect(md).toContain('[ACTUAL]');
    expect(md).toContain('[ESTIMATED]');
    expect(md).toContain('[MISSING]');
    expect(md).toContain('User #1 (`usr123…`)');
    expect(md).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);

    const csv = renderLedgerCsv(model);
    expect(csv.startsWith('\uFEFFSection,Scope,Category,Metric,Value,Unit,Monthly_USD,Data_Tag,Notes\r\n')).toBe(true);
    expect(csv).toContain('1. Monthly 3-Bucket Scoreboard,spacepipe.app,GPU Compute (Modal)');
    expect(csv).toContain('1. Monthly 3-Bucket Scoreboard,Personal Archive,GPU Compute (Modal)');
    expect(csv).toContain('7. Logging Upgrade Checklist,spacepipe.app,Priority 1');
    expect(csv).toContain('ACTUAL');
    expect(csv).toContain('ESTIMATED');
    expect(csv).toContain('MISSING');
    expect(csv).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });

  it('escapes CSV commas, quotes, and formula injection prefixes safely', () => {
    expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeCsvCell('-42.50')).toBe('-42.50');
    expect(escapeCsvCell('-SUM(A1:A2)')).toBe("'-SUM(A1:A2)");
  });
});
