import { describe, expect, it, vi } from 'vitest';
import {
  deleteUserSpeaker,
  isGenericCloudSpeakerName,
  listUserSpeakers,
  mergeHostHandles,
  normalizeSpeakerColor,
  normalizeSpeakerHostHandle,
  normalizeSpeakerName,
  parseHostHandles,
  rememberUserSpeaker,
} from '../../functions/_shared/cloudSpeakers';
import { onRequestGet as getSpeakers, onRequestPost as postSpeaker } from '../../functions/api/cloud/speakers';
import { onRequestDelete as deleteSpeaker } from '../../functions/api/cloud/speakers/[id]';
import { onRequestPatch as patchTranscript } from '../../functions/api/cloud/spaces/[id]/transcript';
import { parseTranscriptPayload } from '../transcriptData';
import type { CloudEnv, D1DatabaseLike, R2BucketLike, R2ObjectLike } from '../../functions/_shared/cloudTypes';

vi.mock('@sentry/cloudflare', () => ({
  withScope: (fn: (scope: { setTag: () => void; setLevel: () => void }) => void) =>
    fn({ setTag: () => {}, setLevel: () => {} }),
  captureException: vi.fn(),
}));

const SESSION_TOKEN = 'valid_session_token_for_speakers_tests_12345';

interface SpeakerRow {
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

function makeSpeakerDb(options: {
  userId?: string;
  initialSpeakers?: SpeakerRow[];
  spaces?: Array<Record<string, unknown>>;
}) {
  const speakers: SpeakerRow[] = [...(options.initialSpeakers || [])];
  const activeUser = {
    id: options.userId || 'user-a',
    email: 'host@example.com',
    email_verified: 1,
    display_name: 'Host',
    avatar_url: '',
    feed_slug: 'host-feed',
    podcast_title: 'Host Feed',
    podcast_description: '',
    podcast_author: 'Host',
    artwork_r2_key: null,
    storage_bytes_used: 0,
    storage_bytes_reserved: 0,
    storage_quota_bytes: 1_000_000_000,
    status: 'active',
    created_at: '2026-12-01T00:00:00.000Z',
    last_login_at: '2026-12-31T00:00:00.000Z',
  };

  const makeStmt = (sql: string, args: unknown[] = []) => ({
    bind: (...vals: unknown[]) => makeStmt(sql, vals),
    async first<T = Record<string, unknown>>() {
      if (sql.includes('FROM sessions')) {
        return { user_id: activeUser.id, ...activeUser, expires_at: '2099-01-01T00:00:00.000Z' } as unknown as T;
      }
      if (sql.includes('FROM users')) {
        return activeUser as unknown as T;
      }
      if (sql.includes('FROM spaces')) {
        const spaceId = args[0];
        const uid = args[1];
        const found = (options.spaces || []).find(s => s.id === spaceId && s.user_id === uid);
        return (found || null) as unknown as T;
      }
      if (sql.includes('FROM user_speakers') && sql.includes('name_key = ?')) {
        const uid = String(args[0]);
        const key = String(args[1]);
        const row = speakers.find(s => s.user_id === uid && s.name_key === key);
        return (row || null) as unknown as T;
      }
      return null;
    },
    async all<T = Record<string, unknown>>() {
      if (sql.includes('FROM user_speakers')) {
        const uid = String(args[0]);
        const limit = Number(args[1] || 100);
        const rows = speakers
          .filter(s => s.user_id === uid)
          .sort((a, b) => b.use_count - a.use_count || b.last_used_at.localeCompare(a.last_used_at))
          .slice(0, limit);
        return { results: rows as unknown as T[], success: true };
      }
      return { results: [], success: true };
    },
    async run() {
      if (sql.startsWith('UPDATE users SET last_login_at')) {
        return { results: [], success: true, meta: { changes: 1 } };
      }
      if (sql.startsWith('UPDATE user_speakers')) {
        const [name, role, color, avatarEmoji, hostHandles, inc, lastUsedAt, id, uid] = args;
        const row = speakers.find(s => s.id === String(id) && s.user_id === String(uid));
        if (!row) return { results: [], success: true, meta: { changes: 0 } };
        row.name = String(name);
        row.role = String(role);
        row.color = String(color);
        row.avatar_emoji = String(avatarEmoji);
        row.host_handles = String(hostHandles);
        row.use_count += Number(inc);
        row.last_used_at = String(lastUsedAt);
        return { results: [], success: true, meta: { changes: 1 } };
      }
      if (sql.startsWith('INSERT INTO user_speakers')) {
        const [id, uid, name, nameKey, role, color, avatarEmoji, hostHandles, lastUsedAt, createdAt] = args;
        const existing = speakers.find(s => s.user_id === String(uid) && s.name_key === String(nameKey));
        if (existing) {
          existing.name = String(name);
          if (String(role)) existing.role = String(role);
          if (String(color)) existing.color = String(color);
          if (String(avatarEmoji)) existing.avatar_emoji = String(avatarEmoji);
          existing.use_count += 1;
          existing.last_used_at = String(lastUsedAt);
        } else {
          speakers.push({
            id: String(id),
            user_id: String(uid),
            name: String(name),
            name_key: String(nameKey),
            role: String(role),
            color: String(color),
            avatar_emoji: String(avatarEmoji),
            host_handles: String(hostHandles),
            use_count: 1,
            last_used_at: String(lastUsedAt),
            created_at: String(createdAt),
          });
        }
        return { results: [], success: true, meta: { changes: 1 } };
      }
      if (sql.startsWith('DELETE FROM user_speakers')) {
        const uid = String(args[0]);
        const id = String(args[1]);
        const nameKey = String(args[2]);
        const before = speakers.length;
        for (let i = speakers.length - 1; i >= 0; i--) {
          if (speakers[i].user_id === uid && (speakers[i].id === id || speakers[i].name_key === nameKey)) {
            speakers.splice(i, 1);
          }
        }
        return { results: [], success: true, meta: { changes: before - speakers.length } };
      }
      return { results: [], success: true, meta: { changes: 0 } };
    },
  });

  const db: D1DatabaseLike = {
    prepare: (sql: string) => makeStmt(sql),
    async batch<T = Record<string, unknown>>(stmts: Array<{ run<U = Record<string, unknown>>(): Promise<import('../../functions/_shared/cloudTypes').D1Result<U>> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run<T>());
      return out;
    },
  };

  return { db, speakers };
}

function makeR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const deletedKeys: string[] = [];

  const r2: R2BucketLike = {
    async head(key) {
      const val = store.get(key);
      if (val === undefined) return null;
      return { key, size: new TextEncoder().encode(val).byteLength };
    },
    async get(key): Promise<R2ObjectLike | null> {
      const val = store.get(key);
      if (val === undefined) return null;
      const bytes = new TextEncoder().encode(val);
      return {
        key,
        size: bytes.byteLength,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
    async put(key, value) {
      const text =
        typeof value === 'string'
          ? value
          : value instanceof Uint8Array
            ? new TextDecoder().decode(value)
            : value instanceof ArrayBuffer
              ? new TextDecoder().decode(new Uint8Array(value))
              : '';
      store.set(key, text);
      return { key, size: text.length };
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        deletedKeys.push(k);
        store.delete(k);
      }
    },
    async list() {
      return { objects: [], truncated: false };
    },
  };

  return { r2, store, deletedKeys };
}

function makeContext<P = Record<string, string>>(request: Request, env: CloudEnv, params: P = {} as P) {
  return {
    request,
    env,
    params,
    waitUntil: () => {},
  };
}

const authHeaders = {
  Cookie: `sp_session=${SESSION_TOKEN}`,
  'Content-Type': 'application/json',
};

describe('cloudSpeakers helpers', () => {
  it('normalizes names, colors, handles and blocks generic diarization labels', () => {
    expect(normalizeSpeakerName('  Jordan\n  Reyes\u0007 ')).toBe('Jordan Reyes');
    expect(normalizeSpeakerHostHandle('@My_Show!')).toBe('my_show');
    expect(normalizeSpeakerColor('EMERALD')).toBe('emerald');
    expect(normalizeSpeakerColor('not-a-color')).toBe('');
    expect(isGenericCloudSpeakerName('Speaker 1')).toBe(true);
    expect(isGenericCloudSpeakerName('SPEAKER_02')).toBe(true);
    expect(isGenericCloudSpeakerName('UNKNOWN_00')).toBe(true);
    expect(isGenericCloudSpeakerName('Unknown')).toBe(true);
    expect(isGenericCloudSpeakerName('Jordan Reyes')).toBe(false);
    expect(parseHostHandles('ShowOne, @showone, show_two')).toEqual(['showone', 'show_two']);
    expect(mergeHostHandles('oldshow', '@NewShow')).toBe('newshow,oldshow');
  });

  it('scopes list/upsert/delete strictly per user_id and prioritizes matching host handles', async () => {
    const { db, speakers } = makeSpeakerDb({
      userId: 'user-a',
      initialSpeakers: [
        {
          id: 'spk-other-user',
          user_id: 'user-b',
          name: 'Secret User B Speaker',
          name_key: 'secret user b speaker',
          role: 'Host',
          color: 'rose',
          avatar_emoji: '🌹',
          host_handles: 'techshow',
          use_count: 99,
          last_used_at: '2026-12-31T00:00:00.000Z',
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'spk-general',
          user_id: 'user-a',
          name: 'Alex Morgan',
          name_key: 'alex morgan',
          role: 'Guest',
          color: 'sky',
          avatar_emoji: '🎧',
          host_handles: 'othershow',
          use_count: 5,
          last_used_at: '2026-12-30T00:00:00.000Z',
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
    });

    const saved = await rememberUserSpeaker(db, 'user-a', {
      name: 'Samira Chen',
      color: 'emerald',
      avatarEmoji: '⚡',
      hostHandle: '@TechShow',
    });
    expect(saved?.name).toBe('Samira Chen');
    expect(saved?.hostHandles).toEqual(['techshow']);

    const list = await listUserSpeakers(db, 'user-a', 'techshow');
    expect(list.map(s => s.name)).toEqual(['Samira Chen', 'Alex Morgan']);
    expect(list[0].hostMatch).toBe(true);
    expect(list[1].hostMatch).toBe(false);

    // User A must not be able to delete User B's speaker
    const crossDelete = await deleteUserSpeaker(db, 'user-a', 'spk-other-user');
    expect(crossDelete).toBe(false);
    expect(speakers.some(s => s.id === 'spk-other-user')).toBe(true);
  });
});

describe('cloud speakers API routes', () => {
  it('enforces auth, validates bodies, blocks generic labels, and prevents cross-user deletion', async () => {
    const { db } = makeSpeakerDb({ userId: 'user-a' });
    const env: CloudEnv = { CLOUD_DB: db };

    const unauth = await getSpeakers(makeContext(new Request('https://spacepipe.app/api/cloud/speakers'), env));
    expect(unauth.status).toBe(401);

    const badArr = await postSpeaker(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/speakers', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify([]),
        }),
        env
      )
    );
    expect(badArr.status).toBe(400);

    const generic = await postSpeaker(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/speakers', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'Speaker 3' }),
        }),
        env
      )
    );
    expect(generic.status).toBe(400);

    const createRes = await postSpeaker(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/speakers', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'Jordan Reyes', color: 'amber', avatarEmoji: '🎙️', hostHandle: '@DemoShow' }),
        }),
        env
      )
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { speaker: { id: string; name: string } };
    expect(created.speaker.name).toBe('Jordan Reyes');

    const badPercent = await deleteSpeaker(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/speakers/%E0%A4%A', {
          method: 'DELETE',
          headers: authHeaders,
        }),
        env,
        { id: '%E0%A4%A' }
      )
    );
    expect(badPercent.status).toBe(400);

    const delRes = await deleteSpeaker(
      makeContext(
        new Request(`https://spacepipe.app/api/cloud/speakers/${created.speaker.id}`, {
          method: 'DELETE',
          headers: authHeaders,
        }),
        env,
        { id: created.speaker.id }
      )
    );
    expect(delRes.status).toBe(200);
  });
});

describe('PATCH /api/cloud/spaces/:id/transcript speaker overrides & memory', () => {
  it('remembers cluster renames, preserves per-turn overrides during cluster renames, and restores cluster name on turn undo', async () => {
    const transcriptKey = 'u/user-a/spaces/sp-1/transcript.json';
    const initialDoc = {
      segments: [
        { start: 0, end: 5, speaker: 'Speaker 1', raw_speaker: 'Speaker 1', text: 'Welcome everyone.' },
        { start: 6, end: 12, speaker: 'Speaker 1', raw_speaker: 'Speaker 1', text: 'Second turn here.' },
      ],
      speakerNames: {},
    };
    const { r2, store, deletedKeys } = makeR2({
      [transcriptKey]: JSON.stringify(initialDoc),
      [`${transcriptKey}.search.json`]: '{"cached":true}',
    });
    const { db, speakers } = makeSpeakerDb({
      userId: 'user-a',
      spaces: [{ id: 'sp-1', user_id: 'user-a', transcript_r2_key: transcriptKey, host_handle: '@WeeklyPod' }],
    });
    const env: CloudEnv = { CLOUD_DB: db, CLOUD_R2: r2 };

    // 1. Cluster rename Speaker 1 -> Host Jordan
    const r1 = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            action: 'relabel',
            scope: 'cluster',
            rawSpeaker: 'Speaker 1',
            resolvedName: 'Host Jordan',
            color: 'indigo',
            avatarEmoji: '🎙️',
          }),
        }),
        env,
        { id: 'sp-1' }
      )
    );
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { speakerNames: Record<string, string>; savedSpeaker: { name: string; hostHandles: string[] } };
    expect(j1.speakerNames['Speaker 1']).toBe('Host Jordan');
    expect(j1.savedSpeaker.name).toBe('Host Jordan');
    expect(j1.savedSpeaker.hostHandles).toEqual(['weeklypod']);
    expect(deletedKeys).toContain(`${transcriptKey}.search.json`);

    // 2. Single-turn override on segment 2 -> Guest Priya
    const r2Res = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            action: 'relabel',
            scope: 'segment',
            rawSpeaker: 'Speaker 1',
            resolvedName: 'Guest Priya',
            startSec: 6,
            endSec: 12,
          }),
        }),
        env,
        { id: 'sp-1' }
      )
    );
    expect(r2Res.status).toBe(200);

    // 3. Second cluster rename Speaker 1 -> Jordan Vance must NOT overwrite turn 2 override
    const r3 = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            action: 'relabel',
            scope: 'cluster',
            rawSpeaker: 'Speaker 1',
            resolvedName: 'Jordan Vance',
          }),
        }),
        env,
        { id: 'sp-1' }
      )
    );
    expect(r3.status).toBe(200);

    const parsedAfterCluster = parseTranscriptPayload(store.get(transcriptKey));
    expect(parsedAfterCluster.metadata.speakerNames?.['Speaker 1']).toBe('Jordan Vance');
    expect(parsedAfterCluster.utterances[0].speaker).toBe('Jordan Vance');
    expect(parsedAfterCluster.utterances[1].speaker).toBe('Guest Priya');
    expect(parsedAfterCluster.utterances[1].speakerOverride).toBe(true);

    // 4. Undoing turn 2 restores the cluster display name ("Jordan Vance"), NOT raw "Speaker 1"
    const r4 = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            action: 'undo',
            scope: 'segment',
            rawSpeaker: 'Speaker 1',
            startSec: 6,
            endSec: 12,
          }),
        }),
        env,
        { id: 'sp-1' }
      )
    );
    expect(r4.status).toBe(200);
    const parsedAfterUndo = parseTranscriptPayload(store.get(transcriptKey));
    expect(parsedAfterUndo.utterances[1].speaker).toBe('Jordan Vance');
    expect(parsedAfterUndo.utterances[1].speakerOverride).toBeUndefined();

    // 5. Saved speaker memory contains both remembered names (strictly under user-a)
    expect(speakers.every(s => s.user_id === 'user-a')).toBe(true);
    expect(speakers.some(s => s.name === 'Jordan Vance')).toBe(true);
    expect(speakers.some(s => s.name === 'Guest Priya')).toBe(true);

    // 6. Rejects null/array JSON bodies cleanly with 400
    const badBody = await patchTranscript(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/spaces/sp-1/transcript', {
          method: 'PATCH',
          headers: authHeaders,
          body: 'null',
        }),
        env,
        { id: 'sp-1' }
      )
    );
    expect(badBody.status).toBe(400);
  });
});
