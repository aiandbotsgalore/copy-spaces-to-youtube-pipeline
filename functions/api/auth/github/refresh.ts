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
        return null;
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

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export const onRequestPost = async (context: { request: Request; env: Env }): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const isHttps = reqUrl.protocol === 'https:';
  const origin = context.request.headers.get('Origin');

  // Strict same-origin check prevents cross-site refresh CSRF
  if (origin && origin !== reqUrl.origin) {
    return new Response(JSON.stringify({ ok: false, error: 'Forbidden origin' }), {
      status: 403,
      headers: JSON_HEADERS,
    });
  }

  const clientId = context.env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = context.env.GITHUB_APP_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return new Response(JSON.stringify({ ok: false, error: 'GitHub App not configured' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }

  const refreshToken = readCookie(context.request.headers.get('Cookie'), 'sp_gh_refresh');
  if (!refreshToken || refreshToken.length > 1024) {
    return new Response(JSON.stringify({ ok: false, error: 'No refresh session' }), {
      status: 401,
      headers: JSON_HEADERS,
    });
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
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: controller.signal,
    });

    if (!tokenRes.ok) {
      await tokenRes.body?.cancel().catch(() => {});
      return new Response(JSON.stringify({ ok: false, error: `GitHub refresh failed (HTTP ${tokenRes.status})` }), {
        status: 502,
        headers: JSON_HEADERS,
      });
    }

    const rawJson = (await tokenRes.json().catch(() => null)) as unknown;
    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
      return new Response(JSON.stringify({ ok: false, error: 'GitHub returned an invalid refresh response' }), {
        status: 502,
        headers: JSON_HEADERS,
      });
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
      const headers = new Headers(JSON_HEADERS);
      headers.append('Set-Cookie', clearRefreshCookie(isHttps));
      const errMsg = (
        (typeof tokenJson.error_description === 'string' && tokenJson.error_description.trim()) ||
        (typeof tokenJson.error === 'string' && tokenJson.error.trim()) ||
        'Refresh token expired or revoked'
      ).slice(0, 240);
      return new Response(JSON.stringify({ ok: false, error: errMsg }), { status: 401, headers });
    }

    const expiresAt =
      typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
        ? Date.now() + tokenJson.expires_in * 1000
        : null;

    const headers = new Headers(JSON_HEADERS);

    if (typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token.trim()) {
      const nextRefresh = tokenJson.refresh_token.trim();
      const maxAge =
        typeof tokenJson.refresh_token_expires_in === 'number' &&
        Number.isFinite(tokenJson.refresh_token_expires_in) &&
        tokenJson.refresh_token_expires_in > 0
          ? Math.floor(tokenJson.refresh_token_expires_in)
          : 60 * 60 * 24 * 180;
      headers.append(
        'Set-Cookie',
        [
          `sp_gh_refresh=${encodeURIComponent(nextRefresh)}`,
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
        access_token: accessToken,
        expires_at: expiresAt,
      }),
      { status: 200, headers }
    );
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return new Response(
      JSON.stringify({
        ok: false,
        error: isTimeout
          ? 'GitHub refresh timed out. Please try again.'
          : 'Network error while refreshing session',
      }),
      { status: 502, headers: JSON_HEADERS }
    );
  } finally {
    clearTimeout(timeoutId);
  }
};
