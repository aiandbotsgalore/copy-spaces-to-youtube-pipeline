interface Env {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=').trim() || null;
  }
  return null;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function buildHandoffHtml(
  payload: { token?: string; expiresAt?: number | null; error?: string },
  isHttps: boolean,
  refreshToken?: string,
  refreshTokenMaxAge?: number
): Response {
  const clearStateCookie = [
    'sp_gh_oauth_state=',
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth/github',
    'Max-Age=0',
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');

  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="referrer" content="no-referrer" />
  <title>Completing GitHub Sign-In…</title>
</head>
<body style="background:#020617;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
  <p style="font-size:14px;color:#94a3b8">Completing GitHub sign-in…</p>
  <script>
    (function () {
      var data = ${safeJson};
      try {
        if (data.token) {
          localStorage.setItem('spacepipe_token_v1', data.token);
          if (typeof data.expiresAt === 'number' && data.expiresAt > 0) {
            localStorage.setItem('spacepipe_token_expires_at_v1', String(data.expiresAt));
          } else {
            localStorage.removeItem('spacepipe_token_expires_at_v1');
          }
          sessionStorage.removeItem('spacepipe_oauth_error');
        } else if (data.error) {
          sessionStorage.setItem('spacepipe_oauth_error', data.error);
        }
      } catch (e) {}
      window.location.replace('/#github');
    })();
  </script>
</body>
</html>`;

  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  headers.append('Set-Cookie', clearStateCookie);

  if (refreshToken) {
    const maxAge =
      typeof refreshTokenMaxAge === 'number' && Number.isFinite(refreshTokenMaxAge) && refreshTokenMaxAge > 0
        ? Math.floor(refreshTokenMaxAge)
        : 60 * 60 * 24 * 180; // 180 days fallback
    const refreshCookie = [
      `sp_gh_refresh=${encodeURIComponent(refreshToken)}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/api/auth/github',
      `Max-Age=${maxAge}`,
      ...(isHttps ? ['Secure'] : []),
    ].join('; ');
    headers.append('Set-Cookie', refreshCookie);
  }

  return new Response(html, { status: 200, headers });
}

export const onRequestGet = async (context: { request: Request; env: Env }): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const isHttps = reqUrl.protocol === 'https:';
  const clientId = context.env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = context.env.GITHUB_APP_CLIENT_SECRET?.trim();

  if (!clientId || !clientSecret) {
    return buildHandoffHtml({ error: 'GitHub App credentials are not configured on this deployment.' }, isHttps);
  }

  const ghError = reqUrl.searchParams.get('error_description') || reqUrl.searchParams.get('error');
  if (ghError) {
    return buildHandoffHtml({ error: `GitHub sign-in declined: ${ghError}` }, isHttps);
  }

  const code = (reqUrl.searchParams.get('code') || '').trim();
  const state = (reqUrl.searchParams.get('state') || '').trim();
  const expectedState = readCookie(context.request.headers.get('Cookie'), 'sp_gh_oauth_state') || '';

  if (!code || !state || !timingSafeEqualStr(state, expectedState)) {
    return buildHandoffHtml({ error: 'Invalid or expired sign-in state. Please try signing in again.' }, isHttps);
  }

  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'SpacePipe-Studio-Auth',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: `${reqUrl.origin}/api/auth/github/callback`,
      }),
    });

    if (!tokenRes.ok) {
      return buildHandoffHtml({ error: `GitHub token exchange failed (HTTP ${tokenRes.status}).` }, isHttps);
    }

    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
      refresh_token_expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!tokenJson.access_token) {
      return buildHandoffHtml(
        { error: tokenJson.error_description || tokenJson.error || 'GitHub did not return an access token.' },
        isHttps
      );
    }

    const expiresAt =
      typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
        ? Date.now() + tokenJson.expires_in * 1000
        : null;

    return buildHandoffHtml(
      { token: tokenJson.access_token, expiresAt },
      isHttps,
      tokenJson.refresh_token,
      tokenJson.refresh_token_expires_in
    );
  } catch {
    return buildHandoffHtml({ error: 'Network error while completing GitHub sign-in.' }, isHttps);
  }
};
