#!/usr/bin/env node
/**
 * Auto-detect newly broadcast X Spaces for watched Twitter/X handles.
 * Uses xactions (with bounded concurrency) and checks against existing GitHub Releases,
 * quarantined spaces, and active ingest.yml workflow runs.
 */

import { execFileSync } from 'child_process';
import { appendFileSync } from 'fs';
import {
  createTempCookiesFile,
  evaluateSpaceRecordingPolicy,
  extractSpacesFromTweets,
  fetchSpacesFromPublicList,
  getExistingReleaseTags,
  isSpaceArchived,
  loadPublicListIds,
  loadQuarantinedSpaces,
  loadWatchedProfiles,
  probeSpaceWithAudioSpaceById,
  probeSpaceWithYtDlp,
  runXactions,
  sanitizeHandle,
  validateHandle,
  writeXactionsConfig,
} from './lib/x_spaces.mjs';

const PROFILES = loadWatchedProfiles();
const PUBLIC_LIST_IDS = loadPublicListIds();
const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN === '1';
const SKIP_XACTIONS = process.argv.includes('--list-only') || process.env.SKIP_XACTIONS === '1';

const RAW_HANDLES = process.env.X_HANDLES || process.env.X_HANDLE || process.env.INPUT_X_HANDLE || '';
const HANDLES = (
  RAW_HANDLES
    ? RAW_HANDLES.split(',').map(h => validateHandle(h))
    : PROFILES.map(p => validateHandle(p.handle))
);

const TWEET_LIMIT = Math.max(1, parseInt(process.env.TWEET_LIMIT || process.env.INPUT_LIMIT || '20', 10));
const CONCURRENCY = Math.max(1, Math.min(4, parseInt(process.env.SCAN_CONCURRENCY || '3', 10)));
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

const authToken = process.env.X_AUTH_TOKEN || process.env.TWITTER_AUTH_TOKEN;
const csrfToken = process.env.X_CT0 || process.env.X_CSRF_TOKEN || process.env.TWITTER_CT0;

if (authToken) {
  if (writeXactionsConfig(authToken, csrfToken)) {
    console.log('🔑 Authenticated session configured for xactions.');
  }
}

console.log(`🔍 Monitoring ${HANDLES.length} handle(s) (concurrency=${CONCURRENCY}): ${HANDLES.map(h => '@' + h).join(', ')}`);
console.log(`   Scanning last ${TWEET_LIMIT} tweets per handle...`);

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
    const rawOutput = runXactions(
      ['tweets', handle, '--replies', '--limit', String(TWEET_LIMIT), '--json'],
      { timeout: 60000 }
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

  // Check authenticated search (both from:handle and @handle mentions)
  if (authToken) {
    const query = `(from:${handle} OR @${handle}) (x.com/i/spaces OR twitter.com/i/spaces)`;
    try {
      const searchOutput = runXactions(
        ['search', query, '--filter', 'latest', '--limit', String(TWEET_LIMIT), '--json'],
        { timeout: 60000 }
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

function getActiveIngestRunTitles() {
  const activeTitles = [];
  const env = { ...process.env, GITHUB_TOKEN };
  for (const status of ['in_progress', 'queued']) {
    try {
      const raw = execFileSync(
        'gh',
        ['run', 'list', '--workflow', 'ingest.yml', '--status', status, '--limit', '40', '--json', 'displayTitle,url'],
        { encoding: 'utf-8', env, timeout: 20000, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const list = JSON.parse(raw || '[]');
      for (const r of list) {
        if (r?.displayTitle) activeTitles.push(r.displayTitle);
      }
    } catch {}
  }
  return activeTitles;
}

function isAlreadyActiveIngest(activeTitles, spaceId) {
  return activeTitles.some(t => t.includes(spaceId));
}

async function run() {
  const { cookiesPath, cleanup } = createTempCookiesFile(authToken, csrfToken);
  try {
    const allDiscovered = new Map();
    const fetchFailures = [];
    let publicListSucceeded = false;

    // Pass 1 (Zero-Cookie Primary): Poll configured public X List(s) via syndication.twitter.com
    for (const listId of PUBLIC_LIST_IDS) {
      console.log(`\n📋 Scanning public X List ${listId} (zero-cookie)...`);
      const listRes = await fetchSpacesFromPublicList(listId);
      if (listRes.ok) {
        publicListSucceeded = true;
        console.log(
          `   ✅ List ${listId}: ${listRes.entryCount} recent posts, ${listRes.spaces.size} Space(s) found (rate ${listRes.remaining}/${listRes.limit})`
        );
        for (const [id, info] of listRes.spaces) {
          if (!allDiscovered.has(id)) allDiscovered.set(id, info);
        }
      } else {
        console.warn(`   ⚠️ Public X List ${listId} fetch failed: ${listRes.error}`);
      }
    }

    // Pass 2 (Optional xactions supplement when cookies are present and not in --list-only mode)
    const shouldRunXactions = !SKIP_XACTIONS && (Boolean(authToken) || !publicListSucceeded);
    if (shouldRunXactions) {
      // Bounded-concurrency handle scan with small jitter
      let cursor = 0;
      const scanWorker = async () => {
        while (cursor < HANDLES.length) {
          const handle = HANDLES[cursor++];
          console.log(`\n── Scanning @${handle} ──`);
          const tweets = fetchTweetsForHandle(handle);
          if (tweets === null) {
            fetchFailures.push(handle);
          } else if (tweets.length === 0) {
            console.log(`   @${handle}: no tweets returned (handle may be private or protected)`);
          } else {
            const spaces = extractSpacesFromTweets(tweets, handle);
            console.log(`   @${handle}: found ${spaces.size} Space ID(s) in tweets`);
            for (const [id, info] of spaces) {
              if (!allDiscovered.has(id)) allDiscovered.set(id, info);
            }
          }
          await new Promise(r => setTimeout(r, 250 + Math.floor(Math.random() * 400)));
        }
      };

      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, HANDLES.length) }, () => scanWorker()));
    } else if (publicListSucceeded) {
      console.log('\n⚡ Skipping cookie-based xactions scan (no X cookies set; public X List scan succeeded).');
    }

    console.log(`\n📡 Total unique Spaces discovered across all sources: ${allDiscovered.size}`);

    if (!publicListSucceeded && fetchFailures.length === HANDLES.length && HANDLES.length > 0) {
      console.error(`\n🚨 ALL discovery sources failed (public X List & xactions). Exiting non-zero.`);
      process.exit(1);
    }

    if (allDiscovered.size === 0) {
      console.log('No active or recent Space links found in latest tweets.');
      recordStepSummary(HANDLES, [], [], [], [], fetchFailures);
      return;
    }

    // Fail-closed release check
    let releaseTags;
    try {
      releaseTags = getExistingReleaseTags({ token: GITHUB_TOKEN });
    } catch (relErr) {
      console.error(`🚨 Failed to fetch GitHub Releases (fail-closed to prevent duplicate dispatches): ${relErr.message}`);
      process.exit(1);
    }

    const activeIngestTitles = getActiveIngestRunTitles();
    const quarantinedMap = loadQuarantinedSpaces();

    const newSpaces = [];
    const alreadyArchivedSpaces = [];

    for (const [spaceId, spaceInfo] of allDiscovered.entries()) {
      if (isSpaceArchived(releaseTags, spaceId)) {
        alreadyArchivedSpaces.push(spaceInfo);
        console.log(`✓ Space ${spaceId} already archived`);
      } else if (quarantinedMap.has(spaceId)) {
        console.log(`⛔ Space ${spaceId} is quarantined (${quarantinedMap.get(spaceId).reason || 'dead'}) — skipping`);
      } else if (isAlreadyActiveIngest(activeIngestTitles, spaceId)) {
        console.log(`⏳ Space ${spaceId} already has an active ingest.yml run — skipping`);
      } else {
        newSpaces.push(spaceInfo);
        console.log(`⭐ NEW Space found via @${spaceInfo.foundVia}: ${spaceInfo.url}`);
      }
    }

    if (newSpaces.length === 0) {
      console.log('\nAll discovered Spaces are already archived, quarantined, or active. Nothing to do.');
      recordStepSummary(HANDLES, [], alreadyArchivedSpaces, [], [], fetchFailures, []);
      return;
    }

    const dispatched = [];
    const dispatchFailures = [];
    const unavailableSpaces = [];
    const liveDeferredSpaces = [];

    for (const space of newSpaces) {
      console.log(`\n🔎 Checking availability, participant roster & broadcast status: ${space.url}`);
      // Zero-cookie AudioSpaceById gives full admins/speakers/listeners + replay flag + scheduled_start
      const audioMeta = await probeSpaceWithAudioSpaceById(space.spaceId);
      let probe = null;

      if (audioMeta.ok) {
        console.log(
          `   📋 AudioSpaceById: state=${audioMeta.state}, host=@${audioMeta.uploaderId || 'unknown'}, replay=${audioMeta.isReplayAvailable}, participants=${audioMeta.participantHandles.length}`
        );
      } else {
        console.log(`   ⚠️ AudioSpaceById failed (${audioMeta.error}); falling back to yt-dlp probe...`);
        probe = probeSpaceWithYtDlp(space.url, { cookiesPath, timeout: 25000 });
        if (!probe.ok) {
          unavailableSpaces.push(space);
          const firstLine = probe.error.split('\n').map(l => l.trim()).filter(Boolean)[0] || 'replay unavailable or expired';
          console.log(`   ⚠️ Space ${space.spaceId} probe failed (${firstLine}) — skipping`);
          continue;
        }
      }

      const decision = evaluateSpaceRecordingPolicy({
        probe,
        audioMeta: audioMeta.ok ? audioMeta : null,
        space,
        profiles: PROFILES,
      });

      const hostDisplay = (audioMeta.ok ? audioMeta.uploaderId || audioMeta.uploader : probe?.uploaderId || probe?.uploader) || 'unknown';

      if (decision.isUpcoming) {
        const startIso = audioMeta.scheduledStart ? new Date(audioMeta.scheduledStart).toISOString() : 'unknown';
        console.log(`   ⏰ Space ${space.spaceId} is scheduled/upcoming (starts ${startIso}) — skipping until live.`);
        continue;
      }

      if (decision.isUnrecordableEnded) {
        unavailableSpaces.push(space);
        console.log(`   ⚠️ Space ${space.spaceId} ended with replay disabled (${decision.reason}) — skipping.`);
        continue;
      }

      if (decision.shouldDeferLive) {
        console.log(`   🔴 Space ${space.spaceId} is currently BROADCASTING LIVE (host recording=ON, non-priority). Deferring until conclusion.`);
        liveDeferredSpaces.push(space);
        continue;
      }

      if (!decision.isApproved) {
        console.log(`   ⛔ Space ${space.spaceId} is hosted by @${hostDisplay} and not linked to watched creators (${decision.reason}). Skipping.`);
        continue;
      }

      const shouldRecordLive = decision.shouldRecordLive;
      if (decision.matchedMustRecord) {
        console.log(
          `   🚨 MUST-RECORD MATCH: @${decision.matchedMustRecord} detected in Space ${space.spaceId} (host: @${hostDisplay}, replay=${audioMeta.ok ? audioMeta.isReplayAvailable : 'unknown'}, record_live=${shouldRecordLive}, reason=${decision.reason})!`
        );
      } else {
        console.log(
          `   👑 Space ${space.spaceId} approved (host: @${hostDisplay}, via: @${space.foundVia || 'unknown'}, record_live=${shouldRecordLive}, reason=${decision.reason}).`
        );
      }

      if (DRY_RUN) {
        console.log(`   🧪 [DRY-RUN] Would dispatch ingest.yml for ${space.url}${shouldRecordLive ? ' (record_live=true)' : ''}`);
        dispatched.push(space);
        continue;
      }

      try {
        const ghArgs = ['workflow', 'run', 'ingest.yml', '-f', `space_url=${space.url}`];
        if (shouldRecordLive) {
          ghArgs.push('-f', 'record_live=true');
        }
        execFileSync('gh', ghArgs, {
          encoding: 'utf-8',
          env: { ...process.env, GITHUB_TOKEN },
        });
        dispatched.push(space);
        console.log(`✅ Dispatched: ${space.spaceId}${shouldRecordLive ? ' (record_live=true)' : ''}`);
      } catch (dispatchErr) {
        dispatchFailures.push(space);
        console.error(`❌ Failed to dispatch ${space.spaceId}: ${dispatchErr.message}`);
      }
    }

    recordStepSummary(HANDLES, newSpaces, alreadyArchivedSpaces, dispatched, unavailableSpaces, fetchFailures, liveDeferredSpaces, dispatchFailures);
    console.log(`\n✨ Done. Dispatched ${dispatched.length} new Space(s), ${liveDeferredSpaces.length} live broadcast(s) deferred, ${dispatchFailures.length} dispatch failure(s).`);
    if (dispatchFailures.length > 0) process.exitCode = 1;
  } finally {
    cleanup();
  }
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
    for (const h of fetchFailures) lines.push(`- @${h} — check xactions compatibility or X rate limiting`);
    lines.push('');
  }
  if (liveDeferredSpaces.length > 0) {
    lines.push('## 🔴 Live Broadcasts in Progress (Automated Ingestion Deferred)');
    for (const s of liveDeferredSpaces) lines.push(`- **[${s.spaceId}](${s.url})** (via @${s.foundVia}) — Currently broadcasting live.`);
    lines.push('');
  }
  if (dispatched.length > 0) {
    lines.push('## 🚀 Dispatched for Ingestion');
    for (const s of dispatched) lines.push(`- **[${s.spaceId}](${s.url})** (via @${s.foundVia}) — ${s.tweetText ? s.tweetText.slice(0, 80) + '…' : 'No description'}`);
    lines.push('');
  }
  if (unavailableSpaces.length > 0) {
    lines.push('## ⚠️ Unavailable (Replay Disabled or Expired)');
    for (const s of unavailableSpaces) lines.push(`- \`${s.spaceId}\` — ${s.url}`);
    lines.push('');
  }

  try {
    appendFileSync(summaryFile, lines.join('\n'), 'utf-8');
  } catch {}
}

run().catch(err => {
  console.error('Fatal error in auto_detect_spaces:', err);
  process.exit(1);
});
