/**
 * Atomic per-user + whole-site daily quota and idempotency helpers for the built-in
 * AI Prompt Director on spacepipe.app.
 *
 * Uses SQL CHECK constraints (`requests_used <= daily_limit`) and a PRIMARY KEY on
 * `director_idempotency(request_key)` inside a single Cloudflare D1 `db.batch()`, so
 * any violation (duplicate submission, user cap, or global cap) rolls back every
 * statement in the transaction cleanly with zero counter drift.
 */
import type { D1DatabaseLike } from './cloudTypes';

export const DEFAULT_DIRECTOR_USER_DAILY_LIMIT = 30;
export const DEFAULT_DIRECTOR_GLOBAL_DAILY_LIMIT = 100;
export const DEFAULT_DIRECTOR_MIN_INTERVAL_MS = 2500;

export interface DirectorQuotaLimits {
  userDailyLimit: number;
  globalDailyLimit: number;
  minIntervalMs?: number;
}

export interface DirectorQuotaSnapshot {
  dayUtc: string;
  dailyLimit: number;
  usedToday: number;
  remainingToday: number;
  globalLimit: number;
  globalUsedToday: number;
  globalRemainingToday: number;
  lastRequestMs: number;
}

export type DirectorReserveResult =
  | {
      ok: true;
      snapshot: DirectorQuotaSnapshot;
    }
  | {
      ok: false;
      reason: 'duplicate_pending' | 'duplicate_completed' | 'burst_limit' | 'user_limit' | 'global_limit' | 'db_error';
      message: string;
      retryAfterSec?: number;
      snapshot?: DirectorQuotaSnapshot;
    };

export function utcDayString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function parsePositiveInt(raw: string | undefined, fallback: number, min = 1, max = 100_000): number {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export async function getDirectorQuotaSnapshot(
  db: D1DatabaseLike,
  userId: string | null,
  limits: DirectorQuotaLimits,
  nowMs = Date.now()
): Promise<DirectorQuotaSnapshot> {
  const dayUtc = utcDayString(nowMs);
  const [userRow, globalRow] = await Promise.all([
    userId
      ? db
          .prepare(
            `SELECT requests_used, last_request_ms
               FROM director_usage_daily
              WHERE user_id = ? AND day_utc = ?
              LIMIT 1`
          )
          .bind(userId, dayUtc)
          .first<{ requests_used: number; last_request_ms: number }>()
      : Promise.resolve(null),
    db
      .prepare(
        `SELECT requests_used
           FROM director_global_daily
          WHERE day_utc = ?
          LIMIT 1`
      )
      .bind(dayUtc)
      .first<{ requests_used: number }>(),
  ]);

  const usedToday = Math.max(0, Number(userRow?.requests_used || 0));
  const globalUsedToday = Math.max(0, Number(globalRow?.requests_used || 0));
  return {
    dayUtc,
    dailyLimit: limits.userDailyLimit,
    usedToday,
    remainingToday: Math.max(0, limits.userDailyLimit - usedToday),
    globalLimit: limits.globalDailyLimit,
    globalUsedToday,
    globalRemainingToday: Math.max(0, limits.globalDailyLimit - globalUsedToday),
    lastRequestMs: Number(userRow?.last_request_ms || 0),
  };
}

/**
 * Atomically checks burst limits + idempotency, then inserts the idempotency row and
 * increments both `director_usage_daily` and `director_global_daily` inside a single
 * D1 `db.batch()`. Never leaves one counter incremented without the other.
 */
export async function reserveDirectorQuotaAtomic(
  db: D1DatabaseLike,
  params: {
    userId: string;
    requestKey: string;
    units: number;
    limits: DirectorQuotaLimits;
    nowMs?: number;
  }
): Promise<DirectorReserveResult> {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dayUtc = utcDayString(nowMs);
  const rawUnits = Number(params.units);
  const units = Number.isFinite(rawUnits) ? Math.max(1, Math.min(10, Math.floor(rawUnits))) : 1;
  const minIntervalMs = params.limits.minIntervalMs ?? DEFAULT_DIRECTOR_MIN_INTERVAL_MS;

  // 1. Pre-check existing idempotency key and short-term burst window
  const [existingIdem, beforeSnap] = await Promise.all([
    db
      .prepare(
        `SELECT status, user_id
           FROM director_idempotency
          WHERE request_key = ?
          LIMIT 1`
      )
      .bind(params.requestKey)
      .first<{ status: 'pending' | 'completed' | 'failed'; user_id: string }>(),
    getDirectorQuotaSnapshot(db, params.userId, params.limits, nowMs),
  ]);

  if (existingIdem) {
    return existingIdem.status === 'pending'
      ? {
          ok: false,
          reason: 'duplicate_pending',
          message: 'This AI Director request is already in progress. Please wait for it to finish.',
          retryAfterSec: 5,
          snapshot: beforeSnap,
        }
      : {
          ok: false,
          reason: 'duplicate_completed',
          message: 'This AI Director request was already processed.',
          snapshot: beforeSnap,
        };
  }

  if (minIntervalMs > 0 && beforeSnap.lastRequestMs > 0) {
    const elapsed = nowMs - beforeSnap.lastRequestMs;
    if (elapsed >= 0 && elapsed < minIntervalMs) {
      const retryAfterSec = Math.max(1, Math.ceil((minIntervalMs - elapsed) / 1000));
      return {
        ok: false,
        reason: 'burst_limit',
        message: `Please wait ${retryAfterSec}s before starting another AI Director request.`,
        retryAfterSec,
        snapshot: beforeSnap,
      };
    }
  }

  // 2. Single atomic transaction: ensure rows exist, claim idempotency key, reserve both quotas
  try {
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO director_usage_daily (
             user_id, day_utc, requests_used, daily_limit, last_request_ms, updated_at
           ) VALUES (?, ?, 0, ?, 0, ?)`
        )
        .bind(params.userId, dayUtc, params.limits.userDailyLimit, nowIso),
      db
        .prepare(
          `INSERT OR IGNORE INTO director_global_daily (
             day_utc, requests_used, daily_limit, updated_at
           ) VALUES (?, 0, ?, ?)`
        )
        .bind(dayUtc, params.limits.globalDailyLimit, nowIso),
      db
        .prepare(
          `INSERT INTO director_idempotency (
             request_key, user_id, units, status, created_at, updated_at
           ) VALUES (?, ?, ?, 'pending', ?, ?)`
        )
        .bind(params.requestKey, params.userId, units, nowIso, nowIso),
      db
        .prepare(
          `UPDATE director_usage_daily
              SET daily_limit = ?,
                  requests_used = requests_used + ?,
                  last_request_ms = ?,
                  updated_at = ?
            WHERE user_id = ? AND day_utc = ?`
        )
        .bind(params.limits.userDailyLimit, units, nowMs, nowIso, params.userId, dayUtc),
      db
        .prepare(
          `UPDATE director_global_daily
              SET daily_limit = ?,
                  requests_used = requests_used + ?,
                  updated_at = ?
            WHERE day_utc = ?`
        )
        .bind(params.limits.globalDailyLimit, units, nowIso, dayUtc),
    ]);
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    const afterSnap = await getDirectorQuotaSnapshot(db, params.userId, params.limits, nowMs).catch(() => beforeSnap);

    if (/unique constraint/i.test(msg) && /director_idempotency/i.test(msg)) {
      const existing = await db
        .prepare(
          `SELECT status
             FROM director_idempotency
            WHERE request_key = ?
            LIMIT 1`
        )
        .bind(params.requestKey)
        .first<{ status: 'pending' | 'completed' | 'failed' }>()
        .catch(() => null);
      if (existing && existing.status !== 'pending') {
        return {
          ok: false,
          reason: 'duplicate_completed',
          message: 'This AI Director request was already processed.',
          snapshot: afterSnap,
        };
      }
      return {
        ok: false,
        reason: 'duplicate_pending',
        message: 'A duplicate AI Director request was already received. Please wait for the first one to complete.',
        retryAfterSec: 5,
        snapshot: afterSnap,
      };
    }

    if (/check constraint/i.test(msg) || /constraint failed/i.test(msg)) {
      if (afterSnap.usedToday + units > params.limits.userDailyLimit) {
        return {
          ok: false,
          reason: 'user_limit',
          message:
            afterSnap.remainingToday > 0
              ? `Not enough daily AI calls left (${afterSnap.remainingToday} remaining, need ${units}). Resets at midnight UTC.`
              : `Daily AI Director limit reached (${params.limits.userDailyLimit}/day). Resets at midnight UTC.`,
          snapshot: afterSnap,
        };
      }
      if (afterSnap.globalUsedToday + units > params.limits.globalDailyLimit) {
        return {
          ok: false,
          reason: 'global_limit',
          message: 'SpacePipe reached its site-wide daily AI Director limit for today. Please try again after midnight UTC.',
          snapshot: afterSnap,
        };
      }
    }

    return {
      ok: false,
      reason: 'db_error',
      message: 'Could not verify AI Director quota right now. Please try again shortly.',
      snapshot: afterSnap,
    };
  }

  const afterSnap = await getDirectorQuotaSnapshot(db, params.userId, params.limits, nowMs);
  return { ok: true, snapshot: afterSnap };
}

export async function markDirectorIdempotencyStatus(
  db: D1DatabaseLike,
  requestKey: string,
  status: 'completed' | 'failed'
): Promise<void> {
  await db
    .prepare(
      `UPDATE director_idempotency
          SET status = ?, updated_at = ?
        WHERE request_key = ?`
    )
    .bind(status, new Date().toISOString(), requestKey)
    .run();
}
