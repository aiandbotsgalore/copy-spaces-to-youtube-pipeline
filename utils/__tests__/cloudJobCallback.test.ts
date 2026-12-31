import { describe, it, expect, vi, beforeEach } from 'vitest';
import { signHmacSha256 } from '../../functions/_shared/cloudCrypto';
import * as cloudAlerts from '../../functions/_shared/cloudAlerts';
import * as cloudQuota from '../../functions/_shared/cloudQuota';
import * as cloudTranscribe from '../../functions/_shared/cloudTranscribe';
import { onRequestPost as onJobCallbackPost } from '../../functions/api/cloud/internal/job-callback';

const SECRET = 'test-callback-secret';

async function sendCallback(
  payload: Record<string, unknown>,
  db: any,
  r2: any = { delete: vi.fn(async () => {}) }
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
    },
    params: {},
    waitUntil: () => {},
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
            if (sql.includes('SET completion_id = ?')) {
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
});
