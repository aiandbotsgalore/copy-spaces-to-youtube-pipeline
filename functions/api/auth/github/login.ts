interface Env {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
}

function generateRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export const onRequestGet = async (context: { request: Request; env: Env }): Promise<Response> => {
  const clientId = context.env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = context.env.GITHUB_APP_CLIENT_SECRET?.trim();
  const reqUrl = new URL(context.request.url);

  if (!clientId || !clientSecret) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'GitHub App sign-in is not configured on this preview deployment yet. Use a Fine-Grained Personal Access Token or set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET in Cloudflare Pages settings.',
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      }
    );
  }

  const state = generateRandomHex(32);
  const redirectUri = `${reqUrl.origin}/api/auth/github/callback`;
  const isHttps = reqUrl.protocol === 'https:';
  const isSignup = reqUrl.searchParams.get('signup') === '1';

  // GitHub Apps do not request broad `repo` OAuth scopes; permissions are scoped per-repo on installation.
  const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
  authorizeUrl.searchParams.set('client_id', clientId);
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('state', state);

  // For brand-new GitHub users, route straight to GitHub's signup page with a return_to
  // pointing back to our authorize URL so GitHub carries them right back into SpacePipe after email verification.
  const targetUrl = isSignup
    ? (() => {
        const signupUrl = new URL('https://github.com/signup');
        signupUrl.searchParams.set('return_to', `${authorizeUrl.pathname}${authorizeUrl.search}`);
        return signupUrl;
      })()
    : authorizeUrl;

  const cookieParts = [
    `sp_gh_oauth_state=${state}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth/github',
    `Max-Age=${isSignup ? 1800 : 600}`,
  ];
  if (isHttps) cookieParts.push('Secure');

  return new Response(null, {
    status: 302,
    headers: {
      Location: targetUrl.toString(),
      'Set-Cookie': cookieParts.join('; '),
      'Cache-Control': 'no-store',
    },
  });
};
