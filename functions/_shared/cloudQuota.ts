/**
 * Atomic quota reservation & accounting helpers for Cloudflare D1.
 *
 * Because D1 `db.batch()` only rolls back on an actual SQL error (NOT on a 0-row
 * UPDATE), `cloudflare/public-schema.sql` enforces CHECK constraints on both
 * `users` and `global_stats`:
 *   used >= 0 AND reserved >= 0 AND used + reserved <= quota
 */
import type { D1DatabaseLike } from './cloudTypes';

export const DEFAULT_USER_QUOTA_BYTES = 1_099_511_627_776; // 1 TB (effectively unlimited per user)
export const DEFAULT_GLOBAL_QUOTA_BYTES = 109_951_162_777_600; // 100 TB (effectively unlimited global pool)
export const DEFAULT_INGEST_RESERVATION_BYTES = 52_428_800; // 50 MB upfront accounting buffer

export interface QuotaReserveOk {
  ok: true;
  userRemainingBytes: number;
  globalRemainingBytes: number;
}

export interface QuotaReserveFail {
  ok: false;
  reason: 'user_quota' | 'global_quota' | 'db_error';
  message: string;
}

function safeNonNegativeBytes(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

async function releaseGlobalReservedOnly(db: D1DatabaseLike, reservedBytes: number): Promise<void> {
  const delta = safeNonNegativeBytes(reservedBytes);
  if (delta === 0) return;
  await db
    .prepare(
      `UPDATE global_stats
          SET total_bytes_reserved = MAX(0, total_bytes_reserved - ?),
              updated_at = ?
        WHERE id = 1`
    )
    .bind(delta, new Date().toISOString())
    .run();
}

export async function reserveQuotaAtomic(
  db: D1DatabaseLike,
  userId: string,
  bytes: number
): Promise<QuotaReserveOk | QuotaReserveFail> {
  if (!Number.isFinite(bytes)) {
    return {
      ok: false,
      reason: 'db_error',
      message: 'Invalid storage reservation size.',
    };
  }
  const delta = Math.max(1, Math.floor(bytes));
  const nowIso = new Date().toISOString();

  try {
    // Auto-upgrade any legacy capped rows (500 MB / 9.5 GB) in-place before reserving so CHECK constraints never block users
    const batchRes = await db.batch([
      db
        .prepare(
          `UPDATE users
              SET storage_quota_bytes = MAX(storage_quota_bytes, ?),
                  storage_bytes_reserved = storage_bytes_reserved + ?
            WHERE id = ? AND status = 'active'`
        )
        .bind(DEFAULT_USER_QUOTA_BYTES, delta, userId),
      db
        .prepare(
          `UPDATE global_stats
              SET global_quota_bytes = MAX(global_quota_bytes, ?),
                  total_bytes_reserved = total_bytes_reserved + ?,
                  updated_at = ?
            WHERE id = 1`
        )
        .bind(DEFAULT_GLOBAL_QUOTA_BYTES, delta, nowIso),
    ]);

    const userUpdateChanges = batchRes?.[0]?.meta?.changes;
    if (typeof userUpdateChanges === 'number' && userUpdateChanges === 0) {
      await releaseGlobalReservedOnly(db, delta).catch(() => {});
      return {
        ok: false,
        reason: 'db_error',
        message: 'Account is not active.',
      };
    }

    const [userRow, globalRow] = await Promise.all([
      db
        .prepare(
          'SELECT storage_bytes_used, storage_bytes_reserved, storage_quota_bytes, status FROM users WHERE id = ?'
        )
        .bind(userId)
        .first<{ storage_bytes_used: number; storage_bytes_reserved: number; storage_quota_bytes: number; status?: string }>(),
      db
        .prepare(
          'SELECT total_bytes_used, total_bytes_reserved, global_quota_bytes FROM global_stats WHERE id = 1'
        )
        .first<{ total_bytes_used: number; total_bytes_reserved: number; global_quota_bytes: number }>(),
    ]);

    if (!userRow || (userRow.status !== undefined && userRow.status !== 'active')) {
      await releaseReservedQuotaAtomic(db, userId, delta).catch(() => {});
      return {
        ok: false,
        reason: 'db_error',
        message: 'Account is not active.',
      };
    }

    const userRemainingBytes = Math.max(
      DEFAULT_USER_QUOTA_BYTES,
      userRow.storage_quota_bytes - userRow.storage_bytes_used - userRow.storage_bytes_reserved
    );
    const globalRemainingBytes = globalRow
      ? Math.max(
          DEFAULT_GLOBAL_QUOTA_BYTES,
          globalRow.global_quota_bytes - globalRow.total_bytes_used - globalRow.total_bytes_reserved
        )
      : DEFAULT_GLOBAL_QUOTA_BYTES;

    return { ok: true, userRemainingBytes, globalRemainingBytes };
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (/global_stats|total_bytes/i.test(msg)) {
      return {
        ok: false,
        reason: 'global_quota',
        message: 'The free cloud storage pool is currently full. Try again later or delete an older Space.',
      };
    }
    if (/CHECK constraint|storage_bytes|storage_quota/i.test(msg)) {
      return {
        ok: false,
        reason: 'user_quota',
        message: 'Not enough free storage space left in your account. Delete an older Space to make room.',
      };
    }
    return {
      ok: false,
      reason: 'db_error',
      message: 'Could not reserve storage space. Please try again.',
    };
  }
}

export async function releaseReservedQuotaAtomic(
  db: D1DatabaseLike,
  userId: string,
  reservedBytes: number
): Promise<void> {
  const delta = safeNonNegativeBytes(reservedBytes);
  if (delta === 0) return;
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE users
            SET storage_bytes_reserved = MAX(0, storage_bytes_reserved - ?)
          WHERE id = ?`
      )
      .bind(delta, userId),
    db
      .prepare(
        `UPDATE global_stats
            SET total_bytes_reserved = MAX(0, total_bytes_reserved - ?),
                updated_at = ?
          WHERE id = 1`
      )
      .bind(delta, nowIso),
  ]);
}

/**
 * Swaps `reservedBytes` -> `actualBytes` atomically in a single `db.batch()`.
 * Intentionally throws on CHECK constraint rejection so callers (like job-callback)
 * can roll back newly uploaded R2 files and release the reservation cleanly.
 */
export async function commitReservedToUsedAtomic(
  db: D1DatabaseLike,
  userId: string,
  reservedBytes: number,
  actualBytes: number
): Promise<void> {
  const resDelta = safeNonNegativeBytes(reservedBytes);
  const useDelta = safeNonNegativeBytes(actualBytes);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE users
            SET storage_quota_bytes = MAX(storage_quota_bytes, ?),
                storage_bytes_reserved = MAX(0, storage_bytes_reserved - ?),
                storage_bytes_used = storage_bytes_used + ?
          WHERE id = ?`
      )
      .bind(DEFAULT_USER_QUOTA_BYTES, resDelta, useDelta, userId),
    db
      .prepare(
        `UPDATE global_stats
            SET global_quota_bytes = MAX(global_quota_bytes, ?),
                total_bytes_reserved = MAX(0, total_bytes_reserved - ?),
                total_bytes_used = total_bytes_used + ?,
                updated_at = ?
          WHERE id = 1`
      )
      .bind(DEFAULT_GLOBAL_QUOTA_BYTES, resDelta, useDelta, nowIso),
  ]);
}

/**
 * Reverses a previous `commitReservedToUsedAtomic` swap when finalizing the
 * Space batch fails transiently so the worker callback can retry cleanly.
 */
export async function revertUsedToReservedAtomic(
  db: D1DatabaseLike,
  userId: string,
  reservedBytes: number,
  actualBytes: number
): Promise<void> {
  const resDelta = safeNonNegativeBytes(reservedBytes);
  const useDelta = safeNonNegativeBytes(actualBytes);
  if (resDelta === 0 && useDelta === 0) return;
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE users
            SET storage_bytes_used = MAX(0, storage_bytes_used - ?),
                storage_bytes_reserved = storage_bytes_reserved + ?
          WHERE id = ?`
      )
      .bind(useDelta, resDelta, userId),
    db
      .prepare(
        `UPDATE global_stats
            SET total_bytes_used = MAX(0, total_bytes_used - ?),
                total_bytes_reserved = total_bytes_reserved + ?,
                updated_at = ?
          WHERE id = 1`
      )
      .bind(useDelta, resDelta, nowIso),
  ]);
}

export async function decrementUsedQuotaAtomic(
  db: D1DatabaseLike,
  userId: string,
  freedBytes: number
): Promise<void> {
  const delta = safeNonNegativeBytes(freedBytes);
  if (delta === 0) return;
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE users
            SET storage_bytes_used = MAX(0, storage_bytes_used - ?)
          WHERE id = ?`
      )
      .bind(delta, userId),
    db
      .prepare(
        `UPDATE global_stats
            SET total_bytes_used = MAX(0, total_bytes_used - ?),
                updated_at = ?
          WHERE id = 1`
      )
      .bind(delta, nowIso),
  ]);
}

export async function incrementUsedQuotaAtomic(
  db: D1DatabaseLike,
  userId: string,
  addedBytes: number
): Promise<void> {
  const delta = safeNonNegativeBytes(addedBytes);
  if (delta === 0) return;
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE users
            SET storage_quota_bytes = MAX(storage_quota_bytes, ?),
                storage_bytes_used = storage_bytes_used + ?
          WHERE id = ?`
      )
      .bind(DEFAULT_USER_QUOTA_BYTES, delta, userId),
    db
      .prepare(
        `UPDATE global_stats
            SET global_quota_bytes = MAX(global_quota_bytes, ?),
                total_bytes_used = total_bytes_used + ?,
                updated_at = ?
          WHERE id = 1`
      )
      .bind(DEFAULT_GLOBAL_QUOTA_BYTES, delta, nowIso),
  ]);
}

export async function reconcileGlobalStats(db: D1DatabaseLike): Promise<void> {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `UPDATE global_stats
          SET total_bytes_used = COALESCE((SELECT SUM(storage_bytes_used) FROM users WHERE status = 'active'), 0),
              total_bytes_reserved = COALESCE((SELECT SUM(storage_bytes_reserved) FROM users WHERE status = 'active'), 0),
              updated_at = ?
        WHERE id = 1`
    )
    .bind(nowIso)
    .run();
}
