import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';

export interface EvidenceEnhanceHandlerDeps {
  rootDir: string;
  getEnv: () => Record<string, string | undefined>;
}

/**
 * Thin Studio proxy for Selective Evidence Enhancement (/api/evidence/enhance).
 * All heavy ML executes strictly in the cloud (Modal web endpoint or staged ZeroGPU);
 * this handler simply forwards requests to scripts/evidence_enhancement.py (or directly
 * to SPACEPIPE_ENHANCE_API_URL) and returns cached or fresh JSON audit records.
 */
export function createEvidenceEnhancementHandler(deps: EvidenceEnhanceHandlerDeps) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Method not allowed; use POST' }));
      return;
    }

    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        res.statusCode = 413;
        res.end(JSON.stringify({ error: 'Payload too large' }));
        return;
      }
    }

    let body: Record<string, any>;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }

    const audioUrl = String(body.audioUrl || body.audio_url || '').trim();
    const episodeTag = String(body.episodeTag || body.episode_tag || '').trim();
    const startSec = Number(body.startSec ?? body.start_sec ?? 0);
    const endSec = Number(body.endSec ?? body.end_sec ?? 0);
    const contextPadSec = Number(body.contextPadSec ?? body.context_pad_sec ?? 15);
    const forceRefresh = Boolean(body.forceRefresh ?? body.force_refresh ?? false);
    const originalSegments = Array.isArray(body.originalSegments || body.original_segments)
      ? (body.originalSegments || body.original_segments)
      : [];

    if (!audioUrl || !Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'audioUrl and valid startSec < endSec are required' }));
      return;
    }

    const env = deps.getEnv();
    const scriptPath = path.resolve(deps.rootDir, 'scripts', 'evidence_enhancement.py');
    if (!fs.existsSync(scriptPath)) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'evidence_enhancement.py not found' }));
      return;
    }

    const pyCode = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.resolve(deps.rootDir, 'scripts'))})`,
      'import evidence_enhancement as enh',
      'payload = json.loads(sys.stdin.read())',
      'out = enh.call_cloud_enhance_passage(',
      '    episode_tag=payload["episode_tag"],',
      '    audio_url=payload["audio_url"],',
      '    start_sec=payload["start_sec"],',
      '    end_sec=payload["end_sec"],',
      '    original_segments=payload.get("original_segments") or [],',
      '    context_pad_sec=payload.get("context_pad_sec", 15.0),',
      '    force_refresh=bool(payload.get("force_refresh", False)),',
      ')',
      'print(json.dumps(out))',
    ].join('\n');

    const child = spawn(env.PYTHON_BIN || 'python', ['-c', pyCode], {
      cwd: deps.rootDir,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.stdin.write(JSON.stringify({
      episode_tag: episodeTag,
      audio_url: audioUrl,
      start_sec: startSec,
      end_sec: endSec,
      context_pad_sec: contextPadSec,
      force_refresh: forceRefresh,
      original_segments: originalSegments,
    }));
    child.stdin.end();

    child.on('close', code => {
      res.setHeader('Content-Type', 'application/json');
      if (code !== 0) {
        res.statusCode = 502;
        res.end(JSON.stringify({ error: stderr.trim() || `Cloud enhancement exited with code ${code}` }));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        res.statusCode = parsed.error ? 502 : 200;
        res.end(JSON.stringify(parsed));
      } catch {
        res.statusCode = 502;
        res.end(JSON.stringify({ error: 'Malformed JSON from cloud enhancement service', raw: stdout.slice(0, 400) }));
      }
    });
  };
}
