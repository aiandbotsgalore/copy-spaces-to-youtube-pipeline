#!/usr/bin/env node
/**
 * scripts/live_recorder_daemon.mjs
 * SpacePipe 24/7 Always-On Live Space Detection & Recording Daemon
 *
 * Runs continuously on a VPS to:
 * 1. Monitor core hosts from config/watched_hosts.json
 * 2. Authenticate with X session cookies from environment secrets
 * 3. Detect when a Space is broadcasting live
 * 4. Immediately stream and record audio via scripts/record_live_space.sh
 * 5. Upload finished audio to GitHub Releases and trigger transcription
 */

import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, appendFileSync, openSync, closeSync } from 'fs';
import path from 'path';
import {
  createTempCookiesFile,
  extractSpacesFromTweets,
  getExistingReleaseTags,
  isSpaceArchived,
  loadQuarantinedSpaces,
  loadWatchedProfiles,
  probeSpaceWithYtDlp,
  runXactions,
  sanitizeHandle,
  validateHandle,
  writeXactionsConfig,
} from './lib/x_spaces.mjs';

const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_SECS || '60', 10) * 1000;
const PROFILES = loadWatchedProfiles();
const CORE_CREATORS = new Set(
  PROFILES.filter(p => p.isCoreHost !== false).map(p => sanitizeHandle(p.handle).toLowerCase())
);

const RAW_HANDLES = process.env.X_HANDLES || '';
const HANDLES = RAW_HANDLES
  ? RAW_HANDLES.split(',').map(h => validateHandle(h))
  : PROFILES.map(p => validateHandle(p.handle));

const TWEET_LIMIT = parseInt(process.env.TWEET_LIMIT || '15', 10);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const GITHUB_REPO = process.env.GITHUB_REPOSITORY || 'aiandbotsgalore/copy-spaces-to-youtube-pipeline';

let authToken = process.env.X_AUTH_TOKEN || process.env.TWITTER_AUTH_TOKEN;
let csrfToken = process.env.X_CT0 || process.env.X_CSRF_TOKEN || process.env.TWITTER_CT0;

if (authToken && writeXactionsConfig(authToken, csrfToken)) {
  console.log('🔑 Authenticated X session configured for xactions.');
}

let cookieState = createTempCookiesFile(authToken, csrfToken);
if (cookieState.cookiesPath) {
  console.log('🍪 Temporary authenticated cookies file created for yt-dlp.');
}

function cleanupResources() {
  cookieState.cleanup();
}
process.on('exit', cleanupResources);
process.on('SIGINT', () => {
  cleanupResources();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupResources();
  process.exit(0);
});

console.log('======================================================================');
console.log('🛰️ SpacePipe Live Recording Daemon Initialized');
console.log(`📡 Monitored Handles (${HANDLES.length}): ${HANDLES.map(h => '@' + h).join(', ')}`);
console.log(`⏱️ Polling Interval: ${POLL_INTERVAL_MS / 1000}s`);
console.log(`📦 GitHub Repo: ${GITHUB_REPO}`);
console.log('======================================================================');

// ─── State & Helpers ──────────────────────────────────────────────────────────

const activeRecordingPids = new Map(); // spaceId -> pid
let cachedReleases = new Set();
let lastReleaseFetchTime = 0;

function isProcessAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pruneDeadRecordingPids() {
  for (const [sid, pid] of activeRecordingPids.entries()) {
    if (!isProcessAlive(pid)) {
      activeRecordingPids.delete(sid);
    }
  }
}

function refreshExistingReleases(force = false) {
  const now = Date.now();
  if (!force && now - lastReleaseFetchTime < 120000 && cachedReleases.size > 0) {
    return cachedReleases;
  }
  try {
    cachedReleases = getExistingReleaseTags({ repo: GITHUB_REPO, token: GITHUB_TOKEN });
    lastReleaseFetchTime = now;
  } catch (err) {
    console.warn(`⚠️ Could not refresh release list: ${err.message}`);
  }
  return cachedReleases;
}

function fetchTweetsForHandle(handle) {
  const byKey = new Map();
  const mergeTweets = (list) => {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (!t || typeof t !== 'object') continue;
      const key = t.id || t.permanentUrl || `${t.timeParsed || t.createdAt || ''}:${(t.text || '').slice(0, 60)}`;
      if (!byKey.has(key)) byKey.set(key, t);
    }
  };

  try {
    const rawOutput = runXactions(
      ['tweets', handle, '--replies', '--limit', String(TWEET_LIMIT), '--json'],
      { timeout: 45000 }
    );
    const jsonStart = rawOutput.indexOf('[');
    if (jsonStart !== -1) {
      mergeTweets(JSON.parse(rawOutput.slice(jsonStart)));
    }
  } catch {
    // Graceful guest fallback if auth cookie fails
    try {
      const guestEnv = { ...process.env, CI: '1', HOME: '/tmp/guest_xactions' };
      delete guestEnv.X_AUTH_TOKEN;
      delete guestEnv.X_CT0;
      delete guestEnv.TWITTER_AUTH_TOKEN;
      delete guestEnv.TWITTER_CT0;

      const fallbackOutput = runXactions(
        ['tweets', handle, '--replies', '--limit', String(TWEET_LIMIT), '--json'],
        { timeout: 45000, env: guestEnv }
      );
      const jsonStart = fallbackOutput.indexOf('[');
      if (jsonStart !== -1) {
        mergeTweets(JSON.parse(fallbackOutput.slice(jsonStart)));
        console.warn(`⚠️ @${handle}: Authenticated fetch failed, recovered via guest mode.`);
      }
    } catch {}
  }

  if (authToken) {
    try {
      const query = `(from:${handle} OR @${handle}) (x.com/i/spaces OR twitter.com/i/spaces)`;
      const searchOutput = runXactions(
        ['search', query, '--filter', 'latest', '--limit', String(TWEET_LIMIT), '--json'],
        { timeout: 45000 }
      );
      const sStart = searchOutput.indexOf('[');
      if (sStart !== -1) {
        mergeTweets(JSON.parse(searchOutput.slice(sStart)));
      }
    } catch {}
  }

  return Array.from(byKey.values());
}

function isAlreadyRecording(spaceId) {
  const trackedPid = activeRecordingPids.get(spaceId);
  if (trackedPid) {
    if (isProcessAlive(trackedPid)) return true;
    activeRecordingPids.delete(spaceId);
  }
  const pidFile = `/tmp/spacepipe_recording_${spaceId}.pid`;
  if (existsSync(pidFile)) {
    try {
      const pid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);
      if (isProcessAlive(pid)) {
        activeRecordingPids.set(spaceId, pid);
        return true;
      }
    } catch {}
  }
  return false;
}

function mentionsCoreCreatorHandle(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  for (const h of CORE_CREATORS) {
    if (!h || h.length < 4) continue;
    const re = new RegExp(`(?:^|[^a-z0-9_])@?${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_])`, 'i');
    if (re.test(lower)) return true;
  }
  return false;
}

function openLogFile(filePath) {
  try {
    appendFileSync(filePath, `=== Recording Started at ${new Date().toISOString()} ===\n`);
  } catch {}
  return openSync(filePath, 'a');
}

// ─── Main Poll Cycle ──────────────────────────────────────────────────────────

async function pollOnce() {
  // Refresh cookies if env tokens rotated
  const nextAuth = process.env.X_AUTH_TOKEN || process.env.TWITTER_AUTH_TOKEN;
  const nextCsrf = process.env.X_CT0 || process.env.X_CSRF_TOKEN || process.env.TWITTER_CT0;
  if (nextAuth !== authToken || nextCsrf !== csrfToken) {
    authToken = nextAuth;
    csrfToken = nextCsrf;
    cookieState.cleanup();
    cookieState = createTempCookiesFile(authToken, csrfToken);
    if (authToken) writeXactionsConfig(authToken, csrfToken);
  }

  pruneDeadRecordingPids();
  const releases = refreshExistingReleases();
  const quarantinedMap = loadQuarantinedSpaces();
  const allDiscovered = new Map();

  for (const handle of HANDLES) {
    const tweets = fetchTweetsForHandle(handle);
    const spaces = extractSpacesFromTweets(tweets, handle);
    for (const [id, spaceInfo] of spaces.entries()) {
      if (!allDiscovered.has(id)) {
        allDiscovered.set(id, spaceInfo);
      }
    }
  }

  for (const [spaceId, space] of allDiscovered.entries()) {
    if (isSpaceArchived(releases, spaceId)) continue;
    if (quarantinedMap.has(spaceId)) continue;
    if (isAlreadyRecording(spaceId)) continue;

    const probe = probeSpaceWithYtDlp(space.url, {
      cookiesPath: cookieState.cookiesPath,
      timeout: 20000,
    });
    if (!probe.ok) continue;

    const { liveStatus, uploaderId, uploader, title, description } = probe;
    if (liveStatus === 'is_live') {
      const uploaderIdLower = sanitizeHandle(uploaderId).toLowerCase();
      const uploaderLower = sanitizeHandle(uploader).toLowerCase();
      const foundViaLower = sanitizeHandle(space.foundVia).toLowerCase();

      const isCoreHost = CORE_CREATORS.has(uploaderIdLower) || CORE_CREATORS.has(uploaderLower);
      const isFoundViaCoreFeed = CORE_CREATORS.has(foundViaLower);
      const mentionsCore = mentionsCoreCreatorHandle(`${title} ${description} ${space.tweetText || ''}`);

      const isAllowed = isCoreHost || isFoundViaCoreFeed || mentionsCore;
      if (!isAllowed) {
        console.log(`⛔ Space ${spaceId} by @${uploaderId || uploader} not in approved circle. Skipping.`);
        continue;
      }

      console.log(`\n🔴 DETECTED LIVE BROADCAST: ${spaceId} ("${title}") by @${uploaderId || uploader}!`);
      console.log(`🚀 Spawning live stream recorder worker...`);

      mkdirSync('logs', { recursive: true });
      const logFile = path.resolve(`logs/record_${spaceId}.log`);
      const logStream = openLogFile(logFile);

      try {
        const worker = spawn(
          'bash',
          ['./scripts/record_live_space.sh', space.url, spaceId, uploaderId || uploader, title],
          {
            detached: true,
            stdio: ['ignore', logStream, logStream],
            env: { ...process.env, GITHUB_TOKEN },
          }
        );
        worker.unref();
        if (worker.pid) {
          activeRecordingPids.set(spaceId, worker.pid);
        }
        console.log(`✅ Worker spawned with PID ${worker.pid}. Recording live to ${logFile}\n`);
      } finally {
        try {
          closeSync(logStream);
        } catch {}
      }
    }
  }

  console.log(`[⏱️ ${new Date().toISOString().slice(11, 19)} UTC] Scan completed. ${allDiscovered.size} space link(s) found across ${HANDLES.length} monitored handles.`);
}

async function runDaemon() {
  console.log(`[*] Daemon loop running. Scanning every ${POLL_INTERVAL_MS / 1000}s...`);
  while (true) {
    try {
      await pollOnce();
    } catch (err) {
      console.warn(`[!] Daemon poll error: ${err.message}`);
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
}

runDaemon().catch(err => {
  console.error(`FATAL Daemon Crash: ${err.message}`);
  process.exit(1);
});
