#!/usr/bin/env node
/**
 * One-click local helper using GitHub's official App Manifest Flow to:
 *   1. Pre-fill and create the "SpacePipe Studio" GitHub App inside the SpacePipe org
 *   2. Automatically capture its Client ID, Client Secret, and Slug via GitHub's conversion API
 *   3. Upload them directly as encrypted Cloudflare Pages secrets on `spacepipe-studio`
 *   4. Verify `https://spacepipe-studio.pages.dev/api/auth/github/status` is live (`configured: true`)
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 5055;
const ORG = 'SpacePipe';
const PAGES_PROJECT = 'spacepipe-studio';
const SITE_ORIGIN = 'https://spacepipe.app';
const PREVIEW_ORIGIN = 'https://spacepipe-studio.pages.dev';

const csrfState = crypto.randomBytes(24).toString('hex');

const manifest = {
  name: 'SpacePipe Studio',
  url: SITE_ORIGIN,
  description: 'Repository-scoped GitHub App for SpacePipe Studio audio & podcast archiving pipelines.',
  redirect_url: `http://127.0.0.1:${PORT}/callback`,
  callback_urls: [
    `${SITE_ORIGIN}/api/auth/github/callback`,
    `${PREVIEW_ORIGIN}/api/auth/github/callback`,
  ],
  request_oauth_on_install: true,
  public: true,
  hook_attributes: {
    url: `${PREVIEW_ORIGIN}/api/auth/github/status`,
    active: false,
  },
  default_permissions: {
    actions: 'write',
    contents: 'write',
    metadata: 'read',
    pages: 'write',
    workflows: 'write',
  },
  default_events: [],
};

function loadEnvFileVars(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  const content = fs.readFileSync(filePath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (key && val) vars[key] = val;
  }
  return vars;
}

function getWranglerEnv() {
  const dotEnv = loadEnvFileVars(path.join(ROOT, '.env'));
  const dotEnvLocal = loadEnvFileVars(path.join(ROOT, '.env.local'));
  return {
    ...dotEnv,
    ...dotEnvLocal,
    ...process.env,
    WRANGLER_HIDE_BANNER: 'true',
  };
}

function getWranglerInvocation() {
  const localWrangler = path.join(
    ROOT,
    'cloudflare',
    'search-worker',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  );
  if (fs.existsSync(localWrangler)) {
    return { cmd: localWrangler, baseArgs: [] };
  }
  return { cmd: 'npx', baseArgs: ['wrangler'] };
}

function uploadSecretsToCloudflare(secretsObj) {
  const tmpFile = path.join(os.tmpdir(), `sp_cf_secrets_${crypto.randomBytes(8).toString('hex')}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify(secretsObj), { encoding: 'utf-8', mode: 0o600 });
  try {
    const { cmd, baseArgs } = getWranglerInvocation();
    const res = spawnSync(
      cmd,
      [...baseArgs, 'pages', 'secret', 'bulk', tmpFile, '--project-name', PAGES_PROJECT],
      {
        cwd: ROOT,
        encoding: 'utf-8',
        shell: process.platform === 'win32',
        env: getWranglerEnv(),
      }
    );
    if (res.status !== 0) {
      throw new Error(`wrangler pages secret bulk failed: ${res.stderr || res.stdout || `exit ${res.status}`}`);
    }
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

function redeployPagesIfNeeded() {
  const { cmd, baseArgs } = getWranglerInvocation();
  const res = spawnSync(
    cmd,
    [
      ...baseArgs,
      'pages',
      'deploy',
      'dist-public',
      '--project-name',
      PAGES_PROJECT,
      '--branch',
      'main',
      '--commit-dirty=true',
    ],
    {
      cwd: ROOT,
      encoding: 'utf-8',
      shell: process.platform === 'win32',
      env: getWranglerEnv(),
    }
  );
  if (res.status !== 0) {
    throw new Error(`wrangler pages deploy failed: ${res.stderr || res.stdout || `exit ${res.status}`}`);
  }
}

async function checkLiveAuthStatus() {
  for (const origin of [SITE_ORIGIN, PREVIEW_ORIGIN]) {
    try {
      const r = await fetch(`${origin}/api/auth/github/status`, { cache: 'no-store' });
      if (r.ok) return await r.json();
    } catch {}
  }
  return null;
}

function renderPage(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#020617; color:#e2e8f0; font-family:system-ui,-apple-system,sans-serif; padding:24px; }
    .card { max-width:520px; width:100%; background:#0f172a; border:1px solid #1e293b; border-radius:16px; padding:28px; box-shadow:0 24px 60px rgba(0,0,0,0.45); }
    h1 { margin:0 0 8px; font-size:20px; color:#fff; }
    p { margin:0 0 16px; font-size:14px; line-height:1.55; color:#94a3b8; }
    .btn { display:inline-block; width:100%; box-sizing:border-box; text-align:center; padding:12px 18px; border-radius:10px; border:none; background:#4f46e5; color:#fff; font-size:14px; font-weight:600; cursor:pointer; text-decoration:none; }
    .btn:hover { background:#6366f1; }
    .ok { color:#34d399; font-weight:600; }
    .err { color:#fb7185; font-weight:600; }
    ul { margin:0 0 20px; padding-left:18px; font-size:13px; color:#cbd5e1; line-height:1.65; }
    code { background:#1e293b; padding:2px 6px; border-radius:5px; font-size:12px; color:#c7d2fe; }
  </style>
</head>
<body>
  <div class="card">${bodyHtml}</div>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/') {
    const escapedManifest = JSON.stringify(manifest)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      renderPage(
        'Set Up SpacePipe Studio GitHub App',
        `<h1>1-Click GitHub App Setup (SpacePipe)</h1>
        <p>Click the button below to open GitHub with every setting already filled in for <strong>SpacePipe Studio</strong> under <code>${ORG}</code>.</p>
        <ul>
          <li>Callback URL: <code>${SITE_ORIGIN}/api/auth/github/callback</code></li>
          <li>Scoped repository permissions: Actions, Contents, Metadata, Pages, Workflows</li>
          <li>Secrets are uploaded directly to Cloudflare Pages—nothing to copy or paste.</li>
        </ul>
        <form action="https://github.com/organizations/${ORG}/settings/apps/new?state=${csrfState}" method="post">
          <input type="hidden" name="manifest" value="${escapedManifest}" />
          <button type="submit" class="btn">Create SpacePipe Studio App on GitHub &rarr;</button>
        </form>`
      )
    );
    return;
  }

  if (url.pathname === '/callback') {
    const code = (url.searchParams.get('code') || '').trim();
    const state = (url.searchParams.get('state') || '').trim();

    if (!code || state !== csrfState) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderPage(
          'Setup Failed',
          `<h1 class="err">Invalid or expired setup state</h1>
          <p>Go back to <a href="/" style="color:#818cf8">the start page</a> and click the button again.</p>`
        )
      );
      return;
    }

    try {
      console.log('[github-app-setup] Exchanging manifest code with GitHub...');
      const convRes = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'SpacePipe-Studio-Setup',
        },
      });
      const convJson = await convRes.json();
      if (!convRes.ok || !convJson.client_id || !convJson.client_secret) {
        throw new Error(convJson.message || `GitHub manifest conversion failed (HTTP ${convRes.status})`);
      }

      const slug = convJson.slug || 'spacepipe-studio';
      console.log(`[github-app-setup] Created GitHub App "${convJson.name}" (slug: ${slug}, id: ${convJson.id}).`);
      const secretPayload = {
        GITHUB_APP_CLIENT_ID: convJson.client_id,
        GITHUB_APP_CLIENT_SECRET: convJson.client_secret,
        GITHUB_APP_SLUG: slug,
      };
      const backupFile = path.join(ROOT, '.github_app_secrets.local');
      fs.writeFileSync(backupFile, JSON.stringify(secretPayload, null, 2), { encoding: 'utf-8', mode: 0o600 });

      console.log('[github-app-setup] Uploading encrypted secrets to Cloudflare Pages...');
      uploadSecretsToCloudflare(secretPayload);
      try {
        fs.unlinkSync(backupFile);
      } catch {}

      let status = await checkLiveAuthStatus();
      if (!status?.configured) {
        console.log('[github-app-setup] Redeploying Cloudflare Pages so new secrets bind immediately...');
        redeployPagesIfNeeded();
        status = await checkLiveAuthStatus();
      }

      console.log(`[github-app-setup] Live status check: ${JSON.stringify(status)}`);
      console.log(`GITHUB_APP_SETUP_COMPLETE slug=${slug} configured=${Boolean(status?.configured)}`);

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderPage(
          'GitHub Sign-In Ready!',
          `<h1 class="ok">1-Click GitHub Sign-In Is Live!</h1>
          <p>Created <strong>${convJson.name}</strong> under <code>${ORG}</code> and automatically uploaded its Client ID &amp; Client Secret into Cloudflare Pages.</p>
          <p>Live status check: <code>configured: ${Boolean(status?.configured)}</code> · App slug: <code>${slug}</code></p>
          <a class="btn" href="${SITE_ORIGIN}/#github">Test Sign in with GitHub Now &rarr;</a>`
        )
      );

      setTimeout(() => {
        server.close(() => process.exit(0));
      }, 2000);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[github-app-setup] Error:', msg);
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderPage(
          'Setup Error',
          `<h1 class="err">Could not finish setup</h1><p>${msg}</p>`
        )
      );
      return;
    }
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`GITHUB_APP_SETUP_READY http://127.0.0.1:${PORT}`);
});
