#!/usr/bin/env node
/**
 * Builds the clean, isolated public website into `dist-public/`:
 *   1. Ensures `public-demo/` exists (generates sample Demo Spaces if needed)
 *   2. Compiles Vite with `--mode public` (`__PUBLIC_BUILD__ = true`)
 *   3. Copies `public-demo/` static assets into `dist-public/`
 *   4. Runs `scripts/verify_public_build_clean.mjs` to block any personal data leak
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DEMO = path.join(ROOT, 'public-demo');
const DIST_PUBLIC = path.join(ROOT, 'dist-public');

function runStep(label, cmd, args, extraEnv = {}) {
  console.log(`\n[build:public] ${label}...`);
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    console.error(`[build:public] Step failed: ${label} (exit ${res.status})`);
    process.exit(res.status || 1);
  }
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function main() {
  if (!fs.existsSync(path.join(PUBLIC_DEMO, 'transcripts', 'transcripts_summary_index.json'))) {
    runStep('Generating public demo Spaces pack', process.execPath, ['scripts/generate_public_demo_pack.mjs']);
  }

  runStep('Building isolated Vite public bundle', 'npx', ['vite', 'build', '--mode', 'public'], {
    VITE_PUBLIC_BUILD: '1',
  });

  console.log('\n[build:public] Copying public-demo/ assets into dist-public/...');
  copyDirRecursive(PUBLIC_DEMO, DIST_PUBLIC);

  runStep('Running automated personal-data & studio-chunk leak scanner', process.execPath, [
    'scripts/verify_public_build_clean.mjs',
  ]);

  console.log('\n[build:public] Clean public build ready at dist-public/');
}

main();
