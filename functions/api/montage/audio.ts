import { isAllowedPublicReleaseUrl, proxyPublicReleaseStream } from '../fetch-asset';

const PREROLL_SEC = 0.8;

async function probeContentLength(targetUrl: string): Promise<number | null> {
  let current = new URL(targetUrl);
  for (let hop = 0; hop <= 4; hop++) {
    if (!isAllowedPublicReleaseUrl(current, hop > 0)) return null;
    const res = await fetch(current.toString(), {
      method: 'HEAD',
      headers: { 'User-Agent': 'SpacePipe-Edge-Stream' },
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('Location');
      if (!loc) return null;
      current = new URL(loc, current);
      continue;
    }
    const len = Number(res.headers.get('Content-Length'));
    return Number.isFinite(len) && len > 0 ? len : null;
  }
  return null;
}

export const onRequest = async (context: { request: Request }): Promise<Response> => {
  const reqUrl = new URL(context.request.url);
  const target = (reqUrl.searchParams.get('url') || '').trim();
  if (!target) {
    return new Response('Missing url parameter', { status: 400 });
  }

  const startSec = Number(reqUrl.searchParams.get('start'));
  const endSec = Number(reqUrl.searchParams.get('end'));
  const durSec = Number(reqUrl.searchParams.get('dur'));

  // Optional time-window byte-range estimation so clip playback never downloads a full 3-hour file
  if (
    !context.request.headers.has('Range') &&
    Number.isFinite(startSec) &&
    Number.isFinite(endSec) &&
    endSec > startSec &&
    Number.isFinite(durSec) &&
    durSec > 0
  ) {
    try {
      const parsed = new URL(target);
      if (isAllowedPublicReleaseUrl(parsed, false)) {
        const totalBytes = await probeContentLength(target);
        if (totalBytes && totalBytes > 65536) {
          const bytesPerSec = totalBytes / durSec;
          const safeStart = Math.max(0, Math.floor((startSec - PREROLL_SEC) * bytesPerSec));
          const safeEnd = Math.min(totalBytes - 1, Math.ceil((endSec + PREROLL_SEC) * bytesPerSec));
          if (safeEnd > safeStart) {
            return proxyPublicReleaseStream(context.request, target, `bytes=${safeStart}-${safeEnd}`);
          }
        }
      }
    } catch {
      // Fall through to standard full-stream / browser Range passthrough
    }
  }

  return proxyPublicReleaseStream(context.request, target);
};
