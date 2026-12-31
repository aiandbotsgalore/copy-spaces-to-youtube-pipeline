/**
 * Hardened Cloudflare Pages Function for streaming public GitHub Release assets
 * without forwarding user credentials or buffering large files in Worker memory.
 */
const ALLOWED_REDIRECT_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const GITHUB_RELEASE_PATH_RE = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/[^/]+\/[^/]+$/;

export function isAllowedPublicReleaseUrl(u: URL, _isRedirectHop = false): boolean {
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'github.com') {
    return GITHUB_RELEASE_PATH_RE.test(u.pathname);
  }
  return ALLOWED_REDIRECT_HOSTS.has(host);
}

export async function proxyPublicReleaseStream(
  request: Request,
  targetUrlRaw: string,
  overrideRange?: string | null
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }

  let current: URL;
  try {
    current = new URL(targetUrlRaw);
  } catch {
    return new Response('Invalid url parameter', { status: 400 });
  }

  if (!isAllowedPublicReleaseUrl(current, false)) {
    return new Response('Forbidden: only public GitHub Release download assets are allowed', {
      status: 403,
    });
  }

  const rangeHeader = overrideRange ?? request.headers.get('Range');
  let upstream: Response | null = null;

  for (let hop = 0; hop <= 4; hop++) {
    if (!isAllowedPublicReleaseUrl(current, hop > 0)) {
      return new Response('Forbidden redirect target', { status: 403 });
    }
    const headers: Record<string, string> = {
      'User-Agent': 'SpacePipe-Edge-Stream',
    };
    // Intentionally NEVER forward Authorization or Cookie headers
    if (rangeHeader) {
      headers['Range'] = rangeHeader;
    }

    let res: Response;
    try {
      res = await fetch(current.toString(), {
        method: request.method,
        headers,
        redirect: 'manual',
      });
    } catch {
      return new Response('Upstream release fetch failed', { status: 502 });
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const loc = res.headers.get('Location');
      if (!loc) return new Response('Upstream redirect missing Location', { status: 502 });
      try {
        current = new URL(loc, current);
      } catch {
        return new Response('Invalid upstream redirect URL', { status: 502 });
      }
      continue;
    }
    upstream = res;
    break;
  }

  if (!upstream) {
    return new Response('Too many upstream redirects', { status: 502 });
  }

  const reqOrigin = request.headers.get('Origin');
  const selfOrigin = new URL(request.url).origin;
  const respHeaders = new Headers();

  for (const key of [
    'Content-Type',
    'Content-Length',
    'Content-Range',
    'Accept-Ranges',
    'ETag',
    'Last-Modified',
  ]) {
    const val = upstream.headers.get(key);
    if (val) respHeaders.set(key, val);
  }
  if (!respHeaders.has('Accept-Ranges')) {
    respHeaders.set('Accept-Ranges', 'bytes');
  }
  respHeaders.set('Cache-Control', 'public, max-age=3600');
  respHeaders.set('X-Content-Type-Options', 'nosniff');
  if (reqOrigin && reqOrigin === selfOrigin) {
    respHeaders.set('Access-Control-Allow-Origin', selfOrigin);
    respHeaders.set('Vary', 'Origin');
  }

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: respHeaders,
  });
}

export const onRequest = async (context: { request: Request }): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const target = (reqUrl.searchParams.get('url') || '').trim();
  if (!target) {
    return new Response('Missing url parameter', { status: 400 });
  }
  return proxyPublicReleaseStream(context.request, target);
};
