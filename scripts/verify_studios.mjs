// Free local browser & audio playback check across EVERY studio/view in STUDIO_REGISTRY.
// Fails on JS errors, same-origin/GitHub HTTP 4xx/5xx, stuck Episode Library, heavy DOM (>8000),
// or broken/slow real audio playback. Never triggers paid LLM/voice/avatar generation.
import { chromium } from 'playwright';
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';

const BASE = process.env.VERIFY_BASE_URL || 'http://127.0.0.1:5000';
const registry = fs.readFileSync('components/registry/studios.tsx', 'utf8');
const ids = [...registry.matchAll(/^\s+id: '([^']+)'/gm)].map(m => m[1]);

async function resolveValidGitHubToken() {
  const candidates = [];
  for (const k of ['GITHUB_TOKEN', 'GH_TOKEN', 'VITE_GITHUB_TOKEN']) {
    if (process.env[k]?.trim()) candidates.push({ src: `env:${k}`, tok: process.env[k].trim() });
  }
  for (const fn of ['.env.local', '.env']) {
    if (!fs.existsSync(fn)) continue;
    for (const line of fs.readFileSync(fn, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:GITHUB_TOKEN|GH_TOKEN|VITE_GITHUB_TOKEN)\s*=\s*(.+?)\s*$/);
      if (m) {
        const val = m[1].replace(/^['"]|['"]$/g, '').trim();
        if (val) candidates.push({ src: fn, tok: val });
      }
    }
  }
  try {
    const gh = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 4000, windowsHide: true }).trim();
    if (gh) candidates.push({ src: 'gh-cli', tok: gh });
  } catch {}

  const seen = new Set();
  for (const c of candidates) {
    if (seen.has(c.tok)) continue;
    seen.add(c.tok);
    try {
      const r = await fetch('https://api.github.com/rate_limit', {
        headers: { Authorization: `Bearer ${c.tok}`, 'User-Agent': 'SpacePipe-Verify/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) return c;
    } catch {}
  }
  return null;
}
const GH_AUTH = await resolveValidGitHubToken();

async function isUp() {
  try { return (await fetch(BASE)).ok; } catch { return false; }
}

let dev = null;
if (!(await isUp())) {
  console.log(`  (dev server not running; starting it on ${BASE})`);
  dev = spawn('npm', ['run', 'dev'], { shell: true, stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 60 && !(await isUp()); i++) await new Promise(r => setTimeout(r, 1000));
  if (!(await isUp())) { console.log('  FAIL  dev server did not start'); dev.kill(); process.exit(1); }
}

const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
if (GH_AUTH) {
  console.log(`  (authenticated GitHub API enabled via ${GH_AUTH.src})`);
  await page.route('https://api.github.com/**', async (route) => {
    const headers = { ...route.request().headers() };
    if (!headers.authorization) headers.authorization = `Bearer ${GH_AUTH.tok}`;
    await route.continue({ headers });
  });
}
let current = 'init';
const problems = {};
const note = (msg) => (problems[current] ||= []).push(msg);

const warnings = [];
page.on('pageerror', e => note(`JS error: ${e.message.slice(0, 160)}`));
page.on('response', r => {
  const status = r.status();
  if (status < 400) return;
  const url = r.url();
  // Catch all same-origin errors AND GitHub API errors (e.g., 422 pagination ceiling); ignore optional third-party avatars.
  if (url.startsWith(BASE)) {
    note(`HTTP ${status} ${url.replace(BASE, '')}`);
  } else if (url.startsWith('https://api.github.com/')) {
    const remaining = r.headers()['x-ratelimit-remaining'];
    if (status === 403 && remaining === '0') {
      warnings.push(`GitHub unauthenticated rate limit (60/hr) hit in headless browser on ${url.split('?')[0]}`);
    } else {
      note(`HTTP ${status} ${url}`);
    }
  }
});

for (const id of ids) {
  current = id;
  await page.goto(`${BASE}/#${id}`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(e => note(`navigation: ${e.message.slice(0, 80)}`));
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const m = await page.evaluate(() => {
    const text = document.body.innerText || '';
    const brokenImgs = Array.from(document.querySelectorAll('img'))
      .filter(i => i.complete && i.naturalWidth === 0)
      .map(i => i.getAttribute('src') || '');
    return {
      textLen: text.length,
      nodes: document.querySelectorAll('*').length,
      stuckLibrary: /Fetching releases…/i.test(text),
      hasHealthCard: Boolean(document.querySelector('[data-testid="pipeline-what-broke-card"]')),
      brokenAppImgs: brokenImgs.filter(src => !/unavatar\.io/i.test(src)),
      brokenThirdPartyImgs: brokenImgs.filter(src => /unavatar\.io/i.test(src)),
    };
  });
  if (m.textLen < 300) note(`view rendered almost nothing (${m.textLen} chars)`);
  if (m.nodes > 8000) note(`DOM too heavy: ${m.nodes} elements (limit 8000)`);
  if (m.brokenAppImgs.length > 0) note(`${m.brokenAppImgs.length} broken app image(s): ${m.brokenAppImgs[0]}`);
  if (m.brokenThirdPartyImgs.length > 0) warnings.push(`#${id}: optional third-party avatar failed (${m.brokenThirdPartyImgs[0]})`);
  if (id === 'library' && m.stuckLibrary) note('Episode Library stuck on "Fetching releases…"');
  if (id === 'dashboard' && !m.hasHealthCard) note('Command Center missing plain-language pipeline checkup card');
  console.log(`  ${(problems[id]?.length ? 'FAIL' : 'ok  ').padEnd(5)} #${id.padEnd(20)} ${String(m.nodes).padStart(5)} elements`);
}
await browser.close();

// Real audio playback probe (free local proxy + live R2 clip URL check)
console.log('\n[Real audio playback check]');
current = 'audio-playback';
try {
  // 1. Check a real cached Radar contradiction slice through /api/montage/audio
  const kg = JSON.parse(fs.readFileSync('public/transcripts/investigative_knowledge_graph.json', 'utf8'));
  const summary = JSON.parse(fs.readFileSync('public/transcripts/transcripts_summary_index.json', 'utf8'));
  const audioMap = Object.fromEntries(summary.filter(x => x.release_tag && x.audio_url).map(x => [x.release_tag, x.audio_url]));
  const p0 = (kg.contradiction_pairings || []).find(p => p.pre_fallout?.start_sec != null && p.pre_fallout?.end_sec > p.pre_fallout?.start_sec);
  if (!p0) {
    note('No Radar contradiction pair found to test audio');
  } else {
    const pre = p0.pre_fallout;
    const srcUrl = audioMap[pre.episode_tag] || pre.audio_url;
    const st = Math.floor(pre.start_sec);
    const en = Math.floor(pre.end_sec);
    const t0 = Date.now();
    const res = await fetch(`${BASE}/api/montage/audio?url=${encodeURIComponent(srcUrl)}&start=${st}&end=${en}`, {
      headers: { Range: 'bytes=0-32767' },
      signal: AbortSignal.timeout(8000),
    });
    const ct = res.headers.get('content-type') || '';
    const buf = await res.arrayBuffer();
    const ms = Date.now() - t0;
    if ((res.status !== 200 && res.status !== 206) || !ct.startsWith('audio/') || buf.byteLength < 5000) {
      note(`Radar audio slice invalid: HTTP ${res.status}, ct=${ct}, bytes=${buf.byteLength}`);
    } else if (ms > 5000) {
      note(`Radar audio slice too slow: ${ms}ms (limit 5000ms)`);
    } else {
      console.log(`  ok    Radar audio proxy (${p0.pairing_id}): HTTP ${res.status}, ${ct}, ${buf.byteLength} bytes in ${ms}ms`);
    }
  }

  // 2. Check a real clip from public/clips/clips_catalog.json
  const rawCat = JSON.parse(fs.readFileSync('public/clips/clips_catalog.json', 'utf8'));
  const clips = Array.isArray(rawCat) ? rawCat : rawCat.clips || [];
  const sampleClip = clips.find(c => String(c.download_url || '').startsWith('https://'));
  if (sampleClip) {
    const t0 = Date.now();
    const r2 = await fetch(sampleClip.download_url, {
      headers: { Range: 'bytes=0-16383' },
      signal: AbortSignal.timeout(8000),
    });
    const ct = r2.headers.get('content-type') || '';
    const buf = await r2.arrayBuffer();
    const ms = Date.now() - t0;
    if ((r2.status !== 200 && r2.status !== 206) || buf.byteLength < 4096) {
      note(`Best Clip audio unreachable: HTTP ${r2.status}, bytes=${buf.byteLength}`);
    } else {
      console.log(`  ok    Best Clip CDN audio: HTTP ${r2.status}, ${ct || 'audio/mpeg'}, ${buf.byteLength} bytes in ${ms}ms`);
    }
  }
} catch (e) {
  note(`Audio probe error: ${e?.message || e}`);
}

dev?.kill();

const bad = Object.entries(problems);
for (const [id, list] of bad) for (const p of [...new Set(list)]) console.log(`  FAIL  #${id}: ${p}`);
for (const w of [...new Set(warnings)]) console.log(`  WARN  ${w}`);
console.log(`\nStudio & audio check: ${ids.length} views + 2 live audio probes, ${bad.length} section(s) with problems${warnings.length ? `, ${new Set(warnings).size} warning(s)` : ''}`);
process.exit(bad.length ? 1 : 0);
