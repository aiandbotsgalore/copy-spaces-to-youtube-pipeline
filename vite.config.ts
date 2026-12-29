/// <reference types="vitest" />
import './server/initBuildFlag';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { createDirectorMiddleware } from './server/directorMiddleware';
import { AUDIO_PROXY_PATH, createAudioProxy } from './server/audioProxy';
import { searchTranscriptLexical } from './server/transcriptSearchService';
import { createVoxApiMiddleware, createVoxSynthesizeHandler } from './server/voxSynthesize';
import { createScriptStudioMiddleware } from './server/scriptStudioMiddleware';
import { createOutputStatic, createSpeakerSamplesStatic } from './server/serveFile';
import {
  createAvatarAssetsMiddleware,
  createAvatarRenderHandler,
  createAvatarRendersMiddleware,
} from './server/avatarRender';
import { createVastAvatarMiddleware } from './server/vastAvatarManager';
import { createModalTranscribeHandler } from './server/modalTranscribeHandler';
import { createAscensionApiMiddleware, createGeneratedMediaMiddleware } from './server/ascensionApi';
import {
  createVoiceProfileAutoEnrollHandler,
  createVoiceProfileFastRescanHandler,
} from './server/voiceProfileAutoEnroll';
import { createEvidenceEnhancementHandler } from './server/evidenceEnhancementHandler';
import { createSiteAnalyticsMiddleware } from './server/siteAnalyticsMiddleware';

function isLoopbackAddr(addr?: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isGitHubAuthHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'github.com' ||
    h === 'api.github.com' ||
    h === 'githubusercontent.com' ||
    h.endsWith('.githubusercontent.com')
  );
}

function isAllowedFetchAssetUrl(u: URL): boolean {
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const h = u.hostname.toLowerCase();
  return isGitHubAuthHost(h) || h === 'r2.dev' || h.endsWith('.r2.dev');
}

function setupProxyMiddlewares(middlewares: any, env?: any, mode: string = 'development') {
  const allowRemote = () =>
    (env?.VITE_ALLOW_REMOTE || process.env.VITE_ALLOW_REMOTE) === '1';
  if (env) {
    if (env.HF_TOKEN && !process.env.HF_TOKEN) process.env.HF_TOKEN = env.HF_TOKEN;
    if (env.HF_BACKUP_TOKEN && !process.env.HF_BACKUP_TOKEN) process.env.HF_BACKUP_TOKEN = env.HF_BACKUP_TOKEN;
    if (env.VOXCPM_SPACE && !process.env.VOXCPM_SPACE) process.env.VOXCPM_SPACE = env.VOXCPM_SPACE;
  }
  middlewares.use('/api/admin/site-analytics', createSiteAnalyticsMiddleware(__dirname));
  // Lexical search across every transcript on disk (public/transcripts), for the Transcripts search overlay.
  middlewares.use('/api/transcripts/search', async (req: any, res: any) => {
    try {
      const host = req.headers.host || 'localhost:5000';
      const url = new URL(req.url || '', `http://${host}`);
      const q = (url.searchParams.get('q') || '').trim();
      const max = Math.min(300, Math.max(1, Number(url.searchParams.get('max')) || 120));
      const results = q.length >= 2 ? await searchTranscriptLexical(q, { maxResults: max, mode: 'lexical' }) : [];
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(results));
    } catch (err: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err?.message || 'Search failed' }));
    }
  });

  middlewares.use('/api/fetch-asset', async (req: any, res: any) => {
    if (!allowRemote() && !isLoopbackAddr(req.socket?.remoteAddress)) {
      res.statusCode = 403;
      res.end('Forbidden: loopback only');
      return;
    }
    const host = req.headers.host || 'localhost:5000';
    const parsedUrl = new URL(req.url || '', `http://${host}`);
    const targetUrl = parsedUrl.searchParams.get('url');
    if (!targetUrl) {
      res.statusCode = 400;
      res.end('Missing url query parameter');
      return;
    }
    try {
      let currentUrl = targetUrl;
      let upstreamRes: Response | null = null;
      for (let hop = 0; hop <= 5; hop++) {
        let parsedTarget: URL;
        try {
          parsedTarget = new URL(currentUrl);
        } catch {
          res.statusCode = 400;
          res.end('Invalid url query parameter');
          return;
        }
        if (!isAllowedFetchAssetUrl(parsedTarget)) {
          res.statusCode = 403;
          res.end('Forbidden: target host or protocol is not allowed');
          return;
        }
        const headers: Record<string, string> = {
          'User-Agent': 'SpacePipe-Asset-Proxy',
        };
        // Forward Authorization only to trusted GitHub hosts, never across arbitrary domains
        if (req.headers.authorization && isGitHubAuthHost(parsedTarget.hostname)) {
          headers['Authorization'] = req.headers.authorization;
        }
        const hopRes = await fetch(parsedTarget.toString(), { headers, redirect: 'manual' });
        if (hopRes.status >= 300 && hopRes.status < 400) {
          const location = hopRes.headers.get('location');
          try {
            await hopRes.body?.cancel();
          } catch {}
          if (!location) {
            res.statusCode = 502;
            res.end('Upstream redirect missing Location header');
            return;
          }
          currentUrl = new URL(location, parsedTarget).toString();
          continue;
        }
        upstreamRes = hopRes;
        break;
      }
      if (!upstreamRes) {
        res.statusCode = 502;
        res.end('Too many upstream redirects');
        return;
      }
      res.statusCode = upstreamRes.status;
      const contentType = upstreamRes.headers.get('content-type') || 'text/plain; charset=utf-8';
      res.setHeader('Content-Type', contentType);
      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (!upstreamRes.body) return res.end();
      const { Readable } = await import('node:stream');
      Readable.fromWeb(upstreamRes.body as any)
        .on('error', () => { if (!res.headersSent) res.statusCode = 502; res.destroy(); })
        .pipe(res);
    } catch (err: any) {
      res.statusCode = 500;
      res.end(err.message || 'Error proxying asset');
    }
  });

  middlewares.use('/api/upload-asset', async (req: any, res: any) => {
    if (!allowRemote() && !isLoopbackAddr(req.socket?.remoteAddress)) {
      res.statusCode = 403;
      res.end('Forbidden: loopback only');
      return;
    }
    const host = req.headers.host || 'localhost:5000';
    const parsedUrl = new URL(req.url || '', `http://${host}`);
    const owner = parsedUrl.searchParams.get('owner');
    const repo = parsedUrl.searchParams.get('repo');
    const releaseId = parsedUrl.searchParams.get('releaseId');
    const name = parsedUrl.searchParams.get('name');
    if (!owner || !repo || !releaseId || !name) {
      res.statusCode = 400;
      res.end('Missing required parameters');
      return;
    }
    if (
      !/^[A-Za-z0-9._-]+$/.test(owner) ||
      !/^[A-Za-z0-9._-]+$/.test(repo) ||
      !/^\d+$/.test(releaseId)
    ) {
      res.statusCode = 400;
      res.end('Invalid owner, repo, or releaseId parameter');
      return;
    }
    try {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: any) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on('end', async () => {
        try {
          const binaryBody = Buffer.concat(chunks);
          const uploadUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
          const headers: Record<string, string> = {
            'User-Agent': 'SpacePipe-Asset-Proxy',
            'Content-Type': req.headers['content-type'] || 'application/octet-stream',
            'Content-Length': String(binaryBody.length),
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
          };
          if (req.headers.authorization) headers['Authorization'] = req.headers.authorization;
          const upstreamRes = await fetch(uploadUrl, {
            method: 'POST',
            headers,
            body: binaryBody,
          });
          res.statusCode = upstreamRes.status;
          const respText = await upstreamRes.text();
          res.setHeader('Content-Type', 'application/json');
          res.end(respText);
        } catch (e: any) {
          res.statusCode = 500;
          res.end(e.message || 'Error proxying upload');
        }
      });
    } catch (err: any) {
      res.statusCode = 500;
      res.end(err.message || 'Error uploading asset');
    }
  });


  // VoxCPM-2 Speech Synthesis, Health & Take Management API (server/voxSynthesize.ts).
  middlewares.use(
    '/api/vox',
    createVoxApiMiddleware({
      rootDir: __dirname,
      getEnv: () => ({ ...process.env, ...loadEnv(mode, process.cwd(), ''), ...(env || {}) }),
    })
  );

  // Local disk asset & render history APIs for Avatar Studio
  middlewares.use('/api/avatar/assets', createAvatarAssetsMiddleware({ rootDir: __dirname }));
  middlewares.use('/api/avatar/renders', createAvatarRendersMiddleware({ rootDir: __dirname }));

  // Vast.ai GPU Session Manager & Lifecycle API for Avatar Studio
  middlewares.use(
    '/api/avatar/vast',
    createVastAvatarMiddleware({
      rootDir: __dirname,
      getEnv: () => ({ ...process.env, ...env }),
    })
  );

  // Neural Video Avatar & LivePortrait Render API. Request validation and
  // renderer failures live in one async handler so the UI never receives a
  // false success after a rejected FFmpeg process.
  middlewares.use('/api/avatar/render', createAvatarRenderHandler({
    rootDir: __dirname,
    getEnv: () => ({ ...process.env, ...env }),
  }));

  // Modal WhisperX + PyAnnote 3.1 Neural Cloud Transcription API
  middlewares.use('/api/transcribe/modal', createModalTranscribeHandler({
    rootDir: __dirname,
    getEnv: () => ({ ...process.env, ...env }),
  }));

  // Ascension API: Divine Action Hooks, GraphRAG Mutation, Sandboxed Exec & Kill Switch
  middlewares.use('/api/ascension', createAscensionApiMiddleware({
    rootDir: __dirname,
    getEnv: () => ({ ...process.env, ...loadEnv(mode, process.cwd(), ''), ...(env || {}) }),
  }));

  // Static Media Route for Generated Images (/api/media/generated/:filename)
  middlewares.use('/api/media/generated', createGeneratedMediaMiddleware({
    rootDir: __dirname,
  }));

  // Automated Voice Profile Enrollment & Neural Fingerprint Extraction API
  middlewares.use('/api/voice-profiles/auto-enroll', createVoiceProfileAutoEnrollHandler({
    rootDir: __dirname,
    getEnv: () => ({ ...process.env, ...loadEnv(mode, process.cwd(), ''), ...(env || {}) }),
  }));
  middlewares.use('/api/voice-profiles/fast-rescan', createVoiceProfileFastRescanHandler({
    rootDir: __dirname,
    getEnv: () => ({ ...process.env, ...loadEnv(mode, process.cwd(), ''), ...(env || {}) }),
  }));

  // Cloud-Independent Selective Evidence Enhancement API proxy (ZeroGPU / Modal)
  middlewares.use('/api/evidence/enhance', createEvidenceEnhancementHandler({
    rootDir: __dirname,
    getEnv: () => ({ ...process.env, ...loadEnv(mode, process.cwd(), ''), ...(env || {}) }),
  }));

  // Local Dev Overlap Separation via scripts/fix_overlap_gemini.py (loopback-only)
  middlewares.use('/api/fix-overlap', async (req: any, res: any) => {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }
    if (!allowRemote() && !isLoopbackAddr(req.socket?.remoteAddress)) {
      res.statusCode = 403;
      return res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
    }
    if (req.method !== 'POST') {
      res.statusCode = 405;
      return res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const audioUrl = String(body?.audioUrl || '').trim();
      const startSec = Number(body?.startSec);
      const endSec = Number(body?.endSec);
      const padSec = Math.min(10, Math.max(0, Number.isFinite(Number(body?.padSec)) ? Number(body.padSec) : 2.5));
      const episodeDurationSec = Number(body?.episodeDurationSec);

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(audioUrl);
      } catch {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'Invalid audioUrl' }));
      }
      if (!isAllowedFetchAssetUrl(parsedUrl)) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ ok: false, error: 'Disallowed audio host' }));
      }
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || endSec - startSec > 90) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'Invalid startSec / endSec range (max 90s)' }));
      }

      const fs = await import('node:fs');
      const os = await import('node:os');
      const { spawn } = await import('node:child_process');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp_dev_overlap_'));
      const outJsonPath = path.join(tmpDir, 'out.json');
      const ctxJsonPath = path.join(tmpDir, 'ctx.json');
      fs.writeFileSync(ctxJsonPath, JSON.stringify({
        contextBefore: Array.isArray(body?.contextBefore) ? body.contextBefore : [],
        contextAfter: Array.isArray(body?.contextAfter) ? body.contextAfter : [],
        speakerHints: Array.isArray(body?.speakerHints)
          ? body.speakerHints.filter((h: unknown) => typeof h === 'string').slice(0, 12)
          : [],
      }), 'utf-8');

      const args = [
        '-u',
        path.join(__dirname, 'scripts', 'fix_overlap_gemini.py'),
        '--audio-url', audioUrl,
        '--start', String(startSec),
        '--end', String(endSec),
        '--pad', String(padSec),
        '--context-json', ctxJsonPath,
        '--json-out', outJsonPath,
      ];
      if (Number.isFinite(episodeDurationSec) && episodeDurationSec > 60) {
        args.push('--duration', String(episodeDurationSec));
      }

      const pyExe = process.platform === 'win32' ? 'python' : 'python3';
      const mergedEnv = { ...process.env, ...loadEnv(mode, process.cwd(), ''), ...(env || {}) };
      const resultJson: string = await new Promise((resolve, reject) => {
        const proc = spawn(pyExe, args, { cwd: __dirname, env: mergedEnv, windowsHide: true });
        let stderr = '';
        let stdout = '';
        const timer = setTimeout(() => {
          try { proc.kill(); } catch {}
          reject(new Error('Local overlap separation timed out after 110s'));
        }, 110_000);
        proc.stdout.on('data', d => { stdout += d.toString(); });
        proc.stderr.on('data', d => { stderr += d.toString(); });
        proc.on('error', err => { clearTimeout(timer); reject(err); });
        proc.on('close', code => {
          clearTimeout(timer);
          if (code === 0 && fs.existsSync(outJsonPath)) {
            resolve(fs.readFileSync(outJsonPath, 'utf-8'));
          } else {
            const lines = (stderr || stdout || `Exited with code ${code}`)
              .split(/\r?\n/)
              .map(l => l.trim())
              .filter(Boolean);
            const cleanErr = lines[lines.length - 1] || `Exited with code ${code}`;
            reject(new Error(cleanErr.slice(0, 320)));
          }
        });
      });

      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(resultJson);
    } catch (err: any) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: false, error: err?.message || 'Overlap fix failed' }));
    }
  });

  // Loopback-only local transcript save so localhost refreshes reflect saved edits too
  middlewares.use('/api/save-local-transcript', async (req: any, res: any) => {
    if (!allowRemote() && !isLoopbackAddr(req.socket?.remoteAddress)) {
      res.statusCode = 403;
      return res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
    }
    if (req.method !== 'POST') {
      res.statusCode = 405;
      return res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    }
    try {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > 25 * 1024 * 1024) {
          res.statusCode = 413;
          return res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
        }
        chunks.push(buf);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const releaseTag = String(body?.releaseTag || '').trim();
      const jsonText = typeof body?.jsonText === 'string' ? body.jsonText : '';
      if (!releaseTag || !/^[A-Za-z0-9._-]+$/.test(releaseTag) || !jsonText) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'Invalid releaseTag or jsonText' }));
      }
      JSON.parse(jsonText);
      const fs = await import('node:fs');
      const targetPath = path.join(__dirname, 'public', 'transcripts', 'episodes', `${releaseTag}.json`);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, jsonText, 'utf-8');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: true, path: targetPath }));
    } catch (err: any) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: false, error: err?.message || 'Failed to save local transcript' }));
    }
  });
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const isPublicBuild =
    mode === 'public' ||
    env.VITE_PUBLIC_BUILD === '1' ||
    process.env.VITE_PUBLIC_BUILD === '1';
  // AI Prompt Director API. Reads .env.local per request (server-side only; the key never reaches the client bundle).
  const director = createDirectorMiddleware({ getEnv: () => loadEnv(mode, process.cwd(), '') });
  const audioProxy = createAudioProxy({ allowRemote: () => loadEnv(mode, process.cwd(), '').DIRECTOR_ALLOW_REMOTE === '1' });
  // Script Studio API (server/scriptStudioMiddleware.ts). State lives in .spacepipe-studio/ (watch-ignored).
  // Created only when a dev or preview server starts (not for builds or tests), because creating it marks
  // runs left 'running' by a previous server as 'interrupted'.
  let scriptStudioInstance: ReturnType<typeof createScriptStudioMiddleware> | null = null;
  const scriptStudio = (req: any, res: any) => {
    scriptStudioInstance ??= createScriptStudioMiddleware({ root: __dirname, getEnv: () => ({ ...process.env, ...loadEnv(mode, process.cwd(), '') }) });
    return scriptStudioInstance(req, res);
  };
  const hmrEnabled = (env.VITE_HMR || process.env.VITE_HMR) === '1';
  const sentryAuthToken = (env.SENTRY_AUTH_TOKEN || process.env.SENTRY_AUTH_TOKEN || '').trim();
  const enableSentrySourcemaps = isPublicBuild && Boolean(sentryAuthToken);
  return {
    base: './',
    define: {
      __PUBLIC_BUILD__: JSON.stringify(isPublicBuild),
    },
    server: {
      port: 5000,
      strictPort: true,
      host: env.VITE_ALLOW_REMOTE === '1' || process.env.VITE_ALLOW_REMOTE === '1' ? '0.0.0.0' : '127.0.0.1',
      allowedHosts: true,
      // Keep live HMR auto-reload and reload WebSocket off by default so background scripts,
      // builds, server restarts, or file edits never force-refresh the browser and interrupt
      // audio playback. Opt in with VITE_HMR=1 when actively live-editing UI styles.
      hmr: hmrEnabled,
      ...(hmrEnabled ? {} : { ws: false as const }),
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      },
      // The app's own writes (Script Studio state, Vox takes, data/audit logs, public assets)
      // must never trigger HMR or a server restart. Also ignore large asset, transcript, planning,
      // agent, and build directories so the watcher doesn't bloat RAM or exhaust Windows handles.
      watch: {
        ignored: [
          '**/.git/**',
          '**/.github/**',
          '**/.spacepipe-studio/**',
          '**/.spacepipe-studio-backups/**',
          '**/.wrangler/**',
          '**/public/**',
          '**/public-demo/**',
          '**/data/**',
          '**/functions/**',
          '**/voice_index/**',
          '**/clips.xml',
          '**/podcast.xml',
          '**/podcast_archive.xml',
          '**/batch_queue.txt',
          '**/AGENTS.md',
          '**/scripts/**',
          '**/tests/**',
          '**/e2e/**',
          '**/test-results/**',
          '**/spaces/**',
          '**/cloudflare/**',
          '**/.agent/**',
          '**/.agents/**',
          '**/.opencode/**',
          '**/.planning/**',
          '**/.cache/**',
          '**/.gemini/**',
          '**/.devcontainer/**',
          '**/.pytest_cache/**',
          '**/.freebuff/**',
          '**/__pycache__/**',
          '**/dist/**',
          '**/dist-public/**',
          '**/docs/**',
          '**/prompts/**',
          '**/scratch/**',
          '**/work/**',
          '**/workers/**',
          '**/temp_check/**',
          '**/temp_kaggle_error/**',
          '**/pretrained_models/**',
          '**/Reaper-MCP-main/**',
          '**/THE_PAPER_TRAIL_*/**',
          '**/GEMINI4_*/**',
          '**/attached_assets/**',
          '**/best_saved_clips/**',
          '**/batches/**',
          '**/diagnostics/**',
          '**/papertrail_archival_audio_ordered/**',
          '**/speaker_samples/**',
          '**/special_clips/**',
          '**/social_shorts/**',
          '**/real_avatar_output/**',
          '**/output_transcripts/**',
          '**/transcripts/**',
          '**/logan_mentions/**',
          '**/samples/**',
          '**/kaggle_logs/**',
          '**/echomimic/**',
          '**/*.wav',
          '**/*.mp3',
          '**/*.m4a',
          '**/*.mp4',
          '**/*.pyc',
          '**/*.log',
          '**/*.tmp',
          '**/*.bak',
          '**/*.db',
          '**/*.sqlite*',
        ],
      },
    },
    preview: {
      host: env.VITE_ALLOW_REMOTE === '1' || process.env.VITE_ALLOW_REMOTE === '1' ? '0.0.0.0' : '127.0.0.1',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      },
    },
    optimizeDeps: {
      entries: ['index.html'],
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        '@tanstack/react-query',
        '@tanstack/react-virtual',
        'lucide-react',
        'fflate',
        'hls.js',
        'zod',
      ],
      exclude: ['@sqlite.org/sqlite-wasm'],
    },
    worker: {
      format: 'es',
    },
    plugins: [
      ...(isPublicBuild
        ? [
            {
              name: 'public-build-module-swap',
              enforce: 'pre' as const,
              resolveId(source: string) {
                const clean = source.replace(/\\/g, '/').replace(/\.(ts|tsx)$/, '');
                if (/(?:^|\/)speakerDirectory$/.test(clean)) {
                  return path.resolve(__dirname, 'utils/speakerDirectory.public.ts');
                }
                if (/(?:^|\/)masterClipsSeed$/.test(clean)) {
                  return path.resolve(__dirname, 'utils/masterClipsSeed.public.ts');
                }
                if (/(?:^|\/)copilotExecutor$/.test(clean)) {
                  return path.resolve(__dirname, 'utils/copilotExecutor.public.ts');
                }
                if (/(?:^|\/)montageEditorial$/.test(clean)) {
                  return path.resolve(__dirname, 'config/montageEditorial.public.ts');
                }
                if (/(?:^|\/)directorProfile$/.test(clean)) {
                  return path.resolve(__dirname, 'utils/directorProfile.public.ts');
                }
                if (/(?:^|\/)montageClipSources$/.test(clean)) {
                  return path.resolve(__dirname, 'utils/montageClipSources.public.ts');
                }
                return null;
              },
            },
          ]
        : []),
      react(),
      tailwindcss(),
      ...(!hmrEnabled
        ? [
            {
              name: 'disable-vite-auto-reload-client',
              configureServer(server: any) {
                const NOOP_CLIENT = `
globalThis.__PUBLIC_BUILD__ = ${JSON.stringify(isPublicBuild)};
const sheetsMap = new Map();
if (typeof document !== 'undefined') {
  document.querySelectorAll('style[data-vite-dev-id]').forEach((el) => {
    sheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
}
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (!url || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
export class ErrorOverlay extends HTMLElement {}
`;
                server.middlewares.use((req: any, res: any, next: any) => {
                  const rawUrl = (req.url || '').split('?')[0];
                  if (rawUrl === '/@vite/client') {
                    res.statusCode = 200;
                    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.end(NOOP_CLIENT);
                    return;
                  }
                  next();
                });
              },
            },
          ]
        : []),
      {
        name: 'github-asset-proxy',
        configureServer(server) {
          setupProxyMiddlewares(server.middlewares, env, mode);
        },
        configurePreviewServer(server) {
          setupProxyMiddlewares(server.middlewares, env, mode);
        },
      },
      {
        name: 'montage-director',
        configureServer(server) {
          const speakersProxy = (req: any, res: any, next: any) => {
            req.url = `/speakers${req.url || ''}`;
            return director(req, res, next);
          };
          server.middlewares.use('/api/montage/direct', director);
          server.middlewares.use('/api/speakers', speakersProxy);
          server.middlewares.use(AUDIO_PROXY_PATH, audioProxy);
          server.middlewares.use('/api/script', scriptStudio);
          // public/output is watch-ignored, so files written while the server runs (Vox takes) are served from disk here.
          server.middlewares.use('/output', createOutputStatic(__dirname));
          server.middlewares.use('/speaker_samples', createSpeakerSamplesStatic(__dirname));
        },
        configurePreviewServer(server) {
          const speakersProxy = (req: any, res: any, next: any) => {
            req.url = `/speakers${req.url || ''}`;
            return director(req, res, next);
          };
          server.middlewares.use('/api/montage/direct', director);
          server.middlewares.use('/api/speakers', speakersProxy);
          server.middlewares.use(AUDIO_PROXY_PATH, audioProxy);
          server.middlewares.use('/api/script', scriptStudio);
          // public/output is watch-ignored, so files written while the server runs (Vox takes) are served from disk here.
          server.middlewares.use('/output', createOutputStatic(__dirname));
          server.middlewares.use('/speaker_samples', createSpeakerSamplesStatic(__dirname));
        },
      },
      ...(enableSentrySourcemaps
        ? [
            sentryVitePlugin({
              org: env.SENTRY_ORG || process.env.SENTRY_ORG || 'spacepipe',
              project: env.SENTRY_PROJECT || process.env.SENTRY_PROJECT || 'spacepipe-web',
              authToken: sentryAuthToken,
              sourcemaps: {
                filesToDeleteAfterUpload: ['./dist-public/assets/**/*.map'],
              },
              telemetry: false,
            }),
          ]
        : []),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      outDir: isPublicBuild ? 'dist-public' : 'dist',
      copyPublicDir: false,
      emptyOutDir: isPublicBuild,
      sourcemap: enableSentrySourcemaps ? 'hidden' : false,
      chunkSizeWarningLimit: 600,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom'],
            'vendor-icons': ['lucide-react'],
          }
        }
      }
    },
    test: {
      testTimeout: 25000,
      hookTimeout: 25000,
    }
  };
});
