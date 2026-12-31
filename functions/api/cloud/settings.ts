/**
 * PATCH /api/cloud/settings
 * Updates podcast title, description, author, and custom URL-safe feed_slug.
 * Changing `feed_slug` NEVER breaks existing `/media/{part_token}.{ext}` enclosure URLs.
 */
import { buildFeedUrls, getAuthenticatedUser, jsonResponse } from '../../_shared/cloudAuth';
import type { CloudEnv, PagesEventContext } from '../../_shared/cloudTypes';
import { isValidFeedSlug } from '../../_shared/cloudUrlPolicy';

export const onRequestPatch = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const db = context.env.CLOUD_DB;
  if (!db) return jsonResponse({ ok: false, error: 'Cloud storage is not configured.' }, 503);

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) return jsonResponse({ ok: false, error: 'Please sign in first.' }, 401);

  let body: {
    podcastTitle?: string;
    podcastDescription?: string;
    podcastAuthor?: string;
    feedSlug?: string;
  };
  try {
    const raw = await context.request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
    }
    body = raw as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request.' }, 400);
  }

  const nextTitle =
    typeof body.podcastTitle === 'string' && body.podcastTitle.trim()
      ? body.podcastTitle.trim().slice(0, 120)
      : user.podcast_title;
  const nextDesc =
    typeof body.podcastDescription === 'string'
      ? body.podcastDescription.trim().slice(0, 500)
      : user.podcast_description;
  const nextAuthor =
    typeof body.podcastAuthor === 'string'
      ? body.podcastAuthor.trim().slice(0, 80)
      : user.podcast_author;
  let nextSlug = user.feed_slug;

  if (typeof body.feedSlug === 'string' && body.feedSlug.trim()) {
    const candidate = body.feedSlug.trim().toLowerCase();
    if (!isValidFeedSlug(candidate)) {
      return jsonResponse(
        {
          ok: false,
          error: 'Feed link name must be 3–40 lowercase letters, numbers, or hyphens.',
        },
        400
      );
    }
    if (candidate !== user.feed_slug) {
      const taken = await db
        .prepare('SELECT id FROM users WHERE feed_slug = ? AND id != ? LIMIT 1')
        .bind(candidate, user.id)
        .first();
      if (taken) {
        return jsonResponse({ ok: false, error: 'That feed link name is already taken.' }, 409);
      }
      nextSlug = candidate;
    }
  }

  try {
    await db
      .prepare(
        `UPDATE users
            SET podcast_title = ?, podcast_description = ?, podcast_author = ?, feed_slug = ?
          WHERE id = ?`
      )
      .bind(nextTitle, nextDesc, nextAuthor, nextSlug, user.id)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || ''))) {
      return jsonResponse({ ok: false, error: 'That feed link name is already taken.' }, 409);
    }
    throw err;
  }

  const origin = new URL(context.request.url).origin;
  return jsonResponse({
    ok: true,
    settings: {
      podcastTitle: nextTitle,
      podcastDescription: nextDesc,
      podcastAuthor: nextAuthor,
      feedSlug: nextSlug,
    },
    feeds: buildFeedUrls(origin, nextSlug),
  });
};
