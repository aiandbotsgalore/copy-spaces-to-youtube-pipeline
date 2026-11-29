import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createVoxSynthesizeHandler, createVoxApiMiddleware, type VoxDeps } from '../../server/voxSynthesize';

let server: http.Server | null = null;
let root = '';
afterEach(async () => {
  if (server) await new Promise<void>(r => server!.close(() => r()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

async function serve(deps: Partial<VoxDeps>) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-test-'));
  const h = createVoxSynthesizeHandler({ rootDir: root, getEnv: () => ({}), now: () => 1000, ...deps });
  server = http.createServer((req, res) => h(req, res));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (body: unknown) => fetch(base, { method: 'POST', body: JSON.stringify(body) });
}

async function serveApi(deps: Partial<VoxDeps>) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-api-test-'));
  const h = createVoxApiMiddleware({ rootDir: root, getEnv: () => ({}), now: () => 1000, ...deps });
  server = http.createServer((req, res) => h(req, res));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    get: (pathname: string) => fetch(`${base}${pathname}`),
    post: (pathname: string, body: unknown) => fetch(`${base}${pathname}`, { method: 'POST', body: JSON.stringify(body) }),
    del: (pathname: string) => fetch(`${base}${pathname}`, { method: 'DELETE' }),
  };
}

describe('/api/vox/synthesize', () => {
  it('returns the newly written take with its probed duration', async () => {
    const post = await serve({
      runHfSynth: ({ outFullPath }) => fs.writeFileSync(outFullPath, 'mp3'),
      probeDuration: () => 4.2,
    });
    const r = await post({ speaker: 'Logan', text: 'Hello there' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.audioUrl).toBe('/output/vox/take_1000.mp3');
    expect(j.duration).toBe(4.2);
    expect(j.durationEstimated).toBe(false);
    expect(fs.existsSync(path.join(root, 'public/output/vox/take_1000.mp3'))).toBe(true);
  });

  it('fails with the real error when synthesis fails, with no substitute voice or canned take', async () => {
    const post = await serve({
      runHfSynth: () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'Space is busy' });
      },
    });
    const r = await post({ speaker: 'Logan', text: 'Ladies and gentlemen, dessa block' });
    expect(r.status).toBe(502);
    const j = await r.json();
    expect(j.error).toBe('Vox unavailable');
    expect(j.details.join(' ')).toContain('Space is busy');
    expect(j.audioUrl).toBeUndefined();
  });

  it('marks the duration as estimated when ffprobe cannot read it', async () => {
    const post = await serve({ runHfSynth: ({ outFullPath }) => fs.writeFileSync(outFullPath, 'x'), probeDuration: () => null });
    const j = await (await post({ text: 'one two three four five six' })).json();
    expect(j.durationEstimated).toBe(true);
    expect(j.duration).toBeGreaterThan(0);
  });

  it('rejects empty text', async () => {
    const post = await serve({ runHfSynth: () => { throw new Error('should not run'); } });
    expect((await post({ text: '  ' })).status).toBe(400);
  });

  it('rejects non-Logan narrator references', async () => {
    const post = await serve({ runHfSynth: () => { throw new Error('must not synthesize'); } });
    const r = await post({ speaker: 'Angela', text: 'This must remain a placeholder.' });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain('Logan reference sample');
  });
});

describe('createVoxApiMiddleware endpoints', () => {
  it('handles /health reporting running status from mock fetch', async () => {
    const api = await serveApi({
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ runtime: { stage: 'RUNNING', hardware: { current: 'zero-a10g' } } }),
      })) as any,
    });
    const res = await api.get('/api/vox/health');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('running');
    expect(data.hardware).toBe('zero-a10g');
  });

  it('lists and deletes real takes from disk', async () => {
    const api = await serveApi({
      runHfSynth: ({ outFullPath }) => fs.writeFileSync(outFullPath, 'fake mp3 content'),
      probeDuration: () => 5.0,
    });

    // 1. Synthesize a take
    const synthRes = await api.post('/api/vox/synthesize', { speaker: 'Logan', text: 'Testing real take ledger' });
    expect(synthRes.status).toBe(200);

    // 2. GET /api/vox/takes
    const takesRes = await api.get('/api/vox/takes');
    expect(takesRes.status).toBe(200);
    const takesData = await takesRes.json();
    expect(takesData.takes.length).toBe(1);
    expect(takesData.takes[0].id).toBe('take_1000');

    // 3. DELETE /api/vox/takes/:id
    const delRes = await api.del('/api/vox/takes/take_1000');
    expect(delRes.status).toBe(200);

    // 4. Verify take is gone
    const afterDel = await api.get('/api/vox/takes');
    expect((await afterDel.json()).takes.length).toBe(0);
  });

  it('returns speaker reference status from disk', async () => {
    const api = await serveApi({});
    // Create a mock speaker folder
    const speakerDir = path.join(root, 'public', 'speaker_samples', 'Logan');
    fs.mkdirSync(speakerDir, { recursive: true });
    fs.writeFileSync(path.join(speakerDir, 'master_reference.wav'), Buffer.alloc(2000));

    const res = await api.get('/api/vox/speakers');
    expect(res.status).toBe(200);
    const data = await res.json();
    const logan = data.speakers.find((s: any) => s.name === 'Logan');
    expect(logan).toBeDefined();
    expect(logan.exists).toBe(true);
    expect(logan.filename).toBe('master_reference.wav');
  });
});
