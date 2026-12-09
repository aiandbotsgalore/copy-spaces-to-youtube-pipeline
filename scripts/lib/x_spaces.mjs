#!/usr/bin/env node
/**
 * scripts/lib/x_spaces.mjs
 * Shared, hardened utilities for X Spaces discovery, cookie lifecycle,
 * GitHub Releases pagination, quarantine management, and yt-dlp probing.
 */

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

export const VALID_X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
export const SPACE_URL_REGEX =
  /(?:https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/i\/)?spaces\/(1[a-zA-Z0-9]{12,15})(?![a-zA-Z0-9])/gi;
export const SPACE_ID_STRICT_REGEX =
  /(?<![a-zA-Z0-9])(1[a-zA-Z0-9]{12,15})(?![a-zA-Z0-9])/g;

export const DEFAULT_WATCHED_CFG = path.resolve('config/watched_hosts.json');
export const DEFAULT_QUARANTINE_FILE = path.resolve('config/quarantined_spaces.json');
export const YT_DLP_PLUGIN_DIR = path.resolve('scripts/ytdlp_plugins');

export function sanitizeHandle(raw) {
  return String(raw || '').trim().replace(/^@/, '');
}

export function validateHandle(raw) {
  const clean = sanitizeHandle(raw);
  if (!VALID_X_HANDLE_RE.test(clean)) {
    throw new Error(`Invalid X handle '${raw}'. Must match /^[A-Za-z0-9_]{1,15}$/.`);
  }
  return clean;
}

export function loadWatchedProfiles(cfgPath = DEFAULT_WATCHED_CFG) {
  if (!existsSync(cfgPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    if (Array.isArray(parsed?.profiles)) {
      return parsed.profiles.filter(p => p && VALID_X_HANDLE_RE.test(sanitizeHandle(p.handle)));
    }
    const handles = Array.isArray(parsed) ? parsed : (parsed?.handles || []);
    return handles
      .map(h => sanitizeHandle(h))
      .filter(h => VALID_X_HANDLE_RE.test(h))
      .map(h => ({
        id: h.toLowerCase(),
        handle: h,
        displayName: `@${h}`,
        role: 'Watched Host',
        isCoreHost: true,
        priority: false,
        watchSources: ['x-timeline'],
      }));
  } catch (err) {
    console.warn(`⚠️ Could not parse ${cfgPath}: ${err.message}`);
    return [];
  }
}

export function loadWatchedHandles(cfgPath = DEFAULT_WATCHED_CFG, filterSource = null) {
  const profiles = loadWatchedProfiles(cfgPath);
  return profiles
    .filter(p => !filterSource || (Array.isArray(p.watchSources) && p.watchSources.includes(filterSource)))
    .map(p => sanitizeHandle(p.handle))
    .filter(h => VALID_X_HANDLE_RE.test(h));
}

export function writeXactionsConfig(authToken, csrfToken) {
  if (!authToken) return false;
  try {
    const configDir = path.join(os.homedir(), '.xactions');
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ authToken, ...(csrfToken ? { csrfToken } : {}) }, null, 2),
      { encoding: 'utf-8', mode: 0o600 }
    );
    return true;
  } catch (err) {
    console.warn(`⚠️ Could not write xactions config: ${err.message}`);
    return false;
  }
}

export function createTempCookiesFile(authToken, csrfToken) {
  if (!authToken) {
    return { cookiesPath: null, cleanup: () => {} };
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'spacepipe-cookies-'));
  const cookiesPath = path.join(tmpDir, 'cookies.txt');
  const lines = [
    '# Netscape HTTP Cookie File',
    `.x.com\tTRUE\t/\tTRUE\t1893456000\tauth_token\t${authToken}`,
    csrfToken ? `.x.com\tTRUE\t/\tTRUE\t1893456000\tct0\t${csrfToken}` : '',
    `.twitter.com\tTRUE\t/\tTRUE\t1893456000\tauth_token\t${authToken}`,
    csrfToken ? `.twitter.com\tTRUE\t/\tTRUE\t1893456000\tct0\t${csrfToken}` : '',
  ].filter(Boolean).join('\n') + '\n';

  writeFileSync(cookiesPath, lines, { encoding: 'utf-8', mode: 0o600 });

  const cleanup = () => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  };
  return { cookiesPath, cleanup };
}

let cachedXactionsBin = null;
export function resolveXactionsRunner() {
  if (cachedXactionsBin) return cachedXactionsBin;
  const binName = process.platform === 'win32' ? 'xactions.cmd' : 'xactions';
  try {
    execFileSync(binName, ['--version'], { stdio: 'ignore', timeout: 5000 });
    cachedXactionsBin = { cmd: binName, prefixArgs: [] };
    return cachedXactionsBin;
  } catch {
    const npxName = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    cachedXactionsBin = { cmd: npxName, prefixArgs: ['-y', 'xactions'] };
    return cachedXactionsBin;
  }
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(ms));
}

export function runXactions(args, opts = {}) {
  const { cmd, prefixArgs } = resolveXactionsRunner();
  const attempts = Math.max(1, Number(opts.attempts || 2));
  const backoffMs = Math.max(0, Number(opts.backoffMs ?? 2000));
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return execFileSync(cmd, [...prefixArgs, ...args], {
        encoding: 'utf-8',
        timeout: opts.timeout || 60000,
        env: opts.env || { ...process.env, CI: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      lastErr = err;
      if (i < attempts) sleepSync(backoffMs * i);
    }
  }
  throw lastErr;
}

/**
 * Fetches all release tags via `gh release list --limit 5000` with retries (fails closed on persistent API errors).
 */
export function getExistingReleaseTags({ repo = null, token = null, attempts = 3, backoffMs = 2000 } = {}) {
  const env = { ...process.env };
  if (token) {
    env.GITHUB_TOKEN = token;
    env.GH_TOKEN = token;
  }
  const args = ['release', 'list', '--limit', '5000', '--json', 'tagName'];
  if (repo) args.push('--repo', repo);

  let lastErr;
  for (let i = 1; i <= Math.max(1, attempts); i++) {
    try {
      const raw = execFileSync('gh', args, {
        encoding: 'utf-8',
        env,
        timeout: 45000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const parsed = JSON.parse(raw || '[]');
      const tags = new Set();
      for (const item of parsed) {
        if (item && typeof item.tagName === 'string' && item.tagName) {
          tags.add(item.tagName);
        }
      }
      return tags;
    } catch (err) {
      lastErr = err;
      if (i < attempts) sleepSync(backoffMs * i);
    }
  }
  throw lastErr;
}

export function isSpaceArchived(releaseTagsSet, spaceId) {
  if (!spaceId || !releaseTagsSet) return false;
  if (releaseTagsSet.has(spaceId)) return true;
  const suffix = `_${spaceId}`;
  for (const tag of releaseTagsSet) {
    if (tag.endsWith(suffix) || tag === spaceId) return true;
  }
  return false;
}

export function loadQuarantinedSpaces(quarantineFile = DEFAULT_QUARANTINE_FILE) {
  if (!existsSync(quarantineFile)) return new Map();
  try {
    const raw = JSON.parse(readFileSync(quarantineFile, 'utf-8'));
    const list = Array.isArray(raw) ? raw : (raw.quarantined_spaces || []);
    const map = new Map();
    for (const item of list) {
      const id = item.space_id || item.spaceId;
      if (id) map.set(id, item);
    }
    return map;
  } catch (err) {
    console.warn(`⚠️ Could not parse ${quarantineFile}: ${err.message}`);
    return new Map();
  }
}

export function saveQuarantinedSpaces(map, quarantineFile = DEFAULT_QUARANTINE_FILE) {
  const data = {
    quarantined_spaces: Array.from(map.values()),
  };
  writeFileSync(quarantineFile, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function collectUrlAndTextCandidates(obj, candidates) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj.urls)) {
    for (const u of obj.urls) {
      if (typeof u === 'string' && u) candidates.push(u);
      else if (u && typeof u === 'object') {
        if (typeof u.expanded_url === 'string' && u.expanded_url) candidates.push(u.expanded_url);
        if (typeof u.url === 'string' && u.url) candidates.push(u.url);
      }
    }
  }
  const text = obj.fullText || obj.text || '';
  if (text) candidates.push(text);
  if (obj.card && typeof obj.card === 'object') {
    candidates.push(JSON.stringify(obj.card));
  }
}

export function extractSpacesFromTweets(tweets, handle) {
  const discoveredSpaces = new Map();
  const recordMatch = (id, tweet, text) => {
    if (!id || discoveredSpaces.has(id)) return;
    discoveredSpaces.set(id, {
      spaceId: id,
      url: `https://x.com/i/spaces/${id}`,
      tweetUrl: tweet.permanentUrl || '',
      tweetText: text || tweet.text || '',
      createdAt: tweet.timeParsed || tweet.createdAt || '',
      foundVia: handle,
    });
  };

  for (const tweet of tweets || []) {
    if (!tweet || typeof tweet !== 'object') continue;
    const candidates = [];
    const bodyText = tweet.fullText || tweet.text || '';
    collectUrlAndTextCandidates(tweet, candidates);
    if (tweet.quotedTweet) collectUrlAndTextCandidates(tweet.quotedTweet, candidates);
    if (tweet.retweetedTweet) collectUrlAndTextCandidates(tweet.retweetedTweet, candidates);

    for (const raw of candidates) {
      if (typeof raw !== 'string' || !raw) continue;
      SPACE_URL_REGEX.lastIndex = 0;
      for (const match of raw.matchAll(SPACE_URL_REGEX)) {
        recordMatch(match[1], tweet, bodyText);
      }
    }
  }
  return discoveredSpaces;
}

const PERMANENT_PROBE_ERR_RE = /denied by access control|replay is disabled|no longer available|not found/i;

export function probeSpaceWithYtDlp(url, { cookiesPath = null, timeout = 25000, attempts = 2 } = {}) {
  const runOnce = (useCookies) => {
    const args = [];
    if (existsSync(YT_DLP_PLUGIN_DIR)) {
      args.push('--plugin-dirs', YT_DLP_PLUGIN_DIR);
    }
    if (useCookies && cookiesPath && existsSync(cookiesPath)) {
      args.push('--cookies', cookiesPath);
    }
    args.push(
      '--print', '%(live_status)s|||%(uploader_id)s|||%(uploader)s|||%(title)s|||%(description)s',
      '--no-warnings',
      url
    );
    const output = execFileSync('yt-dlp', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout,
      encoding: 'utf-8',
    }).trim();
    const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
    const lastLine = lines[lines.length - 1] || '';
    const parts = lastLine.split('|||');
    return {
      ok: true,
      liveStatus: parts[0] || 'unknown',
      uploaderId: parts[1] || '',
      uploader: parts[2] || '',
      title: parts[3] || '',
      description: parts[4] || '',
    };
  };

  let lastErr = '';
  for (let i = 1; i <= Math.max(1, attempts); i++) {
    try {
      // On retry 2, drop cookies if cookies were provided (recovers from stale X cookie on public replays)
      return runOnce(i === 1);
    } catch (err) {
      lastErr = (err.stderr || err.stdout || err.message || '').toString();
      if (PERMANENT_PROBE_ERR_RE.test(lastErr)) break;
      if (i < attempts) sleepSync(1500 * i);
    }
  }
  return { ok: false, error: lastErr };
}
