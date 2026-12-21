export const VALID_X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

const RESERVED_X_PATHS = new Set([
  'i',
  'home',
  'explore',
  'notifications',
  'messages',
  'search',
  'settings',
  'compose',
  'intent',
  'hashtag',
  'share',
  'spaces',
  'login',
  'logout',
  'signup',
  'tos',
  'privacy',
  'about',
  'help',
  'jobs',
]);

export interface TrackedProfileItem {
  id: string;
  handle: string;
  displayName: string;
  role: string;
  avatarEmoji?: string;
  color?: string;
  isCoreHost?: boolean;
  priority?: boolean;
  watchSources: Array<'x-timeline'>;
  pollSchedule: string;
  voiceProfileKey?: string;
  custom?: boolean;
}

export interface TrackedProfileSubmission {
  handle: string;
  displayName?: string;
  role?: string;
  priority?: boolean;
}

export interface ParsedHandleBatch {
  valid: string[];
  invalid: string[];
}

export interface MergeTrackedProfilesResult {
  profiles: TrackedProfileItem[];
  added: string[];
  skipped: string[];
}

/**
 * Extracts a valid X/Twitter handle from a bare handle, `@handle`, or full
 * X/Twitter profile URL (e.g. `https://x.com/user`, `https://twitter.com/user?s=21`).
 * Returns `null` for Space URLs, reserved X paths, or invalid handles.
 */
export function parseXProfileHandle(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Full X / Twitter URL
  const urlMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})(?:\/(?:with_replies|highlights|media|likes|spaces)?\/?)?(?:[?#].*)?$/i
  );
  if (urlMatch) {
    const candidate = urlMatch[1];
    if (RESERVED_X_PATHS.has(candidate.toLowerCase())) return null;
    return VALID_X_HANDLE_RE.test(candidate) ? candidate : null;
  }

  // Reject other URLs so they don't look like malformed handles
  if (/^https?:\/\//i.test(trimmed) || /(?:x\.com|twitter\.com)\//i.test(trimmed)) {
    return null;
  }

  const clean = trimmed.replace(/^@+/, '');
  if (!VALID_X_HANDLE_RE.test(clean)) return null;
  if (RESERVED_X_PATHS.has(clean.toLowerCase())) return null;
  return clean;
}

/**
 * Extracts a handle only when the input is an X/Twitter profile URL
 * (not a bare handle and not a Space URL).
 */
export function extractProfileHandleFromUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\//i.test(trimmed)) {
    return null;
  }
  return parseXProfileHandle(trimmed);
}

/**
 * Parses one or more handles / profile URLs separated by newlines, commas, or whitespace.
 * Deduplicates case-insensitively while preserving the first-seen casing.
 */
export function parseXProfileHandles(rawInput: string): ParsedHandleBatch {
  const tokens = rawInput
    .split(/[\r\n,;\s]+/)
    .map(t => t.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];

  for (const token of tokens) {
    const parsed = parseXProfileHandle(token);
    if (!parsed) {
      invalid.push(token);
      continue;
    }
    const key = parsed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      valid.push(parsed);
    }
  }

  return { valid, invalid };
}

/**
 * Merges submitted profiles into an existing watchlist without creating duplicate handles.
 */
export function mergeTrackedProfiles(
  existing: TrackedProfileItem[],
  submissions: TrackedProfileSubmission[],
  pollSchedule: string
): MergeTrackedProfilesResult {
  const seen = new Set(existing.map(p => p.handle.toLowerCase()));
  const next = [...existing];
  const added: string[] = [];
  const skipped: string[] = [];

  for (const entry of submissions) {
    const handle = parseXProfileHandle(entry.handle);
    if (!handle) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) {
      skipped.push(handle);
      continue;
    }
    seen.add(key);
    const displayName = entry.displayName?.trim() || `@${handle}`;
    const role = entry.role?.trim() || 'Watched Space Host';
    next.push({
      id: key,
      handle,
      displayName,
      role,
      avatarEmoji: '🎙️',
      color: 'indigo',
      isCoreHost: true,
      priority: Boolean(entry.priority),
      watchSources: ['x-timeline'],
      pollSchedule,
      custom: true,
    });
    added.push(handle);
  }

  return { profiles: next, added, skipped };
}

/**
 * Strips client-only fields before writing `config/watched_hosts.json`.
 */
export function serializeWatchedHosts(
  profiles: TrackedProfileItem[],
  fallbackCron = '13 * * * *'
): string {
  const cleaned = profiles.map(({ custom: _custom, ...rest }) => ({
    ...rest,
    pollSchedule: rest.pollSchedule || `Scheduled (${fallbackCron})`,
    watchSources: rest.watchSources?.length ? rest.watchSources : (['x-timeline'] as Array<'x-timeline'>),
  }));
  return `${JSON.stringify({ profiles: cleaned }, null, 2)}\n`;
}
