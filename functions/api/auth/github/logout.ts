export const onRequestPost = async (context: { request: Request }): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const isHttps = reqUrl.protocol === 'https:';
  const origin = context.request.headers.get('Origin');

  if (origin && origin !== reqUrl.origin) {
    return new Response(JSON.stringify({ ok: false, error: 'Forbidden origin' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const clearCookie = [
    'sp_gh_refresh=',
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth/github',
    'Max-Age=0',
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': clearCookie,
    },
  });
};
