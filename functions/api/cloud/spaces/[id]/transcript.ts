/**
 * GET   /api/cloud/spaces/:id/transcript — Auth-checked stream of a Space's saved JSON transcript from R2.
 * PATCH /api/cloud/spaces/:id/transcript — Persist speaker display-name edits (cluster, segment, or reset_all)
 *                                          directly into the user's private R2 transcript JSON so names survive
 *                                          refreshes and sync across all devices.
 */
import { getAuthenticatedUser, jsonResponse } from '../../../../_shared/cloudAuth';
import { isSafeUserTranscriptKey, transcriptSearchCacheKey } from '../../../../_shared/cloudTranscriptSearch';
import type { CloudEnv, CloudSpaceRow, PagesEventContext } from '../../../../_shared/cloudTypes';

interface TranscriptWord {
  word?: string;
  start?: number;
  end?: number;
  speaker?: string;
  [k: string]: unknown;
}

interface TranscriptSegment {
  start?: number;
  end?: number;
  speaker?: string;
  raw_speaker?: string;
  text?: string;
  words?: TranscriptWord[];
  [k: string]: unknown;
}

interface TranscriptDocument {
  segments?: TranscriptSegment[];
  speakerNames?: Record<string, string>;
  [k: string]: unknown;
}

interface SpeakerPatchPayload {
  action?: 'relabel' | 'undo' | 'reset_all';
  scope?: 'cluster' | 'segment';
  rawSpeaker?: string;
  resolvedName?: string;
  startSec?: number;
  endSec?: number;
}

export const onRequestGet = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  const space = await db
    .prepare(
      `SELECT id, transcript_r2_key FROM spaces
        WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`
    )
    .bind(spaceId, user.id)
    .first<Pick<CloudSpaceRow, 'id' | 'transcript_r2_key'>>();

  if (!space || !space.transcript_r2_key) {
    return jsonResponse({ ok: false, error: 'Transcript not available for this Space yet.' }, 404);
  }
  if (!isSafeUserTranscriptKey(space.transcript_r2_key, user.id)) {
    return jsonResponse({ ok: false, error: 'Invalid transcript path.' }, 403);
  }

  const obj = await r2.get(space.transcript_r2_key);
  if (!obj || !obj.body) {
    return jsonResponse({ ok: false, error: 'Transcript file not found.' }, 404);
  }

  return new Response(obj.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  });
};

export const onRequestPatch = async (
  context: PagesEventContext<CloudEnv, { id: string }>
): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  const r2 = context.env.CLOUD_R2;
  if (!db || !r2) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const spaceId = (context.params.id || '').trim();
  if (!spaceId) return jsonResponse({ ok: false, error: 'Missing Space ID.' }, 400);

  const space = await db
    .prepare(
      `SELECT id, transcript_r2_key FROM spaces
        WHERE id = ? AND user_id = ? AND status != 'deleting' LIMIT 1`
    )
    .bind(spaceId, user.id)
    .first<Pick<CloudSpaceRow, 'id' | 'transcript_r2_key'>>();

  if (!space || !space.transcript_r2_key) {
    return jsonResponse({ ok: false, error: 'Transcript not available for this Space yet.' }, 404);
  }
  if (!isSafeUserTranscriptKey(space.transcript_r2_key, user.id)) {
    return jsonResponse({ ok: false, error: 'Invalid transcript path.' }, 403);
  }

  let body: SpeakerPatchPayload;
  try {
    body = (await context.request.json()) as SpeakerPatchPayload;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const action = body.action;
  if (action !== 'relabel' && action !== 'undo' && action !== 'reset_all') {
    return jsonResponse({ ok: false, error: 'Unsupported action.' }, 400);
  }

  const obj = await r2.get(space.transcript_r2_key);
  if (!obj || !obj.body) {
    return jsonResponse({ ok: false, error: 'Transcript file not found.' }, 404);
  }

  let doc: TranscriptDocument;
  try {
    doc = JSON.parse(await new Response(obj.body).text()) as TranscriptDocument;
  } catch {
    return jsonResponse({ ok: false, error: 'Saved transcript is not valid JSON.' }, 500);
  }

  const segments = Array.isArray(doc.segments) ? doc.segments : [];
  const speakerNames: Record<string, string> =
    doc.speakerNames && typeof doc.speakerNames === 'object' && !Array.isArray(doc.speakerNames)
      ? { ...doc.speakerNames }
      : {};

  let updatedCount = 0;

  if (action === 'reset_all') {
    for (const seg of segments) {
      const orig = seg.raw_speaker || seg.speaker || 'Speaker 1';
      if (seg.speaker !== orig) {
        seg.speaker = orig;
        updatedCount++;
      }
      if (Array.isArray(seg.words)) {
        for (const w of seg.words) w.speaker = orig;
      }
    }
    doc.speakerNames = {};
  } else {
    const rawSpeaker = String(body.rawSpeaker || '').trim();
    const scope = body.scope === 'segment' ? 'segment' : 'cluster';
    const resolvedName = String(body.resolvedName || '').trim().slice(0, 80);

    if (!rawSpeaker) {
      return jsonResponse({ ok: false, error: 'Missing rawSpeaker.' }, 400);
    }
    if (action === 'relabel' && !resolvedName) {
      return jsonResponse({ ok: false, error: 'Missing resolvedName.' }, 400);
    }

    if (scope === 'cluster') {
      if (action === 'relabel') {
        speakerNames[rawSpeaker] = resolvedName;
      } else {
        delete speakerNames[rawSpeaker];
      }
      for (const seg of segments) {
        if (!seg.raw_speaker && seg.speaker) seg.raw_speaker = seg.speaker;
        const matches = seg.raw_speaker === rawSpeaker || seg.speaker === rawSpeaker;
        if (!matches) continue;
        const nextName = action === 'relabel' ? resolvedName : (seg.raw_speaker || rawSpeaker);
        if (seg.speaker !== nextName) {
          seg.speaker = nextName;
          updatedCount++;
        }
        if (Array.isArray(seg.words)) {
          for (const w of seg.words) w.speaker = nextName;
        }
      }
      doc.speakerNames = speakerNames;
    } else {
      const startSec = typeof body.startSec === 'number' && Number.isFinite(body.startSec) ? body.startSec : null;
      const endSec = typeof body.endSec === 'number' && Number.isFinite(body.endSec) ? body.endSec : null;
      if (startSec === null) {
        return jsonResponse({ ok: false, error: 'Missing startSec for segment relabel.' }, 400);
      }
      for (const seg of segments) {
        const s = typeof seg.start === 'number' ? seg.start : -999;
        const e = typeof seg.end === 'number' ? seg.end : s;
        const startClose = Math.abs(s - startSec) <= 0.15;
        const endClose = endSec === null || Math.abs(e - endSec) <= 0.25;
        if (!startClose || !endClose) continue;
        if (!seg.raw_speaker && seg.speaker) seg.raw_speaker = seg.speaker;
        const nextName = action === 'relabel' ? resolvedName : (seg.raw_speaker || rawSpeaker);
        if (seg.speaker !== nextName) {
          seg.speaker = nextName;
          updatedCount++;
        }
        if (Array.isArray(seg.words)) {
          for (const w of seg.words) w.speaker = nextName;
        }
      }
    }
  }

  doc.updatedAt = new Date().toISOString();
  const payloadBytes = new TextEncoder().encode(JSON.stringify(doc));
  await r2.put(space.transcript_r2_key, payloadBytes, {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'private, no-store',
    },
  });

  // Invalidate compact cross-space search cache so renamed speakers show immediately
  try {
    await r2.delete(transcriptSearchCacheKey(space.transcript_r2_key));
  } catch {
    // Non-fatal: cache rebuilds on next search if deletion fails transiently
  }

  return jsonResponse({ ok: true, updatedCount });
};
