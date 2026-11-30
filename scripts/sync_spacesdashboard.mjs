#!/usr/bin/env node
/**
 * scripts/sync_spacesdashboard.mjs
 *
 * Automates tracking of Spaces on SpacesDashboard (spacesdashboard.com/u/<handle>).
 * Monitors the "Spoke in", "CoHosted", and "Hosted" tabs so that any Space where
 * tracked hosts participate is automatically detected and dispatched to ingest.yml.
 *
 * Usage:
 *   node scripts/sync_spacesdashboard.mjs [--handle AngelaMaggard3,LoganBlack] [--limit 5] [--dry-run]
 */

import { execFileSync } from 'child_process';
import {
  createTempCookiesFile,
  getExistingReleaseTags,
  isSpaceArchived,
  loadQuarantinedSpaces,
  loadWatchedHandles,
  probeSpaceWithYtDlp,
  saveQuarantinedSpaces,
  SPACE_ID_STRICT_REGEX,
  validateHandle,
} from './lib/x_spaces.mjs';

const ARGS = process.argv.slice(2);
function getArg(flag) {
  const idx = ARGS.indexOf(flag);
  return idx !== -1 && ARGS[idx + 1] ? ARGS[idx + 1] : null;
}

const RAW_HANDLE_INPUT = getArg('--handle') || getArg('--handles') || process.env.SPACESDASHBOARD_HANDLE || '';
const HANDLES = RAW_HANDLE_INPUT
  ? RAW_HANDLE_INPUT.split(',').map(h => validateHandle(h))
  : loadWatchedHandles(undefined, 'spacesdashboard');

if (HANDLES.length === 0) {
  HANDLES.push(validateHandle('AngelaMaggard3'));
}

const LIMIT = Math.max(1, parseInt(getArg('--limit') || process.env.DISPATCH_LIMIT || '5', 10));
const DRY_RUN = ARGS.includes('--dry-run') || process.env.DRY_RUN === 'true';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

const authToken = process.env.X_AUTH_TOKEN || process.env.TWITTER_AUTH_TOKEN;
const csrfToken = process.env.X_CT0 || process.env.X_CSRF_TOKEN || process.env.TWITTER_CT0;

function getOpenDlqSpaces() {
  try {
    const out = execFileSync(
      'gh',
      ['issue', 'list', '--label', 'dlq-quarantine', '--state', 'open', '--json', 'title,body', '--limit', '100'],
      { encoding: 'utf-8', env: { ...process.env, GITHUB_TOKEN }, timeout: 25000 }
    );
    const issues = JSON.parse(out || '[]');
    const ids = new Set();
    for (const iss of issues) {
      const text = `${iss.title} ${iss.body || ''}`;
      SPACE_ID_STRICT_REGEX.lastIndex = 0;
      const matches = text.match(SPACE_ID_STRICT_REGEX);
      if (matches) {
        matches.forEach(id => ids.add(id));
      }
    }
    return ids;
  } catch (err) {
    console.warn(`⚠️ Could not list open DLQ issues: ${err.message}`);
    return new Set();
  }
}

function isPermanentFailure(errorMsg) {
  const lower = (errorMsg || '').toLowerCase();
  return (
    lower.includes('replay is disabled') ||
    lower.includes('space not found') ||
    lower.includes('denied by access control') ||
    lower.includes('this space is no longer available') ||
    lower.includes('private')
  );
}

async function scrapeSpacesDashboard() {
  console.log(`\n======================================================`);
  console.log(`[*] Scraping SpacesDashboard for: ${HANDLES.map(h => '@' + h).join(', ')}...`);
  if (DRY_RUN) console.log(`[*] DRY_RUN enabled — no mutations or dispatches will occur.`);
  console.log(`======================================================`);

  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    console.error(`[!] Playwright is required. Please run: npm install playwright`);
    process.exit(1);
  }

  const { chromium } = playwright;
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
  });

  const discovered = new Map();
  let blockedOrEmptyHandles = 0;
  let totalTabsFound = 0;

  try {
    for (const handle of HANDLES) {
      const page = await context.newPage();
      const profileUrl = `https://spacesdashboard.com/u/${handle}`;
      console.log(`\n[*] Navigating to: ${profileUrl}`);

      try {
        const resp = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForTimeout(3000);
        const status = resp ? resp.status() : 0;

        const pageCheck = await page.evaluate(() => ({
          title: document.title || '',
          body: (document.body?.innerText || '').slice(0, 600),
        }));

        if (
          status === 403 ||
          /just a moment/i.test(pageCheck.title) ||
          /performing security verification|enable javascript and cookies|access denied/i.test(pageCheck.body)
        ) {
          console.error(`❌ SpacesDashboard returned HTTP ${status || 'challenge'} / Cloudflare block for @${handle}.`);
          blockedOrEmptyHandles++;
          continue;
        }

        const tabs = ['Spoke in', 'CoHosted', 'Hosted'];
        let handleTabsFound = 0;

        for (const tabName of tabs) {
          console.log(`[*] Inspecting tab: "${tabName}" (@${handle})...`);
          try {
            const tabBtn = page.locator(`button:has-text("${tabName}")`).first();
            if ((await tabBtn.count()) > 0) {
              handleTabsFound++;
              totalTabsFound++;
              await tabBtn.click({ timeout: 5000 });
              await page.waitForTimeout(2500);
            } else {
              console.log(`    Notice: Tab button "${tabName}" not found.`);
            }

            const extracted = await page.evaluate((args) => {
              const { currentTab, srcHandle } = args;
              const results = [];
              const spaceRegex = /(?:spaces\/|\/space\/|^)(1[a-zA-Z0-9]{12,15})(?:[/?#]|$)/;

              document.querySelectorAll('a').forEach(a => {
                const href = a.getAttribute('href') || '';
                const m = href.match(spaceRegex);
                if (m) {
                  const spaceId = m[1];
                  const row = a.closest('div.flex, tr, li') || a.parentElement;
                  results.push({
                    spaceId,
                    url: `https://x.com/i/spaces/${spaceId}`,
                    rawText: row ? row.innerText : a.innerText,
                    tab: currentTab,
                    foundVia: srcHandle,
                  });
                }
              });

              document.querySelectorAll('button, a, [data-space-id]').forEach(el => {
                const attrText = [
                  el.getAttribute('wire:click') || '',
                  el.getAttribute('onclick') || '',
                  el.getAttribute('data-space-id') || '',
                  el.getAttribute('href') || '',
                ].join(' ');
                const m = attrText.match(
                  /(?:spaces\/|space[_-]?id['":=\s]+|^)(1[a-zA-Z0-9]{12,15})(?![a-zA-Z0-9])/i
                );
                if (m && !results.some(r => r.spaceId === m[1])) {
                  results.push({
                    spaceId: m[1],
                    url: `https://x.com/i/spaces/${m[1]}`,
                    rawText: el.innerText || '',
                    tab: currentTab,
                    foundVia: srcHandle,
                  });
                }
              });

              return results;
            }, { currentTab: tabName, srcHandle: handle });

            console.log(`    Found ${extracted.length} candidate entries on "${tabName}".`);
            for (const item of extracted) {
              if (!discovered.has(item.spaceId)) {
                discovered.set(item.spaceId, item);
              }
            }
          } catch (tabErr) {
            console.warn(`    ⚠️ Notice checking tab "${tabName}": ${tabErr.message}`);
          }
        }

        if (handleTabsFound === 0) {
          console.error(`❌ 0 expected tabs found on ${profileUrl} — site layout changed or challenge page served.`);
          blockedOrEmptyHandles++;
        }
      } catch (navErr) {
        console.error(`[!] Failed loading SpacesDashboard profile for @${handle}: ${navErr.message}`);
        blockedOrEmptyHandles++;
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }

  if (totalTabsFound === 0 || blockedOrEmptyHandles === HANDLES.length) {
    console.error('🚨 SpacesDashboard scrape degraded/blocked (0 tabs found across all handles). Failing run.');
    process.exit(1);
  }

  console.log(`\n[✓] Total unique Space IDs extracted from SpacesDashboard: ${discovered.size}`);

  let releaseTags;
  try {
    releaseTags = getExistingReleaseTags({ token: GITHUB_TOKEN });
  } catch (relErr) {
    console.error(`🚨 Failed to read GitHub Releases (fail-closed): ${relErr.message}`);
    process.exit(1);
  }

  const quarantinedMap = loadQuarantinedSpaces();
  const openDlqIds = getOpenDlqSpaces();
  const { cookiesPath, cleanup } = createTempCookiesFile(authToken, csrfToken);

  const toDispatch = [];
  const newlyQuarantined = [];
  let skippedArchived = 0;
  let skippedQuarantined = 0;
  let skippedDlq = 0;

  try {
    for (const [spaceId, info] of discovered.entries()) {
      if (isSpaceArchived(releaseTags, spaceId)) {
        skippedArchived++;
        continue;
      }
      if (quarantinedMap.has(spaceId)) {
        skippedQuarantined++;
        continue;
      }
      if (openDlqIds.has(spaceId)) {
        console.log(`⚠️ Space ${spaceId} currently has an open DLQ issue — skipping automated re-dispatch`);
        skippedDlq++;
        continue;
      }

      console.log(`\n🔎 Probing availability for ${spaceId}: ${info.url}...`);
      const probe = probeSpaceWithYtDlp(info.url, { cookiesPath, timeout: 25000 });
      if (!probe.ok) {
        const firstErrorLine = probe.error.trim().split('\n')[0];
        console.warn(`   ❌ Probe failed for ${spaceId}: ${firstErrorLine}`);
        if (isPermanentFailure(probe.error)) {
          const cleanReason = firstErrorLine
            .replace(/^ERROR:\s*\[twitter:spaces\]\s*[a-zA-Z0-9]+\s*:\s*/, '')
            .replace(/^ERROR:\s*/, '');
          console.log(`   🚨 Space ${spaceId} is permanently unavailable (${cleanReason}).`);
          const record = {
            space_id: spaceId,
            url: info.url,
            reason: cleanReason,
            quarantined_at: new Date().toISOString(),
            permanent: true,
          };
          quarantinedMap.set(spaceId, record);
          newlyQuarantined.push(record);
        }
        continue;
      }

      if (probe.liveStatus === 'is_live') {
        console.log(`   🔴 Space ${spaceId} is currently BROADCASTING LIVE. Deferring until conclusion.`);
        continue;
      }
      if (probe.liveStatus === 'is_upcoming') {
        console.log(`   ⏰ Space ${spaceId} is scheduled/upcoming — skipping.`);
        continue;
      }

      console.log(`   ✅ Space ${spaceId} is verified playable ("${probe.title || 'concluded space'}"). Ready to ingest.`);
      toDispatch.push({ ...info, title: probe.title });

      if (toDispatch.length >= LIMIT) {
        console.log(`Reached dispatch limit (${LIMIT}).`);
        break;
      }
    }
  } finally {
    cleanup();
  }

  console.log(`\n📊 Status Summary:`);
  console.log(`   - Discovered: ${discovered.size}`);
  console.log(`   - Already archived: ${skippedArchived}`);
  console.log(`   - Quarantined dead spaces: ${skippedQuarantined}`);
  console.log(`   - In open DLQ: ${skippedDlq}`);
  console.log(`   - Newly quarantined: ${newlyQuarantined.length}`);
  console.log(`   - Verified candidate spaces to dispatch: ${toDispatch.length}`);

  if (DRY_RUN) {
    console.log(`[✓] Dry-run enabled. Skipping quarantine file mutation, git push, and ingest dispatch.`);
    if (blockedOrEmptyHandles > 0) process.exitCode = 1;
    return;
  }

  if (newlyQuarantined.length > 0) {
    saveQuarantinedSpaces(quarantinedMap);
    try {
      execFileSync('git', ['config', 'user.name', 'github-actions[bot]']);
      execFileSync('git', ['config', 'user.email', 'github-actions[bot]@users.noreply.github.com']);
      execFileSync('git', ['add', 'config/quarantined_spaces.json']);
      execFileSync('git', ['commit', '-m', 'chore(dlq): auto-quarantine dead spaces [skip ci]']);
      execFileSync('git', ['push', 'origin', 'master']);
    } catch (gitErr) {
      console.warn(`Notice: Could not commit/push updated quarantine list: ${gitErr.message}`);
    }
  }

  if (toDispatch.length === 0) {
    console.log('[✓] No new playable Spaces to ingest at this time.');
    if (blockedOrEmptyHandles > 0) process.exitCode = 1;
    return;
  }

  let dispatchFailures = 0;
  console.log(`\n🚀 Dispatching ingest.yml for ${toDispatch.length} verified Space(s)...`);
  for (const sp of toDispatch) {
    console.log(`   Dispatching: ${sp.url} ("${sp.title || sp.spaceId}") from tab: ${sp.tab} (@${sp.foundVia})`);
    try {
      execFileSync('gh', ['workflow', 'run', 'ingest.yml', '-f', `space_url=${sp.url}`], {
        encoding: 'utf-8',
        env: { ...process.env, GITHUB_TOKEN },
      });
      console.log(`   [✓] Dispatched: ${sp.spaceId}`);
    } catch (e) {
      dispatchFailures++;
      console.error(`   [!] Failed dispatching ${sp.spaceId}: ${e.message}`);
    }
  }

  if (dispatchFailures > 0 || blockedOrEmptyHandles > 0) {
    process.exitCode = 1;
  }
  console.log(`\n[✓] SpacesDashboard sync finished!`);
}

scrapeSpacesDashboard().catch(err => {
  console.error(`[!] Fatal error:`, err);
  process.exit(1);
});
