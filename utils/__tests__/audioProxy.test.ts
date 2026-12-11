import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  apostropheAlternate,
  buildSliceFfmpegArgs,
  createAudioProxy,
  isAllowedAudioUrl,
  isAllowedAudioHost,
  getSliceKey,
  resolveMarathonPartTarget,
  serveAudioFile,
  ensureSliceAvailable,
  SLICES_CACHE_DIR,
} from '../../server/audioProxy';
import { needsAudioProxy, toFetchableUrl, toSliceableUrl, getEdgeSlicerBaseUrl } from '../audioUrl';

const bytes = (n: number) => new Uint8Array(Array.from({ length: n }, (_, i) => i % 251));

function mkFetch(routes: Record<string, () => Response>, log: { url: string; headers: any; method: string }[] = []): typeof fetch {
  return (async (input: any, init: any) => {
    const url = String(input);
    log.push({ url, headers: init?.headers, method: init?.method });
    const r = routes[url];
    return r ? r() : new Response('nope', { status: 404 });
  }) as any;
}

let server: http.Server | null = null;
// fetch() (undici) refuses to connect to "bad ports" (e.g. 6000, 6566, 6665-6669, 10080). A random OS-assigned
// test port can land on one and fail with "bad port", so re-roll until we get a fetch-safe port.
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

async function serve(fetchImpl: typeof fetch) {
  const proxy = createAudioProxy({ fetchImpl });
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = http.createServer((req, res) => void proxy(req, res));
    await new Promise<void>(r => candidate.listen(0, '127.0.0.1', r));
    const port = (candidate.address() as AddressInfo).port;
    if (!FETCH_BAD_PORTS.has(port)) {
      server = candidate;
      return `http://127.0.0.1:${port}`;
    }
    await new Promise<void>(resolve => candidate.close(() => resolve()));
  }
  throw new Error('Could not obtain a fetch-safe test port');
}
afterEach(async () => {
  if (server) {
    const s = server;
    server = null;
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  server = null;
});

const GH = 'https://github.com/o/r/releases/download/t/clip.mp3';
const CDN = 'https://release-assets.githubusercontent.com/abc/clip.mp3?sig=1';

describe('host allowlist', () => {
  it('allows only github.com, githubusercontent.com, and r2.dev over https', () => {
    expect(isAllowedAudioHost('github.com')).toBe(true);
    expect(isAllowedAudioHost('objects.githubusercontent.com')).toBe(true);
    expect(isAllowedAudioHost('pub-b492226ab4ed45d692e9f14794366106.r2.dev')).toBe(true);
    expect(isAllowedAudioHost('evilgithub.com')).toBe(false);
    expect(isAllowedAudioHost('github.com.evil.io')).toBe(false);
    expect(isAllowedAudioUrl(new URL('http://github.com/x'))).toBe(false);
    expect(isAllowedAudioUrl(new URL('https://user:pw@github.com/x'))).toBe(false);
    expect(isAllowedAudioUrl(new URL('https://169.254.169.254/latest'))).toBe(false);
    expect(isAllowedAudioUrl(new URL('https://localhost/x'))).toBe(false);
  });
  it('rewrites apostrophes the way GitHub stores them', () => {
    expect(apostropheAlternate('https://github.com/o/r/releases/download/t/I_Don%27t_Like.mp3')).toBe('https://github.com/o/r/releases/download/t/I_Don.t_Like.mp3');
    expect(apostropheAlternate("https://github.com/o/r/releases/download/t/That's.mp3")).toBe('https://github.com/o/r/releases/download/t/That.s.mp3');
    expect(apostropheAlternate(GH)).toBeNull();
  });
});

describe('client routing', () => {
  it('proxies cross-origin GitHub URLs only', () => {
    expect(needsAudioProxy(GH, 'http://localhost:5000')).toBe(true);
    expect(needsAudioProxy(CDN, 'http://localhost:5000')).toBe(true);
    expect(needsAudioProxy('clips/angela/a.wav', 'http://localhost:5000')).toBe(false);
    expect(needsAudioProxy('blob:http://localhost:5000/xyz', 'http://localhost:5000')).toBe(false);
    expect(needsAudioProxy('https://example.com/a.mp3', 'http://localhost:5000')).toBe(false);
    const edgeBase = getEdgeSlicerBaseUrl();
    const expectedFetchable = edgeBase
      ? `${edgeBase}/slice?url=${encodeURIComponent(GH)}`
      : '/api/montage/audio?url=' + encodeURIComponent(GH);
    expect(toFetchableUrl(GH, 'http://localhost:5000')).toBe(expectedFetchable);
    const expectedSliced = edgeBase
      ? `${edgeBase}/slice?url=${encodeURIComponent(GH)}&start=10&end=25&dur=3600`
      : `/api/montage/audio?url=${encodeURIComponent(GH)}&start=10&end=25&dur=3600`;
    expect(toSliceableUrl(GH, 10, 25, 3600, 'http://localhost:5000')).toBe(expectedSliced);
  });
});

describe('proxy', () => {
  it('follows a redirect to the CDN and streams the bytes with range headers', async () => {
    const log: any[] = [];
    const base = await serve(
      mkFetch(
        {
          [GH]: () => new Response(null, { status: 302, headers: { location: CDN } }),
          [CDN]: () => new Response(bytes(1000), { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': '1000' } }),
        },
        log
      )
    );
    const r = await fetch(`${base}/?url=${encodeURIComponent(GH)}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('audio/mpeg');
    expect(r.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await r.arrayBuffer()).length).toBe(1000);
    expect(log.map(l => l.url)).toEqual([GH, CDN]);
  });

  it('passes a Range request upstream and relays 206', async () => {
    const log: any[] = [];
    const base = await serve(
      mkFetch({ [GH]: () => new Response(bytes(256), { status: 206, headers: { 'content-range': 'bytes 0-255/9999', 'content-type': 'audio/mpeg' } }) }, log)
    );
    const r = await fetch(`${base}/?url=${encodeURIComponent(GH)}`, { headers: { Range: 'bytes=0-255' } });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 0-255/9999');
    expect(log[0].headers.Range).toBe('bytes=0-255');
    await r.arrayBuffer();
  });

  it('calculates byte range for start and end query slices and relays 206', async () => {
    const log: any[] = [];
    const base = await serve(
      mkFetch(
        {
          [GH]: () => new Response(bytes(100), {
            status: 206,
            headers: { 'content-length': '100', 'content-range': 'bytes 100-199/100000', 'content-type': 'audio/mpeg' }
          }),
        },
        log
      )
    );
    const r = await fetch(`${base}/?url=${encodeURIComponent(GH)}&start=10&end=20&dur=100`);
    expect(r.status).toBe(206);
    const getCall = log.find(l => l.method === 'GET');
    expect(getCall?.headers?.Range).toMatch(/^bytes=\d+-\d+$/);
    await r.arrayBuffer();
  });

  it('retries with the dotted name when GitHub 404s an apostrophe URL', async () => {
    const bad = 'https://github.com/o/r/releases/download/t/I_Don%27t.mp3';
    const good = 'https://github.com/o/r/releases/download/t/I_Don.t.mp3';
    const base = await serve(mkFetch({ [good]: () => new Response(bytes(10), { status: 200, headers: { 'content-type': 'audio/mpeg' } }) }));
    const r = await fetch(`${base}/?url=${encodeURIComponent(bad)}`);
    expect(r.status).toBe(200);
    expect((await r.arrayBuffer()).byteLength).toBe(10);
  });

  it('keeps the original 404 when there is no alternate', async () => {
    const base = await serve(mkFetch({}));
    const r = await fetch(`${base}/?url=${encodeURIComponent(GH)}`);
    expect(r.status).toBe(404);
    await r.arrayBuffer();
  });

  it('refuses other hosts, plain http, and redirects that leave the allowlist', async () => {
    const log: any[] = [];
    const base = await serve(
      mkFetch({ [GH]: () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }) }, log)
    );
    for (const target of ['https://example.com/a.mp3', 'http://github.com/a.mp3', 'https://127.0.0.1:22/x']) {
      const r = await fetch(`${base}/?url=${encodeURIComponent(target)}`);
      expect(r.status).toBe(403);
      await r.text();
    }
    const r = await fetch(`${base}/?url=${encodeURIComponent(GH)}`);
    expect(r.status).toBe(403);
    expect(log.map(l => l.url)).toEqual([GH]); // never contacted the redirect target
  });

  it('rejects missing url and non-GET methods, and does not forward cookies or auth', async () => {
    const log: any[] = [];
    const base = await serve(mkFetch({ [GH]: () => new Response(bytes(4), { status: 200 }) }, log));
    expect((await fetch(`${base}/`)).status).toBe(400);
    expect((await fetch(`${base}/?url=${encodeURIComponent(GH)}`, { method: 'POST' })).status).toBe(405);
    const r = await fetch(`${base}/?url=${encodeURIComponent(GH)}`, { headers: { Cookie: 'a=b', Authorization: 'Bearer secret' } });
    await r.arrayBuffer();
    expect(Object.keys(log[0].headers).map(k => k.toLowerCase()).sort()).toEqual(['user-agent']);
  });
});

describe('exact audio slicing & caching', () => {
  it('builds ffmpeg slice args that strip embedded cover art and seek before input', () => {
    const args = buildSliceFfmpegArgs('https://github.com/o/r/releases/download/t/ep.mp3', 104.9, 6.12, '/tmp/out.mp3');
    expect(args).toContain('-nostdin');
    expect(args).toContain('-vn');
    expect(args).toContain('-sn');
    expect(args).toContain('-dn');
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-ss') + 1]).toBe('104.90');
    expect(args[args.indexOf('-t') + 1]).toBe('6.12');
    expect(args[args.length - 1]).toBe('/tmp/out.mp3');
  });

  it('generates consistent deterministic slice keys', () => {
    const k1 = getSliceKey('https://github.com/test.mp3', 266.6, 275.6);
    const k2 = getSliceKey('https://github.com/test.mp3', 266.6, 275.6);
    const k3 = getSliceKey('https://github.com/test.mp3', 266.6, 280.0);
    expect(k1).toBe(k2);
    expect(k1).toHaveLength(16);
    expect(k1).not.toBe(k3);
  });

  it('remaps >=10h timestamps on _Part1.mp3 and _Part1.m4a marathon URLs to the right _PartN chunk', () => {
    const part1 = 'https://github.com/o/r/releases/download/tag/Ep_Part1.mp3';
    expect(resolveMarathonPartTarget(part1, 1200)).toEqual({ url: part1, startSec: 1200 });
    expect(resolveMarathonPartTarget(part1, 177607)).toEqual({
      url: 'https://github.com/o/r/releases/download/tag/Ep_Part5.mp3',
      startSec: 33607,
    });
    const part1M4a = 'https://github.com/o/r/releases/download/tag/Ep_Part1.m4a';
    expect(resolveMarathonPartTarget(part1M4a, 40000)).toEqual({
      url: 'https://github.com/o/r/releases/download/tag/Ep_Part2.m4a',
      startSec: 4000,
    });
    expect(resolveMarathonPartTarget(GH, 80493)).toEqual({ url: GH, startSec: 80493 });
  });

  it('omits coarse -usetoc 1 and supports archival WAV export in buildSliceFfmpegArgs', () => {
    const mp3Args = buildSliceFfmpegArgs('https://github.com/o/r/releases/download/t/ep.mp3', 3000, 15, '/tmp/out.mp3');
    expect(mp3Args).not.toContain('-usetoc');
    const wavArgs = buildSliceFfmpegArgs('https://github.com/o/r/releases/download/t/ep.m4a', 3000, 15, '/tmp/out.wav', 'wav');
    expect(wavArgs).not.toContain('-usetoc');
    expect(wavArgs).toContain('pcm_s16le');
  });

  it('serves local slice file with byte range support', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const tempFile = path.resolve(SLICES_CACHE_DIR, 'test_serve_file.mp3');
    if (!fs.existsSync(SLICES_CACHE_DIR)) fs.mkdirSync(SLICES_CACHE_DIR, { recursive: true });
    fs.writeFileSync(tempFile, Buffer.from('0123456789ABCDEF'));

    const testServer = http.createServer((req, res) => {
      serveAudioFile(tempFile, req, res);
    });
    await new Promise<void>(r => testServer.listen(0, '127.0.0.1', r));
    const port = (testServer.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Full request
      const rFull = await fetch(base);
      expect(rFull.status).toBe(200);
      expect(rFull.headers.get('content-type')).toBe('audio/mpeg');
      expect(rFull.headers.get('accept-ranges')).toBe('bytes');
      expect(await rFull.text()).toBe('0123456789ABCDEF');

      // Range request
      const rRange = await fetch(base, { headers: { Range: 'bytes=4-9' } });
      expect(rRange.status).toBe(206);
      expect(rRange.headers.get('content-range')).toBe('bytes 4-9/16');
      expect(await rRange.text()).toBe('456789');

      // Suffix byte-range request (RFC 7233 bytes=-4 -> last 4 bytes)
      const rSuffix = await fetch(base, { headers: { Range: 'bytes=-4' } });
      expect(rSuffix.status).toBe(206);
      expect(rSuffix.headers.get('content-range')).toBe('bytes 12-15/16');
      expect(await rSuffix.text()).toBe('CDEF');

      // Out of bounds Range request (416)
      const rOob = await fetch(base, { headers: { Range: 'bytes=99-150' } });
      expect(rOob.status).toBe(416);
      expect(rOob.headers.get('content-range')).toBe('bytes */16');
    } finally {
      await new Promise<void>(resolve => testServer.close(() => resolve()));
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    }
  });

  it('blocks path traversal outside slices cache directory', async () => {
    const testServer = http.createServer((req, res) => {
      serveAudioFile('C:\\Windows\\System32\\drivers\\etc\\hosts', req, res);
    });
    await new Promise<void>(r => testServer.listen(0, '127.0.0.1', r));
    const port = (testServer.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const r = await fetch(base);
      expect(r.status).toBe(403);
      expect(await r.text()).toBe('Access denied');
    } finally {
      await new Promise<void>(resolve => testServer.close(() => resolve()));
    }
  });

  it('rejects invalid or inverted slice time boundaries in ensureSliceAvailable', async () => {
    await expect(ensureSliceAvailable('https://github.com/test.mp3', NaN, 10)).rejects.toThrow('Invalid slice time boundaries');
    await expect(ensureSliceAvailable('https://github.com/test.mp3', 20, 10)).rejects.toThrow('Invalid slice time boundaries');
    await expect(ensureSliceAvailable('https://github.com/test.mp3', 10, 10)).rejects.toThrow('Invalid slice time boundaries');
  });

  it('resolves directly from local cache without running generator when cached', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const testTarget = 'https://github.com/aiandbotsgalore/test/test.mp3';
    const k = getSliceKey(testTarget, 10, 20);
    const mockFile = path.resolve(SLICES_CACHE_DIR, `slice_${k}.mp3`);
    if (!fs.existsSync(SLICES_CACHE_DIR)) fs.mkdirSync(SLICES_CACHE_DIR, { recursive: true });
    // Write fake buffer > 1024 bytes
    fs.writeFileSync(mockFile, Buffer.alloc(2048, 1));

    try {
      const resultPath = await ensureSliceAvailable(testTarget, 10, 20);
      expect(resultPath).toBe(mockFile);
      expect(fs.existsSync(resultPath)).toBe(true);
    } finally {
      if (fs.existsSync(mockFile)) fs.unlinkSync(mockFile);
    }
  });
});

