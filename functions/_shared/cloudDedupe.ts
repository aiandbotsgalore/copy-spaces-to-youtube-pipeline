/**
 * Privacy-Safe Public Space Instant-Clone Deduplication for `spacepipe.app`.
 *
 * When User B submits (or auto-watches) a public X Space / YouTube link (`source_id`)
 * that User A has already downloaded and/or transcribed on `spacepipe.app`:
 *   - Copies ONLY the raw audio parts & neutral speaker-labeled transcript (`Speaker 1`, etc.)
 *     into User B's own private R2 prefix (`u/<userB>/spaces/<newSpaceId>/...`).
 *   - NEVER deduplicates private local uploads (`source_id IS NULL`).
 *   - NEVER leaks User A's custom speaker renames, private notes/description, or clips.
 *   - Keeps R2 objects & storage quotas 100% independent so User A deleting their copy
 *     never affects User B.
 *   - Saves 100% of duplicate Modal download & GPU transcription time/cost.
 */
import { generateRandomToken } from './cloudCrypto';
import {
  commitReservedToUsedAtomic,
  releaseReservedQuotaAtomic,
  reserveQuotaAtomic,
} from './cloudQuota';
import { enqueueCloudTranscription } from './cloudTranscribe';
import type {
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  StoredAudioMime,
} from './cloudTypes';
import { extensionForMime, isSafeScopedR2Key, normalizeStoredAudioMime } from './cloudUrlPolicy';

function safeNonNegativeInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

function isSafeDonorR2Key(key: string | null | undefined, donorUserId?: string): key is string {
  if (typeof key !== 'string' || !key) return false;
  if (donorUserId) {
    return isSafeScopedR2Key(key, `u/${donorUserId}/`) || isSafeScopedR2Key(key, `users/${donorUserId}/`);
  }
  return isSafeScopedR2Key(key, 'u/') || isSafeScopedR2Key(key, 'users/');
}

const PUBLIC_SOURCE_ID_RE = /^(?:xspace:[A-Za-z0-9]{12,18}|yt:[A-Za-z0-9_-]{11})$/i;

export function isDeduplicatablePublicSourceId(sourceId: string | null | undefined): boolean {
  const clean = String(sourceId || '').trim();
  return Boolean(clean && PUBLIC_SOURCE_ID_RE.test(clean));
}

interface RawTranscriptWord {
  word?: string;
  start?: number;
  end?: number;
  speaker?: string;
  [k: string]: unknown;
}

interface RawTranscriptSegment {
  start?: number;
  end?: number;
  speaker?: string;
  raw_speaker?: string;
  text?: string;
  words?: RawTranscriptWord[];
  [k: string]: unknown;
}

interface RawTranscriptDoc {
  segments?: RawTranscriptSegment[];
  speakerNames?: Record<string, string>;
  updatedAt?: string;
  [k: string]: unknown;
}

/**
 * Strips all donor-specific speaker display names and edit timestamps from a saved
 * transcript JSON, resetting every segment and word back to neutral `raw_speaker`
 * labels (`Speaker 1`, `Speaker 2`, etc.). Returns `null` if invalid or empty.
 */
export function sanitizeTranscriptForClone(rawJson: string): string | null {
  let doc: RawTranscriptDoc;
  try {
    doc = JSON.parse(rawJson) as RawTranscriptDoc;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.segments) || doc.segments.length === 0) {
    return null;
  }

  const sanitizedSegments: RawTranscriptSegment[] = [];
  for (const seg of doc.segments) {
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
      return null;
    }
    const neutral = String(seg.raw_speaker || seg.speaker || 'Speaker 1').trim() || 'Speaker 1';
    const nextSeg: RawTranscriptSegment = {
      ...seg,
      speaker: neutral,
      raw_speaker: neutral,
    };
    if (Array.isArray(seg.words)) {
      nextSeg.words = seg.words
        .filter((w): w is RawTranscriptWord => Boolean(w && typeof w === 'object' && !Array.isArray(w)))
        .map(w => ({
          ...w,
          speaker: neutral,
        }));
    }
    sanitizedSegments.push(nextSeg);
  }

  const cleanDoc: RawTranscriptDoc = {
    ...doc,
    segments: sanitizedSegments,
    speakerNames: {},
  };
  delete cleanDoc.updatedAt;

  return JSON.stringify(cleanDoc);
}

export interface CloneTranscriptResult {
  cloned: boolean;
  jobId?: string;
  transcriptKey?: string;
}

/**
 * Checks if another ready public Space with the exact same `source_id` already has a
 * finished transcript in R2. If so, clones a privacy-sanitized copy into the target user's
 * private R2 prefix so Modal GPU transcription costs 0 seconds.
 */
export async function tryCloneTranscriptFromCache(params: {
  env: CloudEnv;
  userId: string;
  spaceId: string;
  sourceId: string | null | undefined;
}): Promise<CloneTranscriptResult> {
  const { env, userId, spaceId, sourceId } = params;
  const db = env.CLOUD_DB;
  const r2 = env.CLOUD_R2;
  if (!db || !r2 || !isDeduplicatablePublicSourceId(sourceId)) {
    return { cloned: false };
  }

  const cleanSourceId = String(sourceId).trim();
  const donorsRes = await db
    .prepare(
      `SELECT id, user_id, transcript_r2_key, duration_sec
         FROM spaces
        WHERE source_id = ?
          AND id != ?
          AND status = 'ready'
          AND transcript_r2_key IS NOT NULL
          AND transcript_r2_key != ''
        ORDER BY updated_at DESC
        LIMIT 3`
    )
    .bind(cleanSourceId, spaceId)
    .all<Pick<CloudSpaceRow, 'id' | 'transcript_r2_key' | 'duration_sec'> & { user_id?: string }>();

  const donors = donorsRes.results || [];
  if (donors.length === 0) {
    return { cloned: false };
  }

  for (const donor of donors) {
    if (!isSafeDonorR2Key(donor.transcript_r2_key, donor.user_id)) continue;
    try {
      const obj = await r2.get(donor.transcript_r2_key);
      if (!obj || !obj.body) continue;
      const rawText = await new Response(obj.body).text();
      const sanitized = sanitizeTranscriptForClone(rawText);
      if (!sanitized) continue;

      const destKey = `u/${userId}/spaces/${spaceId}/transcript.json`;
      await r2.put(destKey, new TextEncoder().encode(sanitized), {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'private, no-store',
        },
      });

      const jobId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const estDuration = Math.max(60, safeNonNegativeInt(donor.duration_sec, 60));

      const updateRes = await db
        .prepare(
          `UPDATE spaces
              SET transcript_r2_key = ?, updated_at = ?
            WHERE id = ?
              AND user_id = ?
              AND status != 'deleting'
              AND (transcript_r2_key IS NULL OR transcript_r2_key = '')`
        )
        .bind(destKey, nowIso, spaceId, userId)
        .run();
      if (typeof updateRes?.meta?.changes === 'number' && updateRes.meta.changes === 0) {
        return { cloned: false };
      }

      // Transcript is already attached on the Space; never discard success if telemetry insert fails
      await db
        .prepare(
          `INSERT INTO ingest_jobs (
             id, user_id, space_id, job_type, status, stage_label, progress_pct,
             reserved_bytes, audio_duration_sec, attempts, started_at, finished_at, created_at
           ) VALUES (?, ?, ?, 'transcribe', 'ready', 'Ready instantly (transcript cached)', 100, 0, ?, 1, ?, ?, ?)`
        )
        .bind(jobId, userId, spaceId, estDuration, nowIso, nowIso, nowIso)
        .run()
        .catch(() => {});

      return { cloned: true, jobId, transcriptKey: destKey };
    } catch {
      // Try next donor or fall back cleanly to normal GPU transcription
    }
  }

  return { cloned: false };
}

export interface InstantCloneSpaceResult {
  cloned: boolean;
  spaceId?: string;
  jobId?: string;
  hasTranscript?: boolean;
  partCount?: number;
  copiedBytes?: number;
  quotaError?: string;
}

/**
 * Attempts to fulfill a public URL Space ingest instantly by cloning audio parts
 * (and, if available, a sanitized neutral transcript) from another user's already-ready
 * copy of the exact same public `source_id` inside R2.
 *
 * Returns `{ cloned: false }` whenever no healthy donor is available so callers fall
 * back seamlessly to normal Modal downloading.
 */
export async function tryInstantClonePublicSpace(params: {
  env: CloudEnv;
  origin: string;
  userId: string;
  sourceId: string | null | undefined;
  sourceUrl: string;
  preferredTitle?: string;
  preferredHostHandle?: string;
  enqueueTranscriptIfMissing?: boolean;
  waitUntil?: (p: Promise<unknown>) => void;
}): Promise<InstantCloneSpaceResult> {
  const {
    env,
    origin,
    userId,
    sourceId,
    sourceUrl,
    preferredTitle,
    preferredHostHandle,
    enqueueTranscriptIfMissing = true,
    waitUntil,
  } = params;

  const db = env.CLOUD_DB;
  const r2 = env.CLOUD_R2;
  if (!db || !r2 || !isDeduplicatablePublicSourceId(sourceId)) {
    return { cloned: false };
  }

  const cleanSourceId = String(sourceId).trim();
  const donorsRes = await db
    .prepare(
      `SELECT id, user_id, title, host_handle, recorded_at, duration_sec, transcript_r2_key, total_bytes
         FROM spaces
        WHERE source_id = ?
          AND user_id != ?
          AND status = 'ready'
          AND audio_cleared_at IS NULL
        ORDER BY
          CASE WHEN transcript_r2_key IS NOT NULL AND transcript_r2_key != '' THEN 1 ELSE 0 END DESC,
          updated_at DESC
        LIMIT 3`
    )
    .bind(cleanSourceId, userId)
    .all<
      Pick<
        CloudSpaceRow,
        'id' | 'user_id' | 'title' | 'host_handle' | 'recorded_at' | 'duration_sec' | 'transcript_r2_key' | 'total_bytes'
      >
    >();

  const donors = donorsRes.results || [];
  if (donors.length === 0) {
    return { cloned: false };
  }

  for (const donor of donors) {
    const partsRes = await db
      .prepare(
        `SELECT part_number, label, r2_key, mime_type, size_bytes, etag, duration_sec, start_sec, end_sec, is_archive_only
           FROM space_parts
          WHERE space_id = ?
          ORDER BY part_number ASC`
      )
      .bind(donor.id)
      .all<
        Pick<
          CloudSpacePartRow,
          | 'part_number'
          | 'label'
          | 'r2_key'
          | 'mime_type'
          | 'size_bytes'
          | 'etag'
          | 'duration_sec'
          | 'start_sec'
          | 'end_sec'
          | 'is_archive_only'
        >
      >();

    const donorParts = partsRes.results || [];
    if (donorParts.length === 0) continue;
    if (!donorParts.every(dp => isSafeDonorR2Key(dp.r2_key, donor.user_id))) continue;

    const estimatedBytes = donorParts.reduce((acc, p) => acc + safeNonNegativeInt(p.size_bytes, 0), 0);
    const reserveBytes = Math.max(1, estimatedBytes || safeNonNegativeInt(donor.total_bytes, 0) || 1);
    const reserve = await reserveQuotaAtomic(db, userId, reserveBytes);
    if (!reserve.ok) {
      return { cloned: false, quotaError: reserve.message };
    }

    const newSpaceId = crypto.randomUUID();
    const newJobId = crypto.randomUUID();
    const copiedR2Keys: string[] = [];
    const clonedParts: Array<{
      id: string;
      part_number: number;
      label: string;
      part_token: string;
      r2_key: string;
      mime_type: StoredAudioMime;
      size_bytes: number;
      etag: string | null;
      duration_sec: number;
      start_sec: number;
      end_sec: number | null;
      is_archive_only: number;
    }> = [];

    let actualTotalBytes = 0;
    let copyOk = true;
    let committedQuota = false;

    try {
      // 1. Stream-copy each audio part inside R2 into the recipient user's private prefix
      const usedPartNums = new Set<number>();
      for (let i = 0; i < donorParts.length; i++) {
        const dp = donorParts[i];
        const rawPartNum = dp.part_number;
        const partNum =
          Number.isInteger(rawPartNum) && rawPartNum > 0 && !usedPartNums.has(rawPartNum)
            ? rawPartNum
            : (() => {
                let candidate = i + 1;
                while (usedPartNums.has(candidate)) candidate++;
                return candidate;
              })();
        usedPartNums.add(partNum);
        const donorObj = await r2.get(dp.r2_key);
        if (!donorObj || !donorObj.body) {
          copyOk = false;
          break;
        }
        const mime = normalizeStoredAudioMime(dp.mime_type || donorObj.httpMetadata?.contentType || 'audio/mp4');
        const ext = extensionForMime(mime);
        const destKey = `u/${userId}/spaces/${newSpaceId}/part_${partNum}${ext}`;
        const putRes = await r2.put(destKey, donorObj.body, {
          httpMetadata: {
            contentType: mime,
            cacheControl: donorObj.httpMetadata?.cacheControl || 'private, max-age=31536000',
          },
        });
        copiedR2Keys.push(destKey);

        const partSize = safeNonNegativeInt(donorObj.size, safeNonNegativeInt(dp.size_bytes, 0));
        actualTotalBytes += partSize;
        clonedParts.push({
          id: crypto.randomUUID(),
          part_number: partNum,
          label: dp.label || (donorParts.length > 1 ? `Part ${partNum}` : 'Full Episode'),
          part_token: generateRandomToken(24),
          r2_key: destKey,
          mime_type: mime,
          size_bytes: partSize,
          etag: putRes?.etag || dp.etag || null,
          duration_sec: safeNonNegativeInt(dp.duration_sec, 0),
          start_sec: safeNonNegativeInt(dp.start_sec, 0),
          end_sec:
            dp.end_sec === null || dp.end_sec === undefined || !Number.isFinite(Number(dp.end_sec))
              ? null
              : Math.max(0, Math.round(Number(dp.end_sec))),
          is_archive_only: dp.is_archive_only ? 1 : 0,
        });
      }

      if (!copyOk || clonedParts.length === 0) {
        if (copiedR2Keys.length > 0) await r2.delete(copiedR2Keys).catch(() => {});
        await releaseReservedQuotaAtomic(db, userId, reserveBytes).catch(() => {});
        continue;
      }

      // 2. Optionally clone & sanitize the donor's transcript (stripping all donor speaker renames)
      let clonedTranscriptKey: string | null = null;
      if (isSafeDonorR2Key(donor.transcript_r2_key, donor.user_id)) {
        try {
          const trObj = await r2.get(donor.transcript_r2_key);
          if (trObj && trObj.body) {
            const rawTr = await new Response(trObj.body).text();
            const sanitized = sanitizeTranscriptForClone(rawTr);
            if (sanitized) {
              const trDestKey = `u/${userId}/spaces/${newSpaceId}/transcript.json`;
              await r2.put(trDestKey, new TextEncoder().encode(sanitized), {
                httpMetadata: {
                  contentType: 'application/json; charset=utf-8',
                  cacheControl: 'private, no-store',
                },
              });
              copiedR2Keys.push(trDestKey);
              clonedTranscriptKey = trDestKey;
            }
          }
        } catch {
          // Non-fatal: audio clone still succeeds and transcription can run cleanly
          clonedTranscriptKey = null;
        }
      }

      // 3. Commit Space, parts, completed ingest job, and exact quota swap atomically
      const nowIso = new Date().toISOString();
      const safeTitle = (preferredTitle?.trim() || donor.title || `X Space ${cleanSourceId.replace(/^xspace:/i, '')}`).slice(0, 160);
      const safeHost = (preferredHostHandle?.trim() || donor.host_handle || '').slice(0, 60);
      const safeRecorded = donor.recorded_at || nowIso;
      const safeDuration = safeNonNegativeInt(donor.duration_sec, 0);
      const stageLabel = clonedTranscriptKey
        ? 'Ready instantly (audio + transcript cached)'
        : 'Ready instantly (audio cached)';

      await commitReservedToUsedAtomic(db, userId, reserveBytes, actualTotalBytes);
      committedQuota = true;

      try {
        const statements = [
          db
            .prepare(
              `INSERT INTO spaces (
                 id, user_id, source_url, source_id, title, host_handle, description,
                 recorded_at, duration_sec, status, youtube_status, transcript_r2_key,
                 total_bytes, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, 'ready', 'approved', ?, ?, ?, ?)`
            )
            .bind(
              newSpaceId,
              userId,
              sourceUrl,
              cleanSourceId,
              safeTitle,
              safeHost,
              safeRecorded,
              safeDuration,
              clonedTranscriptKey,
              actualTotalBytes,
              nowIso,
              nowIso
            ),
          ...clonedParts.map(cp =>
            db
              .prepare(
                `INSERT INTO space_parts (
                   id, space_id, part_number, label, part_token, r2_key, mime_type,
                   size_bytes, etag, duration_sec, start_sec, end_sec, is_archive_only
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .bind(
                cp.id,
                newSpaceId,
                cp.part_number,
                cp.label,
                cp.part_token,
                cp.r2_key,
                cp.mime_type,
                cp.size_bytes,
                cp.etag,
                cp.duration_sec,
                cp.start_sec,
                cp.end_sec,
                cp.is_archive_only
              )
          ),
          db
            .prepare(
              `INSERT INTO ingest_jobs (
                 id, user_id, space_id, job_type, status, stage_label, progress_pct,
                 reserved_bytes, attempts, started_at, finished_at, created_at
               ) VALUES (?, ?, ?, 'url_ingest', 'ready', ?, 100, 0, 1, ?, ?, ?)`
            )
            .bind(newJobId, userId, newSpaceId, stageLabel, nowIso, nowIso, nowIso),
        ];
        await db.batch(statements);
      } catch (dbErr) {
        // Undo quota commit & R2 copies cleanly on UNIQUE race or DB error
        await db
          .batch([
            db
              .prepare(`UPDATE users SET storage_bytes_used = MAX(0, storage_bytes_used - ?) WHERE id = ?`)
              .bind(actualTotalBytes, userId),
            db
              .prepare(`UPDATE global_stats SET total_bytes_used = MAX(0, total_bytes_used - ?), updated_at = ? WHERE id = 1`)
              .bind(actualTotalBytes, new Date().toISOString()),
          ])
          .catch(() => {});
        if (copiedR2Keys.length > 0) await r2.delete(copiedR2Keys).catch(() => {});
        throw dbErr;
      }

      // 4. If audio was cached without a transcript yet, kick off GPU transcription immediately
      if (!clonedTranscriptKey && enqueueTranscriptIfMissing) {
        const trPromise = enqueueCloudTranscription({
          env,
          origin,
          userId,
          space: {
            id: newSpaceId,
            source_id: cleanSourceId,
            duration_sec: safeDuration,
            status: 'ready',
            audio_cleared_at: null,
          },
          parts: clonedParts.map(cp => ({
            part_number: cp.part_number,
            r2_key: cp.r2_key,
            start_sec: cp.start_sec,
            duration_sec: cp.duration_sec,
          })),
        }).catch(() => {});
        if (waitUntil) {
          waitUntil(trPromise);
        } else {
          await trPromise;
        }
      }

      return {
        cloned: true,
        spaceId: newSpaceId,
        jobId: newJobId,
        hasTranscript: Boolean(clonedTranscriptKey),
        partCount: clonedParts.length,
        copiedBytes: actualTotalBytes,
      };
    } catch {
      if (copiedR2Keys.length > 0) await r2.delete(copiedR2Keys).catch(() => {});
      if (!committedQuota) {
        await releaseReservedQuotaAtomic(db, userId, reserveBytes).catch(() => {});
      }
      // Try next donor or fall back cleanly to normal Modal download
    }
  }

  return { cloned: false };
}
