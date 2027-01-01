/**
 * Shared Zero-Cookie Public X List Watcher Core.
 * Used by both `/api/cloud/watchers/scan` (user-triggered) and
 * `cloudflare/public-watcher-worker` (every 10 minutes).
 *
 * ZERO X cookies required:
 *   - Discovers Spaces via `syndication.twitter.com/srv/timeline-list/list-id/{listId}`
 *   - Probes replay status & participant handles via guest-token `AudioSpaceById`
 *   - Enforces full per-user (500 MB) and global (9.5 GB) atomic quota reservations
 *     and Modal HMAC dispatch, recording finished replays only so runners never hang.
 */
import { signHmacSha256 } from './cloudCrypto';
import { tryInstantClonePublicSpace } from './cloudDedupe';
import {
  DEFAULT_INGEST_RESERVATION_BYTES,
  releaseReservedQuotaAtomic,
  reserveQuotaAtomic,
} from './cloudQuota';
import type { CloudEnv, CloudWatcherRow, D1DatabaseLike } from './cloudTypes';

const SPACE_URL_RE =
  /(?:https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/i\/)?spaces\/(1[a-zA-Z0-9]{12,16})(?![a-zA-Z0-9])/gi;
const X_WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const X_PUBLIC_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const AUDIOSPACE_BY_ID_HASH = 'zm3JmUpYWDXIUsf_33-ZrA';
const USER_BY_SCREEN_NAME_HASH = 'xmU6X_CKVnQ5lSrCbAmJsg';
const DEFAULT_LIST_ADD_MEMBER_HASH = 'lLNsL7mW6gSEQG6rXP7zvA';

const RESERVED_X_PATHS = new Set([
  'i',
  'home',
  'explore',
  'search',
  'settings',
  'notifications',
  'messages',
  'compose',
  'login',
  'logout',
  'signup',
  'tos',
  'privacy',
  'lists',
  'spaces',
  'intent',
  'hashtag',
  'share',
]);

const REPLAY_EXPIRY_MS = 32 * 24 * 60 * 60 * 1000;

let cachedGuestToken: string | null = null;
let cachedGuestTokenAt = 0;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function cancelBodyQuietly(res: Response | null | undefined): void {
  res?.body?.cancel().catch(() => {});
}

export function extractPublicListId(raw: string): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const fromUrl = s.match(/\/lists\/(\d{6,24})(?:[/?#]|$)/i);
  if (fromUrl) return fromUrl[1];
  if (/^\d{6,24}$/.test(s)) return s;
  return null;
}

export function normalizeFilterHandles(raw: string): string[] {
  if (!raw || !raw.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const cleaned = part
      .trim()
      .replace(/^https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\//i, '')
      .replace(/^@+/, '')
      .replace(/[/?#].*$/, '')
      .toLowerCase();
    if (/^[a-z0-9_]{1,15}$/.test(cleaned) && !RESERVED_X_PATHS.has(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out.slice(0, 500);
}

export type ParsedWatcherTarget =
  | { kind: 'list'; listId: string }
  | { kind: 'handles'; handles: string[] }
  | { kind: 'invalid' };

export function parseWatcherTarget(raw: string): ParsedWatcherTarget {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { kind: 'invalid' };
  const listId = extractPublicListId(trimmed);
  if (listId) return { kind: 'list', listId };
  // Reject non-X URLs (e.g. youtube.com or random domains) and X Space URLs
  if (/^https?:\/\//i.test(trimmed)) {
    const isXProfileUrl = /^https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/[a-zA-Z0-9_]{1,15}(?:\/?(?:\?.*|#.*)?)$/i.test(trimmed);
    if (!isXProfileUrl) return { kind: 'invalid' };
  }
  const handles = normalizeFilterHandles(trimmed);
  if (handles.length > 0) return { kind: 'handles', handles };
  return { kind: 'invalid' };
}

export function getManagedServiceListConfig(env: CloudEnv): {
  listId: string;
  authToken: string;
  ct0: string;
  queryId: string;
} | null {
  const listId = extractPublicListId(env.X_SERVICE_LIST_ID || '');
  const authToken = (env.X_SERVICE_AUTH_TOKEN || '').trim();
  const ct0 = (env.X_SERVICE_CT0 || '').trim();
  if (!listId || !authToken || !ct0) return null;
  return {
    listId,
    authToken,
    ct0,
    queryId: (env.X_SERVICE_LIST_ADD_QUERY_ID || DEFAULT_LIST_ADD_MEMBER_HASH).trim() || DEFAULT_LIST_ADD_MEMBER_HASH,
  };
}

export function isManagedUsernameWatchConfigured(env: CloudEnv): boolean {
  return getManagedServiceListConfig(env) !== null;
}

export interface ResolvedXUser {
  ok: boolean;
  userId?: string;
  screenName?: string;
  name?: string;
  isProtected?: boolean;
  code?: 'not_found' | 'suspended' | 'rate_limited' | 'upstream_error';
  error?: string;
}

export async function resolveXUserByScreenName(
  handle: string,
  serviceAuth?: { authToken: string; ct0: string }
): Promise<ResolvedXUser> {
  const clean = handle.replace(/^@+/, '').trim().toLowerCase();
  if (!/^[a-z0-9_]{1,15}$/.test(clean) || RESERVED_X_PATHS.has(clean)) {
    return { ok: false, code: 'not_found', error: `@${clean || handle} is not a valid X username.` };
  }

  const vars = encodeURIComponent(JSON.stringify({ screen_name: clean, withSafetyModeUserFields: true }));
  const feats = encodeURIComponent(
    JSON.stringify({
      hidden_profile_subscriptions_enabled: true,
      rweb_tipjar_consumption_enabled: true,
      responsive_web_graphql_exclude_directive_enabled: true,
      verified_phone_label_enabled: false,
      subscriptions_verification_info_is_identity_verified_enabled: true,
      subscriptions_verification_info_verified_since_enabled: true,
      highlights_tweets_tab_tweet_count: 20,
      responsive_web_twitter_article_notes_tab_enabled: true,
      subscriptions_feature_can_gift_premium: true,
      creator_subscriptions_tweet_preview_api_enabled: true,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      responsive_web_graphql_timeline_navigation_enabled: true,
    })
  );
  const url = `https://api.x.com/graphql/${USER_BY_SCREEN_NAME_HASH}/UserByScreenName?variables=${vars}&features=${feats}`;

  const callGuest = async (token: string) =>
    fetchWithTimeout(
      url,
      {
        headers: {
          authorization: X_PUBLIC_BEARER,
          'x-guest-token': token,
          'user-agent': X_WEB_UA,
        },
      },
      10_000
    );

  const callCookie = async (authToken: string, ct0: string) =>
    fetchWithTimeout(
      url.replace('https://api.x.com/graphql/', 'https://x.com/i/api/graphql/'),
      {
        headers: {
          authorization: X_PUBLIC_BEARER,
          'x-csrf-token': ct0,
          'x-twitter-auth-type': 'OAuth2Session',
          'x-twitter-active-user': 'yes',
          cookie: `auth_token=${authToken}; ct0=${ct0}`,
          'user-agent': X_WEB_UA,
        },
      },
      10_000
    );

  try {
    let res: Response | null = null;
    try {
      let token = await getXGuestToken(false);
      res = await callGuest(token);
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        cancelBodyQuietly(res);
        token = await getXGuestToken(true);
        res = await callGuest(token);
      }
    } catch {
      res = null;
    }

    if ((!res || !res.ok) && serviceAuth) {
      cancelBodyQuietly(res);
      res = await callCookie(serviceAuth.authToken, serviceAuth.ct0);
    }

    if (!res || !res.ok) {
      const status = res?.status ?? 0;
      cancelBodyQuietly(res);
      return {
        ok: false,
        code: status === 429 ? 'rate_limited' : 'upstream_error',
        error:
          status === 429
            ? `X temporarily rate-limited lookups while checking @${clean}. Try again in a minute.`
            : `Could not look up @${clean} on X right now (HTTP ${status}).`,
      };
    }

    const json = (await res.json()) as any;
    const result = json?.data?.user?.result;
    if (!result) {
      return { ok: false, code: 'not_found', error: `@${clean} was not found on X. Double-check the spelling.` };
    }
    if (result.__typename === 'UserUnavailable') {
      return {
        ok: false,
        code: 'suspended',
        error: `@${clean} is unavailable or suspended on X.`,
      };
    }
    const userId = String(result.rest_id || '').trim();
    if (!userId) {
      return { ok: false, code: 'not_found', error: `@${clean} was not found on X.` };
    }
    const legacy = result.legacy || {};
    const core = result.core || {};
    const screenName = String(core.screen_name || legacy.screen_name || clean).replace(/^@/, '');
    const name = String(core.name || legacy.name || screenName).trim();
    const isProtected = Boolean(result.privacy?.protected ?? legacy.protected);
    return { ok: true, userId, screenName, name, isProtected };
  } catch (err) {
    return {
      ok: false,
      code: 'upstream_error',
      error: `Could not reach X to verify @${clean}: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

export interface ManagedListAddResult {
  ok: boolean;
  alreadyMember?: boolean;
  code?: 'cookie_expired' | 'list_full' | 'rate_limited' | 'upstream_error';
  error?: string;
}

function extractRefreshedCt0(res: Response): string | null {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = typeof anyHeaders.getSetCookie === 'function'
    ? anyHeaders.getSetCookie().join('; ')
    : (res.headers.get('set-cookie') || '');
  const m = cookies.match(/\bct0=([a-f0-9]{32,160})/i);
  return m ? m[1] : null;
}

export async function addMemberToManagedXList(params: {
  listId: string;
  userId: string;
  handle: string;
  authToken: string;
  ct0: string;
  queryId?: string;
}): Promise<ManagedListAddResult> {
  const { listId, userId, handle, authToken } = params;
  let activeCt0 = params.ct0;

  const authHeaders = (ct0Val: string): Record<string, string> => ({
    authorization: X_PUBLIC_BEARER,
    'x-csrf-token': ct0Val,
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'en',
    cookie: `auth_token=${authToken}; ct0=${ct0Val}`,
    'content-type': 'application/x-www-form-urlencoded',
    origin: 'https://x.com',
    referer: `https://x.com/i/lists/${listId}`,
    'user-agent': X_WEB_UA,
  });

  const postRestV11 = (host: string, ct0Val: string) =>
    fetchWithTimeout(
      `https://${host}/1.1/lists/members/create.json`,
      {
        method: 'POST',
        headers: authHeaders(ct0Val),
        body: new URLSearchParams({ list_id: listId, user_id: userId }).toString(),
      },
      10_000
    );

  try {
    // Primary: stable v1.1 REST endpoint on api.x.com (verified live HTTP 200; immune to GraphQL hash rotation)
    let res = await postRestV11('api.x.com', activeCt0);
    if (res.status === 403) {
      const freshCt0 = extractRefreshedCt0(res);
      if (freshCt0 && freshCt0 !== activeCt0) {
        cancelBodyQuietly(res);
        activeCt0 = freshCt0;
        res = await postRestV11('api.x.com', activeCt0);
      }
    }

    if (res.status === 404) {
      cancelBodyQuietly(res);
      res = await postRestV11('x.com/i/api', activeCt0);
    }

    const txt = await res.text();
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        code: 'cookie_expired',
        error: 'SpacePipe’s auto-watch X session needs a quick refresh.',
      };
    }
    if (res.status === 429) {
      return {
        ok: false,
        code: 'rate_limited',
        error: 'X is briefly rate-limiting new watcher additions. Please try again in a minute.',
      };
    }

    let parsed: any = null;
    try {
      parsed = JSON.parse(txt);
    } catch {}

    const errMsgs: string[] = Array.isArray(parsed?.errors)
      ? parsed.errors.map((e: any) => String(e?.message || '')).filter(Boolean)
      : [];
    const combinedErr = errMsgs.join(' ');

    if (/already.*member|duplicate/i.test(combinedErr)) {
      return { ok: true, alreadyMember: true };
    }
    if (/limit|5000|full/i.test(combinedErr)) {
      return {
        ok: false,
        code: 'list_full',
        error: 'SpacePipe’s shared watcher pool is currently full. Please use the Public X List option below.',
      };
    }
    if (/unauthorized|could not authenticate|bad authentication|expired/i.test(combinedErr)) {
      return {
        ok: false,
        code: 'cookie_expired',
        error: 'SpacePipe’s auto-watch X session needs a quick refresh.',
      };
    }

    if (res.ok && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.id_str || parsed.id || errMsgs.length === 0)) {
      return { ok: true };
    }

    if (res.ok) {
      return {
        ok: false,
        code: 'upstream_error',
        error: `Unexpected response from X while adding @${handle}. Please try again.`,
      };
    }

    return {
      ok: false,
      code: 'upstream_error',
      error: combinedErr || `Could not register @${handle} with X right now (HTTP ${res.status}).`,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'upstream_error',
      error: `Could not register @${handle} with X: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

export interface DiscoveredListSpace {
  spaceId: string;
  url: string;
  tweetText: string;
  foundVia: string;
}

export interface ListFetchResult {
  ok: boolean;
  status: number;
  error?: string;
  entryCount: number;
  spaces: DiscoveredListSpace[];
}

export async function fetchSpacesFromPublicList(
  listId: string,
  onSubrequest?: (count: number) => void
): Promise<ListFetchResult> {
  const url = `https://syndication.twitter.com/srv/timeline-list/list-id/${encodeURIComponent(listId)}`;
  let res: Response;
  try {
    onSubrequest?.(1);
    res = await fetchWithTimeout(url, { headers: { 'user-agent': X_WEB_UA } }, 10_000);
    if (res.status === 429) {
      cancelBodyQuietly(res);
      onSubrequest?.(1);
      res = await fetchWithTimeout(url, { headers: { 'user-agent': X_WEB_UA } }, 10_000);
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: `Could not reach X right now: ${(err as Error)?.message || 'network error'}`,
      entryCount: 0,
      spaces: [],
    };
  }
  if (!res.ok) {
    cancelBodyQuietly(res);
    return {
      ok: false,
      status: res.status,
      error:
        res.status === 404
          ? 'Public X List not found. Make sure the List is set to Public.'
          : `X syndication returned HTTP ${res.status}`,
      entryCount: 0,
      spaces: [],
    };
  }

  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) {
    return {
      ok: false,
      status: res.status,
      error: 'Could not read this X List. Make sure it is a Public List.',
      entryCount: 0,
      spaces: [],
    };
  }

  let entries: any[] = [];
  try {
    const rawEntries = JSON.parse(match[1])?.props?.pageProps?.timeline?.entries;
    entries = Array.isArray(rawEntries) ? rawEntries : [];
  } catch {
    return { ok: false, status: res.status, error: 'Malformed X List timeline payload.', entryCount: 0, spaces: [] };
  }

  const byId = new Map<string, DiscoveredListSpace>();
  const record = (spaceId: string, tweet: any) => {
    if (!spaceId || byId.has(spaceId)) return;
    byId.set(spaceId, {
      spaceId,
      url: `https://x.com/i/spaces/${spaceId}`,
      tweetText: String(tweet?.full_text || tweet?.text || ''),
      foundVia: String(tweet?.user?.screen_name || '').replace(/^@/, '').toLowerCase(),
    });
  };

  for (const entry of entries) {
    const t = entry?.content?.tweet;
    if (!t || typeof t !== 'object') continue;
    for (const node of [t, t.retweeted_status, t.quoted_status].filter(Boolean)) {
      const cardId =
        typeof node?.card?.name === 'string' && node.card.name.includes('audiospace')
          ? node?.card?.binding_values?.id?.string_value
          : '';
      if (cardId) record(String(cardId), t);
      const urls = Array.isArray(node?.entities?.urls) ? node.entities.urls : [];
      for (const u of urls) {
        const expanded = String(u?.expanded_url || u?.url || '');
        if (!expanded) continue;
        SPACE_URL_RE.lastIndex = 0;
        for (const m of expanded.matchAll(SPACE_URL_RE)) {
          record(m[1], t);
        }
      }
    }
  }

  return {
    ok: true,
    status: res.status,
    entryCount: entries.length,
    spaces: Array.from(byId.values()),
  };
}

async function getXGuestToken(
  forceRefresh = false,
  onSubrequest?: (count: number) => void
): Promise<string> {
  const now = Date.now();
  if (!forceRefresh && cachedGuestToken && now - cachedGuestTokenAt < 10 * 60 * 1000) {
    return cachedGuestToken;
  }
  onSubrequest?.(1);
  const res = await fetchWithTimeout(
    'https://api.x.com/1.1/guest/activate.json',
    {
      method: 'POST',
      headers: { authorization: X_PUBLIC_BEARER, 'user-agent': X_WEB_UA },
      body: '',
    },
    8_000
  );
  if (!res.ok) {
    cancelBodyQuietly(res);
    throw new Error(`guest/activate HTTP ${res.status}`);
  }
  const data = (await res.json()) as { guest_token?: unknown };
  const guestToken = typeof data?.guest_token === 'string' ? data.guest_token.trim() : '';
  if (!guestToken) throw new Error('guest_token missing');
  cachedGuestToken = guestToken;
  cachedGuestTokenAt = now;
  return cachedGuestToken;
}

export interface ProbedSpaceMeta {
  ok: boolean;
  liveStatus?: 'is_live' | 'was_live' | 'post_live' | 'is_upcoming' | 'canceled' | 'unknown';
  isReplayAvailable?: boolean;
  endedAt?: number | null;
  title?: string;
  uploaderId?: string;
  participantHandles?: string[];
  error?: string;
}

function mapState(state: string): ProbedSpaceMeta['liveStatus'] {
  const s = String(state || '').toLowerCase();
  if (s === 'running') return 'is_live';
  if (s === 'ended') return 'was_live';
  if (s === 'timedout') return 'post_live';
  if (s === 'notstarted') return 'is_upcoming';
  if (s === 'canceled' || s === 'cancelled') return 'canceled';
  return 'unknown';
}

export async function probeSpaceZeroCookie(
  spaceId: string,
  onSubrequest?: (count: number) => void
): Promise<ProbedSpaceMeta> {
  const call = async (token: string) => {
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
    onSubrequest?.(1);
    return fetchWithTimeout(
      `https://x.com/i/api/graphql/${AUDIOSPACE_BY_ID_HASH}/AudioSpaceById?variables=${vars}&features=${feats}`,
      { headers: { authorization: X_PUBLIC_BEARER, 'x-guest-token': token, 'user-agent': X_WEB_UA } },
      10_000
    );
  };

  try {
    let token = await getXGuestToken(false, onSubrequest);
    let res = await call(token);
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      cancelBodyQuietly(res);
      token = await getXGuestToken(true, onSubrequest);
      res = await call(token);
    }
    if (!res.ok) {
      cancelBodyQuietly(res);
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as any;
    const as = json?.data?.audioSpace;
    const m = as?.metadata;
    if (!m) return { ok: false, error: 'metadata missing' };

    const creator = m.creator_results?.result || {};
    const uploaderId = String(creator.core?.screen_name || creator.legacy?.screen_name || '')
      .replace(/^@/, '')
      .toLowerCase();

    const p = as?.participants || {};
    const handles = new Set<string>();
    if (uploaderId) handles.add(uploaderId);
    const admins = Array.isArray(p.admins) ? p.admins : [];
    const speakers = Array.isArray(p.speakers) ? p.speakers : [];
    for (const bucket of [admins, speakers]) {
      for (const item of bucket) {
        const h = String(item?.twitter_screen_name || '').replace(/^@/, '').toLowerCase();
        if (h) handles.add(h);
      }
    }

    const rawEndedAt = m.ended_at != null && m.ended_at !== '' ? Number(m.ended_at) : Number.NaN;
    return {
      ok: true,
      liveStatus: mapState(m.state || ''),
      isReplayAvailable: Boolean(m.is_space_available_for_replay),
      endedAt: Number.isFinite(rawEndedAt) && rawEndedAt > 0 ? rawEndedAt : null,
      title: String(m.title || '').trim(),
      uploaderId,
      participantHandles: Array.from(handles),
    };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message || String(err) };
  }
}

export function spaceMatchesFilterHandles(
  filterHandles: string[],
  space: DiscoveredListSpace,
  probe: ProbedSpaceMeta
): boolean {
  if (filterHandles.length === 0) return true;
  const set = new Set(filterHandles.map(h => h.toLowerCase()));
  if (space.foundVia && set.has(space.foundVia.toLowerCase())) return true;
  if (probe.uploaderId && set.has(probe.uploaderId.toLowerCase())) return true;
  for (const h of probe.participantHandles || []) {
    if (set.has(h.toLowerCase())) return true;
  }
  return false;
}

export function isEligibleRecordedReplay(probe: ProbedSpaceMeta, nowMs = Date.now()): boolean {
  if (!probe.ok) return false;
  if (probe.liveStatus !== 'was_live' && probe.liveStatus !== 'post_live') return false;
  if (probe.isReplayAvailable !== true) return false;
  if (probe.endedAt && Number.isFinite(probe.endedAt) && nowMs - probe.endedAt > REPLAY_EXPIRY_MS) {
    return false;
  }
  return true;
}

export async function queueDiscoveredSpaceForUser(params: {
  db: D1DatabaseLike;
  env?: CloudEnv;
  workerUrl: string;
  workerSecret: string;
  callbackOrigin: string;
  userId: string;
  space: DiscoveredListSpace;
  probe: ProbedSpaceMeta;
}): Promise<{ queued: boolean; reason: string }> {
  const { db, env, workerUrl, workerSecret, callbackOrigin, userId, space, probe } = params;
  const sourceId = `xspace:${space.spaceId}`;

  const existing = await db
    .prepare(
      `SELECT id FROM spaces
        WHERE user_id = ? AND source_id = ? AND status NOT IN ('failed', 'deleting')
        LIMIT 1`
    )
    .bind(userId, sourceId)
    .first();
  if (existing) {
    return { queued: false, reason: 'already_exists' };
  }

  // Instant-clone deduplication across auto-watchers: if another user already archived this
  // public Space on spacepipe.app, copy audio (+ sanitized base transcript) inside R2 at $0 GPU cost.
  if (env?.CLOUD_R2) {
    const cloned = await tryInstantClonePublicSpace({
      env,
      origin: callbackOrigin,
      userId,
      sourceId,
      sourceUrl: space.url,
      preferredTitle: probe.title,
      preferredHostHandle: probe.uploaderId || space.foundVia,
      enqueueTranscriptIfMissing: true,
    });
    if (cloned.quotaError) {
      return { queued: false, reason: 'user_quota' };
    }
    if (cloned.cloned) {
      return { queued: true, reason: 'instant_cloned' };
    }
  }

  const reserve = await reserveQuotaAtomic(db, userId, DEFAULT_INGEST_RESERVATION_BYTES);
  if (!reserve.ok) {
    return { queued: false, reason: reserve.reason };
  }

  const maxAllowedBytes =
    Math.min(reserve.userRemainingBytes, reserve.globalRemainingBytes) +
    DEFAULT_INGEST_RESERVATION_BYTES;

  const spaceRowId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const title = (probe.title || `X Space ${space.spaceId}`).slice(0, 160);
  const hostHandle = (probe.uploaderId || space.foundVia || '').slice(0, 60);
  const recordedAt =
    probe.endedAt && Number.isFinite(probe.endedAt)
      ? new Date(probe.endedAt).toISOString()
      : nowIso;

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO spaces (
             id, user_id, source_url, source_id, title, host_handle, description,
             recorded_at, duration_sec, status, youtube_status, total_bytes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, '', ?, 0, 'queued', 'approved', 0, ?, ?)`
        )
        .bind(spaceRowId, userId, space.url, sourceId, title, hostHandle, recordedAt, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ingest_jobs (
             id, user_id, space_id, job_type, status, stage_label, progress_pct,
             reserved_bytes, attempts, started_at, created_at
           ) VALUES (?, ?, ?, 'url_ingest', 'queued', 'Auto-Watched (Queued)', 5, ?, 1, ?, ?)`
        )
        .bind(jobId, userId, spaceRowId, DEFAULT_INGEST_RESERVATION_BYTES, nowIso, nowIso),
    ]);
  } catch {
    await releaseReservedQuotaAtomic(db, userId, DEFAULT_INGEST_RESERVATION_BYTES).catch(() => {});
    return { queued: false, reason: 'insert_conflict' };
  }

  const payload = {
    job_id: jobId,
    space_id: spaceRowId,
    user_id: userId,
    source_url: space.url,
    max_allowed_bytes: maxAllowedBytes,
    callback_url: `${callbackOrigin}/api/cloud/internal/job-callback`,
  };
  const rawPayload = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256(workerSecret, ts, rawPayload);

  try {
    const res = await fetchWithTimeout(
      workerUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SpacePipe-Timestamp': ts,
          'X-SpacePipe-Signature': `sha256=${sig}`,
        },
        body: rawPayload,
      },
      15_000
    );
    cancelBodyQuietly(res);
    if (!res.ok && res.status !== 202) {
      throw new Error(`HTTP ${res.status}`);
    }
    return { queued: true, reason: 'dispatched' };
  } catch (err) {
    const retryAtIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    const detail = ((err as Error)?.message || 'Auto-watcher dispatch delayed').slice(0, 300);
    await db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'queued', failure_category = 'transient', next_retry_at = ?,
                stage_label = 'Auto-Watched — retrying download in 2 minutes…', internal_error = ?
          WHERE id = ?
            AND status NOT IN ('ready', 'failed')`
      )
      .bind(retryAtIso, detail, jobId)
      .run()
      .catch(() => {});
    return { queued: true, reason: 'retry_scheduled' };
  }
}

export interface WatcherScanSummary {
  watchersChecked: number;
  listsFetched: number;
  spacesDiscovered: number;
  spacesQueued: number;
}

export const MAX_WATCHER_SUBREQUESTS_PER_TICK = 22;

/**
 * Scans a set of enabled watchers deduplicating both X List fetches and
 * AudioSpaceById probes across all users, enforcing a strict external fetch
 * subrequest budget so Cloudflare Cron Workers never hit the 50-subrequest limit.
 */
export async function scanWatchersBatch(
  env: CloudEnv,
  watchers: CloudWatcherRow[],
  callbackOrigin: string,
  maxSubrequests: number = MAX_WATCHER_SUBREQUESTS_PER_TICK
): Promise<WatcherScanSummary> {
  const db = env.CLOUD_DB;
  const workerUrl = env.INGEST_WORKER_URL?.trim();
  const workerSecret = env.INGEST_WORKER_SECRET?.trim();
  if (!db || !workerUrl || !workerSecret || watchers.length === 0) {
    return { watchersChecked: 0, listsFetched: 0, spacesDiscovered: 0, spacesQueued: 0 };
  }

  const nowIso = new Date().toISOString();
  const managedListId = extractPublicListId(env.X_SERVICE_LIST_ID || '');
  const listCache = new Map<string, ListFetchResult>();
  const probeCache = new Map<string, ProbedSpaceMeta>();

  let spacesQueued = 0;
  let watchersChecked = 0;
  let subrequestsUsed = 0;

  for (const w of watchers) {
    if (subrequestsUsed >= maxSubrequests) break;

    const filterHandles = normalizeFilterHandles(w.filter_handles);
    // Safety invariant: never scan an unfiltered row against the shared managed X List
    if (managedListId && w.list_id === managedListId && filterHandles.length === 0) {
      continue;
    }

    let listRes = listCache.get(w.list_id);
    if (!listRes) {
      if (subrequestsUsed + 2 > maxSubrequests) break;
      listRes = await fetchSpacesFromPublicList(w.list_id, count => {
        subrequestsUsed += count;
      });
      listCache.set(w.list_id, listRes);
    }

    watchersChecked++;

    if (!listRes.ok) {
      await db
        .prepare('UPDATE cloud_watchers SET last_checked_at = ?, last_error = ? WHERE id = ?')
        .bind(nowIso, (listRes.error || 'List fetch failed').slice(0, 200), w.id)
        .run();
      continue;
    }

    let queuedForWatcher = 0;

    for (const space of listRes.spaces) {
      if (subrequestsUsed >= maxSubrequests) break;

      let probe = probeCache.get(space.spaceId);
      if (!probe) {
        if (subrequestsUsed + 4 > maxSubrequests) break;
        probe = await probeSpaceZeroCookie(space.spaceId, count => {
          subrequestsUsed += count;
        });
        probeCache.set(space.spaceId, probe);
      }
      if (!isEligibleRecordedReplay(probe)) continue;
      if (!spaceMatchesFilterHandles(filterHandles, space, probe)) continue;
      if (subrequestsUsed >= maxSubrequests) break;

      subrequestsUsed++;
      const result = await queueDiscoveredSpaceForUser({
        db,
        env,
        workerUrl,
        workerSecret,
        callbackOrigin,
        userId: w.user_id,
        space,
        probe,
      });
      if (result.queued) {
        queuedForWatcher++;
        spacesQueued++;
      } else if (result.reason === 'max_active_jobs' || result.reason === 'daily_limit' || result.reason === 'user_quota' || result.reason === 'global_quota') {
        break;
      }
    }

    await db
      .prepare(
        `UPDATE cloud_watchers
            SET last_checked_at = ?,
                last_error = NULL,
                last_dispatched_at = CASE WHEN ? > 0 THEN ? ELSE last_dispatched_at END,
                spaces_queued_count = spaces_queued_count + ?
          WHERE id = ?`
      )
      .bind(nowIso, queuedForWatcher, nowIso, queuedForWatcher, w.id)
      .run();
  }

  return {
    watchersChecked,
    listsFetched: listCache.size,
    spacesDiscovered: probeCache.size,
    spacesQueued,
  };
}
