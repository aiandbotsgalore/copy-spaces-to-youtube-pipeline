/**
 * DELETE /api/cloud/clips/:id
 * Deletes a highlight clip from R2 first, then removes D1 row and refunds both
 * `users.storage_bytes_used` and `global_stats.total_bytes_used`.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../_shared/cloudAuth';
import { decrementUsedQuotaAtomic } from '../../../_shared/cloudQuota';
import type { CloudClipRow, CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';

export const onRequestDelete = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const clipId = (context.params.id || '').trim();
  if (!clipId) return jsonResponse({ ok: false, error: 'Missing clip ID.' }, 400);

  const clip = await db
    .prepare('SELECT * FROM clips WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(clipId, user.id)
    .first<CloudClipRow>();

  if (!clip) return jsonResponse({ ok: false, error: 'Clip not found.' }, 404);

  if (clip.r2_key && !clip.audio_cleared_at) {
    try {
      await r2.delete(clip.r2_key);
    } catch {
      return jsonResponse({ ok: false, error: 'Could not delete clip audio right now.' }, 502);
    }
  }

  const delRes = await db
    .prepare('DELETE FROM clips WHERE id = ? AND user_id = ?')
    .bind(clipId, user.id)
    .run();
  if (typeof delRes.meta?.changes === 'number' && delRes.meta.changes === 0) {
    return jsonResponse({ ok: true, freedBytes: 0 });
  }

  const freedBytes = clip.audio_cleared_at ? 0 : Math.max(0, clip.size_bytes || 0);
  if (freedBytes > 0) {
    await decrementUsedQuotaAtomic(db, user.id, freedBytes);
  }

  return jsonResponse({ ok: true, freedBytes });
};
