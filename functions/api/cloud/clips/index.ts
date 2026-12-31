/**
 * GET /api/cloud/clips — Lists user's non-cleared highlight clips
 * POST /api/cloud/clips — Uploads a small highlight clip (.mp3/.m4a) with quota checks
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { generateRandomToken } from '../../../_shared/cloudCrypto';
import { incrementUsedQuotaAtomic } from '../../../_shared/cloudQuota';
import type { CloudClipRow, CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';
import {
  extensionForMime,
  isAllowedUploadContentType,
  normalizeStoredAudioMime,
} from '../../../_shared/cloudUrlPolicy';

const MAX_CLIP_BYTES = 500 * 1024 * 1024; // 500 MB max per inline multipart clip upload

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const res = await db
    .prepare(
      `SELECT * FROM clips
        WHERE user_id = ? AND audio_cleared_at IS NULL
        ORDER BY created_at DESC`
    )
    .bind(user.id)
    .all<CloudClipRow>();

  const origin = new URL(context.request.url).origin;
  return jsonResponse({
    ok: true,
    clips: (res.results || []).map(c => {
      const ext = extensionForMime(c.mime_type);
      return {
        id: c.id,
        spaceId: c.space_id,
        title: c.title,
        startSec: c.start_sec,
        endSec: c.end_sec,
        mimeType: c.mime_type,
        sizeBytes: c.size_bytes,
        mediaUrl: `${origin}/media/${encodeURIComponent(c.part_token)}${ext}`,
        createdAt: c.created_at,
      };
    }),
  });
};

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let form: FormData;
  try {
    form = await context.request.formData();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected multipart form upload.' }, 400);
  }

  const file = form.get('file');
  if (!(file instanceof File)) {
    return jsonResponse({ ok: false, error: 'Missing audio clip file.' }, 400);
  }
  if (file.size <= 0) {
    return jsonResponse({ ok: false, error: 'Clip file cannot be empty.' }, 400);
  }
  if (file.size > MAX_CLIP_BYTES) {
    return jsonResponse({ ok: false, error: 'Clip file exceeds the 500 MB upload limit.' }, 400);
  }
  if (!isAllowedUploadContentType(file.type)) {
    return jsonResponse({ ok: false, error: 'Only .mp3 and .m4a clips are supported.' }, 400);
  }

  const mime = normalizeStoredAudioMime(file.type);
  const ext = extensionForMime(mime);
  const clipId = crypto.randomUUID();
  const partToken = generateRandomToken(24);
  const r2Key = `u/${user.id}/clips/${clipId}${ext}`;
  const title = String(form.get('title') || 'Highlight Clip').trim().slice(0, 140);
  const spaceId = String(form.get('spaceId') || '').trim() || null;
  const rawStart = Number(form.get('startSec') ?? 0);
  const rawEnd = Number(form.get('endSec') ?? 0);
  const startSec = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
  const endSec = Number.isFinite(rawEnd) ? Math.max(startSec, rawEnd) : startSec;
  const nowIso = new Date().toISOString();

  if (spaceId) {
    const ownedSpace = await db
      .prepare(`SELECT id FROM spaces WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`)
      .bind(spaceId, user.id)
      .first<{ id: string }>();
    if (!ownedSpace) {
      return jsonResponse({ ok: false, error: 'Selected Space was not found.' }, 404);
    }
  }

  // Enforce both user and global quotas atomically before uploading clip bytes
  try {
    await incrementUsedQuotaAtomic(db, user.id, file.size);
  } catch {
    return jsonResponse({ ok: false, error: 'Not enough free storage left for this clip.' }, 403);
  }

  try {
    await r2.put(r2Key, await file.arrayBuffer(), {
      httpMetadata: {
        contentType: mime,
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
      .bind(clipId, user.id, spaceId, title, startSec, endSec, partToken, r2Key, mime, file.size, nowIso)
      .run();
  } catch {
    await r2.delete(r2Key).catch(() => {});
    const { decrementUsedQuotaAtomic } = await import('../../../_shared/cloudQuota');
    await decrementUsedQuotaAtomic(db, user.id, file.size).catch(() => {});
    return jsonResponse({ ok: false, error: 'Could not save clip.' }, 500);
  }

  const origin = new URL(context.request.url).origin;
  return jsonResponse({
    ok: true,
    clip: {
      id: clipId,
      spaceId,
      title,
      startSec,
      endSec,
      mimeType: mime,
      sizeBytes: file.size,
      mediaUrl: `${origin}/media/${encodeURIComponent(partToken)}${ext}`,
      createdAt: nowIso,
    },
  });
};
