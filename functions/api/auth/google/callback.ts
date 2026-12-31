/**
 * GET /api/auth/google/callback
 * Completes Google OAuth 2.0 + PKCE flow:
 *   1. Validates CSRF state (timing-safe)
 *   2. Exchanges authorization code + PKCE verifier with Google
 *   3. Asserts `email_verified === true` before linking/creating any account
 *   4. Creates/updates `users` + `oauth_identities` + hashed 30-day `sessions`
 *   5. Sets `sp_session` HttpOnly cookie and redirects to `/#dashboard`
 */
import {
  buildCookieHeader,
  GOOGLE_OAUTH_COOKIE_NAME,
  isGoogleAuthConfigured,
  readCookie,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SEC,
} from '../../../_shared/cloudAuth';
import {
  generateRandomToken,
  generateSlug,
  sha256Hex,
  timingSafeEqualStr,
} from '../../../_shared/cloudCrypto';
import { DEFAULT_USER_QUOTA_BYTES } from '../../../_shared/cloudQuota';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';

interface GoogleTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

interface GoogleUserInfo {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

function redirectWithAuthError(message: string, isHttps: boolean): Response {
  const clearOAuth = buildCookieHeader(GOOGLE_OAUTH_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/api/auth/google',
    isHttps,
    httpOnly: true,
    sameSite: 'Lax',
  });
  const safeMessage = message.slice(0, 240);
  const safeJson = JSON.stringify({ error: safeMessage }).replace(/</g, '\\u003c');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="referrer" content="no-referrer" />
  <title>Sign-In Error — SpacePipe</title>
</head>
<body style="background:#020617;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
  <p style="font-size:14px;color:#94a3b8">Returning to SpacePipe…</p>
  <script>
    try {
      sessionStorage.setItem('spacepipe_cloud_auth_error', ${safeJson}.error);
    } catch (e) {}
    window.location.replace('/#dashboard');
  </script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Set-Cookie': clearOAuth,
    },
  });
}

async function allocateUniqueSlug(db: NonNullable<CloudEnv['CLOUD_DB']>): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const candidate = generateSlug(12);
    const exists = await db
      .prepare('SELECT id FROM users WHERE feed_slug = ? LIMIT 1')
      .bind(candidate)
      .first();
    if (!exists) return candidate;
  }
  return generateSlug(16);
}

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const isHttps = reqUrl.protocol === 'https:';

  if (!isGoogleAuthConfigured(context.env) || !context.env.CLOUD_DB) {
    return redirectWithAuthError('Google Sign-In is not configured on this deployment.', isHttps);
  }
  const db = context.env.CLOUD_DB;

  const googleErr = reqUrl.searchParams.get('error_description') || reqUrl.searchParams.get('error');
  if (googleErr) {
    return redirectWithAuthError(`Google sign-in cancelled: ${googleErr}`, isHttps);
  }

  const code = (reqUrl.searchParams.get('code') || '').trim();
  const state = (reqUrl.searchParams.get('state') || '').trim();
  const rawCookie = readCookie(context.request.headers.get('Cookie'), GOOGLE_OAUTH_COOKIE_NAME);

  let savedState = '';
  let codeVerifier = '';
  if (rawCookie) {
    try {
      const parsed = JSON.parse(rawCookie) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as { state?: unknown; codeVerifier?: unknown };
        savedState = typeof rec.state === 'string' ? rec.state : '';
        codeVerifier = typeof rec.codeVerifier === 'string' ? rec.codeVerifier : '';
      }
    } catch {
      savedState = '';
    }
  }

  if (!code || !state || !codeVerifier || !timingSafeEqualStr(state, savedState)) {
    return redirectWithAuthError('Invalid or expired sign-in session. Please try again.', isHttps);
  }

  const redirectUri = `${reqUrl.origin}/api/auth/google/callback`;
  let tokenData: GoogleTokenResponse;
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: context.env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: context.env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier,
      }).toString(),
    });

    if (!tokenRes.ok) {
      return redirectWithAuthError('Could not complete Google sign-in token exchange.', isHttps);
    }

    tokenData = (await tokenRes.json()) as GoogleTokenResponse;
  } catch {
    return redirectWithAuthError('Network error while completing Google sign-in.', isHttps);
  }
  if (!tokenData || typeof tokenData.access_token !== 'string' || !tokenData.access_token) {
    const errDesc =
      typeof tokenData?.error_description === 'string' && tokenData.error_description.trim()
        ? tokenData.error_description.trim()
        : 'Google did not return an access token.';
    return redirectWithAuthError(errDesc, isHttps);
  }

  let profile: GoogleUserInfo;
  try {
    const profileRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!profileRes.ok) {
      return redirectWithAuthError('Could not load your Google profile.', isHttps);
    }
    profile = (await profileRes.json()) as GoogleUserInfo;
  } catch {
    return redirectWithAuthError('Network error while loading your Google profile.', isHttps);
  }

  const sub = typeof profile?.sub === 'string' ? profile.sub.trim() : '';
  const email = typeof profile?.email === 'string' ? profile.email.trim().toLowerCase() : '';

  // Security check: explicitly assert Google verified the email before creating/linking
  if (!sub || !email || profile?.email_verified !== true) {
    return redirectWithAuthError('A verified Google email address is required to sign in.', isHttps);
  }

  const rawName = typeof profile.name === 'string' ? profile.name : '';
  const rawPicture = typeof profile.picture === 'string' ? profile.picture : '';
  const displayName = (rawName || email.split('@')[0] || 'Creator').trim().slice(0, 80);
  const avatarUrl = rawPicture.trim().slice(0, 500);
  const nowIso = new Date().toISOString();

  // 1. Existing linked OAuth identity
  const existingIdentity = await db
    .prepare(
      `SELECT user_id FROM oauth_identities
        WHERE provider = 'google' AND provider_user_id = ? LIMIT 1`
    )
    .bind(sub)
    .first<{ user_id: string }>();

  let userId = existingIdentity?.user_id || '';

  if (userId) {
    const activeCheck = await db
      .prepare('SELECT id, status FROM users WHERE id = ? LIMIT 1')
      .bind(userId)
      .first<{ id: string; status: string }>();
    if (!activeCheck || activeCheck.status !== 'active') {
      return redirectWithAuthError('This account is currently being deleted. Please try again shortly.', isHttps);
    }
    const updateRes = await db
      .prepare(
        `UPDATE users
            SET display_name = CASE WHEN display_name = '' THEN ? ELSE display_name END,
                avatar_url = ?,
                last_login_at = ?
          WHERE id = ? AND status = 'active'`
      )
      .bind(displayName, avatarUrl, nowIso, userId)
      .run();
    if (typeof updateRes.meta?.changes === 'number' && updateRes.meta.changes === 0) {
      return redirectWithAuthError('This account is currently being deleted. Please try again shortly.', isHttps);
    }
  } else {
    // 2. Link existing verified-email account if present, else create a brand-new user
    const existingByEmail = await db
      .prepare('SELECT id, status FROM users WHERE email = ? LIMIT 1')
      .bind(email)
      .first<{ id: string; status: string }>();

    if (existingByEmail) {
      if (existingByEmail.status !== 'active') {
        return redirectWithAuthError('This account is currently being deleted. Please try again shortly.', isHttps);
      }
      userId = existingByEmail.id;
      const updateRes = await db
        .prepare(`UPDATE users SET email_verified = 1, avatar_url = ?, last_login_at = ? WHERE id = ? AND status = 'active'`)
        .bind(avatarUrl, nowIso, userId)
        .run();
      if (typeof updateRes.meta?.changes === 'number' && updateRes.meta.changes === 0) {
        return redirectWithAuthError('This account is currently being deleted. Please try again shortly.', isHttps);
      }
      await db
        .prepare(
          `INSERT OR IGNORE INTO oauth_identities (provider, provider_user_id, user_id, created_at)
           VALUES ('google', ?, ?, ?)`
        )
        .bind(sub, userId, nowIso)
        .run();
    } else {
      userId = crypto.randomUUID();
      const feedSlug = await allocateUniqueSlug(db);
      const defaultTitle = `${displayName}'s Spaces`;
      await db.batch([
        db
          .prepare(
            `INSERT INTO users (
               id, email, email_verified, display_name, avatar_url, feed_slug,
               podcast_title, podcast_description, podcast_author,
               storage_bytes_used, storage_bytes_reserved, storage_quota_bytes,
               status, created_at, last_login_at
             ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 0, 0, ?, 'active', ?, ?)`
          )
          .bind(
            userId,
            email,
            displayName,
            avatarUrl,
            feedSlug,
            defaultTitle,
            'Archived Spaces and audio episodes saved with SpacePipe.',
            displayName,
            DEFAULT_USER_QUOTA_BYTES,
            nowIso,
            nowIso
          ),
        db
          .prepare(
            `INSERT INTO oauth_identities (provider, provider_user_id, user_id, created_at)
             VALUES ('google', ?, ?, ?)`
          )
          .bind(sub, userId, nowIso),
      ]);
    }
  }

  // Create hashed 30-day session cookie
  const rawSessionToken = generateRandomToken(32);
  const tokenHash = await sha256Hex(rawSessionToken);
  const expiresAtIso = new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind(tokenHash, userId, expiresAtIso, nowIso)
    .run();

  const headers = new Headers({
    Location: '/#dashboard',
    'Cache-Control': 'no-store',
  });
  headers.append(
    'Set-Cookie',
    buildCookieHeader(GOOGLE_OAUTH_COOKIE_NAME, '', {
      maxAge: 0,
      path: '/api/auth/google',
      isHttps,
      httpOnly: true,
      sameSite: 'Lax',
    })
  );
  headers.append(
    'Set-Cookie',
    buildCookieHeader(SESSION_COOKIE_NAME, rawSessionToken, {
      maxAge: SESSION_TTL_SEC,
      path: '/',
      isHttps,
      httpOnly: true,
      sameSite: 'Lax',
    })
  );

  return new Response(null, { status: 302, headers });
};
