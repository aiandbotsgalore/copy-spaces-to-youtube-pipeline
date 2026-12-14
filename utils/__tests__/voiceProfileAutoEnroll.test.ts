import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createVoiceProfileAutoEnrollHandler, createVoiceProfileFastRescanHandler } from '../../server/voiceProfileAutoEnroll';

let server: http.Server | null = null;
let root = '';

afterEach(async () => {
  if (server) await new Promise<void>(r => server!.close(() => r()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

async function serve() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-enroll-test-'));
  const h = createVoiceProfileAutoEnrollHandler({ rootDir: root, getEnv: () => ({}) });
  server = http.createServer((req, res) => h(req, res));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

describe('/api/voice-profiles/auto-enroll handler', () => {
  it('rejects GET requests with 405 Method Not Allowed', async () => {
    const base = await serve();
    const res = await fetch(base, { method: 'GET' });
    expect(res.status).toBe(405);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('Method Not Allowed');
  });

  it('rejects POST requests without speaker with 400 Bad Request', async () => {
    const base = await serve();
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: 'some/audio.mp3' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('speaker');
  });

  it('rejects POST requests without audio file or body with 400 Bad Request', async () => {
    const base = await serve();
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speaker: 'Mary' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('No audio file or URL provided');
  });

  it('blocks local path traversal escaping rootDir with 403', async () => {
    const base = await serve();
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speaker: 'Mary', file: '../../etc/passwd' }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  it('blocks non-allowlisted remote audio URLs with 403', async () => {
    const base = await serve();
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speaker: 'Mary', audio_url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });
});

describe('/api/voice-profiles/fast-rescan handler', () => {
  async function serveFastRescan() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-fast-rescan-test-'));
    const h = createVoiceProfileFastRescanHandler({ rootDir: root, getEnv: () => ({}) });
    server = http.createServer((req, res) => h(req, res));
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it('reports indexReady=false on GET when no voiceprint index exists, and true when present', async () => {
    const base = await serveFastRescan();
    const r1 = await fetch(base, { method: 'GET' });
    expect(r1.status).toBe(200);
    const b1 = await r1.json();
    expect(b1.ok).toBe(true);
    expect(b1.indexReady).toBe(false);

    fs.mkdirSync(path.join(root, 'voice_index'), { recursive: true });
    fs.writeFileSync(path.join(root, 'voice_index', 'speaker_voiceprints.npz'), Buffer.from('stub'));
    fs.writeFileSync(
      path.join(root, 'voice_index', 'speaker_voiceprints_meta.json'),
      JSON.stringify({ total_clusters: 12345, total_episodes_scanned: 855 })
    );

    const r2 = await fetch(base, { method: 'GET' });
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2.ok).toBe(true);
    expect(b2.indexReady).toBe(true);
    expect(b2.meta.total_clusters).toBe(12345);
  });

  it('uses the instant voiceprint index fast path when speaker_voiceprints.npz exists', async () => {
    const base = await serveFastRescan();
    fs.writeFileSync(
      path.join(root, 'voice_profiles.json'),
      JSON.stringify({
        profiles: {
          Sav: { name: 'Sav', embedding: Array.from({ length: 192 }, () => 0.1) },
        },
      })
    );
    fs.mkdirSync(path.join(root, 'voice_index'), { recursive: true });
    fs.writeFileSync(path.join(root, 'voice_index', 'speaker_voiceprints.npz'), Buffer.from('stub'));
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'scripts', 'voiceprint_index.py'),
      [
        'import json, sys',
        'payload = {"ok": True, "mode": "instant_index", "speaker": "Sav", "elapsed_sec": 0.42, "screen_ms": 1.2, "episodes_indexed": 855, "clusters_screened": 12000, "shortlist_count": 0, "stage2_checked": 0, "matched_episodes": 0, "applied_episodes": 0, "applied_turns": 0, "matches": []}',
        'print("VOICEPRINT_SCAN_RESULT_JSON: " + json.dumps(payload))',
      ].join('\n')
    );

    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speaker: 'Sav' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.mode).toBe('instant_index');
    expect(body.episodesIndexed).toBe(855);
    expect(body.clustersScreened).toBe(12000);
    expect(body.appliedEpisodes).toBe(0);
  });
});
