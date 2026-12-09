// One command: npm run verify:all   (free, local, no paid models or audio generation)
// Flags: --skip-studios (no browser crawl)   --quick (typecheck + data + fast tests only)
import { spawnSync } from 'node:child_process';

const args = new Set(process.argv.slice(2));
const steps = [
  ['Typecheck', 'npm', ['run', 'typecheck']],
  ['Data & RSS invariants', 'python', ['scripts/verify_data.py']],
  ['4-Area Pipeline E2E (tiny sample)', 'python', ['scripts/verify_pipeline_e2e.py']],
  ['JS/TS tests (fast)', 'npm', ['run', 'test:fast']],
  ['Python tests', 'python', ['-m', 'pytest', 'tests', '-p', 'no:cacheprovider', '-q']],
];
if (!args.has('--skip-studios') && !args.has('--quick')) steps.push(['All studios browser crawl', 'node', ['scripts/verify_studios.mjs']]);
if (args.has('--quick')) steps.splice(4, 1);

const results = [];
for (const [name, cmd, cmdArgs] of steps) {
  console.log(`\n=== ${name} ===`);
  const t0 = Date.now();
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', shell: true });
  results.push({ name, ok: r.status === 0, secs: Math.round((Date.now() - t0) / 1000) });
}

console.log('\n================ verify:all summary ================');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.secs}s)`);
const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} check(s) FAILED.` : '\nALL GREEN.');
process.exit(failed.length ? 1 : 0);
