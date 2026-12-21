interface Env {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) {
      const raw = rest.join('=').trim();
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function clearRefreshCookie(isHttps: boolean): string {
  return [
    'sp_gh_refresh=',
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth/github',
    'Max-Age=0',
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');
}

export const onRequestPost = async (context: { request: Request; env: Env }): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const isHttps = reqUrl.protocol === 'https:';
  const origin = context.request.headers.get('Origin');

  // Strict same-origin check prevents cross-site refresh CSRF
  if (origin && origin !== reqUrl.origin) {
    return new Response(JSON.stringify({ ok: false, error: 'Forbidden origin' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const clientId = context.env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = context.env.GITHUB_APP_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return new Response(JSON.stringify({ ok: false, error: 'GitHub App not configured' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const refreshToken = readCookie(context.request.headers.get('Cookie'), 'sp_gh_refresh');
  if (!refreshToken) {
    return new Response(JSON.stringify({ ok: false, error: 'No refresh session' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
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
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });

    if (!tokenRes.ok) {
      return new Response(JSON.stringify({ ok: false, error: `GitHub refresh failed (HTTP ${tokenRes.status})` }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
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
      const headers = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      headers.append('Set-Cookie', clearRefreshCookie(isHttps));
      return new Response(
        JSON.stringify({
          ok: false,
          error: tokenJson.error_description || tokenJson.error || 'Refresh token expired or revoked',
        }),
        { status: 401, headers }
      );
    }

    const expiresAt =
      typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
        ? Date.now() + tokenJson.expires_in * 1000
        : null;

    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });

    if (tokenJson.refresh_token) {
      const maxAge =
        typeof tokenJson.refresh_token_expires_in === 'number' &&
        Number.isFinite(tokenJson.refresh_token_expires_in) &&
        tokenJson.refresh_token_expires_in > 0
          ? Math.floor(tokenJson.refresh_token_expires_in)
          : 60 * 60 * 24 * 180;
      headers.append(
        'Set-Cookie',
        [
          `sp_gh_refresh=${encodeURIComponent(tokenJson.refresh_token)}`,
          'HttpOnly',
          'SameSite=Lax',
          'Path=/api/auth/github',
          `Max-Age=${maxAge}`,
          ...(isHttps ? ['Secure'] : []),
        ].join('; ')
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        access_token: tokenJson.access_token,
        expires_at: expiresAt,
      }),
      { status: 200, headers }
    );
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Network error while refreshing session' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
};
