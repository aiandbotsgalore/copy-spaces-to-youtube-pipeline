/**
 * GET /feeds/[slug]/[feed]
 * Dynamic tri-feed RSS endpoint per public Cloud user:
 *   - podcast.xml         (approved, non-cleared, <= 11h 58m YouTube-safe parts)
 *   - podcast_archive.xml (all non-cleared full recordings)
 *   - clips.xml           (non-cleared highlight clips only)
 */
import { buildTriFeedRss, type FeedKind, type SpaceWithParts } from '../../_shared/rssBuilder';
import { listUserSpaceSummariesMap } from '../../_shared/cloudSummaries';
import type {
  CloudClipRow,
  CloudEnv,
  CloudSpacePartRow,
  CloudSpaceRow,
  CloudUserRow,
  PagesEventContext,
} from '../../_shared/cloudTypes';

const VALID_FEEDS = new Set<FeedKind>(['podcast.xml', 'podcast_archive.xml', 'clips.xml']);

async function handleFeedRequest(
  context: PagesEventContext<CloudEnv, { slug: string; feed: string }>
): Promise<Response> {
  const db = context.env.CLOUD_DB;
  if (!db) {
    return new Response('Feed storage not configured', { status: 503 });
  }

  const slug = (context.params.slug || '').trim().toLowerCase();
  const feed = (context.params.feed || '').trim() as FeedKind;
  if (!slug || !VALID_FEEDS.has(feed)) {
    return new Response('Not found', { status: 404 });
  }

  const user = await db
    .prepare(
      `SELECT feed_slug, podcast_title, podcast_description, podcast_author, display_name, id
         FROM users
        WHERE feed_slug = ? AND status = 'active'
        LIMIT 1`
    )
    .bind(slug)
    .first<
      Pick<
        CloudUserRow,
        'id' | 'feed_slug' | 'podcast_title' | 'podcast_description' | 'podcast_author' | 'display_name'
      >
    >();

  if (!user) {
    return new Response('Feed not found', { status: 404 });
  }

  const origin = new URL(context.request.url).origin;
  let spacesWithParts: SpaceWithParts[] = [];
  let clips: CloudClipRow[] = [];

  if (feed === 'clips.xml') {
    const clipRes = await db
      .prepare(
        `SELECT * FROM clips
          WHERE user_id = ? AND audio_cleared_at IS NULL
          ORDER BY created_at DESC`
      )
      .bind(user.id)
      .all<CloudClipRow>();
    clips = clipRes.results || [];
  } else {
    const [spaceRes, partRes, summariesMap] = await Promise.all([
      db
        .prepare(
          `SELECT * FROM spaces
            WHERE user_id = ?
              AND status = 'ready'
              AND audio_cleared_at IS NULL
              ${feed === 'podcast.xml' ? "AND youtube_status = 'approved'" : ''}
            ORDER BY recorded_at DESC`
        )
        .bind(user.id)
        .all<CloudSpaceRow>(),
      db
        .prepare(
          `SELECT p.*
             FROM space_parts p
             JOIN spaces s ON s.id = p.space_id
            WHERE s.user_id = ?
              AND s.status = 'ready'
              AND s.audio_cleared_at IS NULL
              ${feed === 'podcast.xml' ? "AND s.youtube_status = 'approved' AND p.is_archive_only = 0" : ''}
            ORDER BY p.part_number ASC`
        )
        .bind(user.id)
        .all<CloudSpacePartRow>(),
      listUserSpaceSummariesMap(db, user.id),
    ]);

    const partMap = new Map<string, CloudSpacePartRow[]>();
    for (const p of partRes.results || []) {
      const list = partMap.get(p.space_id) || [];
      list.push(p);
      partMap.set(p.space_id, list);
    }

    spacesWithParts = (spaceRes.results || []).map(space => ({
      space,
      parts: partMap.get(space.id) || [],
      summary: summariesMap.get(space.id) || null,
    }));
  }

  const xml = buildTriFeedRss({
    origin,
    feed,
    user,
    spaces: spacesWithParts,
    clips,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/rss+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=60',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': String(new TextEncoder().encode(xml).byteLength),
  };

  if (context.request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }

  return new Response(xml, { status: 200, headers });
}

export const onRequestGet = handleFeedRequest;
export const onRequestHead = handleFeedRequest;
