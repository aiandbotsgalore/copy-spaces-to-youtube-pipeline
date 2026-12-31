#!/usr/bin/env node
/**
 * One-command setup for SpacePipe's managed @username auto-watch service X account.
 *
 * Reads X_SERVICE_AUTH_TOKEN and X_SERVICE_CT0 (and optional X_SERVICE_LIST_ID)
 * from environment variables (never logs raw secret values), verifies the X session,
 * creates a Public X List if none is provided, verifies syndication readability,
 * and writes the 3 secrets to Cloudflare Pages (`spacepipe-studio`) and
 * `spacepipe-public-watcher`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const X_PUBLIC_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const X_WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const authToken = (process.env.X_SERVICE_AUTH_TOKEN || '').trim();
let ct0 = (process.env.X_SERVICE_CT0 || '').trim();
let listId = (process.env.X_SERVICE_LIST_ID || '').trim();

if (!authToken) {
  console.error('Missing X_SERVICE_AUTH_TOKEN environment variable.');
  process.exit(1);
}

function authHeaders(ct0Val, contentType) {
  return {
    authorization: X_PUBLIC_BEARER,
    ...(ct0Val ? { 'x-csrf-token': ct0Val } : {}),
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'en',
    cookie: ct0Val ? `auth_token=${authToken}; ct0=${ct0Val}` : `auth_token=${authToken}`,
    origin: 'https://x.com',
    referer: 'https://x.com/home',
    'user-agent': X_WEB_UA,
    ...(contentType ? { 'content-type': contentType } : {}),
  };
}

function extractCt0(res) {
  const sc = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie().join('; ')
    : (res.headers.get('set-cookie') || '');
  const m = sc.match(/\bct0=([a-f0-9]{32,160})/i);
  return m ? m[1] : null;
}

async function main() {
  // 1. Verify X session via stable v1.1 lists/ownerships.json and check existing pool list
  let res = await fetch('https://api.x.com/1.1/lists/ownerships.json', {
    headers: authHeaders(ct0),
  });
  const freshCt0 = extractCt0(res);
  if (freshCt0 && (!ct0 || res.status !== 200)) {
    ct0 = freshCt0;
    res = await fetch('https://api.x.com/1.1/lists/ownerships.json', {
      headers: authHeaders(ct0),
    });
  }
  if (!res.ok) {
    console.error(`X session verification failed (HTTP ${res.status}). Cookies may be expired or invalid.`);
    process.exit(1);
  }
  const ownData = await res.json();
  const ownedLists = Array.isArray(ownData?.lists) ? ownData.lists : [];
  if (!listId) {
    const existing = ownedLists.find(l => l?.name === 'SpacePipe Watch Pool' && l?.mode === 'public');
    if (existing?.id_str) {
      listId = String(existing.id_str);
      console.log(`Reusing existing Public X List: https://x.com/i/lists/${listId}`);
    }
  }

  if (!ct0) {
    console.error('Could not obtain ct0 CSRF token from session.');
    process.exit(1);
  }

  // 2. Create Public X List if not provided
  if (!listId) {
    const createRes = await fetch('https://api.x.com/1.1/lists/create.json', {
      method: 'POST',
      headers: authHeaders(ct0, 'application/x-www-form-urlencoded'),
      body: new URLSearchParams({
        name: 'SpacePipe Watch Pool',
        mode: 'public',
        description: 'Automated public Space discovery feed.',
      }).toString(),
    });
    const createTxt = await createRes.text();
    let created = null;
    try {
      created = JSON.parse(createTxt);
    } catch {}
    listId = String(created?.id_str || created?.id || '').trim();
    if (!createRes.ok || !/^\d{6,24}$/.test(listId)) {
      console.error(`Could not auto-create Public X List (HTTP ${createRes.status}): ${createTxt.slice(0, 200)}`);
      process.exit(1);
    }
    console.log(`Created Public X List: https://x.com/i/lists/${listId}`);
  }

  // 3. Verify zero-cookie syndication readability of the Public X List
  const synRes = await fetch(
    `https://syndication.twitter.com/srv/timeline-list/list-id/${encodeURIComponent(listId)}`,
    { headers: { 'user-agent': X_WEB_UA } }
  );
  if (!synRes.ok) {
    console.error(`Public X List ${listId} failed zero-cookie syndication check (HTTP ${synRes.status}).`);
    process.exit(1);
  }
  console.log(`Verified Public X List ${listId} is readable via zero-cookie syndication (HTTP ${synRes.status}).`);

  // 4. Push secrets to Cloudflare Pages (`spacepipe-studio`) and `spacepipe-public-watcher`
  const localWrangler = path.join(
    ROOT,
    'cloudflare',
    'search-worker',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  );
  const wranglerCmd = fs.existsSync(localWrangler) ? localWrangler : 'npx';
  const prefix = fs.existsSync(localWrangler) ? [] : ['wrangler'];

  function putSecret(args, secretVal, label) {
    const out = spawnSync(wranglerCmd, [...prefix, ...args], {
      cwd: ROOT,
      input: `${secretVal}\n`,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    });
    if (out.status !== 0) {
      console.error(`Failed setting ${label}: ${out.stderr || out.stdout}`);
      process.exit(1);
    }
    console.log(`Updated secret: ${label}`);
  }

  putSecret(['pages', 'secret', 'put', 'X_SERVICE_AUTH_TOKEN', '--project-name', 'spacepipe-studio'], authToken, 'Pages X_SERVICE_AUTH_TOKEN');
  putSecret(['pages', 'secret', 'put', 'X_SERVICE_CT0', '--project-name', 'spacepipe-studio'], ct0, 'Pages X_SERVICE_CT0');
  putSecret(['pages', 'secret', 'put', 'X_SERVICE_LIST_ID', '--project-name', 'spacepipe-studio'], listId, 'Pages X_SERVICE_LIST_ID');
  putSecret(
    ['secret', 'put', 'X_SERVICE_LIST_ID', '--config', 'cloudflare/public-watcher-worker/wrangler.jsonc'],
    listId,
    'Cron Worker X_SERVICE_LIST_ID'
  );

  console.log('\nDone! Direct @username auto-watching is now live on https://spacepipe.app.');
}

main().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
