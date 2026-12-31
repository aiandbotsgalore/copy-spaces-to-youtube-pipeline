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

  const normalizedPayload =
    typeof payload.error === 'string' && payload.error.length > 240
      ? { ...payload, error: payload.error.slice(0, 240) }
      : payload;

  const safeJson = JSON.stringify(normalizedPayload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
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
    'X-Content-Type-Options': 'nosniff',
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10_000);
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
      signal: controller.signal,
    });

    if (!tokenRes.ok) {
      await tokenRes.body?.cancel().catch(() => {});
      return buildHandoffHtml({ error: `GitHub token exchange failed (HTTP ${tokenRes.status}).` }, isHttps);
    }

    const rawJson = (await tokenRes.json().catch(() => null)) as unknown;
    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
      return buildHandoffHtml({ error: 'GitHub returned an invalid token response.' }, isHttps);
    }

    const tokenJson = rawJson as {
      access_token?: unknown;
      expires_in?: unknown;
      refresh_token?: unknown;
      refresh_token_expires_in?: unknown;
      error?: unknown;
      error_description?: unknown;
    };

    const accessToken =
      typeof tokenJson.access_token === 'string' ? tokenJson.access_token.trim() : '';
    if (!accessToken) {
      const errMsg =
        (typeof tokenJson.error_description === 'string' && tokenJson.error_description.trim()) ||
        (typeof tokenJson.error === 'string' && tokenJson.error.trim()) ||
        'GitHub did not return an access token.';
      return buildHandoffHtml({ error: errMsg }, isHttps);
    }

    const expiresAt =
      typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
        ? Date.now() + tokenJson.expires_in * 1000
        : null;

    const refreshToken =
      typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token.trim()
        ? tokenJson.refresh_token.trim()
        : undefined;
    const refreshTokenMaxAge =
      typeof tokenJson.refresh_token_expires_in === 'number'
        ? tokenJson.refresh_token_expires_in
        : undefined;

    return buildHandoffHtml(
      { token: accessToken, expiresAt },
      isHttps,
      refreshToken,
      refreshTokenMaxAge
    );
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return buildHandoffHtml(
      {
        error: isTimeout
          ? 'GitHub sign-in timed out. Please try again.'
          : 'Network error while completing GitHub sign-in.',
      },
      isHttps
    );
  } finally {
    clearTimeout(timeoutId);
  }
};
