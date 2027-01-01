/**
 * PATCH  /api/cloud/spaces/:id  — Update title, description, or youtubeStatus
 * DELETE /api/cloud/spaces/:id  — Safe delete order:
 *   1. Flip `status = 'deleting'` in D1 first
 *   2. Delete all associated R2 objects (parts + transcript + clips)
 *   3. Only after R2 confirms deletion, remove D1 rows & refund bytes
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { decrementUsedQuotaAtomic, releaseReservedQuotaAtomic } from '../../../_shared/cloudQuota';
import type {
  CloudClipRow,
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  PagesEventContext,
} from '../../../_shared/cloudTypes';

export const onRequestPatch = async (context: PagesEventContext<CloudEnv, { id: string }>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  let rawBody: unknown;
  try {
    rawBody = await context.request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }
  const body = rawBody as { title?: unknown; description?: unknown; youtubeStatus?: unknown };

  const existing = await db
    .prepare(`SELECT * FROM spaces WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`)
    .bind(spaceId, user.id)
    .first<CloudSpaceRow>();
  if (!existing) return jsonResponse({ ok: false, error: 'Space not found.' }, 404);

  const nextTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 160) : existing.title;
  const nextDesc = typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : existing.description;
  const nextYt = body.youtubeStatus === 'unlisted' || body.youtubeStatus === 'approved'
    ? body.youtubeStatus
    : existing.youtube_status;
  const nowIso = new Date().toISOString();

  const updateRes = await db
    .prepare(
      `UPDATE spaces
          SET title = ?, description = ?, youtube_status = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND status != 'deleting'`
    )
    .bind(nextTitle, nextDesc, nextYt, nowIso, spaceId, user.id)
    .run();

  if (typeof updateRes?.meta?.changes === 'number' && updateRes.meta.changes === 0) {
    return jsonResponse({ ok: false, error: 'Space not found.' }, 404);
  }

  return jsonResponse({
    ok: true,
    space: { id: spaceId, title: nextTitle, description: nextDesc, youtubeStatus: nextYt },
  });
};

export const onRequestDelete = async (context: PagesEventContext<CloudEnv, { id: string }>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  const existing = await db
    .prepare('SELECT * FROM spaces WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(spaceId, user.id)
    .first<CloudSpaceRow>();
  if (!existing) return jsonResponse({ ok: false, error: 'Space not found.' }, 404);

  // Step 1: Mark deleting first so failed R2 calls are retried by daily Cron (zero orphan leaks)
  const nowIso = new Date().toISOString();
  await db
    .prepare(`UPDATE spaces SET status = 'deleting', updated_at = ? WHERE id = ? AND user_id = ?`)
    .bind(nowIso, spaceId, user.id)
    .run();

  const [partsRes, clipsRes, reservedRow] = await Promise.all([
    db.prepare('SELECT * FROM space_parts WHERE space_id = ?').bind(spaceId).all<CloudSpacePartRow>(),
    db.prepare('SELECT * FROM clips WHERE space_id = ? AND user_id = ?').bind(spaceId, user.id).all<CloudClipRow>(),
    db
      .prepare('SELECT COALESCE(SUM(reserved_bytes), 0) AS total_reserved FROM ingest_jobs WHERE space_id = ? AND user_id = ?')
      .bind(spaceId, user.id)
      .first<{ total_reserved: number }>(),
  ]);

  const r2Keys: string[] = [];
  let bytesToRefund = 0;

  for (const p of partsRes.results || []) {
    if (p.r2_key) r2Keys.push(p.r2_key);
    bytesToRefund += Math.max(0, p.size_bytes || 0);
  }
  for (const c of clipsRes.results || []) {
    if (c.r2_key && !c.audio_cleared_at) r2Keys.push(c.r2_key);
    if (!c.audio_cleared_at) bytesToRefund += Math.max(0, c.size_bytes || 0);
  }
  if (existing.transcript_r2_key) {
    r2Keys.push(existing.transcript_r2_key);
    r2Keys.push(`${existing.transcript_r2_key}.search.json`);
  }

  // Step 2: Confirm R2 deletion before removing D1 records (chunked for R2 batch limits)
  try {
    for (let i = 0; i < r2Keys.length; i += 500) {
      await r2.delete(r2Keys.slice(i, i + 500));
    }
  } catch {
    return jsonResponse(
      { ok: false, error: 'Deletion is queued and will finish automatically shortly.' },
      502
    );
  }

  // Step 3: Remove D1 rows and refund exact used & reserved bytes only once
  const reservedToRefund = Math.max(0, Math.floor(Number(reservedRow?.total_reserved || 0)));
  const batchRes = await db.batch([
    db.prepare('DELETE FROM clips WHERE space_id = ? AND user_id = ?').bind(spaceId, user.id),
    db.prepare('DELETE FROM space_parts WHERE space_id = ?').bind(spaceId),
    db.prepare('DELETE FROM ingest_jobs WHERE space_id = ? AND user_id = ?').bind(spaceId, user.id),
    db.prepare('DELETE FROM spaces WHERE id = ? AND user_id = ?').bind(spaceId, user.id),
  ]);
  const deletedSpaceChanges = batchRes[3]?.meta?.changes;
  if (typeof deletedSpaceChanges === 'number' && deletedSpaceChanges === 0) {
    return jsonResponse({ ok: true, freedBytes: 0 });
  }
  if (reservedToRefund > 0) {
    await releaseReservedQuotaAtomic(db, user.id, reservedToRefund);
  }
  if (bytesToRefund > 0) {
    await decrementUsedQuotaAtomic(db, user.id, bytesToRefund);
  }

  return jsonResponse({ ok: true, freedBytes: bytesToRefund });
};
