/**
 * GET  /api/cloud/speakers?host=@handle — List the signed-in user's remembered speakers.
 * POST /api/cloud/speakers              — Save or update a remembered speaker strictly under user_id.
 */
import * as Sentry from '@sentry/cloudflare';
import { getAuthenticatedUser, jsonResponse } from '../../_shared/cloudAuth';
import {
  isGenericCloudSpeakerName,
  listUserSpeakers,
  normalizeSpeakerName,
  rememberUserSpeaker,
} from '../../_shared/cloudSpeakers';
import type { CloudEnv, PagesEventContext } from '../../_shared/cloudTypes';

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  const reqUrl = new URL(context.request.url);
  const host = reqUrl.searchParams.get('host') || '';

  try {
    const speakers = await listUserSpeakers(db, user.id, host);
    return jsonResponse(
      { ok: true, speakers },
      200,
      { 'Cache-Control': 'private, no-store' }
    );
  } catch (err) {
    Sentry.withScope(scope => {
      scope.setTag('route', 'cloud_speakers_list');
      scope.setLevel('error');
      Sentry.captureException(err);
    });
    return jsonResponse({ ok: false, error: 'Could not load saved speakers right now.' }, 503);
  }
};

export const onRequestPost = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let rawBody: unknown;
  try {
    rawBody = await context.request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return jsonResponse({ ok: false, error: 'Invalid request body.' }, 400);
  }

  const body = rawBody as {
    name?: unknown;
    role?: unknown;
    color?: unknown;
    avatarEmoji?: unknown;
    hostHandle?: unknown;
  };
  const name = normalizeSpeakerName(body.name);
  if (!name) {
    return jsonResponse({ ok: false, error: 'Please enter a speaker name.' }, 400);
  }
  if (isGenericCloudSpeakerName(name)) {
    return jsonResponse({ ok: false, error: 'Generic labels like Speaker 1 cannot be saved.' }, 400);
  }

  try {
    const speaker = await rememberUserSpeaker(db, user.id, {
      name,
      role: typeof body.role === 'string' ? body.role : undefined,
      color: typeof body.color === 'string' ? body.color : undefined,
      avatarEmoji: typeof body.avatarEmoji === 'string' ? body.avatarEmoji : undefined,
      hostHandle: typeof body.hostHandle === 'string' ? body.hostHandle : undefined,
      incrementUse: false,
    });
    if (!speaker) {
      return jsonResponse({ ok: false, error: 'Could not save speaker.' }, 400);
    }
    return jsonResponse({ ok: true, speaker }, 200, { 'Cache-Control': 'private, no-store' });
  } catch (err) {
    Sentry.withScope(scope => {
      scope.setTag('route', 'cloud_speakers_upsert');
      scope.setLevel('error');
      Sentry.captureException(err);
    });
    return jsonResponse({ ok: false, error: 'Could not save speaker right now.' }, 503);
  }
};
