/// <reference types="vitest" />
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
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
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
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
  return {
    base: './',
    server: {
      port: 5000,
      host: env.VITE_ALLOW_REMOTE === '1' || process.env.VITE_ALLOW_REMOTE === '1' ? '0.0.0.0' : '127.0.0.1',
      allowedHosts: true,
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      },
      // The app's own writes (Script Studio state, Vox takes) must never trigger HMR or a server restart.
      // Additionally ignore large asset, transcript, planning, agent, and build directories so the watcher doesn't exhaust Windows handles.
      watch: {
        ignored: [
          '**/.git/**',
          '**/.github/**',
          '**/.spacepipe-studio/**',
          '**/.spacepipe-studio-backups/**',
          '**/public/output/**',
          '**/public/transcripts/**',
          '**/public/clips/**',
          '**/public/pipeline_health.json',
          '**/public/*.xml',
          '**/clips.xml',
          '**/podcast.xml',
          '**/podcast_archive.xml',
          '**/batch_queue.txt',
          '**/AGENTS.md',
          '**/scripts/**',
          '**/tests/**',
          '**/spaces/**',
          '**/cloudflare/**',
          '**/.agents/**',
          '**/.planning/**',
          '**/.cache/**',
          '**/.gemini/**',
          '**/.devcontainer/**',
          '**/.pytest_cache/**',
          '**/.freebuff/**',
          '**/dist/**',
          '**/docs/**',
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
      exclude: ['@sqlite.org/sqlite-wasm'],
    },
    worker: {
      format: 'es',
    },
    plugins: [
      react(),
      tailwindcss(),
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
      }
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      }
    },
    build: {
      copyPublicDir: false,
      emptyOutDir: false,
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
