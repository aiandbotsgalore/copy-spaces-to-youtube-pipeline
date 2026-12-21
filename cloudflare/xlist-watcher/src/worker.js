/**
 * SpacePipe 3-Minute Zero-Cookie Public X List Watcher (Cloudflare Worker)
 *
 * - Polls configured public X List(s) via syndication.twitter.com with ZERO X cookies.
 * - Inspects each Space's live status, replay flag, and full participant roster
 *   (admins, speakers, and listeners) via zero-cookie AudioSpaceById.
 * - Guarantees that whenever a `recordAllAppearances` profile (e.g. `sweetnsavvvy`)
 *   enters ANY Space — or a priority/watched host broadcasts with recording OFF —
 *   it immediately triggers GitHub Actions `ingest.yml` with `record_live=true`.
 * - GitHub Actions `ingest.yml` handles downloading & live recording using the repo's
 *   own X secrets (supporting protected/locked profiles the repo owner follows).
 */

const SPACE_URL_RE = /(?:https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/i\/)?spaces\/(1[a-zA-Z0-9]{12,15})(?![a-zA-Z0-9])/gi;
const X_WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const X_PUBLIC_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const AUDIOSPACE_BY_ID_HASH = 'zm3JmUpYWDXIUsf_33-ZrA';

const recentlyDispatched = new Map(); // spaceId -> timestampMs
let cachedGuestToken = null;
let cachedGuestTokenAt = 0;

function sanitizeHandle(raw) {
  return String(raw || '').trim().replace(/^@/, '');
}

function extractPublicListId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const fromUrl = s.match(/\/lists\/(\d{6,24})/i);
  if (fromUrl) return fromUrl[1];
  if (/^\d{6,24}$/.test(s)) return s;
  return null;
}

function mapStateToLiveStatus(state) {
  const s = String(state || '').toLowerCase();
  if (s === 'running') return 'is_live';
  if (s === 'ended') return 'was_live';
  if (s === 'timedout') return 'post_live';
  if (s === 'notstarted') return 'is_upcoming';
  if (s === 'canceled' || s === 'cancelled') return 'canceled';
  return 'unknown';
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

function evaluateSpaceRecordingPolicy({ audioMeta, space, profiles }) {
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

  const liveStatus = audioMeta.liveStatus;
  const isReplayAvailable = audioMeta.isReplayAvailable;
  const endedAt = audioMeta.endedAt ? Number(audioMeta.endedAt) : null;
  const isExpiredReplay =
    (liveStatus === 'was_live' || liveStatus === 'post_live') &&
    endedAt !== null &&
    Number.isFinite(endedAt) &&
    Date.now() - endedAt > 32 * 24 * 60 * 60 * 1000;

  if (liveStatus === 'canceled' || isExpiredReplay) {
    return {
      isApproved: false,
      isUnrecordableEnded: true,
      shouldRecordLive: false,
      reason: liveStatus === 'canceled' ? 'canceled_space' : 'expired_replay_over_32d',
    };
  }
  const uploaderIdLower = sanitizeHandle(audioMeta.uploaderId).toLowerCase();
  const uploaderLower = sanitizeHandle(audioMeta.uploader).toLowerCase();
  const foundViaLower = sanitizeHandle(space?.foundVia).toLowerCase();
  const participantHandles = new Set(
    (audioMeta.participantHandles || []).map(h => sanitizeHandle(h).toLowerCase()).filter(Boolean)
  );
  if (uploaderIdLower) participantHandles.add(uploaderIdLower);

  const combinedText = `${audioMeta.title || ''} ${space?.tweetText || ''}`;

  // 1) `recordAllAppearances` safeguard (e.g., sweetnsavvvy)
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
      return { isApproved: false, isUpcoming: true, shouldRecordLive: false, matchedMustRecord, reason: `upcoming_for_${matchedMustRecord}` };
    }
    if ((liveStatus === 'was_live' || liveStatus === 'post_live') && isReplayAvailable === false) {
      return { isApproved: false, isUnrecordableEnded: true, shouldRecordLive: false, matchedMustRecord, reason: `ended_replay_disabled_for_${matchedMustRecord}` };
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
    return { isApproved: false, isUpcoming: true, shouldRecordLive: false, reason: 'upcoming' };
  }
  if ((liveStatus === 'was_live' || liveStatus === 'post_live') && isReplayAvailable === false) {
    return { isApproved: false, isUnrecordableEnded: true, shouldRecordLive: false, reason: 'ended_replay_disabled' };
  }

  const isPriority =
    priorityHandles.has(uploaderIdLower) ||
    priorityHandles.has(foundViaLower) ||
    Array.from(priorityHandles).some(h => participantHandles.has(h));
  const isWatchedHost = watchedHandles.has(uploaderIdLower) || watchedHandles.has(uploaderLower);
  const isCoreHost = coreHandles.has(uploaderIdLower) || coreHandles.has(uploaderLower);
  const isFoundViaCoreFeed = coreHandles.has(foundViaLower);
  const mentionsCore = Boolean(textMentionsAnyHandle(combinedText, coreHandles));
  const coreInParticipants = Array.from(coreHandles).some(h => participantHandles.has(h));

  const isApproved = isWatchedHost || isCoreHost || isFoundViaCoreFeed || mentionsCore || coreInParticipants;
  if (!isApproved) {
    return { isApproved: false, shouldRecordLive: false, reason: 'not_in_watchlist' };
  }

  if (liveStatus === 'is_live') {
    const hostNotRecording = isReplayAvailable === false;
    if (isPriority || (isWatchedHost && hostNotRecording)) {
      return {
        isApproved: true,
        shouldDeferLive: false,
        shouldRecordLive: true,
        hostNotRecording,
        reason: hostNotRecording ? 'watched_host_live_not_recording' : 'priority_live',
      };
    }
    return {
      isApproved: false,
      shouldDeferLive: true,
      shouldRecordLive: false,
      hostNotRecording,
      reason: 'live_deferred_awaiting_replay',
    };
  }

  return {
    isApproved: true,
    shouldDeferLive: false,
    shouldRecordLive: false,
    reason: isWatchedHost ? 'watched_host_replay' : 'core_circle_replay',
  };
}

async function ghFetch(env, path, init = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'SpacePipe-XList-Watcher/1.0',
    ...(init.headers || {}),
  };
  if (env.GITHUB_PAT) {
    headers.Authorization = `Bearer ${env.GITHUB_PAT}`;
  }
  return fetch(`https://api.github.com${path}`, { ...init, headers });
}

async function fetchRepoJson(env, repoPath) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const branch = env.GITHUB_BRANCH || 'master';
  const res = await ghFetch(env, `/repos/${owner}/${repo}/contents/${repoPath}?ref=${encodeURIComponent(branch)}`);
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.content) return null;
  const decoded = atob(String(data.content).replace(/\s/g, ''));
  const bytes = Uint8Array.from(decoded, c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function fetchExistingReleaseTags(env) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const tags = new Set();
  for (let page = 1; page <= 5; page++) {
    const res = await ghFetch(env, `/repos/${owner}/${repo}/releases?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GitHub releases HTTP ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) break;
    for (const rel of list) {
      if (rel?.tag_name) tags.add(rel.tag_name);
    }
    if (list.length < 100) break;
  }
  return tags;
}

function isSpaceArchived(tags, spaceId) {
  if (tags.has(spaceId)) return true;
  const suffix = `_${spaceId}`;
  for (const t of tags) {
    if (t.endsWith(suffix)) return true;
  }
  return false;
}

async function fetchActiveIngestTitles(env) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const titles = [];
  for (const status of ['in_progress', 'queued']) {
    const res = await ghFetch(
      env,
      `/repos/${owner}/${repo}/actions/workflows/ingest.yml/runs?status=${status}&per_page=30`
    );
    if (!res.ok) continue;
    const data = await res.json();
    for (const run of data?.workflow_runs || []) {
      if (run?.display_title) titles.push(run.display_title);
    }
  }
  return titles;
}

async function fetchSpacesFromPublicList(listId) {
  const url = `https://syndication.twitter.com/srv/timeline-list/list-id/${listId}`;
  let res = await fetch(url, { headers: { 'user-agent': X_WEB_UA } });
  if (res.status === 429) {
    res = await fetch(url, { headers: { 'user-agent': X_WEB_UA } });
  }
  if (!res.ok) {
    return { ok: false, status: res.status, spaces: new Map(), entryCount: 0 };
  }
  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) {
    return { ok: false, status: res.status, error: 'missing __NEXT_DATA__', spaces: new Map(), entryCount: 0 };
  }
  const entries = JSON.parse(match[1])?.props?.pageProps?.timeline?.entries || [];
  const spaces = new Map();

  const record = (spaceId, tweet, source) => {
    if (!spaceId || spaces.has(spaceId)) return;
    spaces.set(spaceId, {
      spaceId,
      url: `https://x.com/i/spaces/${spaceId}`,
      tweetText: tweet?.full_text || tweet?.text || '',
      createdAt: tweet?.created_at || '',
      foundVia: tweet?.user?.screen_name || `list:${listId}`,
      source,
    });
  };

  for (const entry of entries) {
    const t = entry?.content?.tweet;
    if (!t || typeof t !== 'object') continue;
    for (const node of [t, t.retweeted_status, t.quoted_status].filter(Boolean)) {
      if (node.card?.name?.includes('audiospace') && node.card?.binding_values?.id?.string_value) {
        record(node.card.binding_values.id.string_value, t, 'card');
      }
      for (const u of node.entities?.urls || []) {
        const expanded = String(u?.expanded_url || u?.url || '');
        if (!expanded) continue;
        SPACE_URL_RE.lastIndex = 0;
        for (const m of expanded.matchAll(SPACE_URL_RE)) {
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

async function getXGuestToken(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedGuestToken && now - cachedGuestTokenAt < 10 * 60 * 1000) {
    return cachedGuestToken;
  }
  const res = await fetch('https://api.x.com/1.1/guest/activate.json', {
    method: 'POST',
    headers: { authorization: X_PUBLIC_BEARER, 'user-agent': X_WEB_UA },
    body: '',
  });
  if (!res.ok) throw new Error(`guest/activate HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.guest_token) throw new Error('guest_token missing');
  cachedGuestToken = data.guest_token;
  cachedGuestTokenAt = now;
  return cachedGuestToken;
}

async function probeSpaceWithAudioSpaceById(spaceId) {
  const call = async (token) => {
    const vars = encodeURIComponent(
      JSON.stringify({ id: spaceId, isMetatagsQuery: false, withReplays: true, withListeners: true })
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
      { headers: { authorization: X_PUBLIC_BEARER, 'x-guest-token': token, 'user-agent': X_WEB_UA } }
    );
  };

  try {
    let token = await getXGuestToken(false);
    let res = await call(token);
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      token = await getXGuestToken(true);
      res = await call(token);
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    const as = json?.data?.audioSpace;
    const m = as?.metadata;
    if (!m) return { ok: false, error: 'metadata missing' };

    const creator = m.creator_results?.result || {};
    const uploaderId = creator.core?.screen_name || creator.legacy?.screen_name || '';
    const uploader = creator.core?.name || creator.legacy?.name || '';
    const p = as?.participants || {};
    const handleSet = new Set();
    const add = (h) => {
      const c = sanitizeHandle(h).toLowerCase();
      if (c) handleSet.add(c);
    };
    add(uploaderId);
    for (const bucket of [p.admins || [], p.speakers || [], p.listeners || []]) {
      for (const item of bucket) add(item?.twitter_screen_name);
    }

    return {
      ok: true,
      state: m.state || 'Unknown',
      liveStatus: mapStateToLiveStatus(m.state),
      uploaderId,
      uploader,
      title: m.title || '',
      isReplayAvailable: Boolean(m.is_space_available_for_replay),
      mediaKey: m.media_key || '',
      endedAt: m.ended_at ? Number(m.ended_at) : null,
      scheduledStart: m.scheduled_start ? Number(m.scheduled_start) : null,
      participantHandles: Array.from(handleSet),
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function dispatchIngestWorkflow(env, spaceUrl, recordLive) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const ref = env.GITHUB_BRANCH || 'master';
  const inputs = { space_url: spaceUrl };
  if (recordLive) inputs.record_live = 'true';

  const res = await ghFetch(env, `/repos/${owner}/${repo}/actions/workflows/ingest.yml/dispatches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref, inputs }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`dispatch HTTP ${res.status}: ${body.slice(0, 160)}`);
  }
}

async function runWatcherScan(env, { dryRun = false } = {}) {
  const startedAt = Date.now();
  const watchedCfg = (await fetchRepoJson(env, 'config/watched_hosts.json')) || {};
  const profiles = Array.isArray(watchedCfg.profiles) ? watchedCfg.profiles : [];
  const quarantinedCfg = (await fetchRepoJson(env, 'config/quarantined_spaces.json')) || {};
  const quarantinedIds = new Set(
    (Array.isArray(quarantinedCfg) ? quarantinedCfg : quarantinedCfg.quarantined_spaces || [])
      .map(x => x?.space_id || x?.spaceId)
      .filter(Boolean)
  );

  const listIds = new Set();
  for (const part of String(env.PUBLIC_LIST_IDS || '').split(',')) {
    const id = extractPublicListId(part);
    if (id) listIds.add(id);
  }
  const cfgListId = extractPublicListId(watchedCfg.publicListId || watchedCfg.publicListUrl);
  if (cfgListId) listIds.add(cfgListId);

  const listSummaries = [];
  const discovered = new Map();
  for (const lid of listIds) {
    const r = await fetchSpacesFromPublicList(lid);
    listSummaries.push({ listId: lid, ok: r.ok, status: r.status, entries: r.entryCount, spacesFound: r.spaces.size, remaining: r.remaining });
    if (r.ok) {
      for (const [id, info] of r.spaces) {
        if (!discovered.has(id)) discovered.set(id, info);
      }
    }
  }

  if (discovered.size === 0) {
    return { ok: true, dryRun, ms: Date.now() - startedAt, lists: listSummaries, discovered: 0, results: [] };
  }

  const releaseTags = await fetchExistingReleaseTags(env);
  const activeTitles = await fetchActiveIngestTitles(env);

  // Prune expired in-memory recent dispatch cache (30 min TTL)
  const now = Date.now();
  for (const [sid, ts] of recentlyDispatched.entries()) {
    if (now - ts > 30 * 60 * 1000) recentlyDispatched.delete(sid);
  }

  const results = [];
  for (const [spaceId, space] of discovered.entries()) {
    if (isSpaceArchived(releaseTags, spaceId)) {
      results.push({ spaceId, action: 'skip_archived' });
      continue;
    }
    if (quarantinedIds.has(spaceId)) {
      results.push({ spaceId, action: 'skip_quarantined' });
      continue;
    }
    if (activeTitles.some(t => t.includes(spaceId)) || recentlyDispatched.has(spaceId)) {
      results.push({ spaceId, action: 'skip_active' });
      continue;
    }

    const audioMeta = await probeSpaceWithAudioSpaceById(spaceId);
    if (!audioMeta.ok) {
      results.push({ spaceId, action: 'probe_failed', error: audioMeta.error });
      continue;
    }

    const decision = evaluateSpaceRecordingPolicy({ audioMeta, space, profiles });
    if (!decision.isApproved) {
      results.push({
        spaceId,
        host: audioMeta.uploaderId,
        state: audioMeta.state,
        replayable: audioMeta.isReplayAvailable,
        action: decision.shouldDeferLive ? 'defer_live' : 'skip',
        reason: decision.reason,
      });
      continue;
    }

    if (dryRun) {
      results.push({
        spaceId,
        host: audioMeta.uploaderId,
        title: audioMeta.title,
        state: audioMeta.state,
        replayable: audioMeta.isReplayAvailable,
        recordLive: decision.shouldRecordLive,
        matchedMustRecord: decision.matchedMustRecord || null,
        reason: decision.reason,
        action: 'would_dispatch',
      });
      continue;
    }

    if (!env.GITHUB_PAT) {
      results.push({ spaceId, action: 'error_no_github_pat' });
      continue;
    }

    try {
      await dispatchIngestWorkflow(env, space.url, decision.shouldRecordLive);
      recentlyDispatched.set(spaceId, Date.now());
      results.push({
        spaceId,
        host: audioMeta.uploaderId,
        title: audioMeta.title,
        state: audioMeta.state,
        replayable: audioMeta.isReplayAvailable,
        recordLive: decision.shouldRecordLive,
        matchedMustRecord: decision.matchedMustRecord || null,
        reason: decision.reason,
        action: 'dispatched',
      });
    } catch (err) {
      results.push({ spaceId, action: 'dispatch_failed', error: err?.message || String(err) });
    }
  }

  return {
    ok: true,
    dryRun,
    ms: Date.now() - startedAt,
    lists: listSummaries,
    discovered: discovered.size,
    results,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(
        JSON.stringify({
          ok: true,
          worker: 'spacepipe-xlist-watcher',
          repo: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
          listIds: String(env.PUBLIC_LIST_IDS || '').split(',').filter(Boolean),
          schedule: '*/3 * * * *',
          hasGitHubToken: Boolean(env.GITHUB_PAT),
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.pathname === '/dry-run') {
      const report = await runWatcherScan(env, { dryRun: true });
      return new Response(JSON.stringify(report, null, 2), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, endpoints: ['/health', '/dry-run'] }), {
      headers: { 'content-type': 'application/json' },
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runWatcherScan(env, { dryRun: false })
        .then(report => {
          console.log(JSON.stringify({ event: 'xlist_watcher_cron', cron: event.cron, ...report }));
        })
        .catch(err => {
          console.error(JSON.stringify({ event: 'xlist_watcher_error', error: err?.message || String(err) }));
        })
    );
  },
};
