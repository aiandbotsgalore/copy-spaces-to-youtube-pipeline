/**
 * POST /api/cloud/spaces/:id/clips/cut
 * Losslessly slices `[startSec, endSec]` from a signed-in user's ready Cloud Space
 * directly inside Cloudflare Pages Functions (zero re-encoding, zero GPU cost) and saves
 * the clip straight into R2 + D1 `clips` so it appears immediately in `clips.xml`.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../../../_shared/cloudAuth';
import { generateRandomToken } from '../../../../../_shared/cloudCrypto';
import { decrementUsedQuotaAtomic, incrementUsedQuotaAtomic } from '../../../../../_shared/cloudQuota';
import type { CloudEnv, CloudSpacePartRow, CloudSpaceRow, PagesEventContext } from '../../../../../_shared/cloudTypes';
import { extensionForMime, isSafeScopedR2Key } from '../../../../../_shared/cloudUrlPolicy';
import {
  MAX_CUT_CLIP_SEC,
  MIN_CUT_CLIP_SEC,
  sliceM4aClipFromR2,
  sliceMp3ClipFromR2,
} from '../../../../../_shared/m4aClipSlicer';

function isUserScopedMediaKey(key: string, userId: string): boolean {
  return isSafeScopedR2Key(key, `u/${userId}/`) || isSafeScopedR2Key(key, `users/${userId}/`);
}

function selectPartForRange(parts: CloudSpacePartRow[], startSec: number): CloudSpacePartRow | null {
  if (parts.length === 0) return null;
  const sorted = [...parts].sort((a, b) => a.part_number - b.part_number);
  for (const part of sorted) {
    const pStart = Number.isFinite(part.start_sec) ? Math.max(0, part.start_sec) : 0;
    const pEnd =
      part.end_sec !== null && part.end_sec !== undefined && Number.isFinite(part.end_sec)
        ? part.end_sec
        : part.duration_sec > 0
          ? pStart + part.duration_sec
          : Number.POSITIVE_INFINITY;
    if (startSec >= pStart && startSec < pEnd) {
      return part;
    }
  }
  return sorted[0];
}

export const onRequestPost = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  let body: Record<string, unknown>;
  try {
    const raw = (await context.request.json()) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonResponse({ ok: false, error: 'Expected a JSON object.' }, 400);
    }
    body = raw as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const startSec = Number(body.startSec);
  const endSec = Number(body.endSec);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    return jsonResponse({ ok: false, error: 'Please provide valid start and end timestamps.' }, 400);
  }
  if (endSec - startSec < MIN_CUT_CLIP_SEC) {
    return jsonResponse({ ok: false, error: `Clips must be at least ${MIN_CUT_CLIP_SEC} seconds long.` }, 400);
  }
  if (endSec - startSec > MAX_CUT_CLIP_SEC) {
    return jsonResponse({ ok: false, error: `Clips must be ${MAX_CUT_CLIP_SEC} seconds or shorter.` }, 400);
  }

  const rawTitle = typeof body.title === 'string' ? body.title.replace(/[\r\n\t]+/g, ' ').trim() : '';
  const title = (rawTitle || 'Highlight Clip').slice(0, 140);

  const space = await db
    .prepare(
      `SELECT id, title, duration_sec, status, audio_cleared_at FROM spaces
        WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`
    )
    .bind(spaceId, user.id)
    .first<Pick<CloudSpaceRow, 'id' | 'title' | 'duration_sec' | 'status' | 'audio_cleared_at'>>();

  if (!space) return jsonResponse({ ok: false, error: 'Space not found.' }, 404);
  if (space.status !== 'ready') {
    return jsonResponse({ ok: false, error: 'This Space is still processing. Try again when it is ready.' }, 409);
  }
  if (space.audio_cleared_at) {
    return jsonResponse({ ok: false, error: 'Audio for this Space has been cleared.' }, 409);
  }

  const partsRes = await db
    .prepare(`SELECT * FROM space_parts WHERE space_id = ? ORDER BY part_number ASC`)
    .bind(spaceId)
    .all<CloudSpacePartRow>();
  const parts = (partsRes.results || []).filter(p => p.size_bytes > 0);
  const part = selectPartForRange(parts, startSec);
  if (!part) {
    return jsonResponse({ ok: false, error: 'No audio file is available for this Space.' }, 404);
  }
  if (!isUserScopedMediaKey(part.r2_key, user.id)) {
    return jsonResponse({ ok: false, error: 'Invalid audio file path.' }, 403);
  }

  const partOffset = Number.isFinite(part.start_sec) ? Math.max(0, part.start_sec) : 0;
  const partDur =
    part.duration_sec > 0
      ? part.duration_sec
      : parts.length === 1 && space.duration_sec > 0
        ? space.duration_sec
        : 0;
  const localStart = Math.max(0, startSec - partOffset);
  const rawLocalEnd = endSec - partOffset;
  const localEnd = partDur > 0 ? Math.min(partDur, rawLocalEnd) : rawLocalEnd;
  if (localEnd - localStart < MIN_CUT_CLIP_SEC) {
    return jsonResponse(
      { ok: false, error: 'Selected range falls outside the available audio part.' },
      400
    );
  }

  const sliced =
    part.mime_type === 'audio/mpeg'
      ? await sliceMp3ClipFromR2(r2, part.r2_key, part.size_bytes, partDur, localStart, localEnd)
      : await sliceM4aClipFromR2(r2, part.r2_key, part.size_bytes, localStart, localEnd);

  if (sliced.ok === false) {
    const status =
      sliced.code === 'not_found'
        ? 404
        : sliced.code === 'invalid_range'
          ? 400
          : sliced.code === 'too_large'
            ? 413
            : 422;
    return jsonResponse({ ok: false, code: sliced.code, error: sliced.error }, status);
  }

  const clipId = crypto.randomUUID();
  const partToken = generateRandomToken(24);
  const ext = extensionForMime(sliced.mimeType);
  const r2Key = `u/${user.id}/clips/${clipId}${ext}`;
  const sizeBytes = sliced.bytes.byteLength;
  const finalStartSec = Math.round((partOffset + sliced.actualStartSec) * 100) / 100;
  const finalEndSec = Math.round((partOffset + sliced.actualEndSec) * 100) / 100;
  const nowIso = new Date().toISOString();

  try {
    await incrementUsedQuotaAtomic(db, user.id, sizeBytes);
  } catch {
    return jsonResponse({ ok: false, error: 'Not enough free storage left for this clip.' }, 403);
  }

  try {
    await r2.put(r2Key, sliced.bytes, {
      httpMetadata: {
        contentType: sliced.mimeType,
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });
    await db
      .prepare(
        `INSERT INTO clips (
           id, user_id, space_id, title, start_sec, end_sec, part_token,
           r2_key, mime_type, size_bytes, audio_cleared_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .bind(clipId, user.id, spaceId, title, finalStartSec, finalEndSec, partToken, r2Key, sliced.mimeType, sizeBytes, nowIso)
      .run();
  } catch {
    await r2.delete(r2Key).catch(() => {});
    await decrementUsedQuotaAtomic(db, user.id, sizeBytes).catch(() => {});
    return jsonResponse({ ok: false, error: 'Could not save cut clip right now.' }, 500);
  }

  const origin = new URL(context.request.url).origin;
  return jsonResponse({
    ok: true,
    clip: {
      id: clipId,
      spaceId,
      title,
      startSec: finalStartSec,
      endSec: finalEndSec,
      mimeType: sliced.mimeType,
      sizeBytes,
      mediaUrl: `${origin}/media/${encodeURIComponent(partToken)}${ext}`,
      createdAt: nowIso,
    },
  });
};
