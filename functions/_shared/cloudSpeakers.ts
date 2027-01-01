/**
 * Per-user speaker memory helpers strictly scoped to the signed-in `user_id`.
 * Stores recurring speaker display names, optional badge theme, and host handles
 * where the user previously assigned that speaker so new Spaces auto-suggest cleanly
 * without any cross-user data leakage.
 */
import type { D1DatabaseLike } from './cloudTypes';

export interface CloudUserSpeakerRow {
  id: string;
  user_id: string;
  name: string;
  name_key: string;
  role: string;
  color: string;
  avatar_emoji: string;
  host_handles: string;
  use_count: number;
  last_used_at: string;
  created_at: string;
}

export interface CloudUserSpeaker {
  id: string;
  name: string;
  role: string;
  color: string;
  avatarEmoji: string;
  hostHandles: string[];
  useCount: number;
  lastUsedAt: string;
  hostMatch?: boolean;
}

const ALLOWED_COLORS = new Set([
  'indigo',
  'purple',
  'emerald',
  'sky',
  'amber',
  'rose',
  'cyan',
  'teal',
  'orange',
  'fuchsia',
  'pink',
  'lime',
  'violet',
  'yellow',
  'blue',
  'red',
]);

const MAX_SPEAKERS_RETURNED = 100;
const MAX_HOST_HANDLES = 20;

export function normalizeSpeakerName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

export function toSpeakerNameKey(name: string): string {
  return normalizeSpeakerName(name).toLowerCase();
}

export function isGenericCloudSpeakerName(name: string): boolean {
  const clean = normalizeSpeakerName(name);
  if (!clean) return true;
  return /^(?:speaker|unknown|spk)(?:[\s_-]*\d+)?$/i.test(clean);
}

export function normalizeSpeakerHostHandle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 30);
}

export function parseHostHandles(csv: string | null | undefined): string[] {
  if (typeof csv !== 'string' || !csv.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of csv.split(',')) {
    const clean = normalizeSpeakerHostHandle(part);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_HOST_HANDLES) break;
  }
  return out;
}

export function mergeHostHandles(existingCsv: string, addHandle: string): string {
  const handles = parseHostHandles(existingCsv);
  const next = normalizeSpeakerHostHandle(addHandle);
  if (next && !handles.includes(next)) {
    handles.unshift(next);
  }
  return handles.slice(0, MAX_HOST_HANDLES).join(',');
}

export function normalizeSpeakerColor(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim().toLowerCase();
  return ALLOWED_COLORS.has(clean) ? clean : '';
}

export function normalizeSpeakerRole(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

export function normalizeSpeakerEmoji(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 16);
}

function rowToSpeaker(row: CloudUserSpeakerRow, targetHost: string): CloudUserSpeaker {
  const hostHandles = parseHostHandles(row.host_handles);
  const hostMatch = Boolean(
    targetHost && (hostHandles.includes(targetHost) || row.name_key === targetHost)
  );
  return {
    id: row.id,
    name: row.name,
    role: row.role || 'Speaker',
    color: row.color || '',
    avatarEmoji: row.avatar_emoji || '',
    hostHandles,
    useCount: Number.isFinite(Number(row.use_count)) ? Math.max(1, Math.floor(Number(row.use_count))) : 1,
    lastUsedAt: row.last_used_at,
    ...(targetHost ? { hostMatch } : {}),
  };
}

export async function listUserSpeakers(
  db: D1DatabaseLike,
  userId: string,
  hostHandle?: string
): Promise<CloudUserSpeaker[]> {
  const targetHost = normalizeSpeakerHostHandle(hostHandle);
  const res = await db
    .prepare(
      `SELECT id, user_id, name, name_key, role, color, avatar_emoji, host_handles,
              use_count, last_used_at, created_at
         FROM user_speakers
        WHERE user_id = ?
        ORDER BY use_count DESC, last_used_at DESC, name COLLATE NOCASE ASC
        LIMIT ?`
    )
    .bind(userId, MAX_SPEAKERS_RETURNED)
    .all<CloudUserSpeakerRow>();

  const rows = Array.isArray(res.results) ? res.results : [];
  const items = rows.map(r => rowToSpeaker(r, targetHost));
  if (targetHost) {
    items.sort((a, b) => {
      if (Boolean(a.hostMatch) !== Boolean(b.hostMatch)) return a.hostMatch ? -1 : 1;
      if (b.useCount !== a.useCount) return b.useCount - a.useCount;
      const timeDiff = Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt);
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });
  }
  return items;
}

export async function rememberUserSpeaker(
  db: D1DatabaseLike,
  userId: string,
  input: {
    name: string;
    role?: string;
    color?: string;
    avatarEmoji?: string;
    hostHandle?: string;
    incrementUse?: boolean;
  }
): Promise<CloudUserSpeaker | null> {
  const name = normalizeSpeakerName(input.name);
  if (!name || isGenericCloudSpeakerName(name)) return null;

  const nameKey = name.toLowerCase();
  const nextRole = normalizeSpeakerRole(input.role);
  const nextColor = normalizeSpeakerColor(input.color);
  const nextEmoji = normalizeSpeakerEmoji(input.avatarEmoji);
  const hostHandle = normalizeSpeakerHostHandle(input.hostHandle);
  const now = new Date().toISOString();

  const existing = await db
    .prepare(
      `SELECT id, user_id, name, name_key, role, color, avatar_emoji, host_handles,
              use_count, last_used_at, created_at
         FROM user_speakers
        WHERE user_id = ? AND name_key = ?
        LIMIT 1`
    )
    .bind(userId, nameKey)
    .first<CloudUserSpeakerRow>();

  if (existing) {
    const mergedHandles = hostHandle
      ? mergeHostHandles(existing.host_handles, hostHandle)
      : existing.host_handles;
    const role = nextRole || existing.role || 'Speaker';
    const color = nextColor || existing.color || '';
    const avatarEmoji = nextEmoji || existing.avatar_emoji || '';
    const inc = input.incrementUse === false ? 0 : 1;
    await db
      .prepare(
        `UPDATE user_speakers
            SET name = ?, role = ?, color = ?, avatar_emoji = ?, host_handles = ?,
                use_count = use_count + ?, last_used_at = ?
          WHERE id = ? AND user_id = ?`
      )
      .bind(name, role, color, avatarEmoji, mergedHandles, inc, now, existing.id, userId)
      .run();

    const updated: CloudUserSpeakerRow = {
      ...existing,
      name,
      role,
      color,
      avatar_emoji: avatarEmoji,
      host_handles: mergedHandles,
      use_count: (Number.isFinite(Number(existing.use_count)) ? Number(existing.use_count) : 1) + inc,
      last_used_at: now,
    };
    return rowToSpeaker(updated, hostHandle);
  }

  const id = crypto.randomUUID();
  const role = nextRole || 'Speaker';
  const hostHandles = hostHandle ? mergeHostHandles('', hostHandle) : '';
  await db
    .prepare(
      `INSERT INTO user_speakers
         (id, user_id, name, name_key, role, color, avatar_emoji, host_handles, use_count, last_used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(user_id, name_key) DO UPDATE SET
         name = excluded.name,
         role = CASE WHEN excluded.role != '' THEN excluded.role ELSE user_speakers.role END,
         color = CASE WHEN excluded.color != '' THEN excluded.color ELSE user_speakers.color END,
         avatar_emoji = CASE WHEN excluded.avatar_emoji != '' THEN excluded.avatar_emoji ELSE user_speakers.avatar_emoji END,
         use_count = user_speakers.use_count + 1,
         last_used_at = excluded.last_used_at`
    )
    .bind(id, userId, name, nameKey, role, nextColor, nextEmoji, hostHandles, now, now)
    .run();

  const saved = await db
    .prepare(
      `SELECT id, user_id, name, name_key, role, color, avatar_emoji, host_handles,
              use_count, last_used_at, created_at
         FROM user_speakers
        WHERE user_id = ? AND name_key = ?
        LIMIT 1`
    )
    .bind(userId, nameKey)
    .first<CloudUserSpeakerRow>();

  return saved ? rowToSpeaker(saved, hostHandle) : null;
}

export async function deleteUserSpeaker(
  db: D1DatabaseLike,
  userId: string,
  idOrName: string
): Promise<boolean> {
  const clean = normalizeSpeakerName(idOrName);
  if (!clean) return false;
  const res = await db
    .prepare(`DELETE FROM user_speakers WHERE user_id = ? AND (id = ? OR name_key = ?)`)
    .bind(userId, clean, clean.toLowerCase())
    .run();
  return (res.meta?.changes ?? 0) > 0;
}
