import { describe, it, expect, vi, beforeEach } from 'vitest';

const sentryCaptured = vi.hoisted(() => ({
  events: [] as Array<{
    tags: Record<string, string>;
    level: string;
    message?: string;
    err?: unknown;
    extra?: Record<string, unknown>;
  }>,
}));

vi.mock('@sentry/cloudflare', () => ({
  withScope(cb: (scope: {
    setTag: (k: string, v: string) => void;
    setLevel: (l: string) => void;
  }) => void) {
    const tags: Record<string, string> = {};
    let level = 'info';
    const scope = {
      setTag(k: string, v: string) {
        tags[k] = v;
      },
      setLevel(l: string) {
        level = l;
      },
    };
    cb(scope);
    const last = sentryCaptured.events[sentryCaptured.events.length - 1];
    if (last && Object.keys(last.tags).length === 0) {
      last.tags = tags;
      last.level = level;
    }
  },
  captureMessage(message: string, level = 'warning') {
    sentryCaptured.events.push({ tags: {}, level, message });
  },
  captureException(err: unknown, hint?: { extra?: Record<string, unknown> }) {
    sentryCaptured.events.push({ tags: {}, level: 'error', err, extra: hint?.extra });
  },
}));

import { signHmacSha256 } from '../../functions/_shared/cloudCrypto';
import * as cloudAlerts from '../../functions/_shared/cloudAlerts';
import * as cloudQuota from '../../functions/_shared/cloudQuota';
import * as cloudTranscribe from '../../functions/_shared/cloudTranscribe';
import { onRequestPost as onJobCallbackPost } from '../../functions/api/cloud/internal/job-callback';

const SECRET = 'test-callback-secret';

async function sendCallback(
  payload: unknown,
  db: any,
  r2: any = { delete: vi.fn(async () => {}) },
  opts?: { sentryDsn?: string; waitUntilQueue?: Promise<unknown>[] }
) {
  const rawBody = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256(SECRET, ts, rawBody);
  const res = await onJobCallbackPost({
    request: new Request('https://spacepipe.app/api/cloud/internal/job-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SpacePipe-Timestamp': ts,
        'X-SpacePipe-Signature': `sha256=${sig}`,
      },
      body: rawBody,
    }),
    env: {
      CLOUD_DB: db,
      CLOUD_R2: r2,
      INGEST_WORKER_SECRET: SECRET,
      ...(opts?.sentryDsn ? { SENTRY_DSN: opts.sentryDsn } : {}),
    },
    params: {},
    waitUntil: (p: Promise<unknown>) => {
      opts?.waitUntilQueue?.push(p);
    },
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

function makeStatefulDb(
  initialJob: Record<string, any>,
  initialSpace: Record<string, any> = { id: initialJob.space_id, user_id: initialJob.user_id, status: 'downloading' }
) {
  const job = { ...initialJob };
  const space = { ...initialSpace };
  const insertedParts: Array<unknown[]> = [];
  const spaceUpdates: string[] = [];

  const db: any = {
    job,
    space,
    insertedParts,
    spaceUpdates,
    prepare(sql: string) {
      const stmt = {
        sql,
        args: [] as unknown[],
        bind(...args: unknown[]) {
          stmt.args = args;
          return stmt;
        },
        async first() {
          if (sql.includes('SELECT * FROM ingest_jobs')) {
            return { ...job };
          }
          if (sql.includes('SELECT status FROM spaces')) {
            return space.status ? { status: space.status } : null;
          }
          return null;
        },
        async all() {
          return { results: [], success: true };
        },
        async run() {
          if (sql.includes('UPDATE ingest_jobs')) {
            const isTerminal = job.status === 'ready' || job.status === 'failed';
            const isRetryParked = job.status === 'queued' && Boolean(job.next_retry_at);
            if (sql.includes("NOT IN ('ready', 'failed')") && isTerminal) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes('next_retry_at IS NOT NULL') && isRetryParked) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes('completion_id IS NULL') && job.completion_id !== null) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes('AND completion_id = ?') && job.completion_id !== stmt.args[1]) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes('SET completion_id = NULL')) {
              job.completion_id = null;
            } else if (sql.includes('SET completion_id = ?')) {
              job.completion_id = stmt.args[0];
            } else if (sql.includes("SET status = 'ready'")) {
              job.status = 'ready';
              if (sql.includes('completion_id = ?')) job.completion_id = stmt.args[2] ?? job.completion_id;
            } else if (sql.includes("SET status = 'failed'")) {
              job.status = 'failed';
              job.next_retry_at = null;
            } else if (sql.includes("SET status = 'queued'")) {
              job.status = 'queued';
              job.next_retry_at = stmt.args[1];
            } else if (sql.includes("SET status = 'downloading'")) {
              job.status = 'downloading';
            } else if (sql.includes('SET status = ?')) {
              job.status = stmt.args[0];
            }
            return { results: [], success: true, meta: { changes: 1 } };
          }
          if (sql.includes('UPDATE spaces')) {
            if (sql.includes("NOT IN ('ready', 'failed', 'deleting')") && ['ready', 'failed', 'deleting'].includes(space.status)) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes("status != 'deleting'") && space.status === 'deleting') {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes('completion_id = ?') && (job.id !== stmt.args[6] || job.completion_id !== stmt.args[7] || job.status !== 'ready')) {
              return { results: [], success: true, meta: { changes: 0 } };
            }
            spaceUpdates.push(sql);
            if (sql.includes("SET status = 'failed'")) space.status = 'failed';
            else if (sql.includes("SET status = 'queued'")) space.status = 'queued';
            else if (sql.includes("status = 'ready'")) space.status = 'ready';
            else if (sql.includes('SET status = ?')) space.status = stmt.args[0];
            else if (sql.includes('SET transcript_r2_key = ?')) space.transcript_r2_key = stmt.args[0];
            return { results: [], success: true, meta: { changes: 1 } };
          }
          return { results: [], success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: any[]) {
      const results = [];
      for (const s of stmts) {
        if (s.sql.includes('INSERT INTO space_parts')) {
          insertedParts.push(s.args);
        }
        results.push(await s.run());
      }
      return results;
    },
  };

  return db;
}

describe('POST /api/cloud/internal/job-callback resilience', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sentryCaptured.events = [];
    vi.spyOn(cloudTranscribe, 'enqueueCloudTranscription').mockResolvedValue({
      ok: true,
      jobId: 'tr_auto_1',
      message: 'ok',
    });
  });

  it('rejects unexpected callback statuses without failing the job or releasing quota', async () => {
    const releaseSpy = vi.spyOn(cloudQuota, 'releaseReservedQuotaAtomic').mockResolvedValue();
    const alertSpy = vi.spyOn(cloudAlerts, 'sendFailureAlert').mockResolvedValue({
      discordSent: false,
      emailSent: false,
    });
    const db = makeStatefulDb({
      id: 'j_bad_status',
      space_id: 's_1',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });

    const res = await sendCallback(
      { job_id: 'j_bad_status', space_id: 's_1', user_id: 'u_1', status: 'processing' },
      db
    );
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('Invalid callback status.');
    expect(db.job.status).toBe('downloading');
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('rejects path-traversal R2 keys for both url_ingest and transcribe callbacks', async () => {
    const ingestDb = makeStatefulDb({
      id: 'j_trav_1',
      space_id: 's_1',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const res1 = await sendCallback(
      {
        job_id: 'j_trav_1',
        space_id: 's_1',
        user_id: 'u_1',
        status: 'ready',
        parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_1/../s_2/part-1.m4a', size_bytes: 1000 }],
      },
      ingestDb
    );
    expect(res1.status).toBe(400);
    expect(ingestDb.insertedParts).toHaveLength(0);

    const trDb = makeStatefulDb({
      id: 'j_trav_2',
      space_id: 's_1',
      user_id: 'u_1',
      job_type: 'transcribe',
      status: 'downloading',
      reserved_bytes: 0,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const res2 = await sendCallback(
      {
        job_id: 'j_trav_2',
        space_id: 's_1',
        user_id: 'u_1',
        status: 'ready',
        transcript_r2_key: 'u/u_1/spaces/s_1/..\\s_2/transcript.json',
      },
      trDb
    );
    expect(res2.status).toBe(400);
  });

  it('prevents double-charging quota and duplicate space_parts on concurrent ready callbacks', async () => {
    const commitSpy = vi.spyOn(cloudQuota, 'commitReservedToUsedAtomic').mockResolvedValue();
    const db = makeStatefulDb({
      id: 'j_race_ready',
      space_id: 's_race',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });

    const payload = {
      job_id: 'j_race_ready',
      space_id: 's_race',
      user_id: 'u_1',
      status: 'ready',
      completion_id: 'j_race_ready:done',
      parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_race/part-1.m4a', size_bytes: 12_345_678 }],
    };

    const [r1, r2] = await Promise.all([sendCallback(payload, db), sendCallback(payload, db)]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const dupFlags = [Boolean(r1.json.duplicate), Boolean(r2.json.duplicate)].sort();
    expect(dupFlags).toEqual([false, true]);
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(db.insertedParts).toHaveLength(1);
    expect(db.job.status).toBe('ready');
    expect(db.space.status).toBe('ready');
  });

  it('releases reserved quota and alerts only once on concurrent terminal failure callbacks', async () => {
    const releaseSpy = vi.spyOn(cloudQuota, 'releaseReservedQuotaAtomic').mockResolvedValue();
    const alertSpy = vi.spyOn(cloudAlerts, 'sendFailureAlert').mockResolvedValue({
      discordSent: false,
      emailSent: false,
    });
    const db = makeStatefulDb({
      id: 'j_race_fail',
      space_id: 's_fail',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 3,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });

    const payload = {
      job_id: 'j_race_fail',
      space_id: 's_fail',
      user_id: 'u_1',
      status: 'failed',
      failure_category: 'transient',
      error_message: 'Network timeout.',
    };

    const [r1, r2] = await Promise.all([sendCallback(payload, db), sendCallback(payload, db)]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const dupFlags = [Boolean(r1.json.duplicate), Boolean(r2.json.duplicate)].sort();
    expect(dupFlags).toEqual([false, true]);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(db.job.status).toBe('failed');
    expect(db.space.status).toBe('failed');
  });

  it('ignores stale failed callbacks arriving while a job is parked in retry backoff', async () => {
    const releaseSpy = vi.spyOn(cloudQuota, 'releaseReservedQuotaAtomic').mockResolvedValue();
    const db = makeStatefulDb({
      id: 'j_parked_fail',
      space_id: 's_parked',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'queued',
      reserved_bytes: 52_428_800,
      attempts: 3,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: '2026-12-31T20:00:00.000Z',
    });

    const res = await sendCallback(
      {
        job_id: 'j_parked_fail',
        space_id: 's_parked',
        user_id: 'u_1',
        status: 'failed',
        failure_category: 'transient',
        error_message: 'Late timeout from attempt 1',
      },
      db
    );
    expect(res.status).toBe(200);
    expect(res.json.ignoredStaleFailure).toBe(true);
    expect(db.job.status).toBe('queued');
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  it('ignores stale progress callbacks that race with a completed Space', async () => {
    const db = makeStatefulDb(
      {
        id: 'j_late_prog',
        space_id: 's_done',
        user_id: 'u_1',
        job_type: 'url_ingest',
        status: 'ready',
        reserved_bytes: 0,
        attempts: 1,
        max_attempts: 3,
        completion_id: null,
        next_retry_at: null,
      },
      { id: 's_done', user_id: 'u_1', status: 'ready' }
    );
    // Simulate DB transitioning to ready between initial SELECT and guarded UPDATE
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes('SELECT * FROM ingest_jobs')) {
        const wrapped = {
          ...stmt,
          bind(...args: unknown[]) {
            stmt.bind(...args);
            return wrapped;
          },
          async first() {
            return { ...db.job, status: 'downloading' };
          },
        };
        return wrapped;
      }
      return stmt;
    };

    const res = await sendCallback(
      {
        job_id: 'j_late_prog',
        space_id: 's_done',
        user_id: 'u_1',
        status: 'downloading',
        progress_pct: 55,
      },
      db
    );
    expect(res.status).toBe(200);
    expect(res.json.ignoredStaleProgress).toBe(true);
    expect(db.job.status).toBe('ready');
    expect(db.space.status).toBe('ready');
    expect(db.spaceUpdates).toHaveLength(0);
  });

  it('skips finalizing a ready url_ingest callback when the Space is being deleted', async () => {
    const commitSpy = vi.spyOn(cloudQuota, 'commitReservedToUsedAtomic').mockResolvedValue();
    const db = makeStatefulDb(
      {
        id: 'j_del_space',
        space_id: 's_del',
        user_id: 'u_1',
        job_type: 'url_ingest',
        status: 'downloading',
        reserved_bytes: 52_428_800,
        attempts: 1,
        max_attempts: 3,
        completion_id: null,
        next_retry_at: null,
      },
      { id: 's_del', user_id: 'u_1', status: 'deleting' }
    );

    const res = await sendCallback(
      {
        job_id: 'j_del_space',
        space_id: 's_del',
        user_id: 'u_1',
        status: 'ready',
        parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_del/part-1.m4a', size_bytes: 1234 }],
      },
      db
    );
    expect(res.status).toBe(200);
    expect(res.json.skippedDeletedSpace).toBe(true);
    expect(commitSpy).not.toHaveBeenCalled();
    expect(db.insertedParts).toHaveLength(0);
  });

  it('deduplicates concurrent empty-parts ready callbacks and concurrent transcribe ready callbacks', async () => {
    const releaseSpy = vi.spyOn(cloudQuota, 'releaseReservedQuotaAtomic').mockResolvedValue();
    const alertSpy = vi.spyOn(cloudAlerts, 'sendFailureAlert').mockResolvedValue({
      discordSent: false,
      emailSent: false,
    });
    const emptyDb = makeStatefulDb({
      id: 'j_empty',
      space_id: 's_empty',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const [e1, e2] = await Promise.all([
      sendCallback({ job_id: 'j_empty', space_id: 's_empty', user_id: 'u_1', status: 'ready', parts: [] }, emptyDb),
      sendCallback({ job_id: 'j_empty', space_id: 's_empty', user_id: 'u_1', status: 'ready', parts: [] }, emptyDb),
    ]);
    expect([e1.status, e2.status].sort()).toEqual([200, 400]);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledTimes(1);

    const trDb = makeStatefulDb(
      {
        id: 'j_tr_dup',
        space_id: 's_tr',
        user_id: 'u_1',
        job_type: 'transcribe',
        status: 'downloading',
        reserved_bytes: 0,
        attempts: 1,
        max_attempts: 3,
        completion_id: null,
        next_retry_at: null,
      },
      { id: 's_tr', user_id: 'u_1', status: 'ready' }
    );
    const trPayload = {
      job_id: 'j_tr_dup',
      space_id: 's_tr',
      user_id: 'u_1',
      status: 'ready',
      transcript_r2_key: 'u/u_1/spaces/s_tr/transcript.json',
      duration_sec: 320,
    };
    const [t1, t2] = await Promise.all([sendCallback(trPayload, trDb), sendCallback(trPayload, trDb)]);
    expect(t1.status).toBe(200);
    expect(t2.status).toBe(200);
    expect([Boolean(t1.json.duplicate), Boolean(t2.json.duplicate)].sort()).toEqual([false, true]);
    expect(trDb.spaceUpdates).toHaveLength(1);
  });

  it('rejects null/array JSON payloads and malformed parts entries with HTTP 400', async () => {
    const db = makeStatefulDb({
      id: 'j_malformed',
      space_id: 's_mal',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });

    const rNull = await sendCallback(null, db);
    const rArr = await sendCallback([], db);
    const rBadPart = await sendCallback(
      {
        job_id: 'j_malformed',
        space_id: 's_mal',
        user_id: 'u_1',
        status: 'ready',
        parts: [null],
      },
      db
    );
    const rDotSeg = await sendCallback(
      {
        job_id: 'j_malformed',
        space_id: 's_mal',
        user_id: 'u_1',
        status: 'ready',
        parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_mal/./part-1.m4a', size_bytes: 100 }],
      },
      db
    );

    expect(rNull.status).toBe(400);
    expect(rArr.status).toBe(400);
    expect(rBadPart.status).toBe(400);
    expect(rDotSeg.status).toBe(400);
  });

  it('releases completion_id and reverts quota on transient finalize_batch failure so retry succeeds', async () => {
    vi.spyOn(cloudQuota, 'commitReservedToUsedAtomic').mockResolvedValue();
    const revertSpy = vi.spyOn(cloudQuota, 'revertUsedToReservedAtomic').mockResolvedValue();
    const db = makeStatefulDb({
      id: 'j_fin_retry',
      space_id: 's_fin',
      user_id: 'user-secret-999',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const origBatch = db.batch.bind(db);
    let failOnce = true;
    db.batch = async (stmts: any[]) => {
      if (failOnce && stmts.some((s: any) => s.sql.includes('INSERT INTO space_parts'))) {
        failOnce = false;
        throw new Error('D1 temporarily unavailable');
      }
      return origBatch(stmts);
    };

    const payload = {
      job_id: 'j_fin_retry',
      space_id: 's_fin',
      user_id: 'user-secret-999',
      status: 'ready',
      completion_id: 'done-1',
      duration_sec: Number.NaN,
      parts: [{ part_number: 1, r2_key: 'u/user-secret-999/spaces/s_fin/part-1.m4a', size_bytes: 4096 }],
    };

    const first = await sendCallback(payload, db, undefined, { sentryDsn: 'https://k@sentry.example/1' });
    expect(first.status).toBe(500);
    expect(db.job.completion_id).toBeNull();
    expect(revertSpy).toHaveBeenCalledTimes(1);
    expect(sentryCaptured.events).toHaveLength(1);
    expect(sentryCaptured.events[0].tags).toMatchObject({
      job_id: 'j_fin_retry',
      space_id: 's_fin',
      callback_phase: 'finalize_batch',
    });
    expect(sentryCaptured.events[0].tags.user_id).toBeUndefined();

    const retry = await sendCallback(payload, db);
    expect(retry.status).toBe(200);
    expect(retry.json.duplicate).toBeUndefined();
    expect(retry.json.status).toBe('ready');
    expect(db.job.status).toBe('ready');
    expect(db.insertedParts).toHaveLength(1);
  });

  it('keeps uploaded R2 parts on transient D1 quota-commit errors and deletes them only on quota collisions', async () => {
    const r2Transient = { delete: vi.fn(async () => {}) };
    vi.spyOn(cloudQuota, 'commitReservedToUsedAtomic').mockRejectedValueOnce(new Error('D1 network reset'));
    const db1 = makeStatefulDb({
      id: 'j_quota_d1',
      space_id: 's_qd1',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const r1 = await sendCallback(
      {
        job_id: 'j_quota_d1',
        space_id: 's_qd1',
        user_id: 'u_1',
        status: 'ready',
        completion_id: 'c_1',
        parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_qd1/part-1.m4a', size_bytes: 2048 }],
      },
      db1,
      r2Transient
    );
    expect(r1.status).toBe(500);
    expect(r2Transient.delete).not.toHaveBeenCalled();
    expect(db1.job.completion_id).toBeNull();

    const r2Quota = { delete: vi.fn(async () => {}) };
    vi.spyOn(cloudQuota, 'commitReservedToUsedAtomic').mockRejectedValueOnce(
      new Error('CHECK constraint failed: storage_bytes_used + storage_bytes_reserved <= storage_quota_bytes')
    );
    vi.spyOn(cloudQuota, 'releaseReservedQuotaAtomic').mockResolvedValue();
    const db2 = makeStatefulDb({
      id: 'j_quota_full',
      space_id: 's_qf',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const r2Res = await sendCallback(
      {
        job_id: 'j_quota_full',
        space_id: 's_qf',
        user_id: 'u_1',
        status: 'ready',
        completion_id: 'c_2',
        parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_qf/part-1.m4a', size_bytes: 2048 }],
      },
      db2,
      r2Quota
    );
    expect(r2Res.status).toBe(409);
    expect(r2Quota.delete).toHaveBeenCalledWith('u/u_1/spaces/s_qf/part-1.m4a');
    expect(db2.job.status).toBe('failed');
  });

  it('finalizes transcribe ready atomically and returns 500 without stranding ready status on D1 error', async () => {
    const db = makeStatefulDb(
      {
        id: 'j_tr_atomic',
        space_id: 's_tr_a',
        user_id: 'u_1',
        job_type: 'transcribe',
        status: 'downloading',
        reserved_bytes: 0,
        attempts: 1,
        max_attempts: 3,
        completion_id: null,
        next_retry_at: null,
      },
      { id: 's_tr_a', user_id: 'u_1', status: 'ready' }
    );
    db.batch = async () => {
      throw new Error('D1 overloaded');
    };

    const res = await sendCallback(
      {
        job_id: 'j_tr_atomic',
        space_id: 's_tr_a',
        user_id: 'u_1',
        status: 'ready',
        transcript_r2_key: 'u/u_1/spaces/s_tr_a/transcript.json',
      },
      db,
      undefined,
      { sentryDsn: 'https://k@sentry.example/1' }
    );
    expect(res.status).toBe(500);
    expect(db.job.status).toBe('downloading');
    expect(db.space.transcript_r2_key).toBeUndefined();
    expect(sentryCaptured.events[0].tags.callback_phase).toBe('transcribe_finalize');
  });

  it('scrubs raw user IDs, emails, and R2 user prefixes from Sentry failure messages', async () => {
    vi.spyOn(cloudQuota, 'releaseReservedQuotaAtomic').mockResolvedValue();
    vi.spyOn(cloudAlerts, 'sendFailureAlert').mockResolvedValue({
      discordSent: false,
      emailSent: false,
    });
    const db = makeStatefulDb({
      id: 'j_pii',
      space_id: 's_pii',
      user_id: 'usr-private-abc',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 3,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });

    const res = await sendCallback(
      {
        job_id: 'j_pii',
        space_id: 's_pii',
        user_id: 'usr-private-abc',
        status: 'failed',
        failure_category: 'not_a_real_category',
        internal_error: 'Failed uploading u/usr-private-abc/spaces/s_pii/part-1.m4a for alice@example.com (usr-private-abc)',
      },
      db,
      undefined,
      { sentryDsn: 'https://k@sentry.example/1' }
    );

    expect(res.status).toBe(200);
    expect(sentryCaptured.events).toHaveLength(1);
    const ev = sentryCaptured.events[0];
    expect(ev.tags).toMatchObject({
      job_id: 'j_pii',
      space_id: 's_pii',
      failure_category: 'transient',
      callback_phase: 'terminal_failure',
    });
    expect(ev.tags.user_id).toBeUndefined();
    expect(ev.message).not.toContain('usr-private-abc');
    expect(ev.message).not.toContain('alice@example.com');
    expect(ev.message).toContain('[user]');
    expect(ev.message).toContain('[email]');
  });

  it('reports auto-transcribe enqueue errors to Sentry instead of silently swallowing them', async () => {
    vi.spyOn(cloudQuota, 'commitReservedToUsedAtomic').mockResolvedValue();
    vi.spyOn(cloudTranscribe, 'enqueueCloudTranscription').mockRejectedValueOnce(new Error('Modal unreachable'));
    const db = makeStatefulDb({
      id: 'j_auto_tr_err',
      space_id: 's_auto_tr',
      user_id: 'u_1',
      job_type: 'url_ingest',
      status: 'downloading',
      reserved_bytes: 52_428_800,
      attempts: 1,
      max_attempts: 3,
      completion_id: null,
      next_retry_at: null,
    });
    const waitUntilQueue: Promise<unknown>[] = [];

    const res = await sendCallback(
      {
        job_id: 'j_auto_tr_err',
        space_id: 's_auto_tr',
        user_id: 'u_1',
        status: 'ready',
        parts: [{ part_number: 1, r2_key: 'u/u_1/spaces/s_auto_tr/part-1.m4a', size_bytes: 1024 }],
      },
      db,
      undefined,
      { sentryDsn: 'https://k@sentry.example/1', waitUntilQueue }
    );
    await Promise.allSettled(waitUntilQueue);

    expect(res.status).toBe(200);
    expect(sentryCaptured.events.some(e => e.tags.callback_phase === 'auto_transcribe_enqueue')).toBe(true);
  });
});
