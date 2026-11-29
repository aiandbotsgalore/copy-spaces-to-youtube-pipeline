#!/usr/bin/env node
/**
 * Auto-detect newly broadcast X Spaces for one or more Twitter/X handles.
 * Uses xactions (0 API keys, 0 cookies, 0 account risk) and checks against existing releases.
 *
 * Environment variables:
 *   X_HANDLES   — comma-separated list of handles to scan (no @), e.g. "LoganBlack,ShaneB_Official"
 *   X_HANDLE    — single handle fallback (legacy, still supported)
 *   TWEET_LIMIT — number of recent tweets to scan per handle (default 20)
 *   GITHUB_TOKEN
 *   GITHUB_REPOSITORY
 */

import { execSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

function loadDefaultHandles() {
  const cfgPath = path.resolve('config/watched_hosts.json');
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      const list = Array.isArray(parsed) ? parsed : (parsed.handles || []);
      if (Array.isArray(list) && list.length > 0) {
        return list.map(h => String(h).trim().replace(/^@/, '')).filter(Boolean).join(',');
      }
    } catch (e) {
      console.warn(`⚠️  Could not read ${cfgPath}: ${e.message}`);
    }
  }
  return [
    'AngelaMaggard3',
    'sweetnsavvvy',
    'txrrxstrxxl',
    'LoganBlack',
    'TurtleOfTime12',
    'UFOkimball',
    'Gabe_Trust',
    'Kaalos_',
    'shdw_nxs',
    'DecipheringTV',
    'RedPandaKoala',
    'tupacabra',
    'GodSawUs',
    'StopTehMadness',
    'YOIMSTEVE_',
    'erichecker',
    'rickdoty'
  ].join(',');
}

const DEFAULT_MONITORED_HANDLES = loadDefaultHandles();

const RAW_HANDLES = process.env.X_HANDLES || process.env.X_HANDLE || process.env.INPUT_X_HANDLE || DEFAULT_MONITORED_HANDLES;
const HANDLES = RAW_HANDLES.split(',').map(h => h.trim().replace(/^@/, '')).filter(Boolean);
const TWEET_LIMIT = parseInt(process.env.TWEET_LIMIT || process.env.INPUT_LIMIT || '20', 10);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

// Configure authenticated session if secrets/tokens are provided
const authToken = process.env.X_AUTH_TOKEN || process.env.TWITTER_AUTH_TOKEN;
const csrfToken = process.env.X_CT0 || process.env.X_CSRF_TOKEN || process.env.TWITTER_CT0;

let ytDlpCookiesArgs = '';

if (authToken) {
  try {
    const configDir = path.join(os.homedir(), '.xactions');
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ authToken, ...(csrfToken ? { csrfToken } : {}) }, null, 2)
    );
    console.log('🔑 Authenticated session configured for xactions.');
  } catch (authErr) {
    console.warn(`⚠️  Could not write xactions config: ${authErr.message}`);
  }

  // Generate Netscape cookies.txt for yt-dlp authenticated queries
  try {
    const cookiesPath = path.resolve('cookies.txt');
    const lines = [
      '# Netscape HTTP Cookie File',
      `.x.com	TRUE	/	TRUE	1893456000	auth_token	${authToken}`,
      csrfToken ? `.x.com	TRUE	/	TRUE	1893456000	ct0	${csrfToken}` : '',
      `.twitter.com	TRUE	/	TRUE	1893456000	auth_token	${authToken}`,
      csrfToken ? `.twitter.com	TRUE	/	TRUE	1893456000	ct0	${csrfToken}` : '',
    ].filter(Boolean).join('\n') + '\n';
    writeFileSync(cookiesPath, lines, 'utf-8');
    ytDlpCookiesArgs = `--cookies "${cookiesPath}"`;
    console.log('🍪 cookies.txt generated for yt-dlp.');
  } catch (cErr) {
    console.warn(`⚠️ Could not write cookies.txt: ${cErr.message}`);
  }
}

console.log(`🔍 Monitoring ${HANDLES.length} handle(s): ${HANDLES.map(h => '@' + h).join(', ')}`);
console.log(`   Scanning last ${TWEET_LIMIT} tweets per handle...`);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fetchTweetsForHandle(handle) {
  const byKey = new Map();
  let timelineFailed = false;
  let searchSucceeded = false;

  const mergeTweets = (list) => {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (!t || typeof t !== 'object') continue;
      const key = t.id || t.permanentUrl || `${t.timeParsed || t.createdAt || ''}:${(t.text || '').slice(0, 60)}`;
      if (!byKey.has(key)) byKey.set(key, t);
    }
  };

  try {
    const rawOutput = execSync(
      `npx -y xactions tweets ${handle} --replies --limit ${TWEET_LIMIT} --json`,
      {
        encoding: 'utf-8',
        timeout: 60000,
        env: { ...process.env, CI: '1' }
      }
    );
    const jsonStart = rawOutput.indexOf('[');
    if (jsonStart !== -1) {
      const parsed = JSON.parse(rawOutput.slice(jsonStart));
      mergeTweets(parsed);
      console.log(`   @${handle}: fetched ${parsed.length} tweets from user timeline`);
    }
  } catch (err) {
    timelineFailed = true;
    console.warn(`⚠️  @${handle}: xactions tweets timeline fetch failed — ${err.message}`);
  }

  // Always check authenticated search as well so pinned/stale timeline responses never hide recent Space tweets
  if (authToken) {
    try {
      const searchOutput = execSync(
        `npx -y xactions search "from:${handle} (x.com/i/spaces OR twitter.com/i/spaces OR spaces OR space)" --filter latest --limit ${TWEET_LIMIT} --json`,
        {
          encoding: 'utf-8',
          timeout: 60000,
          env: { ...process.env, CI: '1' }
        }
      );
      const sStart = searchOutput.indexOf('[');
      if (sStart !== -1) {
        const searchTweets = JSON.parse(searchOutput.slice(sStart));
        searchSucceeded = true;
        mergeTweets(searchTweets);
        console.log(`   @${handle}: fetched ${searchTweets.length} tweets via latest search`);
      }
    } catch (sErr) {
      console.warn(`⚠️  @${handle}: xactions search failed — ${sErr.message}`);
    }
  }

  if (timelineFailed && !searchSucceeded && byKey.size === 0) {
    console.error(`❌ @${handle}: no usable timeline or authenticated search response; marking scan as failed`);
    return null;
  }

  return Array.from(byKey.values());
}

function extractSpaceIds(tweets, handle) {
  const discoveredSpaces = new Map();
  // Match full 13–16 character X Space IDs without truncating 14-char IDs
  const spaceRegex = /(?:https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/i\/)?spaces\/([a-zA-Z0-9]{13,16})(?![a-zA-Z0-9])/gi;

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

  for (const tweet of tweets) {
    const candidates = [];
    if (Array.isArray(tweet.urls)) candidates.push(...tweet.urls);
    const bodyText = tweet.fullText || tweet.text || '';
    if (bodyText) candidates.push(bodyText);
    if (tweet.card && typeof tweet.card === 'object') candidates.push(JSON.stringify(tweet.card));
    if (tweet.quotedTweet && typeof tweet.quotedTweet === 'object') {
      if (Array.isArray(tweet.quotedTweet.urls)) candidates.push(...tweet.quotedTweet.urls);
      if (tweet.quotedTweet.fullText || tweet.quotedTweet.text) candidates.push(tweet.quotedTweet.fullText || tweet.quotedTweet.text);
    }
    if (tweet.retweetedTweet && typeof tweet.retweetedTweet === 'object') {
      if (Array.isArray(tweet.retweetedTweet.urls)) candidates.push(...tweet.retweetedTweet.urls);
      if (tweet.retweetedTweet.fullText || tweet.retweetedTweet.text) candidates.push(tweet.retweetedTweet.fullText || tweet.retweetedTweet.text);
    }

    for (const raw of candidates) {
      if (typeof raw !== 'string' || !raw) continue;
      spaceRegex.lastIndex = 0;
      for (const match of raw.matchAll(spaceRegex)) {
        recordMatch(match[1], tweet, bodyText);
      }
    }
  }
  return discoveredSpaces;
}

function getExistingReleases() {
  try {
    return execSync('gh release list --limit 2000', {
      encoding: 'utf-8',
      env: { ...process.env, GITHUB_TOKEN }
    });
  } catch (err) {
    console.warn(`⚠️  Could not read release list: ${err.message}`);
    return '';
  }
}

const QUARANTINE_FILE = path.resolve('config/quarantined_spaces.json');

function loadQuarantinedSpaces() {
  if (!existsSync(QUARANTINE_FILE)) return new Map();
  try {
    const raw = JSON.parse(readFileSync(QUARANTINE_FILE, 'utf-8'));
    const list = Array.isArray(raw) ? raw : (raw.quarantined_spaces || []);
    const map = new Map();
    for (const item of list) {
      const id = item.space_id || item.spaceId;
      if (id) map.set(id, item);
    }
    return map;
  } catch (err) {
    console.warn(`⚠️  Could not parse ${QUARANTINE_FILE}: ${err.message}`);
    return new Map();
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function run() {
  // Collect all discovered spaces across all handles
  const allDiscovered = new Map();
  const fetchFailures = [];

  for (const handle of HANDLES) {
    console.log(`\n── Scanning @${handle} ──`);
    const tweets = fetchTweetsForHandle(handle);

    if (tweets === null) {
      // Fetch completely failed for this handle
      fetchFailures.push(handle);
      continue;
    }
    if (tweets.length === 0) {
      console.log(`   @${handle}: no tweets returned (handle may be private or protected)`);
      continue;
    }

    const spaces = extractSpaceIds(tweets, handle);
    console.log(`   @${handle}: found ${spaces.size} Space ID(s) in tweets`);
    for (const [id, info] of spaces) {
      if (!allDiscovered.has(id)) allDiscovered.set(id, info);
    }
  }

  console.log(`\n📡 Total unique Spaces discovered across all handles: ${allDiscovered.size}`);

  if (fetchFailures.length === HANDLES.length) {
    console.error(`\n🚨 ALL handle fetches failed. xactions may be broken. Exiting non-zero to flag the workflow run as failed.`);
    process.exit(1); // Make the workflow show as FAILED, not green
  }

  if (allDiscovered.size === 0) {
    console.log('No active or recent Space links found in latest tweets.');
    recordStepSummary(HANDLES, [], [], [], [], fetchFailures);
    process.exit(0);
  }

  // Check which ones are new
  const existingReleasesText = getExistingReleases();
  const newSpaces = [];
  const alreadyArchivedSpaces = [];

  const quarantinedMap = loadQuarantinedSpaces();
  for (const [spaceId, spaceInfo] of allDiscovered.entries()) {
    if (existingReleasesText.includes(spaceId)) {
      alreadyArchivedSpaces.push(spaceInfo);
      console.log(`✓ Space ${spaceId} already archived`);
    } else if (quarantinedMap.has(spaceId)) {
      console.log(`⛔ Space ${spaceId} is quarantined (${quarantinedMap.get(spaceId).reason || 'dead'}) — skipping`);
    } else {
      newSpaces.push(spaceInfo);
      console.log(`⭐ NEW Space found via @${spaceInfo.foundVia}: ${spaceInfo.url}`);
    }
  }

  if (newSpaces.length === 0) {
    console.log('\nAll discovered Spaces are already archived. Nothing to do.');
    recordStepSummary(HANDLES, [], alreadyArchivedSpaces, [], [], fetchFailures, []);
    process.exit(0);
  }

  // Dispatch ingestion for each new, available Space
  const dispatched = [];
  const dispatchFailures = [];
  const unavailableSpaces = [];
  const liveDeferredSpaces = [];

  const CORE_CREATORS = new Set([
    'loganblack',
    'angelamaggard3',
    'sweetnsavvvy',
    'txrrxstrxxl',
    'turtleoftime12',
    'ufokimball',
    'gabe_trust',
    'kaalos_',
    'shdw_nxs',
    'decipheringtv',
    'redpandakoala',
    'tupacabra',
    'godsawus',
    'stoptehmadness',
    'yoimsteve_',
    ...HANDLES.map(h => h.toLowerCase())
  ]);

  const ytDlpPluginDir = path.resolve('scripts/ytdlp_plugins');
  const ytDlpPluginArgs = existsSync(ytDlpPluginDir) ? `--plugin-dirs "${ytDlpPluginDir}"` : '';

  for (const space of newSpaces) {
    console.log(`\n🔎 Checking availability & broadcast status: ${space.url}`);
    let isAvailable = true;
    let liveStatus = 'unknown';
    let uploaderId = '';
    let uploader = '';
    let title = '';
    let description = '';

    try {
      const output = execSync(
        `yt-dlp ${ytDlpPluginArgs} ${ytDlpCookiesArgs} --print "%(live_status)s|||%(uploader_id)s|||%(uploader)s|||%(title)s|||%(description)s" --no-warnings "${space.url}"`,
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 25000,
          encoding: 'utf-8'
        }
      ).trim();
      const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
      const lastLine = lines[lines.length - 1] || '';
      const parts = lastLine.split('|||');
      liveStatus = parts[0] || 'unknown';
      uploaderId = parts[1] || '';
      uploader = parts[2] || '';
      title = parts[3] || '';
      description = parts[4] || '';
    } catch (probeErr) {
      isAvailable = false;
      unavailableSpaces.push(space);
      const errText = (probeErr.stderr || probeErr.stdout || probeErr.message || '').toString().trim();
      const firstLine = errText.split('\n').map(l => l.trim()).filter(Boolean)[0] || 'replay unavailable or expired';
      console.log(`   ⚠️ Space ${space.spaceId} probe failed (${firstLine}) — skipping`);
    }

    if (isAvailable) {
      if (liveStatus === 'is_live') {
        console.log(`   🔴 Space ${space.spaceId} is currently BROADCASTING LIVE.`);
        console.log(`   ⏩ Automated live ingestion is disabled. Replay will be ingested automatically once concluded.`);
        liveDeferredSpaces.push(space);
        continue;
      }
      if (liveStatus === 'is_upcoming') {
        console.log(`   ⏰ Space ${space.spaceId} is scheduled/upcoming — skipping.`);
        continue;
      }

      // Universal Gatekeeper Rule:
      // Auto-approve any Space discovered on @LoganBlack's or @AngelaMaggard3's timeline/feed,
      // hosted by them, or explicitly mentioning them in the title/description/tweet text.
      const uploaderIdLower = (uploaderId || '').toLowerCase().trim();
      const uploaderLower = (uploader || '').toLowerCase().trim();
      const foundViaLower = (space.foundVia || '').toLowerCase().trim();

      const isCoreHost = CORE_CREATORS.has(uploaderIdLower) || CORE_CREATORS.has(uploaderLower);
      const isFoundViaCoreFeed = CORE_CREATORS.has(foundViaLower);
      const combinedText = `${description} ${title} ${space.tweetText || ''}`.toLowerCase();
      const mentionsCoreCreator =
        combinedText.includes('logan') ||
        combinedText.includes('loganblack') ||
        combinedText.includes('@loganblack') ||
        combinedText.includes('angela') ||
        combinedText.includes('angelamaggard') ||
        combinedText.includes('@angelamaggard3') ||
        combinedText.includes('sweetnsavvvy') ||
        combinedText.includes('@sweetnsavvvy') ||
        combinedText.includes('txrrxstrxxl') ||
        combinedText.includes('yoimsteve') ||
        combinedText.includes('@yoimsteve_') ||
        foundViaLower === 'yoimsteve_';

      const isApproved = isCoreHost || isFoundViaCoreFeed || mentionsCoreCreator;

      if (!isApproved) {
        console.log(`   ⛔ Space ${space.spaceId} is hosted by @${uploaderId || uploader || 'unknown'} and not linked to core creators/participants. Skipping.`);
        continue;
      } else {
        console.log(`   👑 Space ${space.spaceId} approved for ingestion (host: @${uploaderId || uploader || 'unknown'}, via: @${space.foundVia || 'unknown'}).`);
      }

      console.log(`🚀 Dispatching ingest.yml for ${space.url} (status: ${liveStatus})...`);
      try {
        execSync(`gh workflow run ingest.yml -f space_url="${space.url}"`, {
          encoding: 'utf-8',
          env: { ...process.env, GITHUB_TOKEN }
        });
        dispatched.push(space);
        console.log(`✅ Dispatched: ${space.spaceId}`);
      } catch (dispatchErr) {
        dispatchFailures.push(space);
        console.error(`❌ Failed to dispatch ${space.spaceId}: ${dispatchErr.message}`);
      }
    }
  }

  recordStepSummary(HANDLES, newSpaces, alreadyArchivedSpaces, dispatched, unavailableSpaces, fetchFailures, liveDeferredSpaces, dispatchFailures);
  console.log(`\n✨ Done. Dispatched ${dispatched.length} new Space(s), ${liveDeferredSpaces.length} live broadcast(s) deferred, ${dispatchFailures.length} dispatch failure(s).`);
  if (dispatchFailures.length > 0) process.exitCode = 1;
}

function recordStepSummary(handles, newSpaces, archivedSpaces, dispatched = [], unavailableSpaces = [], fetchFailures = [], liveDeferredSpaces = [], dispatchFailures = []) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;

  const lines = [
    `# 🛰️ SpacePipe Auto-Detection`,
    '',
    `- **Handles monitored:** ${handles.map(h => `@${h}`).join(', ')}`,
    `- **Timestamp:** ${new Date().toISOString()}`,
    `- **New Spaces Dispatched:** ${dispatched.length}`,
    `- **Dispatch Failures:** ${dispatchFailures.length}`,
    `- **Live Deferred (Awaiting Replay):** ${liveDeferredSpaces.length}`,
    `- **Already Archived:** ${archivedSpaces.length}`,
    `- **Expired / Unavailable:** ${unavailableSpaces.length}`,
    `- **Fetch Failures:** ${fetchFailures.length}`,
    '',
  ];

  if (fetchFailures.length > 0) {
    lines.push('## 🚨 Fetch Failures (xactions could not read these handles)');
    for (const h of fetchFailures) {
      lines.push(`- @${h} — check xactions compatibility or X rate limiting`);
    }
    lines.push('');
  }

  if (liveDeferredSpaces.length > 0) {
    lines.push('## 🔴 Live Broadcasts in Progress (Automated Ingestion Deferred)');
    for (const s of liveDeferredSpaces) {
      lines.push(`- **[${s.spaceId}](${s.url})** (via @${s.foundVia}) — Currently broadcasting live. Automated capture deferred until replay is ready.`);
    }
    lines.push('');
  }

  if (dispatched.length > 0) {
    lines.push('## 🚀 Dispatched for Ingestion');
    for (const s of dispatched) {
      lines.push(`- **[${s.spaceId}](${s.url})** (via @${s.foundVia}) — ${s.tweetText ? s.tweetText.slice(0, 80) + '…' : 'No description'}`);
    }
    lines.push('');
  }

  if (unavailableSpaces.length > 0) {
    lines.push('## ⚠️ Unavailable (Replay Disabled or Expired)');
    for (const s of unavailableSpaces) {
      lines.push(`- \`${s.spaceId}\` — ${s.url}`);
    }
    lines.push('');
  }

  if (archivedSpaces.length > 0) {
    lines.push('## 📦 Already Archived');
    for (const s of archivedSpaces.slice(0, 5)) {
      lines.push(`- \`${s.spaceId}\` (${s.url})`);
    }
    if (archivedSpaces.length > 5) lines.push(`  *…and ${archivedSpaces.length - 5} more*`);
    lines.push('');
  }

  try {
    writeFileSync(summaryFile, lines.join('\n'), { encoding: 'utf-8', flag: 'a' });
  } catch {}
}

run();
