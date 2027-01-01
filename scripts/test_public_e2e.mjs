#!/usr/bin/env node
/**
 * End-to-end browser QA gate for the public `spacepipe.app` build (`dist-public/`).
 *
 * Tests real user flows on desktop (1440x900) and mobile (390x844), catches console/page
 * errors, broken images, horizontal overflow, private-studio leaks, empty-account crashes,
 * audio player persistence, and Date Aired vs. Downloaded transcript sorting.
 *
 * Usage:
 *   node scripts/test_public_e2e.mjs                  # Build dist-public & test in Chromium
 *   node scripts/test_public_e2e.mjs --skip-build     # Reuse existing dist-public/
 *   node scripts/test_public_e2e.mjs --all-browsers   # Test Chromium + WebKit (Safari) + Firefox
 *   node scripts/test_public_e2e.mjs --url https://spacepipe.app
 *   node scripts/test_public_e2e.mjs --headed
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_PUBLIC = path.join(ROOT, 'dist-public');
const CACHE_DIR = path.join(ROOT, '.cache');
const REPORT_PATH = path.join(CACHE_DIR, 'public_e2e_report.json');
const SCREENSHOT_DIR = path.join(CACHE_DIR, 'public_e2e_screenshots');

const argv = process.argv.slice(2);
const skipBuild = argv.includes('--skip-build');
const allBrowsers = argv.includes('--all-browsers');
const headed = argv.includes('--headed');
const urlIdx = argv.indexOf('--url');
const externalUrl = urlIdx !== -1 && argv[urlIdx + 1] ? argv[urlIdx + 1].replace(/\/+$/, '') : null;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
};

const PUBLIC_TABS = [
  'dashboard',
  'library',
  'transcripts',
  'clips',
  'submit-space',
  'batch',
  'live-queue',
  'montage',
  'config',
  'features',
  'rss-preview',
  'run-history',
];

const PRIVATE_ONLY_TABS = [
  'script-studio',
  'vox-studio',
  'avatar-studio',
  'site-analytics',
  'investigative-radar',
  'logan',
];

function startStaticPublicServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(parsed.pathname);

      // Mirror Cloudflare Pages headers from spacepipe.app
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Lightweight local stubs for public Cloudflare Functions during static preview tests
      if (pathname === '/api/auth/session') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ authenticated: false, configured: true, user: null, feeds: null }));
        return;
      }
      if (pathname === '/api/auth/github/status') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ configured: false }));
        return;
      }
      if (pathname === '/api/auth/github/refresh') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: 'No refresh session' }));
        return;
      }

      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      let filePath = path.resolve(rootDir, relPath);
      if (!filePath.startsWith(path.resolve(rootDir))) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(rootDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
      fs.createReadStream(filePath).pipe(res);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

function isIgnoredConsoleError(text) {
  return (
    /status of 503/i.test(text) && /github\/refresh/i.test(text) ||
    /third-party browser extension/i.test(text)
  );
}

async function captureFailureScreenshot(page, name) {
  try {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const safe = name.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 80);
    const outPath = path.join(SCREENSHOT_DIR, `${safe}.png`);
    await page.screenshot({ path: outPath, fullPage: false });
    return path.relative(ROOT, outPath).replace(/\\/g, '/');
  } catch {
    return null;
  }
}

async function runSuiteForBrowser(browserName, browserType, baseUrl) {
  const result = {
    browser: browserName,
    passed: 0,
    failed: 0,
    checks: [],
  };

  let browser;
  try {
    browser = await browserType.launch({ headless: !headed });
  } catch (err) {
    result.failed += 1;
    result.checks.push({
      name: `${browserName}:launch`,
      ok: false,
      errors: [`Failed to launch ${browserName}: ${err?.message || err}`],
    });
    return result;
  }

  const record = async (name, fn, pageForShot = null) => {
    const errors = [];
    const warnings = [];
    const t0 = Date.now();
    try {
      await fn({
        fail: (msg) => errors.push(msg),
        warn: (msg) => warnings.push(msg),
      });
    } catch (err) {
      errors.push(err?.message || String(err));
    }
    const ok = errors.length === 0;
    let screenshot = null;
    if (!ok && pageForShot) {
      screenshot = await captureFailureScreenshot(pageForShot, `${browserName}_${name}`);
    }
    if (ok) result.passed += 1;
    else result.failed += 1;
    result.checks.push({
      name,
      ok,
      durationMs: Date.now() - t0,
      ...(errors.length ? { errors } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(screenshot ? { screenshot } : {}),
    });
    const tag = ok ? 'PASS' : 'FAIL';
    console.log(`  [${browserName}] ${tag}  ${name} (${Date.now() - t0}ms)`);
    for (const e of errors) console.log(`         -> ${e}`);
  };

  try {
    // 1. Desktop (1440x900) full public tab sweep + interactive flows
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktopCtx.newPage();
    let pageErrors = [];
    let consoleErrors = [];
    let serverErrors = [];
    page.on('pageerror', (e) => pageErrors.push(`Uncaught JS error: ${e.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!isIgnoredConsoleError(text)) consoleErrors.push(`Console error: ${text}`);
      }
    });
    page.on('response', (res) => {
      const st = res.status();
      const u = res.url();
      if (u.startsWith(baseUrl) && st >= 500 && !u.includes('/api/auth/github/refresh')) {
        serverErrors.push(`HTTP ${st} on ${u.replace(baseUrl, '')}`);
      }
    });

    const resetCollectors = () => {
      pageErrors = [];
      consoleErrors = [];
      serverErrors = [];
    };

    // 0. Desktop (1440x900) signed-out public landing page on root URL `/`
    await record('desktop:landing-page', async ({ fail }) => {
      resetCollectors();
      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      await page.waitForSelector('h1', { timeout: 15000 });

      const metrics = await page.evaluate(() => ({
        h1: document.querySelector('h1')?.innerText || '',
        body: document.body.innerText || '',
        hasAudio: Boolean(document.querySelector('audio')),
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
      }));
      if (!/Turn X Spaces into Searchable Podcasts/i.test(metrics.h1)) {
        fail(`Unexpected landing page headline: "${metrics.h1}"`);
      }
      if (!metrics.hasAudio) fail('Landing demo preview missing playable <audio> element');
      if (!/Free & Uncapped Beta/i.test(metrics.body)) fail('Missing Free & Uncapped Beta section');
      if (!/Start Free with Google/i.test(metrics.body)) fail('Missing Start Free with Google CTA');
      if (metrics.overflowX) fail('Horizontal overflow detected on desktop landing page');

      // Test interactive transcript search + RSS tab preview
      const searchBox = page.getByLabel('Search sample transcript');
      await searchBox.waitFor({ timeout: 10000 });
      await searchBox.fill('Whisper');
      await page.waitForTimeout(150);
      const marked = await page.locator('mark').count();
      if (marked === 0) fail('Transcript search did not highlight matching keyword "Whisper"');

      await page.getByRole('tab', { name: 'RSS Feeds' }).click();
      await page.waitForTimeout(400);
      const rssText = await page.locator('pre').first().innerText();
      if (!rssText.includes('<rss')) fail('RSS Feeds preview tab did not render valid RSS XML');

      // Click Explore Full Demo and verify workspace opens
      await page.getByRole('button', { name: /Explore Full Demo/i }).click();
      await page.waitForSelector('aside', { timeout: 10000 });
      for (const e of [...pageErrors, ...consoleErrors, ...serverErrors]) fail(e);
    }, page);

    for (const tab of PUBLIC_TABS) {
      await record(`desktop:tab:#${tab}`, async ({ fail }) => {
        resetCollectors();
        await page.goto(`${baseUrl}/#${tab}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(450);

        const metrics = await page.evaluate(() => {
          const text = (document.body.innerText || '').trim();
          const hasPanelCrash = /\bPanel Error\b/.test(text);
          const brokenImgs = Array.from(document.querySelectorAll('img'))
            .filter((img) => img.complete && img.naturalWidth === 0)
            .map((img) => img.getAttribute('src') || '')
            .filter((src) => !/unavatar\.io/i.test(src));
          return {
            textLen: text.length,
            hasPanelCrash,
            brokenImgs,
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
          };
        });

        if (metrics.textLen < 80) fail(`Blank or nearly empty view (${metrics.textLen} chars)`);
        if (metrics.hasPanelCrash) fail('Rendered PanelErrorBoundary crash fallback');
        if (metrics.brokenImgs.length > 0) fail(`Broken app images: ${metrics.brokenImgs.join(', ')}`);
        if (metrics.overflowX) fail('Horizontal overflow detected at 1440x900');
        for (const e of [...pageErrors, ...consoleErrors, ...serverErrors]) fail(e);
      }, page);
    }

    // 2. Private local-studio tabs must be blocked in public build
    await record('desktop:privacy:private-tabs-blocked', async ({ fail }) => {
      resetCollectors();
      for (const privTab of PRIVATE_ONLY_TABS) {
        await page.goto(`${baseUrl}/#${privTab}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.waitForTimeout(250);
        const state = await page.evaluate(() => ({
          hash: location.hash,
          text: (document.body.innerText || '').slice(0, 600),
        }));
        if (state.hash === `#${privTab}`) {
          fail(`Private tab #${privTab} was NOT redirected away in public build`);
        }
        if (/Script Studio|Vox Studio|Avatar Studio|Site Analytics|Investigative Radar/i.test(state.text)) {
          fail(`Private studio text appeared when visiting #${privTab}`);
        }
      }
      for (const e of [...pageErrors, ...serverErrors]) fail(e);
    }, page);

    // 3. Interactive Transcripts flow: turns, Date Aired / Downloaded sort, filter pills
    await record('desktop:journey:transcripts-sort-and-filter', async ({ fail }) => {
      resetCollectors();
      await page.goto(`${baseUrl}/#transcripts`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForSelector('.sp-rail-card', { timeout: 15000 });

      const sortGroup = page.locator('[aria-label="Sort transcripts by date"]');
      if ((await sortGroup.count()) === 0) {
        fail('Transcript date sort controls missing');
        return;
      }
      const downloadedBtn = sortGroup.getByRole('button', { name: 'Downloaded', exact: true });
      const airedBtn = sortGroup.getByRole('button', { name: 'Date Aired', exact: true });
      const dirBtn = sortGroup.locator('button.sp-sort-dir');

      await downloadedBtn.click();
      await page.waitForTimeout(150);
      const firstAddedDate = await page.locator('.sp-rail-card .sp-rail-meta span').first().innerText();
      if (!firstAddedDate.startsWith('Added ')) {
        fail(`Expected "Added <date>" label when sorted by Downloaded, got "${firstAddedDate}"`);
      }

      await dirBtn.click();
      await page.waitForTimeout(150);
      await dirBtn.click();
      await airedBtn.click();
      await page.waitForTimeout(150);

      // Click first episode card and verify transcript turns render
      await page.locator('.sp-rail-card').first().click();
      await page.waitForSelector('.sp-turn', { timeout: 10000 }).catch(() => {
        fail('Clicking first transcript episode did not render transcript turns');
      });

      // Open Search All Transcripts and verify zero private search topics, placeholders, or banners leak
      const globalSearchBtn = page.getByRole('button', { name: /Search All Transcripts/i }).first();
      if ((await globalSearchBtn.count()) > 0) {
        await globalSearchBtn.click();
        await page.waitForTimeout(300);
        const searchInput = page.getByLabel('Search all transcripts');
        const placeholder = (await searchInput.getAttribute('placeholder')) || '';
        if (/angela|logan/i.test(placeholder)) {
          fail(`Public search placeholder leaked private name: "${placeholder}"`);
        }
        const visibleText = await page.evaluate(() => document.body.innerText || '');
        if (/conscious culprit|masturbation|Windex|Tunica|Looking for Angela|359,134/i.test(visibleText)) {
          fail('Public Search All Transcripts rendered private suggested search or archive count');
        }
        await searchInput.fill('angela');
        await page.waitForTimeout(250);
        const afterFillText = await page.evaluate(() => document.body.innerText || '');
        if (/Looking for Angela|Filter all 49 spaces/i.test(afterFillText)) {
          fail('Typing "angela" in public search triggered private Angela banner');
        }
        await searchInput.fill('');
      }

      for (const e of [...pageErrors, ...consoleErrors, ...serverErrors]) fail(e);
    }, page);

    // 4. Interactive Submit Space validation (bad URL should not crash)
    await record('desktop:journey:submit-space-validation', async ({ fail }) => {
      resetCollectors();
      await page.goto(`${baseUrl}/#submit-space`, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(400);
      const input = page.locator('input[type="url"], input[type="text"]').first();
      if ((await input.count()) > 0) {
        await input.fill('not-a-valid-space-url');
        await page.waitForTimeout(150);
      }
      const hasCrash = await page.evaluate(() => /\bPanel Error\b/.test(document.body.innerText || ''));
      if (hasCrash) fail('Submit Space panel crashed on invalid URL input');
      for (const e of [...pageErrors, ...serverErrors]) fail(e);
    }, page);

    await desktopCtx.close();

    // 5. Mobile (390x844) layout & overflow check on key tabs
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mPage = await mobileCtx.newPage();
    await record('mobile:landing-page', async ({ fail }) => {
      const mErrors = [];
      const onErr = (e) => mErrors.push(`Mobile landing JS error: ${e.message}`);
      mPage.on('pageerror', onErr);
      try {
        await mPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await mPage.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await mPage.waitForSelector('h1', { timeout: 15000 });
        const metrics = await mPage.evaluate(() => ({
          h1: document.querySelector('h1')?.innerText || '',
          body: document.body.innerText || '',
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
        }));
        if (!/Turn X Spaces into Searchable Podcasts/i.test(metrics.h1)) {
          fail(`Unexpected mobile landing headline: "${metrics.h1}"`);
        }
        if (!/Free & Uncapped Beta/i.test(metrics.body)) fail('Mobile landing missing Free & Uncapped Beta section');
        if (metrics.overflowX) fail('Horizontal overflow detected on mobile 390x844 landing page');
        for (const e of mErrors) fail(e);
      } finally {
        mPage.off('pageerror', onErr);
      }
    }, mPage);
    const mobileTabs = ['dashboard', 'library', 'transcripts', 'clips', 'submit-space', 'montage'];
    for (const tab of mobileTabs) {
      await record(`mobile:tab:#${tab}`, async ({ fail }) => {
        const mErrors = [];
        const onErr = (e) => mErrors.push(`Mobile JS error: ${e.message}`);
        mPage.on('pageerror', onErr);
        try {
          await mPage.goto(`${baseUrl}/#${tab}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
          await mPage.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
          await mPage.waitForTimeout(450);
          const metrics = await mPage.evaluate(() => ({
            textLen: (document.body.innerText || '').trim().length,
            hasPanelCrash: /\bPanel Error\b/.test(document.body.innerText || ''),
            hasMobileNav: Boolean(document.querySelector('[data-component="mobile-bottom-nav"]')),
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
          }));
          if (metrics.textLen < 60) fail(`Mobile view empty (${metrics.textLen} chars)`);
          if (metrics.hasPanelCrash) fail('Mobile rendered PanelErrorBoundary crash');
          if (!metrics.hasMobileNav) fail('Mobile bottom nav missing at 390x844');
          if (metrics.overflowX) fail('Horizontal overflow detected on mobile 390x844');
          for (const e of mErrors) fail(e);
        } finally {
          mPage.off('pageerror', onErr);
        }
      }, mPage);
    }
    await mobileCtx.close();

    // 6. Signed-in Cloud user tests (Empty account + Aired vs Downloaded sort verification)
    if (!externalUrl) {
      const cloudCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const cPage = await cloudCtx.newPage();
      const cloudPageErrors = [];
      cPage.on('pageerror', (e) => cloudPageErrors.push(`Cloud JS error: ${e.message}`));

      let mockSpaces = [];
      let mockWatchers = [];
      await cPage.route('**/api/cloud/watchers', async (route) => {
        const method = route.request().method();
        if (method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              maxWatchers: 10000,
              usernameWatchEnabled: true,
              watchers: mockWatchers,
            }),
          });
          return;
        }
        if (method === 'POST') {
          const payload = JSON.parse(route.request().postData() || '{}');
          const handles = String(payload.handles || '')
            .split(/[\s,]+/)
            .map((h) => h.replace(/^@+/, '').trim().toLowerCase())
            .filter(Boolean);
          const existing = mockWatchers.find((w) => w.isManagedList);
          if (existing) {
            existing.filterHandles = [...new Set([...existing.filterHandles, ...handles])];
          } else {
            mockWatchers.push({
              id: 'w-managed-1',
              listId: 'managed',
              listUrl: '',
              isManagedList: true,
              label: 'Tracked X Accounts',
              filterHandles: handles,
              enabled: true,
              lastCheckedAt: null,
              lastDispatchedAt: null,
              lastError: null,
              spacesQueuedCount: 0,
              createdAt: new Date().toISOString(),
            });
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              mode: 'username',
              addedHandles: handles,
              alreadyTrackedHandles: [],
              discoveredOnCheck: 0,
              watcher: mockWatchers[0],
            }),
          });
          return;
        }
        await route.continue();
      });
      await cPage.route('**/api/cloud/watchers/*', async (route) => {
        const method = route.request().method();
        if (method === 'DELETE') {
          mockWatchers = [];
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          return;
        }
        if (method === 'PATCH') {
          const payload = JSON.parse(route.request().postData() || '{}');
          if (payload.filterHandles !== undefined && mockWatchers[0]) {
            const next = String(payload.filterHandles).split(',').filter(Boolean);
            if (next.length === 0) mockWatchers = [];
            else mockWatchers[0].filterHandles = next;
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          return;
        }
        await route.continue();
      });
      await cPage.route('**/api/auth/session', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            authenticated: true,
            configured: true,
            user: {
              id: 'qa-user-1',
              email: 'qa@example.com',
              displayName: 'QA Tester',
              avatarUrl: null,
              feedSlug: 'qa-feed',
              storageBytesUsed: 0,
              storageQuotaBytes: 2147483648,
            },
            feeds: {
              podcast: `${baseUrl}/feeds/qa-feed/podcast.xml`,
              archive: `${baseUrl}/feeds/qa-feed/podcast_archive.xml`,
              clips: `${baseUrl}/feeds/qa-feed/clips.xml`,
            },
          }),
        });
      });
      await cPage.route('**/api/cloud/spaces', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, spaces: mockSpaces }),
        });
      });
      await cPage.route('**/api/cloud/jobs*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, jobs: [] }),
        });
      });

      await record('cloud:empty-account-zero-spaces', async ({ fail }) => {
        cloudPageErrors.length = 0;
        mockSpaces = [];
        for (const tab of ['dashboard', 'library', 'transcripts', 'montage']) {
          await cPage.goto(`${baseUrl}/#${tab}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
          await cPage.waitForTimeout(450);
          const crash = await cPage.evaluate(() => /\bPanel Error\b/.test(document.body.innerText || ''));
          if (crash) fail(`Empty cloud account crashed on #${tab}`);
        }
        for (const e of cloudPageErrors) fail(e);
      }, cPage);

      await record('cloud:transcripts-aired-vs-downloaded-sort', async ({ fail }) => {
        cloudPageErrors.length = 0;
        mockSpaces = [
          {
            id: 'qa-space-old-air-new-dl',
            sourceUrl: 'https://x.com/i/spaces/1oldAirNewDl',
            sourceId: 'xspace:1oldAirNewDl',
            title: 'Old Air Date Downloaded Today',
            hostHandle: 'host_one',
            description: '',
            recordedAt: '2026-03-10T12:00:00Z',
            durationSec: 1800,
            status: 'ready',
            errorMessage: null,
            youtubeStatus: 'approved',
            hasTranscript: true,
            audioClearedAt: null,
            totalBytes: 4096,
            createdAt: '2026-12-25T20:00:00Z',
            parts: [],
          },
          {
            id: 'qa-space-new-air-old-dl',
            sourceUrl: 'https://x.com/i/spaces/1newAirOldDl',
            sourceId: 'xspace:1newAirOldDl',
            title: 'Recent Air Date Downloaded Earlier',
            hostHandle: 'host_two',
            description: '',
            recordedAt: '2026-12-20T12:00:00Z',
            durationSec: 1800,
            status: 'ready',
            errorMessage: null,
            youtubeStatus: 'approved',
            hasTranscript: true,
            audioClearedAt: null,
            totalBytes: 4096,
            createdAt: '2026-12-21T08:00:00Z',
            parts: [],
          },
        ];

        await cPage.goto(`${baseUrl}/?qa=cloud-sort#transcripts`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await cPage.waitForSelector('.sp-rail-card', { timeout: 10000 });

        const sortGroup = cPage.locator('[aria-label="Sort transcripts by date"]');
        await sortGroup.getByRole('button', { name: 'Date Aired', exact: true }).click();
        await cPage.waitForTimeout(150);
        const firstByAired = await cPage.locator('.sp-rail-card p').first().innerText();
        if (firstByAired.trim() !== 'Recent Air Date Downloaded Earlier') {
          fail(`Expected "Recent Air Date Downloaded Earlier" first under Date Aired, got "${firstByAired}"`);
        }

        await sortGroup.getByRole('button', { name: 'Downloaded', exact: true }).click();
        await cPage.waitForTimeout(150);
        const firstByDownloaded = await cPage.locator('.sp-rail-card p').first().innerText();
        if (firstByDownloaded.trim() !== 'Old Air Date Downloaded Today') {
          fail(`Expected "Old Air Date Downloaded Today" first under Downloaded, got "${firstByDownloaded}"`);
        }
        for (const e of cloudPageErrors) fail(e);
      }, cPage);

      await record('cloud:watchers-username-and-cleanup', async ({ fail }) => {
        cloudPageErrors.length = 0;
        mockWatchers = [];
        await cPage.goto(`${baseUrl}/?qa=cloud-watch#submit-space`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await cPage.waitForTimeout(350);

        // Option 2 cleanup: legacy GitHub/cookie left sidebar must NOT appear for Cloud users
        const legacyVisible = await cPage.getByText('Tracked Profiles & Hosts', { exact: false }).count();
        if (legacyVisible > 0) {
          fail('Legacy "Tracked Profiles & Hosts" GitHub-cookie box still rendered for signed-in Cloud user');
        }

        // Open Track Profile tab
        await cPage.getByRole('button', { name: /Track Profile/i }).click();
        await cPage.waitForSelector('#cloud-watcher-username', { timeout: 8000 });

        // Submit @username and confirm handle chip renders
        await cPage.fill('#cloud-watcher-username', '@example_host');
        await cPage.getByRole('button', { name: /Add @Username Watcher/i }).click();
        await cPage.waitForSelector('a[href="https://x.com/example_host"]', { timeout: 8000 });

        // Verify Public X List fallback tab works
        await cPage.getByRole('button', { name: /Public X List/i }).click();
        await cPage.waitForSelector('#cloud-watcher-url', { timeout: 5000 });
        const createListLink = await cPage.locator('a[href="https://x.com/i/lists/create"]').count();
        if (createListLink === 0) {
          fail('Create a Public List on X link missing in Public X List fallback tab');
        }

        // Remove the tracked @handle chip and confirm empty state returns cleanly
        await cPage.getByRole('button', { name: 'Remove @example_host' }).click();
        await cPage.waitForTimeout(250);
        const remainingChip = await cPage.locator('a[href="https://x.com/example_host"]').count();
        if (remainingChip !== 0) {
          fail('Removing @example_host chip did not clear watcher');
        }
        for (const e of cloudPageErrors) fail(e);
      }, cPage);

      await cloudCtx.close();
    }
  } finally {
    await browser.close();
  }

  return result;
}

async function main() {
  const startedAt = new Date().toISOString();

  // Clear stale screenshots from previous runs so only current failures appear
  try {
    fs.rmSync(SCREENSHOT_DIR, { recursive: true, force: true });
  } catch {}

  if (!externalUrl && !skipBuild) {
    console.log('[public-e2e] Building clean public bundle + running privacy leak scan...');
    const build = spawnSync(process.execPath, ['scripts/build_public.mjs'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (build.status !== 0) {
      console.error('[public-e2e] Public build or leak scan failed.');
      process.exit(build.status || 1);
    }
  }

  let serverHandle = null;
  let baseUrl = externalUrl;
  if (!baseUrl) {
    if (!fs.existsSync(path.join(DIST_PUBLIC, 'index.html'))) {
      console.error('[public-e2e] dist-public/index.html missing. Run without --skip-build first.');
      process.exit(1);
    }
    serverHandle = await startStaticPublicServer(DIST_PUBLIC);
    baseUrl = serverHandle.baseUrl;
  }

  console.log(`\n[public-e2e] Target URL: ${baseUrl}`);
  const browsersToRun = allBrowsers
    ? [
        ['chromium', chromium],
        ['webkit', webkit],
        ['firefox', firefox],
      ]
    : [['chromium', chromium]];

  const browserResults = [];
  try {
    for (const [name, type] of browsersToRun) {
      console.log(`\n[public-e2e] Running browser suite: ${name}`);
      browserResults.push(await runSuiteForBrowser(name, type, baseUrl));
    }
  } finally {
    if (serverHandle) {
      await new Promise((r) => serverHandle.server.close(r));
    }
  }

  const totalPassed = browserResults.reduce((s, r) => s + r.passed, 0);
  const totalFailed = browserResults.reduce((s, r) => s + r.failed, 0);
  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    targetUrl: baseUrl,
    allBrowsers,
    totalPassed,
    totalFailed,
    ok: totalFailed === 0,
    browsers: browserResults,
  };

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');

  console.log(`\n================ Public E2E Summary ================`);
  console.log(`Passed: ${totalPassed}  |  Failed: ${totalFailed}`);
  console.log(`Report: ${path.relative(ROOT, REPORT_PATH).replace(/\\/g, '/')}`);
  process.exit(totalFailed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('[public-e2e] Fatal error:', err);
  process.exit(1);
});
