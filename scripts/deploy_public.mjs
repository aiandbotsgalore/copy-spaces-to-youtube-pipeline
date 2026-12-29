#!/usr/bin/env node
/**
 * Builds the isolated public edition (`npm run build:public`), enforces the
 * zero-leak gate, and deploys `dist-public/` + `functions/` directly to Cloudflare Pages.
 */
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function captureStdout(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return res.status === 0 ? (res.stdout || '').trim() : '';
}

function buildDeployEnv() {
  const env = { ...process.env, WRANGLER_HIDE_BANNER: 'true' };
  if (!env.VITE_SENTRY_RELEASE) {
    const sha = captureStdout('git', ['rev-parse', '--short', 'HEAD']);
    if (sha) env.VITE_SENTRY_RELEASE = `spacepipe-web@${sha}`;
  }
  if (!env.SENTRY_AUTH_TOKEN) {
    const tok = captureStdout('sentry', ['auth', 'token']);
    if (tok) env.SENTRY_AUTH_TOKEN = tok;
  }
  return env;
}

const deployEnv = buildDeployEnv();

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: deployEnv,
  });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

const localWrangler = path.join(
  ROOT,
  'cloudflare',
  'search-worker',
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
);
const wranglerCmd = fs.existsSync(localWrangler) ? localWrangler : 'npx';
const wranglerArgs = fs.existsSync(localWrangler)
  ? ['pages', 'deploy', 'dist-public', '--project-name', 'spacepipe-studio', '--branch', 'main', '--commit-dirty=true']
  : ['wrangler', 'pages', 'deploy', 'dist-public', '--project-name', 'spacepipe-studio', '--branch', 'main', '--commit-dirty=true'];

const skipBuild = process.argv.includes('--skip-build');
if (!skipBuild) {
  run(process.execPath, ['scripts/build_public.mjs']);
}
run(wranglerCmd, wranglerArgs);
