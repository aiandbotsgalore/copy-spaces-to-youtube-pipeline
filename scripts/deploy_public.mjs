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

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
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
