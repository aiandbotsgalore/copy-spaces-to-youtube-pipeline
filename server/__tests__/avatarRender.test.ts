import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  normalizeAvatarRenderRequest,
  AvatarRenderInputError,
  createAvatarRenderHandler,
  createAvatarAssetsMiddleware,
  createAvatarRendersMiddleware,
} from '../avatarRender';
import * as vastManagerModule from '../vastAvatarManager';

describe('normalizeAvatarRenderRequest', () => {
  it('parses empty object to restrained defaults with 25 FPS expectation', () => {
    const req = normalizeAvatarRenderRequest({});
    expect(req.personaId).toBe('logan');
    expect(req.lipSyncTightness).toBe(40);
    expect(req.headSwayAmplitude).toBe(15);
    expect(req.microExpressionScale).toBe(25);
    expect(req.aspectRatio).toBe('16-9');
    expect(req.cropFraming).toBe('standard');
    expect(req.engine).toBe('modal');
    expect(req.renderQuality).toBe('standard');
  });

  it('preserves valid custom parameters from AvatarStudio', () => {
    const req = normalizeAvatarRenderRequest({
      personaId: 'angela',
      lipSyncTightness: 75,
      headSwayAmplitude: 0,
      microExpressionScale: 55,
      aspectRatio: '9-16',
      cropFraming: 'close-up',
      durationSec: 12.0,
      engine: 'vast',
      renderQuality: 'draft',
    });
    expect(req.personaId).toBe('angela');
    expect(req.headSwayAmplitude).toBe(0);
    expect(req.cropFraming).toBe('close-up');
    expect(req.aspectRatio).toBe('9-16');
    expect(req.durationSec).toBe(12.0);
    expect(req.renderQuality).toBe('draft');
  });

  it('throws AvatarRenderInputError on invalid parameters', () => {
    expect(() => normalizeAvatarRenderRequest({ lipSyncTightness: 105 })).toThrow(AvatarRenderInputError);
    expect(() => normalizeAvatarRenderRequest({ headSwayAmplitude: -5 })).toThrow(AvatarRenderInputError);
    expect(() => normalizeAvatarRenderRequest({ cropFraming: 'aerial' })).toThrow(AvatarRenderInputError);
    expect(() => normalizeAvatarRenderRequest({ aspectRatio: '21:9' })).toThrow(AvatarRenderInputError);
  });
});

describe('createAvatarRenderHandler', () => {
  const rootDir = process.cwd();

  it('responds with engine status and native 25 FPS on GET request', async () => {
    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({ MODAL_LIVEPORTRAIT_ENDPOINT: 'https://test-endpoint.modal.run' }),
    });

    let statusCode = 0;
    let headers: Record<string, string> = {};
    let responseBody = '';

    const req = {
      method: 'GET',
      headers: { host: 'localhost:5000' },
      url: '/api/avatar/render',
    };
    const res = {
      set statusCode(code: number) { statusCode = code; },
      setHeader(name: string, val: string) { headers[name] = val; },
      end(body: string) { responseBody = body; },
    };

    await handler(req, res);
    expect(statusCode).toBe(200);
    const parsed = JSON.parse(responseBody);
    expect(parsed.ok).toBe(true);
    expect(parsed.engine).toBe('joyvasa-liveportrait');
    expect(parsed.fps).toBe(25);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects POST with engine "vast" when Vast session is offline with HTTP 503', async () => {
    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({ AVATAR_ALLOW_LOCAL_FALLBACK: '0' }),
    });

    let statusCode = 0;
    let responseBody = '';

    const req = {
      method: 'POST',
      headers: { host: 'localhost:5000' },
      url: '/api/avatar/render',
      on(event: string, cb: any) {
        if (event === 'data') cb(Buffer.from(JSON.stringify({ engine: 'vast' })));
        if (event === 'end') cb();
      },
    };
    const res = {
      set statusCode(code: number) { statusCode = code; },
      setHeader() {},
      end(body: string) { responseBody = body; },
    };

    await handler(req, res);
    expect(statusCode).toBe(503);
    const parsed = JSON.parse(responseBody);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('VAST_SESSION_OFFLINE');
    expect(parsed.message).toContain('Vast.ai GPU session is currently');
  });

  it('routes engine "vast" to active Vast session endpoint when ready', async () => {
    const markActivitySpy = vi.fn();
    vi.spyOn(vastManagerModule, 'getVastAvatarManager').mockReturnValue({
      getSession: () => ({
        instanceId: 999111,
        status: 'ready',
        gpuName: 'RTX 4090',
        pricePerHour: 0.34,
        endpointUrl: 'http://127.0.0.1:59999',
        apiKey: 'secret-vast-key',
      }),
      markActivity: markActivitySpy,
    } as any);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('fake-worker-error', { status: 502, statusText: 'Bad Gateway' })
    );

    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({ AVATAR_ALLOW_LOCAL_FALLBACK: '0' }),
    });

    let statusCode = 0;
    let responseBody = '';

    const req = {
      method: 'POST',
      headers: { host: 'localhost:5000' },
      url: '/api/avatar/render',
      on(event: string, cb: any) {
        if (event === 'data') cb(Buffer.from(JSON.stringify({ engine: 'vast' })));
        if (event === 'end') cb();
      },
    };
    const res = {
      set statusCode(code: number) { statusCode = code; },
      setHeader() {},
      end(body: string) { responseBody = body; },
    };

    await handler(req, res);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe('http://127.0.0.1:59999/render');
    expect((calledInit?.headers as Record<string, string>)?.Authorization).toBe('Bearer secret-vast-key');
    expect(statusCode).toBe(500);
    const parsed = JSON.parse(responseBody);
    expect(parsed.code).toBe('AVATAR_RENDER_FAILED');
  });

  it('rejects invalid POST bodies with HTTP 400', async () => {
    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({}),
    });

    let statusCode = 0;
    let responseBody = '';

    const req = {
      method: 'POST',
      headers: { host: 'localhost:5000' },
      url: '/api/avatar/render',
      on(event: string, cb: any) {
        if (event === 'data') cb(Buffer.from(JSON.stringify({ microExpressionScale: 999 })));
        if (event === 'end') cb();
      },
    };
    const res = {
      set statusCode(code: number) { statusCode = code; },
      setHeader() {},
      end(body: string) { responseBody = body; },
    };

    await handler(req, res);
    expect(statusCode).toBe(400);
    const parsed = JSON.parse(responseBody);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('INVALID_AVATAR_REQUEST');
  });

  it('enforces strict zero-fallback when Modal fails and AVATAR_ALLOW_LOCAL_FALLBACK is not 1', async () => {
    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({
        MODAL_LIVEPORTRAIT_ENDPOINT: 'https://unreachable-endpoint-999.modal.run',
        AVATAR_ALLOW_LOCAL_FALLBACK: '0',
      }),
    });

    let statusCode = 0;
    let responseBody = '';

    const req = {
      method: 'POST',
      headers: { host: 'localhost:5000' },
      url: '/api/avatar/render',
      on(event: string, cb: any) {
        if (event === 'data') cb(Buffer.from(JSON.stringify({ engine: 'modal' })));
        if (event === 'end') cb();
      },
    };
    const res = {
      set statusCode(code: number) { statusCode = code; },
      setHeader() {},
      end(body: string) { responseBody = body; },
    };

    await handler(req, res);
    expect(statusCode).toBe(500);
    const parsed = JSON.parse(responseBody);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('AVATAR_RENDER_FAILED');
  });

  it('rejects POST with engine "modal" when Modal endpoint env var is missing with HTTP 503', async () => {
    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({}),
    });

    let statusCode = 0;
    let responseBody = '';
    await handler(
      {
        method: 'POST',
        headers: { host: 'localhost:5000' },
        url: '/api/avatar/render',
        on(event: string, cb: any) {
          if (event === 'data') cb(Buffer.from(JSON.stringify({ engine: 'modal' })));
          if (event === 'end') cb();
        },
      },
      {
        set statusCode(code: number) { statusCode = code; },
        setHeader() {},
        end(body: string) { responseBody = body; },
      }
    );
    expect(statusCode).toBe(503);
    const parsed = JSON.parse(responseBody);
    expect(parsed.code).toBe('MODAL_ENDPOINT_UNCONFIGURED');
  });

  it('forwards calibrated cropFraming and restrained rig parameters to Modal endpoint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('fake-modal-error', { status: 502, statusText: 'Bad Gateway' })
    );

    const handler = createAvatarRenderHandler({
      rootDir,
      getEnv: () => ({
        MODAL_LIVEPORTRAIT_ENDPOINT: 'https://nataliemcallme--spacepipe-liveportrait-liveportraitservi-a55200.modal.run',
        AVATAR_ALLOW_LOCAL_FALLBACK: '0',
      }),
    });

    let statusCode = 0;
    await handler(
      {
        method: 'POST',
        headers: { host: 'localhost:5000' },
        url: '/api/avatar/render',
        on(event: string, cb: any) {
          if (event === 'data') {
            cb(
              Buffer.from(
                JSON.stringify({
                  engine: 'modal',
                  cropFraming: 'close-up',
                  lipSyncTightness: 40,
                  headSwayAmplitude: 15,
                  microExpressionScale: 25,
                  renderQuality: 'draft',
                })
              )
            );
          }
          if (event === 'end') cb();
        },
      },
      {
        set statusCode(code: number) { statusCode = code; },
        setHeader() {},
        end() {},
      }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe('https://nataliemcallme--spacepipe-liveportrait-liveportraitservi-a55200.modal.run');
    const sentPayload = JSON.parse(String(calledInit?.body || '{}'));
    expect(sentPayload.cropFraming).toBe('close-up');
    expect(sentPayload.lipSyncTightness).toBe(40);
    expect(sentPayload.headSwayAmplitude).toBe(15);
    expect(sentPayload.microExpressionScale).toBe(25);
    expect(sentPayload.renderQuality).toBe('draft');
    expect(sentPayload).not.toHaveProperty('backdropId');
    expect(sentPayload).not.toHaveProperty('blinkRate');
    expect(statusCode).toBe(500);
  });
});

describe('createAvatarAssetsMiddleware & createAvatarRendersMiddleware', () => {
  const rootDir = process.cwd();

  it('lists real portraits and driving audio files on GET /api/avatar/assets', async () => {
    const handler = createAvatarAssetsMiddleware({ rootDir });
    let statusCode = 0;
    let responseBody = '';

    await handler(
      { method: 'GET', url: '/' },
      {
        set statusCode(code: number) { statusCode = code; },
        setHeader() {},
        end(body: string) { responseBody = body; },
      }
    );

    expect(statusCode).toBe(200);
    const parsed = JSON.parse(responseBody);
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.portraits)).toBe(true);
    expect(parsed.portraits.length).toBeGreaterThan(0);
    expect(parsed.portraits.some((p: any) => p.avatarUrl === '/avatars/logan.jpg')).toBe(true);
    expect(Array.isArray(parsed.audioFiles)).toBe(true);
    expect(parsed.audioFiles.length).toBeGreaterThan(0);
    for (const audio of parsed.audioFiles) {
      expect(audio.speaker).toBe('Logan');
      expect(audio.durationSec).toBeGreaterThanOrEqual(10);
      expect(audio.durationSec).toBeLessThanOrEqual(15);
    }
  });

  it('lists MP4 renders on GET and validates DELETE IDs strictly', async () => {
    const handler = createAvatarRendersMiddleware({ rootDir });

    let getStatus = 0;
    let getBody = '';
    await handler(
      { method: 'GET', url: '/' },
      {
        set statusCode(code: number) { getStatus = code; },
        setHeader() {},
        end(body: string) { getBody = body; },
      }
    );
    expect(getStatus).toBe(200);
    const listed = JSON.parse(getBody);
    expect(listed.ok).toBe(true);
    expect(Array.isArray(listed.renders)).toBe(true);

    let badStatus = 0;
    await handler(
      { method: 'DELETE', url: '/bad..id' },
      {
        set statusCode(code: number) { badStatus = code; },
        setHeader() {},
        end() {},
      }
    );
    expect(badStatus).toBe(400);

    let missingStatus = 0;
    await handler(
      { method: 'DELETE', url: '/nonexistent_job_123' },
      {
        set statusCode(code: number) { missingStatus = code; },
        setHeader() {},
        end() {},
      }
    );
    expect(missingStatus).toBe(404);
  });
});
