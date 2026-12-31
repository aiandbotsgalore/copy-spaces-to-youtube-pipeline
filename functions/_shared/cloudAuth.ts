/**
 * Session cookie, auth lookup, and JSON response helpers for Public Cloud Functions.
 */
import { sha256Hex } from './cloudCrypto';
import type { CloudEnv, CloudUserRow } from './cloudTypes';

export const SESSION_COOKIE_NAME = 'sp_session';
export const GOOGLE_OAUTH_COOKIE_NAME = 'sp_google_oauth';
export const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const val = part.slice(idx + 1).trim();
      if (!val) return null;
      try {
        return decodeURIComponent(val);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function buildCookieHeader(
  name: string,
  value: string,
  options: { maxAge: number; path?: string; isHttps: boolean; httpOnly?: boolean; sameSite?: 'Lax' | 'Strict' }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? '/'}`,
    `Max-Age=${Math.floor(options.maxAge)}`,
    `SameSite=${options.sameSite ?? 'Lax'}`,
  ];
  if (options.httpOnly !== false) parts.push('HttpOnly');
  if (options.isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function isCloudConfigured(env: CloudEnv): boolean {
  return Boolean(env.CLOUD_DB && env.CLOUD_R2);
}

export function isGoogleAuthConfigured(env: CloudEnv): boolean {
  return Boolean(
    env.CLOUD_DB &&
      env.GOOGLE_CLIENT_ID?.trim() &&
      env.GOOGLE_CLIENT_SECRET?.trim()
  );
}

/**
 * Resolves the authenticated active Cloud user from `sp_session`.
 * Refreshes `last_login_at` at most once every 24h inside `waitUntil`
 * so active users never trigger the 60-day inactivity sweep and add 0ms latency.
 */
export async function getAuthenticatedUser(
  request: Request,
  env: CloudEnv,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<CloudUserRow | null> {
  if (!env.CLOUD_DB) return null;
  const rawToken = readCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!rawToken || rawToken.length < 24 || rawToken.length > 256) return null;

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();

  const row = await env.CLOUD_DB.prepare(
    `SELECT u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
        AND s.expires_at > ?
        AND u.status = 'active'
      LIMIT 1`
  )
    .bind(tokenHash, nowIso)
    .first<CloudUserRow>();

  if (!row) return null;

  const lastLoginMs = Date.parse(row.last_login_at || '');
  const oneDayMs = 24 * 60 * 60 * 1000;
  if (!Number.isFinite(lastLoginMs) || Date.now() - lastLoginMs >= oneDayMs) {
    const touchPromise = env.CLOUD_DB.prepare(
      "UPDATE users SET last_login_at = ? WHERE id = ? AND status = 'active'"
    )
      .bind(nowIso, row.id)
      .run()
      .catch(() => {});
    if (waitUntil) {
      waitUntil(touchPromise);
    }
  }

  return row;
}

export function buildFeedUrls(origin: string, feedSlug: string): {
  podcast: string;
  archive: string;
  clips: string;
} {
  const safeSlug = encodeURIComponent(feedSlug);
  return {
    podcast: `${origin}/feeds/${safeSlug}/podcast.xml`,
    archive: `${origin}/feeds/${safeSlug}/podcast_archive.xml`,
    clips: `${origin}/feeds/${safeSlug}/clips.xml`,
  };
}

export function serializeCloudUser(user: CloudUserRow) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    avatarUrl: user.avatar_url,
    feedSlug: user.feed_slug,
    podcastTitle: user.podcast_title,
    podcastDescription: user.podcast_description,
    podcastAuthor: user.podcast_author,
    storageUsedBytes: user.storage_bytes_used,
    storageReservedBytes: user.storage_bytes_reserved,
    storageQuotaBytes: user.storage_quota_bytes,
    lastLoginAt: user.last_login_at,
  };
}
