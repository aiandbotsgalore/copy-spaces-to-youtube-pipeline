import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createVoxApiMiddleware } from '../server/voxSynthesize';
import { createOutputStatic } from '../server/serveFile';
import dotenv from 'dotenv';

// Load .env.local
const envLocalPath = path.resolve(process.cwd(), '.env.local');
const envConfig = dotenv.parse(fs.readFileSync(envLocalPath));
const env = { ...process.env, ...envConfig };

async function run() {
  const voxMiddleware = createVoxApiMiddleware({
    rootDir: process.cwd(),
    getEnv: () => env,
  });
  const outputStatic = createOutputStatic(process.cwd());

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/api/vox')) {
      voxMiddleware(req, res, () => {
        res.statusCode = 404;
        res.end('Not found');
      });
    } else if (url.startsWith('/output/')) {
      req.url = url.replace(/^\/output/, '');
      outputStatic(req, res, () => {
        res.statusCode = 404;
        res.end('Not found');
      });
    } else {
      res.statusCode = 404;
      res.end('Not found');
    }
  });

  await new Promise<void>(resolve => server.listen(5099, '127.0.0.1', () => resolve()));
  const base = 'http://127.0.0.1:5099';
  console.log('[*] Testing /api/vox & /output endpoints on', base);

  try {
    // 1. Health
    const hRes = await fetch(base + '/api/vox/health');
    const hData = await hRes.json();
    console.log('[1] Health status:', hData.status, '| display:', hData.displayStatus, '| spaceId:', hData.spaceId, '| hardware:', hData.hardware);

    // 2. Speakers
    const sRes = await fetch(base + '/api/vox/speakers');
    const sData = await sRes.json();
    const logan = sData.speakers.find((s: any) => s.name === 'Logan');
    console.log('[2] Enrolled speakers:', sData.speakers.length, '| Logan sample:', logan?.filename, '| duration:', logan?.duration);

    // 3. Takes before
    const tRes1 = await fetch(base + '/api/vox/takes');
    const tData1 = await tRes1.json();
    console.log('[3] Persisted takes count:', tData1.takes.length);

    // 4. Live Synthesis Call
    console.log('[4] Calling POST /api/vox/synthesize for Logan...');
    const startTime = Date.now();
    const synthRes = await fetch(base + '/api/vox/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        speaker: 'Logan',
        text: 'This is a live end-to-end verification take for Vox Studio.',
        settings: {
          diffusionSteps: 15,
          temperature: 2.0,
        },
      }),
    });

    const elapsed = Math.round((Date.now() - startTime) / 100) / 10;
    if (!synthRes.ok) {
      const errText = await synthRes.text();
      throw new Error(`Synthesis HTTP ${synthRes.status}: ${errText}`);
    }
    const synthData = await synthRes.json();
    console.log('[4] Synthesis succeeded in', elapsed, 's!');
    console.log('    - Audio URL:', synthData.audioUrl);
    console.log('    - Duration:', synthData.duration, 's');
    console.log('    - Format:', synthData.format);
    console.log('    - Sample Rate:', synthData.sampleRate, 'Hz');
    console.log('    - Server elapsedSec:', synthData.elapsedSec, 's');

    // 5. Verify file exists on disk
    const outFull = path.resolve(process.cwd(), 'public', 'output', 'vox', synthData.filename);
    const exists = fs.existsSync(outFull);
    const size = exists ? fs.statSync(outFull).size : 0;
    console.log('[5] File on disk:', outFull, '| exists:', exists, '| size:', size, 'bytes');

    // 6. Verify takes list includes this take
    const tRes2 = await fetch(base + '/api/vox/takes');
    const tData2 = await tRes2.json();
    const found = tData2.takes.find((t: any) => t.id === synthData.filename.replace(/\.[^.]+$/, ''));
    console.log('[6] Listed in /api/vox/takes:', Boolean(found));

    // 7. Verify serving via /output/vox/...
    const audioRes = await fetch(base + synthData.audioUrl);
    const audioBuf = await audioRes.arrayBuffer();
    console.log('[7] Served via', synthData.audioUrl, '| HTTP:', audioRes.status, '| Content-Type:', audioRes.headers.get('content-type'), '| bytes:', audioBuf.byteLength);
  } finally {
    server.close();
  }
}

run().catch(err => {
  console.error('[!] Error during live verification:', err);
  process.exit(1);
});
