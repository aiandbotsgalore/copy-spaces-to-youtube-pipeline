#!/usr/bin/env node
/**
 * Runs SpacePipe's automated public-website QA suite through the OpenCode CLI
 * using Gemini Neon (`google-ai-plan/gemini-4-neon` by default).
 *
 * Usage:
 *   npm run qa:opencode                              # Audit build + E2E + report bugs
 *   npm run qa:opencode:fix                          # Audit + fix bugs + re-verify until green
 *   node scripts/opencode_qa.mjs --all-browsers      # Include Safari/WebKit + Firefox
 *   node scripts/opencode_qa.mjs --url https://spacepipe.app
 *   node scripts/opencode_qa.mjs --model google/gemini-4-neon
 *   node scripts/opencode_qa.mjs --dry-run
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const argv = process.argv.slice(2);
const fixMode = argv.includes('--fix');
const allBrowsers = argv.includes('--all-browsers');
const skipBuild = argv.includes('--skip-build');
const dryRun = argv.includes('--dry-run');

function readFlag(name, fallback = '') {
  const idx = argv.indexOf(name);
  return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : fallback;
}

const model = readFlag('--model', process.env.OPENCODE_QA_MODEL || 'google-ai-plan/gemini-4-neon');
const targetUrl = readFlag('--url', '');

const e2eFlags = [];
if (skipBuild) e2eFlags.push('--skip-build');
if (allBrowsers) e2eFlags.push('--all-browsers');
if (targetUrl) e2eFlags.push('--url', targetUrl);
const e2eCommand = `node scripts/test_public_e2e.mjs${e2eFlags.length ? ' ' + e2eFlags.join(' ') : ''}`;

const prompt = [
  'You are running a pre-release QA bug hunt for SpacePipe Studio (`spacepipe.app`).',
  'Follow AGENTS.md rules strictly (no personal data leaks into public build, no deploying live without explicit user approval, explain findings in plain everyday English).',
  '',
  'Steps:',
  `1. Run \`${e2eCommand}\` to execute the real-browser Playwright suite across desktop, mobile, privacy isolation, empty cloud account, and transcript sorting.`,
  '2. Run `npm run typecheck` and `npm run test:fast` to catch any TypeScript or unit-test regressions.',
  '3. Inspect `.cache/public_e2e_report.json` (and any failure screenshots in `.cache/public_e2e_screenshots/`).',
  fixMode
    ? '4. For every real bug found, diagnose the root cause from the source files, apply minimal surgical fixes, and re-run the E2E suite + typecheck until ALL checks pass.'
    : '4. Audit mode only (do NOT edit code unless obvious test flakes need noting). List every failure or edge-case risk clearly with plain-English impact, exact file paths, and recommended fixes.',
  '5. Do NOT push to git or deploy to spacepipe.app.',
  '6. End with a short Plain-English Recap of pass/fail status and any bugs caught.',
].join('\n');

const opencodeArgs = [
  'run',
  '--model',
  model,
  '--auto',
  '--title',
  fixMode ? 'SpacePipe QA & Fix (Gemini Neon)' : 'SpacePipe QA Audit (Gemini Neon)',
  prompt,
];

if (dryRun) {
  console.log('[qa:opencode] Dry run — would execute:');
  console.log(`opencode ${opencodeArgs.slice(0, -1).join(' ')} "<prompt>"`);
  console.log('\n--- Prompt ---\n' + prompt);
  process.exit(0);
}

console.log(`[qa:opencode] Launching OpenCode CLI with model: ${model}`);
console.log(`[qa:opencode] Mode: ${fixMode ? 'AUDIT + AUTO-FIX' : 'AUDIT ONLY'}`);
console.log(`[qa:opencode] E2E command: ${e2eCommand}\n`);

const res = spawnSync('opencode', opencodeArgs, {
  cwd: ROOT,
  stdio: 'inherit',
  shell: false,
});

if (res.error) {
  console.error(`[qa:opencode] Failed to launch opencode CLI: ${res.error.message}`);
  console.error('Make sure `opencode` is installed and on PATH (`opencode --version`).');
  process.exit(1);
}

process.exit(res.status ?? 1);
