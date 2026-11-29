import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  VastAvatarManager,
  createVastAvatarMiddleware,
  cleanLogLines,
  parseStageMarkerFromLogs,
  computeBootstrapTelemetry,
  buildR2PresignedPutUrl,
} from '../vastAvatarManager';

describe('VastAvatarManager', () => {
  const testDir = path.resolve(process.cwd(), '.test-vast-manager');
  let manager: VastAvatarManager;

  beforeEach(() => {
    fs.mkdirSync(testDir, { recursive: true });
    manager = new VastAvatarManager({ rootDir: testDir, idleMinutes: 20 });
  });

  afterEach(() => {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  });

  it('initializes with offline session state', () => {
    const session = manager.getSession();
    expect(session.status).toBe('offline');
    expect(session.instanceId).toBeNull();
  });

  it('updates lastRenderAt and recalculates idle countdown on markActivity', () => {
    // Manually simulate a ready session
    (manager as any).session = {
      instanceId: 12345,
      status: 'ready',
      endpointUrl: 'http://127.0.0.1:8188',
      lastRenderAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(), // 5 minutes ago
    };

    const sessionBefore = manager.getSession();
    expect(sessionBefore.idleSecondsRemaining).toBeDefined();
    // 20m - 5m = ~15m (around 900s)
    expect(sessionBefore.idleSecondsRemaining).toBeLessThanOrEqual(905);
    expect(sessionBefore.idleSecondsRemaining).toBeGreaterThanOrEqual(895);

    manager.markActivity();
    const sessionAfter = manager.getSession();
    // Immediately after marking activity, idleSecondsRemaining should be close to 1200s (20 mins)
    expect(sessionAfter.idleSecondsRemaining).toBeGreaterThanOrEqual(1198);
  });

  it('parses and ranks GPU offers correctly', async () => {
    const mockRawOffers = [
      {
        id: 101,
        gpu_name: 'RTX 3090',
        num_gpus: 1,
        gpu_ram: 24576,
        cpu_ram: 32768,
        disk_space: 50,
        dph_total: 0.18,
        inet_down: 800,
        inet_up: 500,
        reliability: 0.99,
        geolocation: 'US',
      },
      {
        id: 102,
        gpu_name: 'RTX 4090',
        num_gpus: 1,
        gpu_ram: 24576,
        cpu_ram: 65536,
        disk_space: 100,
        dph_total: 0.32,
        inet_down: 1000,
        inet_up: 800,
        reliability: 0.99,
        geolocation: 'US',
      },
    ];

    vi.spyOn(manager, 'execVast').mockImplementation(async (args: string[]) => {
      if (args[0] === 'search' && args[1] === 'offers') {
        return mockRawOffers;
      }
      return null;
    });

    const offers = await manager.getAvailableOffers(0.45);
    expect(offers).toHaveLength(2);
    expect(offers[0].gpu_name).toBe('RTX 3090');
    expect(offers[0].gpu_ram).toBe(24); // Converted MB -> GB
    expect(offers[1].gpu_name).toBe('RTX 4090');
    expect(offers[1].gpu_ram).toBe(24);
  });

  it('prefers verified US/CA high-speed offers and falls back to verified global offers if empty', async () => {
    const queries: string[] = [];
    vi.spyOn(manager, 'execVast').mockImplementation(async (args: string[]) => {
      if (args[0] === 'search' && args[1] === 'offers') {
        queries.push(args[2]);
        if (queries.length === 1) return []; // Simulate no US/CA match
        return [
          {
            id: 303,
            gpu_name: 'RTX 4070',
            num_gpus: 1,
            gpu_ram: 12288,
            cpu_ram: 32768,
            disk_space: 40,
            dph_total: 0.16,
            storage_cost: 0.15,
            inet_down: 1200,
            inet_up: 800,
            reliability: 0.99,
            geolocation: 'DE',
          },
        ];
      }
      return null;
    });

    const offers = await manager.getAvailableOffers(0.35);
    expect(queries[0]).toContain('verified=True');
    expect(queries[0]).toContain('geolocation in [US,CA]');
    expect(queries[0]).toContain('inet_down>=1000');
    expect(queries[1]).toContain('verified=True');
    expect(queries[1]).not.toContain("geolocation in ['US','CA']");
    expect(offers[0].storage_cost).toBe(0.15);
  });

  it('selects best Ada/RTX 4090 GPU and transitions to bootstrapping on startSession', async () => {
    const mockOffers = [
      {
        id: 201,
        gpu_name: 'RTX 3090',
        num_gpus: 1,
        gpu_ram: 24576,
        cpu_ram: 32768,
        disk_space: 50,
        dph_total: 0.20,
        inet_down: 800,
        inet_up: 500,
        reliability: 0.99,
        geolocation: 'US',
      },
      {
        id: 202,
        gpu_name: 'RTX 4090',
        num_gpus: 1,
        gpu_ram: 24576,
        cpu_ram: 65536,
        disk_space: 100,
        dph_total: 0.35,
        inet_down: 1000,
        inet_up: 800,
        reliability: 0.99,
        geolocation: 'US',
      },
    ];

    const execSpy = vi.spyOn(manager, 'execVast').mockImplementation(async (args: string[]) => {
      if (args[0] === 'search' && args[1] === 'offers') {
        return mockOffers;
      }
      if (args[0] === 'create' && args[1] === 'instance') {
        expect(args[2]).toBe('202'); // Should select the RTX 4090 (id 202)
        expect(args).toContain('--disk');
        expect(args).toContain('15');
        expect(args).toContain('--onstart-cmd');
        return { success: true, new_contract: 887766 };
      }
      return null;
    });

    // Mock background bootstrap so it doesn't poll indefinitely in unit test
    (manager as any).runBackgroundBootstrap = vi.fn().mockResolvedValue(undefined);

    const session = await manager.startSession({ maxDph: 0.45 });
    expect(session.instanceId).toBe(887766);
    expect(session.status).toBe('bootstrapping');
    expect(session.apiKey).toBeDefined();
  });

  it('destroys remote instance and resets state to offline on stopSession', async () => {
    (manager as any).session = {
      instanceId: 887766,
      status: 'ready',
      endpointUrl: 'http://127.0.0.1:8188',
      apiKey: 'test-key-123',
    };

    const destroySpy = vi.spyOn(manager, 'execVast').mockImplementation(async (args: string[]) => {
      if (args[0] === 'destroy' && args[1] === 'instance') {
        expect(args[2]).toBe('887766');
        return { success: true };
      }
      return null;
    });

    const session = await manager.stopSession();
    expect(session.status).toBe('offline');
    expect(session.instanceId).toBeNull();
    expect(session.endpointUrl).toBeUndefined();
    expect(destroySpy).toHaveBeenCalled();
  });

  it('pauses active instance while keeping instanceId/apiKey and resumes instead of re-renting', async () => {
    (manager as any).session = {
      instanceId: 774411,
      status: 'ready',
      gpuName: 'RTX 4070 Ti',
      pricePerHour: 0.16,
      storageCostPerHr: 0.0031,
      endpointUrl: 'http://127.0.0.1:8188',
      apiKey: 'keep-me-key',
      stageIndex: 5,
      stageTotal: 5,
      stageLabel: 'Warm & Ready',
      recentLogs: [],
    };

    const cmds: string[][] = [];
    vi.spyOn(manager, 'execVast').mockImplementation(async (args: string[]) => {
      cmds.push(args);
      return { success: true };
    });

    const paused = await manager.pauseSession();
    expect(cmds[0]).toEqual(['stop', 'instance', '774411']);
    expect(paused.status).toBe('paused');
    expect(paused.instanceId).toBe(774411);
    expect(paused.endpointUrl).toBeUndefined();

    // Calling startSession while paused should resume rather than creating a brand-new instance
    (manager as any).runBackgroundResume = vi.fn().mockResolvedValue(undefined);
    const resuming = await manager.startSession();
    expect(resuming.status).toBe('bootstrapping');
    expect(resuming.instanceId).toBe(774411);
    expect((manager as any).runBackgroundResume).toHaveBeenCalledWith(774411, 'keep-me-key');
  });

  it('generates SigV4 presigned R2 PUT URLs without leaking secrets', () => {
    const signed = buildR2PresignedPutUrl({
      endpointUrl: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'documentary-audio-clips',
      key: 'avatar-bundle/joyvasa-models-v1.tar.zst',
      accessKeyId: 'test_key_id',
      secretAccessKey: 'test_secret_key',
      expiresSec: 1800,
      now: new Date('2026-11-25T12:00:00.000Z'),
    });
    expect(signed).toContain('https://acc123.r2.cloudflarestorage.com/documentary-audio-clips/avatar-bundle/joyvasa-models-v1.tar.zst?');
    expect(signed).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(signed).toContain('X-Amz-Expires=1800');
    expect(signed).toContain('X-Amz-Signature=');
    expect(signed).not.toContain('test_secret_key');
  });
});

describe('createVastAvatarMiddleware', () => {
  const rootDir = process.cwd();
  const middleware = createVastAvatarMiddleware({ rootDir });

  it('serves GET /api/avatar/vast/status with session data', async () => {
    let statusCode = 0;
    let body = '';

    const req = {
      url: '/api/avatar/vast/status',
      method: 'GET',
    };
    const res = {
      set statusCode(code: number) { statusCode = code; },
      setHeader() {},
      end(str: string) { body = str; },
    };

    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });

    expect(nextCalled).toBe(false);
    expect(statusCode).toBe(200);
    const parsed = JSON.parse(body);
    expect(parsed.status).toBeDefined();
    expect(parsed.stageTotal).toBe(5);
    expect(Array.isArray(parsed.recentLogs)).toBe(true);
  });
});

describe('Vast bootstrap & render telemetry helpers', () => {
  it('cleans ANSI escapes and extracts latest [STAGE X/5] markers', () => {
    const raw = [
      '\x1b[32m[STAGE 2/5] Installing system & Python dependencies...\x1b[0m',
      'Collecting pykalman...',
      '==> /workspace/avatar_worker.log <==',
      '[STAGE 3/5] Downloading JoyVASA, LivePortrait, HuBERT & RVM weights (~2.5 GB)...',
      'Downloading model.safetensors',
    ].join('\n');

    const cleaned = cleanLogLines(raw, 12);
    expect(cleaned).toHaveLength(4);
    expect(cleaned[0]).toBe('[STAGE 2/5] Installing system & Python dependencies...');

    const parsed = parseStageMarkerFromLogs(cleaned);
    expect(parsed).toEqual({
      stageIndex: 3,
      stageLabel: 'Downloading JoyVASA, LivePortrait, HuBERT & RVM weights (~2.5 GB)...',
    });
  });

  it('computes dynamic stage-aware ETA and detects >= 90s heartbeat stalls', () => {
    const baseTime = Date.parse('2026-11-24T20:00:00.000Z');
    const session: any = {
      instanceId: 123,
      status: 'bootstrapping',
      createdAt: new Date(baseTime).toISOString(),
      stageIndex: 3,
      stageTotal: 5,
      stageLabel: 'Downloading JoyVASA, LivePortrait, HuBERT & RVM weights...',
      stageEnteredAt: new Date(baseTime + 90_000).toISOString(),
      lastProgressAt: new Date(baseTime + 95_000).toISOString(),
      recentLogs: [],
    };

    // At +105s (10s since last heartbeat): healthy, ~35s remaining (10s left in stage 3 + 25s stage 4)
    const healthy = computeBootstrapTelemetry(session, baseTime + 105_000);
    expect(healthy.elapsedSec).toBe(105);
    expect(healthy.lastHeartbeatAgoSec).toBe(10);
    expect(healthy.isStalled).toBe(false);
    expect(healthy.estimatedRemainingSec).toBe(35);

    // At +190s (95s since last heartbeat): stalled flag triggers with stage explanation
    const stalled = computeBootstrapTelemetry(session, baseTime + 190_000);
    expect(stalled.lastHeartbeatAgoSec).toBe(95);
    expect(stalled.isStalled).toBe(true);
    expect(stalled.stallReason).toContain('Stage 3/5');
    expect(stalled.stallReason).toContain('95s');
  });

  it('tracks active 3-step render progress and clears it cleanly', () => {
    const testDir = path.resolve(process.cwd(), '.test-vast-render-telemetry');
    fs.mkdirSync(testDir, { recursive: true });
    try {
      const mgr = new VastAvatarManager({ rootDir: testDir });
      mgr.setRenderStage(2, '2. JoyVASA + LivePortrait GPU');
      let st = mgr.getSession();
      expect(st.activeRender?.active).toBe(true);
      expect(st.activeRender?.stepIndex).toBe(2);
      expect(st.activeRender?.stepTotal).toBe(3);
      expect(st.activeRender?.stepLabel).toBe('2. JoyVASA + LivePortrait GPU');

      mgr.setRenderStage(3, '3. Local 48kHz Audio Muxing');
      st = mgr.getSession();
      expect(st.activeRender?.stepIndex).toBe(3);

      mgr.clearRenderProgress();
      st = mgr.getSession();
      expect(st.activeRender).toBeNull();
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
    }
  });
});
