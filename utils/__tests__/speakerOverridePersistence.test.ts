import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDirectorMiddleware } from '../../server/directorMiddleware';

describe('directorMiddleware permanent human speaker lock & audit log', () => {
  const origCwd = process.cwd();
  let tmpDir = '';
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      const s = server;
      server = null;
      await new Promise<void>(r => s.close(() => r()));
    }
    process.chdir(origCwd);
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists /api/speakers/relabel to speaker_overrides.json, locks episode JSON, and logs to audit JSONL', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-spk-lock-'));
    const txDir = path.join(tmpDir, 'public', 'transcripts');
    const epDir = path.join(txDir, 'episodes');
    fs.mkdirSync(epDir, { recursive: true });

    const epTag = '20261208_testLockEp';
    fs.writeFileSync(
      path.join(epDir, `${epTag}.json`),
      JSON.stringify({
        release_tag: epTag,
        title: 'Lock Test',
        speakers: ['Speaker 1', 'Speaker 2'],
        segments: [
          { start: 1.0, end: 4.0, speaker: 'Speaker 1', text: 'Hello' },
          { start: 5.0, end: 9.0, speaker: 'Speaker 2', text: 'World' },
        ],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(txDir, 'transcripts_summary_index.json'),
      JSON.stringify([{ release_tag: epTag, title: 'Lock Test', speakers: ['Speaker 1', 'Speaker 2'] }]),
      'utf8'
    );

    process.chdir(tmpDir);
    const mw = createDirectorMiddleware({ getEnv: () => ({}) });
    server = http.createServer((req, res) => void mw(req, res));
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    // 1. Cluster rename: Speaker 1 -> Angela
    const r1 = await fetch(`http://127.0.0.1:${port}/api/speakers/relabel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episodeId: epTag, rawSpeaker: 'Speaker 1', resolvedName: 'Angela', scope: 'cluster' }),
    });
    expect(r1.status).toBe(200);

    // 2. Single-turn rename by startSec: turn at 5.0s -> Logan
    const r2 = await fetch(`http://127.0.0.1:${port}/api/speakers/relabel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episodeId: epTag, rawSpeaker: 'Speaker 2', resolvedName: 'Logan', scope: 'segment', startSec: 5.0, endSec: 9.0 }),
    });
    expect(r2.status).toBe(200);

    const overrides = JSON.parse(fs.readFileSync(path.join(txDir, 'speaker_overrides.json'), 'utf8'));
    expect(overrides.episodes[epTag].clusters['Speaker 1']).toBe('Angela');
    expect(overrides.episodes[epTag].segments['1']).toBe('Logan');
    expect(overrides.episodes[epTag].timestamps).toEqual([{ start: 5, end: 9, speaker: 'Logan' }]);

    const savedEp = JSON.parse(fs.readFileSync(path.join(epDir, `${epTag}.json`), 'utf8'));
    expect(savedEp.segments[0].speaker).toBe('Angela');
    expect(savedEp.segments[0].speaker_verified).toBe(true);
    expect(savedEp.segments[0].attribution.method).toBe('human_verified');
    expect(savedEp.segments[1].speaker).toBe('Logan');
    expect(savedEp.segments[1].speaker_verified).toBe(true);

    const auditLines = fs
      .readFileSync(path.join(txDir, 'speaker_label_audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(auditLines).toHaveLength(2);
    expect(auditLines[0].action).toBe('human_lock');
    expect(auditLines[0].new_speaker).toBe('Angela');
    expect(auditLines[1].new_speaker).toBe('Logan');
  });
});
