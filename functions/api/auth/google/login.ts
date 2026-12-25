/**
 * GET /api/auth/google/login
 * Starts a full-page redirect Google OAuth 2.0 + PKCE (S256) flow.
 * Full-page redirect is required because spacepipe.app serves
 * `Cross-Origin-Opener-Policy: same-origin` for SQLite WASM search.
 */
import {
  buildCookieHeader,
  GOOGLE_OAUTH_COOKIE_NAME,
  isGoogleAuthConfigured,
  jsonResponse,
} from '../../../_shared/cloudAuth';
import {
  generateRandomHex,
  generateRandomToken,
  sha256Base64Url,
} from '../../../_shared/cloudCrypto';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';

export const onRequestGet = async (context: PagesEventContext<CloudEnv>): Promise<Response> => {
  if (!isGoogleAuthConfigured(context.env)) {
    return jsonResponse(
      {
        ok: false,
        error:
          'Google Sign-In is not configured on this deployment yet. Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and CLOUD_DB bindings in Cloudflare Pages settings.',
      },
      503
    );
  }

  const reqUrl = new URL(context.request.url);
  const isHttps = reqUrl.protocol === 'https:';
  const redirectUri = `${reqUrl.origin}/api/auth/google/callback`;

  const state = generateRandomHex(24);
  const codeVerifier = generateRandomToken(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', context.env.GOOGLE_CLIENT_ID!.trim());
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid email profile');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('prompt', 'select_account');

  const cookiePayload = JSON.stringify({ state, codeVerifier });
  const cookieHeader = buildCookieHeader(GOOGLE_OAUTH_COOKIE_NAME, cookiePayload, {
    maxAge: 600,
    path: '/api/auth/google',
    isHttps,
    httpOnly: true,
    sameSite: 'Lax',
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl.toString(),
      'Set-Cookie': cookieHeader,
      'Cache-Control': 'no-store',
    },
  });
};
