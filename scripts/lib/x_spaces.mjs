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

// ─── Zero-Cookie Public X List Discovery & AudioSpaceById Participant Scanner ──

const X_WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const X_PUBLIC_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const AUDIOSPACE_BY_ID_HASH = 'zm3JmUpYWDXIUsf_33-ZrA';

let cachedGuestToken = null;
let cachedGuestTokenAt = 0;

export function extractPublicListId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const fromUrl = s.match(/\/lists\/(\d{6,24})/i);
  if (fromUrl) return fromUrl[1];
  if (/^\d{6,24}$/.test(s)) return s;
  return null;
}

export function loadPublicListIds(cfgPath = DEFAULT_WATCHED_CFG) {
  const ids = new Set();
  const envRaw = process.env.X_PUBLIC_LIST_IDS || process.env.X_PUBLIC_LIST_ID || '';
  for (const part of envRaw.split(',')) {
    const id = extractPublicListId(part);
    if (id) ids.add(id);
  }
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      const single = extractPublicListId(parsed?.publicListId || parsed?.publicListUrl);
      if (single) ids.add(single);
      if (Array.isArray(parsed?.publicListIds)) {
        for (const item of parsed.publicListIds) {
          const id = extractPublicListId(item);
          if (id) ids.add(id);
        }
      }
    } catch {}
  }
  return Array.from(ids);
}

/**
 * Fetches newest top-level tweets/retweets/quote-tweets from a PUBLIC X List with zero cookies.
 * Retries once immediately on HTTP 429 to handle X's dual round-robin Envoy rate-limit pools.
 */
export async function fetchSpacesFromPublicList(listId, { timeoutMs = 15000 } = {}) {
  const cleanId = extractPublicListId(listId);
  if (!cleanId) {
    return { ok: false, error: `Invalid public X List ID: ${listId}`, spaces: new Map(), entryCount: 0 };
  }
  const url = `https://syndication.twitter.com/srv/timeline-list/list-id/${cleanId}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { 'user-agent': X_WEB_UA },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) {
      res = await fetch(url, {
        headers: { 'user-agent': X_WEB_UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err), spaces: new Map(), entryCount: 0 };
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status} from public X List ${cleanId}`,
      spaces: new Map(),
      entryCount: 0,
    };
  }

  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) {
    return { ok: false, error: 'Missing __NEXT_DATA__ in list response', spaces: new Map(), entryCount: 0 };
  }

  let entries = [];
  try {
    entries = JSON.parse(match[1])?.props?.pageProps?.timeline?.entries || [];
  } catch (err) {
    return { ok: false, error: `Failed to parse list JSON: ${err.message}`, spaces: new Map(), entryCount: 0 };
  }

  const spaces = new Map();
  const record = (spaceId, tweet, source) => {
    if (!spaceId || spaces.has(spaceId)) return;
    const screenName = tweet?.user?.screen_name || `list:${cleanId}`;
    spaces.set(spaceId, {
      spaceId,
      url: `https://x.com/i/spaces/${spaceId}`,
      tweetUrl: tweet?.id_str && tweet?.user?.screen_name
        ? `https://x.com/${tweet.user.screen_name}/status/${tweet.id_str}`
        : '',
      tweetText: tweet?.full_text || tweet?.text || '',
      createdAt: tweet?.created_at || '',
      foundVia: screenName,
      discoverySource: `public-x-list:${cleanId}:${source}`,
    });
  };

  for (const entry of entries) {
    const t = entry?.content?.tweet;
    if (!t || typeof t !== 'object') continue;
    // Note: syndication uses quoted_status (NOT quoted_tweet) and retweeted_status
    const nodes = [t, t.retweeted_status, t.quoted_status].filter(Boolean);
    for (const node of nodes) {
      if (node.card?.name?.includes('audiospace') && node.card?.binding_values?.id?.string_value) {
        record(node.card.binding_values.id.string_value, t, 'card');
      }
      for (const u of node.entities?.urls || []) {
        const expanded = String(u?.expanded_url || u?.url || '');
        if (!expanded) continue;
        SPACE_URL_REGEX.lastIndex = 0;
        for (const m of expanded.matchAll(SPACE_URL_REGEX)) {
          record(m[1], t, 'expanded_url');
        }
      }
    }
  }

  return {
    ok: true,
    status: res.status,
    remaining: res.headers.get('x-rate-limit-remaining'),
    limit: res.headers.get('x-rate-limit-limit'),
    entryCount: entries.length,
    spaces,
  };
}

async function getXGuestToken({ forceRefresh = false, timeoutMs = 10000 } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedGuestToken && now - cachedGuestTokenAt < 10 * 60 * 1000) {
    return cachedGuestToken;
  }
  const res = await fetch('https://api.x.com/1.1/guest/activate.json', {
    method: 'POST',
    headers: { authorization: X_PUBLIC_BEARER, 'user-agent': X_WEB_UA },
    body: '',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`guest/activate.json HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.guest_token) throw new Error('guest_token missing in activate response');
  cachedGuestToken = data.guest_token;
  cachedGuestTokenAt = now;
  return cachedGuestToken;
}

export function mapAudioSpaceStateToLiveStatus(state) {
  const s = String(state || '').toLowerCase();
  if (s === 'running') return 'is_live';
  if (s === 'ended') return 'was_live';
  if (s === 'timedout') return 'post_live';
  if (s === 'notstarted') return 'is_upcoming';
  if (s === 'canceled' || s === 'cancelled') return 'canceled';
  return 'unknown';
}

/**
 * Zero-cookie Space inspector via X's AudioSpaceById GraphQL endpoint (500 req/15min per guest token).
 * Returns broadcast state, replay availability, host, title, scheduled_start, and full participant rosters
 * (admins/co-hosts, speakers, and listeners) — including protected accounts currently in a public Space!
 */
export async function probeSpaceWithAudioSpaceById(spaceId, { timeoutMs = 12000 } = {}) {
  if (!spaceId) return { ok: false, error: 'Missing spaceId' };

  const callGraphQL = async (guestToken) => {
    const vars = encodeURIComponent(
      JSON.stringify({
        id: spaceId,
        isMetatagsQuery: false,
        withReplays: true,
        withListeners: true,
      })
    );
    const feats = encodeURIComponent(
      JSON.stringify({
        spaces_2022_h2_spaces_communities: true,
        spaces_2022_h2_clipping: true,
        responsive_web_edit_tweet_api_enabled: true,
      })
    );
    return fetch(
      `https://x.com/i/api/graphql/${AUDIOSPACE_BY_ID_HASH}/AudioSpaceById?variables=${vars}&features=${feats}`,
      {
        headers: {
          authorization: X_PUBLIC_BEARER,
          'x-guest-token': guestToken,
          'user-agent': X_WEB_UA,
        },
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
  };

  try {
    let token = await getXGuestToken({ timeoutMs });
    let res = await callGraphQL(token);
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      token = await getXGuestToken({ forceRefresh: true, timeoutMs });
      res = await callGraphQL(token);
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `AudioSpaceById HTTP ${res.status}` };
    }

    const json = await res.json();
    const audioSpace = json?.data?.audioSpace;
    const m = audioSpace?.metadata;
    if (!m) {
      return { ok: false, error: 'AudioSpace metadata missing (Space deleted or unavailable)' };
    }

    const creatorResult = m.creator_results?.result || {};
    const uploaderId = creatorResult.core?.screen_name || creatorResult.legacy?.screen_name || '';
    const uploader = creatorResult.core?.name || creatorResult.legacy?.name || '';
    const participants = audioSpace?.participants || {};
    const admins = Array.isArray(participants.admins) ? participants.admins : [];
    const speakers = Array.isArray(participants.speakers) ? participants.speakers : [];
    const listeners = Array.isArray(participants.listeners) ? participants.listeners : [];

    const handleSet = new Set();
    const nameSet = new Set();
    const addHandle = (h) => {
      const clean = sanitizeHandle(h).toLowerCase();
      if (clean) handleSet.add(clean);
    };
    const addName = (n) => {
      const clean = String(n || '').trim();
      if (clean) nameSet.add(clean);
    };

    addHandle(uploaderId);
    addName(uploader);
    for (const bucket of [admins, speakers, listeners]) {
      for (const p of bucket) {
        addHandle(p?.twitter_screen_name);
        addName(p?.display_name);
      }
    }

    return {
      ok: true,
      state: m.state || 'Unknown',
      liveStatus: mapAudioSpaceStateToLiveStatus(m.state),
      uploaderId,
      uploader,
      title: m.title || '',
      isReplayAvailable: Boolean(m.is_space_available_for_replay),
      mediaKey: m.media_key || '',
      endedAt: m.ended_at ? Number(m.ended_at) : null,
      scheduledStart: m.scheduled_start ? Number(m.scheduled_start) : null,
      liveListeners: Number(m.total_live_listeners ?? 0),
      admins: admins.map(p => sanitizeHandle(p?.twitter_screen_name)).filter(Boolean),
      speakers: speakers.map(p => sanitizeHandle(p?.twitter_screen_name)).filter(Boolean),
      listeners: listeners.map(p => sanitizeHandle(p?.twitter_screen_name)).filter(Boolean),
      participantHandles: Array.from(handleSet),
      participantNames: Array.from(nameSet),
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function textMentionsAnyHandle(text, handleSet) {
  if (!text || !handleSet || handleSet.size === 0) return null;
  const lower = String(text).toLowerCase();
  for (const h of handleSet) {
    if (!h || h.length < 4) continue;
    const re = new RegExp(`(?:^|[^a-z0-9_])@?${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_])`, 'i');
    if (re.test(lower)) return h;
  }
  return null;
}

/**
 * Pure recording policy evaluator shared by auto_detect_spaces.mjs and live_recorder_daemon.mjs.
 *
 * Guarantees:
 * - Any profile with `recordAllAppearances: true` (e.g. `sweetnsavvvy`) approves ANY Space she enters
 *   (whether as host, co-host/admin, speaker, or listener — even in an unrelated host's Space).
 * - If that Space is currently live (`is_live`), live recording mode (`shouldRecordLive = true`) is
 *   activated immediately — especially when the host is NOT recording (`isReplayAvailable === false`).
 * - Any Space hosted by an account in `watched_hosts.json` or directly hosted by a member of your
 *   watched Public X List is approved.
 * - UNIVERSAL UNRECORDED LIVE RULE: Whenever ANY watched/followed host goes live on X with
 *   recording/replay disabled (`isReplayAvailable === false`), live recording (`shouldRecordLive = true`)
 *   is activated immediately (and chains via seamless live-relay handoff to record the Space in full).
 * - Spaces found via or mentioning a core creator remain approved.
 *
 * @param {{ probe?: any, audioMeta?: any, space?: any, profiles?: any[] }} params
 */
export function evaluateSpaceRecordingPolicy({ probe = null, audioMeta = null, space = {}, profiles = [] }) {
  const watchedHandles = new Set();
  const coreHandles = new Set();
  const priorityHandles = new Set();
  const mustRecordAllHandles = new Set();
  const forceLiveIfUnrecordedHandles = new Set();

  for (const p of profiles || []) {
    const h = sanitizeHandle(p?.handle).toLowerCase();
    if (!h) continue;
    watchedHandles.add(h);
    if (p.isCoreHost !== false) coreHandles.add(h);
    if (p.priority) priorityHandles.add(h);
    if (p.recordAllAppearances) mustRecordAllHandles.add(h);
    if (p.forceLiveIfUnrecorded || p.recordAllAppearances) forceLiveIfUnrecordedHandles.add(h);
  }

  const liveStatus = audioMeta?.ok ? audioMeta.liveStatus : (probe?.liveStatus || 'unknown');
  const isReplayAvailable = audioMeta?.ok
    ? audioMeta.isReplayAvailable
    : (typeof probe?.isReplayAvailable === 'boolean' ? probe.isReplayAvailable : null);
  const endedAt = audioMeta?.ok && audioMeta.endedAt ? Number(audioMeta.endedAt) : null;
  const isExpiredReplay =
    (liveStatus === 'was_live' || liveStatus === 'post_live') &&
    endedAt !== null &&
    Number.isFinite(endedAt) &&
    Date.now() - endedAt > 32 * 24 * 60 * 60 * 1000;

  if (liveStatus === 'canceled' || isExpiredReplay) {
    return {
      isApproved: false,
      shouldDeferLive: false,
      shouldRecordLive: false,
      isUpcoming: false,
      isUnrecordableEnded: true,
      matchedMustRecord: null,
      reason: liveStatus === 'canceled' ? 'canceled_space' : 'expired_replay_over_32d',
    };
  }
  const uploaderId = audioMeta?.ok && audioMeta.uploaderId ? audioMeta.uploaderId : (probe?.uploaderId || '');
  const uploader = audioMeta?.ok && audioMeta.uploader ? audioMeta.uploader : (probe?.uploader || '');
  const title = audioMeta?.ok && audioMeta.title ? audioMeta.title : (probe?.title || '');
  const description = probe?.description || '';
  const tweetText = space?.tweetText || '';

  const uploaderIdLower = sanitizeHandle(uploaderId).toLowerCase();
  const uploaderLower = sanitizeHandle(uploader).toLowerCase();
  const foundViaLower = sanitizeHandle(space?.foundVia).toLowerCase();
  const participantHandles = new Set(
    (audioMeta?.participantHandles || []).map(h => sanitizeHandle(h).toLowerCase()).filter(Boolean)
  );
  if (uploaderIdLower) participantHandles.add(uploaderIdLower);

  const combinedText = `${title} ${description} ${tweetText}`;

  // 1) Check `recordAllAppearances` (e.g. sweetnsavvvy) across host, admins, speakers, listeners, & text
  let matchedMustRecord = null;
  for (const h of mustRecordAllHandles) {
    if (participantHandles.has(h) || foundViaLower === h) {
      matchedMustRecord = h;
      break;
    }
  }
  if (!matchedMustRecord) {
    matchedMustRecord = textMentionsAnyHandle(combinedText, mustRecordAllHandles);
  }

  if (matchedMustRecord) {
    if (liveStatus === 'is_upcoming') {
      return {
        isApproved: false,
        shouldDeferLive: false,
        shouldRecordLive: false,
        isUpcoming: true,
        isUnrecordableEnded: false,
        matchedMustRecord,
        reason: `upcoming_for_${matchedMustRecord}`,
      };
    }
    if ((liveStatus === 'was_live' || liveStatus === 'post_live') && isReplayAvailable === false) {
      return {
        isApproved: false,
        shouldDeferLive: false,
        shouldRecordLive: false,
        isUpcoming: false,
        isUnrecordableEnded: true,
        matchedMustRecord,
        reason: `ended_replay_disabled_for_${matchedMustRecord}`,
      };
    }
    const isLive = liveStatus === 'is_live';
    const hostNotRecording = isReplayAvailable === false;
    const mustForceLive =
      isLive &&
      (hostNotRecording ||
        forceLiveIfUnrecordedHandles.has(matchedMustRecord) ||
        priorityHandles.has(matchedMustRecord));

    return {
      isApproved: true,
      shouldDeferLive: false,
      shouldRecordLive: mustForceLive,
      isUpcoming: false,
      isUnrecordableEnded: false,
      matchedMustRecord,
      hostNotRecording,
      reason: isLive
        ? hostNotRecording
          ? `must_record_live_host_not_recording:${matchedMustRecord}`
          : `must_record_live_guaranteed:${matchedMustRecord}`
        : `must_record_replay:${matchedMustRecord}`,
    };
  }

  if (liveStatus === 'is_upcoming') {
    return {
      isApproved: false,
      shouldDeferLive: false,
      shouldRecordLive: false,
      isUpcoming: true,
      isUnrecordableEnded: false,
      matchedMustRecord: null,
      reason: 'upcoming',
    };
  }

  if ((liveStatus === 'was_live' || liveStatus === 'post_live') && isReplayAvailable === false) {
    return {
      isApproved: false,
      shouldDeferLive: false,
      shouldRecordLive: false,
      isUpcoming: false,
      isUnrecordableEnded: true,
      matchedMustRecord: null,
      reason: 'ended_replay_disabled',
    };
  }

  const isPriority =
    priorityHandles.has(uploaderIdLower) ||
    priorityHandles.has(foundViaLower) ||
    Array.from(priorityHandles).some(h => participantHandles.has(h));

  const isWatchedHost = watchedHandles.has(uploaderIdLower) || watchedHandles.has(uploaderLower);
  const isFromWatchedPublicList = String(space?.discoverySource || '').startsWith('public-x-list:');
  const isListMemberHost = Boolean(
    isFromWatchedPublicList && uploaderIdLower && foundViaLower && uploaderIdLower === foundViaLower
  );
  const isFollowedOrWatchedHost = isWatchedHost || isListMemberHost;
  const isCoreHost = coreHandles.has(uploaderIdLower) || coreHandles.has(uploaderLower);
  const isFoundViaCoreFeed = coreHandles.has(foundViaLower);
  const mentionsCore = Boolean(textMentionsAnyHandle(combinedText, coreHandles));
  const coreInParticipants = Array.from(coreHandles).some(h => participantHandles.has(h));

  const isApproved =
    isFollowedOrWatchedHost || isCoreHost || isFoundViaCoreFeed || mentionsCore || coreInParticipants;

  if (!isApproved) {
    return {
      isApproved: false,
      shouldDeferLive: false,
      shouldRecordLive: false,
      isUpcoming: false,
      isUnrecordableEnded: false,
      matchedMustRecord: null,
      reason: 'not_in_watchlist',
    };
  }

  if (liveStatus === 'is_live') {
    // Universal rule: force live recording for ANY followed/watched host broadcasting with replay disabled!
    const hostNotRecording = isReplayAvailable === false;
    if (isPriority || (isFollowedOrWatchedHost && hostNotRecording)) {
      return {
        isApproved: true,
        shouldDeferLive: false,
        shouldRecordLive: true,
        isUpcoming: false,
        isUnrecordableEnded: false,
        matchedMustRecord: null,
        hostNotRecording,
        reason: hostNotRecording ? 'watched_host_live_not_recording' : 'priority_live',
      };
    }
    return {
      isApproved: false,
      shouldDeferLive: true,
      shouldRecordLive: false,
      isUpcoming: false,
      isUnrecordableEnded: false,
      matchedMustRecord: null,
      hostNotRecording,
      reason: 'live_deferred_awaiting_replay',
    };
  }

  return {
    isApproved: true,
    shouldDeferLive: false,
    shouldRecordLive: false,
    isUpcoming: false,
    isUnrecordableEnded: false,
    matchedMustRecord: null,
    reason: isFollowedOrWatchedHost ? 'watched_host_replay' : 'core_circle_replay',
  };
}
