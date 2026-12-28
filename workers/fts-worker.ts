import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

export interface TurnRecord {
  turn_id?: string | number;
  id?: string | number;
  episode_id?: string | number;
  episodeId?: string | number;
  speaker?: string;
  text?: string;
  start_time?: number;
  startSec?: number;
  start?: number;
  end_time?: number | null;
  endSec?: number | null;
  end?: number | null;
}

export interface SearchResultItem {
  turn_id: string;
  episode_id: string;
  speaker: string;
  text: string;
  start_time: number;
  end_time: number | null;
  rank: number;
  id: string;
  startSec: number;
  endSec: number | null;
  release_id: number | string;
  release_tag: string;
  segment: {
    speaker: string;
    text: string;
    start: number;
    end: number | null;
  };
}

let db: any = null;
let poolUtil: any = null;
let storageMode: 'opfs-sahpool' | 'memory-fallback' = 'memory-fallback';
let initPromise: Promise<any> | null = null;
export const FTS_INDEX_VERSION = 2;
const FTS_DB_PATH = '/spacepipe-fts.db';

let releaseOpfsPoolLock: (() => void) | null = null;

async function acquireOpfsPoolLock(): Promise<(() => void) | null> {
  const locks = (globalThis as { navigator?: { locks?: { request?: (name: string, options: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<void> | void) => Promise<void> } } }).navigator?.locks;
  const requestLock = locks?.request;
  if (typeof requestLock !== 'function') {
    return () => {};
  }
  return new Promise((resolve) => {
    let settled = false;
    try {
      requestLock.call(
        locks,
        'spacepipe-fts-opfs-pool-lock',
        { ifAvailable: true },
        (lock: unknown) => {
          if (!lock) {
            if (!settled) {
              settled = true;
              resolve(null);
            }
            return;
          }
          return new Promise<void>((releaseLock) => {
            if (!settled) {
              settled = true;
              resolve(() => releaseLock());
            } else {
              releaseLock();
            }
          });
        }
      ).catch(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      });
    } catch {
      if (!settled) {
        settled = true;
        resolve(() => {});
      }
    }
  });
}

export async function openFtsDatabase(sqlite3: any) {
  if (typeof sqlite3?.installOpfsSAHPoolVfs === 'function') {
    const releaseLock = await acquireOpfsPoolLock();
    if (releaseLock) {
      try {
        const util = await sqlite3.installOpfsSAHPoolVfs({
          name: 'spacepipe-fts-pool',
          initialCapacity: 6,
          clearOnInit: false,
        });
        const opened = new util.OpfsSAHPoolDb(FTS_DB_PATH);
        releaseOpfsPoolLock = releaseLock;
        return { db: opened, poolUtil: util, storageMode: 'opfs-sahpool' as const };
      } catch (err) {
        releaseLock();
        // Multi-tab exclusive lock (NoModificationAllowedError / SQLITE_BUSY) or private browsing
        console.warn('[fts-worker] OPFS SAHPool unavailable, using :memory: fallback:', err);
      }
    } else {
      console.info('[fts-worker] Another tab holds the OPFS SAHPool lock; using :memory: fallback cleanly.');
    }
  }
  const memDb = new sqlite3.oo1.DB(':memory:', 'c');
  return { db: memDb, poolUtil: null, storageMode: 'memory-fallback' as const };
}

export async function initDB() {
  if (db) return db;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const sqlite3 = await (sqlite3InitModule as any)({
      print: console.log,
      printErr: console.error,
    });

    const opened = await openFtsDatabase(sqlite3);
    db = opened.db;
    poolUtil = opened.poolUtil;
    storageMode = opened.storageMode;

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        turn_id UNINDEXED,
        episode_id UNINDEXED,
        speaker,
        text,
        start_time UNINDEXED,
        end_time UNINDEXED,
        tokenize = 'porter unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS fts_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);

    const versionRows: any[] = [];
    db.exec({ sql: 'SELECT value FROM fts_meta WHERE key = ?', bind: ['version'], rowMode: 'object', callback: (row: any) => versionRows.push(row) });
    if (versionRows[0]?.value !== String(FTS_INDEX_VERSION)) {
      db.exec('DELETE FROM turns_fts;');
      db.exec({ sql: 'INSERT OR REPLACE INTO fts_meta(key, value) VALUES (?, ?)', bind: ['version', String(FTS_INDEX_VERSION)] });
    }

    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_episode ON turns_fts(episode_id);`);
    } catch {
      // Virtual tables may not be indexed in standard SQLite; ignore gracefully
    }

    return db;
  })();

  return initPromise;
}

export function sanitizeFTS5Query(raw: string): string {
  // Remove FTS5 operators and punctuation, wrap terms in quotes
  const clean = raw.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  if (!clean) return '';
  return clean.split(/\s+/).map(term => `"${term}"*`).join(' ');
}

export function batchIngest(turns: TurnRecord[], episodeId?: string | number): number {
  if (!db || !turns || turns.length === 0) return 0;
  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      const epId = t.episode_id ?? t.episodeId ?? episodeId ?? '';
      const turnId = t.turn_id ?? t.id ?? `${epId}_${i}`;
      const speaker = t.speaker ?? '';
      const text = t.text ?? '';
      const startTime = typeof t.start_time === 'number'
        ? t.start_time
        : (typeof t.startSec === 'number' ? t.startSec : (typeof t.start === 'number' ? t.start : 0));
      const endTime = typeof t.end_time === 'number'
        ? t.end_time
        : (typeof t.endSec === 'number' ? t.endSec : (typeof t.end === 'number' ? t.end : null));

      db.exec({
        sql: 'INSERT INTO turns_fts(turn_id, episode_id, speaker, text, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?)',
        bind: [String(turnId), String(epId), String(speaker), String(text), startTime, endTime],
      });
      count++;
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
  return count;
}

export function batchIngestEpisodes(episodes: any[]): number {
  if (!db || !episodes || episodes.length === 0) return 0;
  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (const ep of episodes) {
      const epId = ep.release_id ?? ep.release_tag ?? '';
      const segs = ep.segments || [];
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const turnId = `${epId}_${i}`;
        const speaker = seg.speaker ?? '';
        const text = seg.text ?? '';
        const startTime = typeof seg.start === 'number' ? seg.start : (typeof seg.startSec === 'number' ? seg.startSec : 0);
        const endTime = typeof seg.end === 'number' ? seg.end : (typeof seg.endSec === 'number' ? seg.endSec : null);

        db.exec({
          sql: 'INSERT INTO turns_fts(turn_id, episode_id, speaker, text, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?)',
          bind: [String(turnId), String(epId), String(speaker), String(text), startTime, endTime],
        });
        count++;
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
  return count;
}

export function deleteEpisode(episodeId: string | number): number {
  if (!db || episodeId === undefined || episodeId === null) return 0;
  db.exec({
    sql: 'DELETE FROM turns_fts WHERE episode_id = ?',
    bind: [String(episodeId)],
  });
  return 1;
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

export function searchTurns(params: {
  query: string;
  episodeId?: string | number;
  episodeIds?: (string | number)[];
  speaker?: string;
  limit?: number;
  categoryKeywords?: string[];
  mentionKeywords?: string[];
  mentionId?: string;
}): SearchResultItem[] {
  if (!db) return [];
  const clean = sanitizeFTS5Query(params.query || '');
  const epId = params.episodeId !== undefined && params.episodeId !== null && params.episodeId !== '' && params.episodeId !== 'ALL'
    ? String(params.episodeId)
    : null;
  const hasEpisodeIdList = Array.isArray(params.episodeIds);
  const epIdList = hasEpisodeIdList
    ? Array.from(new Set(params.episodeIds!.map(id => String(id)).filter(Boolean)))
    : null;
  if (hasEpisodeIdList && (!epIdList || epIdList.length === 0)) {
    return [];
  }
  const speaker = params.speaker && params.speaker !== 'ALL' ? params.speaker.trim().toLowerCase() : null;
  const catKeywords = Array.isArray(params.categoryKeywords)
    ? params.categoryKeywords.map(k => String(k || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const mentionKeywords = Array.isArray(params.mentionKeywords)
    ? params.mentionKeywords.map(k => String(k || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const mentionId = params.mentionId ? String(params.mentionId).trim().toUpperCase() : null;
  const limit = Math.min(Math.max(1, params.limit || 50), 500);

  const rawRows: any[] = [];
  const hasFilters = epId !== null || (epIdList !== null && epIdList.length > 0) || speaker !== null || catKeywords.length > 0 || mentionKeywords.length > 0;

  const appendFilterClauses = (bind: any[]): string => {
    let clause = '';
    if (epId !== null) {
      clause += ' AND episode_id = ?';
      bind.push(epId);
    }
    if (epIdList !== null && epIdList.length > 0) {
      // Cap placeholders safely under SQLite's parameter limit
      const capped = epIdList.slice(0, 800);
      clause += ` AND episode_id IN (${capped.map(() => '?').join(', ')})`;
      for (const id of capped) bind.push(id);
    }
    if (speaker !== null) {
      clause += ' AND LOWER(TRIM(speaker)) = ?';
      bind.push(speaker);
    }
    if (catKeywords.length > 0) {
      const likes = catKeywords.map(() => "LOWER(text) LIKE ? ESCAPE '\\'");
      clause += ` AND (${likes.join(' OR ')})`;
      for (const kw of catKeywords) bind.push(`%${escapeLikePattern(kw)}%`);
    }
    if (mentionKeywords.length > 0) {
      const mentionParts = mentionKeywords.map(() => "LOWER(text) LIKE ? ESCAPE '\\'");
      for (const kw of mentionKeywords) bind.push(`%${escapeLikePattern(kw)}%`);
      if (!__PUBLIC_BUILD__ && mentionId === 'LOGAN') {
        mentionParts.push("(LOWER(episode_id) LIKE '%logansavdeaconangelaargue%' AND LOWER(TRIM(speaker)) = 'angela')");
      }
      clause += ` AND (${mentionParts.join(' OR ')})`;
    }
    return clause;
  };

  if (clean) {
    const bind: any[] = [clean];
    const sql =
      'SELECT turn_id, episode_id, speaker, text, start_time, end_time, rank FROM turns_fts WHERE turns_fts MATCH ?' +
      appendFilterClauses(bind) +
      ' ORDER BY rank ASC LIMIT ?';
    bind.push(limit);

    db.exec({
      sql,
      bind,
      rowMode: 'object',
      callback: (row: any) => rawRows.push(row),
    });
  } else if (hasFilters) {
    const bind: any[] = [];
    const sql =
      'SELECT turn_id, episode_id, speaker, text, start_time, end_time, 0 as rank FROM turns_fts WHERE 1=1' +
      appendFilterClauses(bind) +
      ' LIMIT ?';
    bind.push(limit);

    db.exec({
      sql,
      bind,
      rowMode: 'object',
      callback: (row: any) => rawRows.push(row),
    });
  }

  return rawRows.map(row => {
    const numericEpId = Number(row.episode_id);
    return {
      turn_id: row.turn_id,
      episode_id: row.episode_id,
      speaker: row.speaker,
      text: row.text,
      start_time: row.start_time,
      end_time: row.end_time,
      rank: row.rank ?? 0,
      id: row.turn_id,
      startSec: row.start_time,
      endSec: row.end_time,
      release_id: Number.isFinite(numericEpId) ? numericEpId : row.episode_id,
      release_tag: String(row.episode_id),
      segment: {
        speaker: row.speaker,
        text: row.text,
        start: row.start_time,
        end: row.end_time,
      },
    };
  });
}

// Worker message listener
if (typeof self !== 'undefined') {
  self.onmessage = async (e: MessageEvent) => {
    const data = e.data;
    if (!data) return;

    switch (data.type) {
      case 'INIT': {
        try {
          await initDB();
          self.postMessage({ type: 'READY', storageMode, hasPoolUtil: Boolean(poolUtil) });
        } catch (err: any) {
          self.postMessage({ type: 'ERROR', error: err?.message || String(err) });
        }
        break;
      }

      case 'BATCH_INGEST':
      case 'INDEX': {
        try {
          await initDB();
          let count = 0;
          const targetEpId = data.episodeId ?? data.episode_id;
          if (targetEpId !== undefined && targetEpId !== null) {
            deleteEpisode(targetEpId);
          }

          if (Array.isArray(data.turns)) {
            count = batchIngest(data.turns, targetEpId);
          } else if (Array.isArray(data.episodes)) {
            count = batchIngestEpisodes(data.episodes);
          }
          self.postMessage({
            type: 'BATCH_INGEST_COMPLETE',
            count,
            id: data.id,
          });
          self.postMessage({
            type: 'INDEXED',
            count,
            id: data.id,
          });
        } catch (err: any) {
          self.postMessage({ type: 'ERROR', id: data.id, error: err?.message || String(err) });
        }
        break;
      }

      case 'SEARCH': {
        try {
          await initDB();
          const start = performance.now();
          const results = searchTurns({
            query: data.query || '',
            episodeId: data.episodeId ?? data.episode_id ?? data.tagFilter,
            episodeIds: data.episodeIds,
            speaker: data.speaker ?? data.speakerFilter,
            limit: data.limit || 50,
            categoryKeywords: data.categoryKeywords,
            mentionKeywords: data.mentionKeywords,
            mentionId: data.mentionId,
          });
          const durationMs = performance.now() - start;

          self.postMessage({
            type: 'SEARCH_RESULTS',
            id: data.id,
            query: data.query || '',
            results,
            durationMs,
          });
          // Also send RESULTS for backwards compatibility with any existing listener
          self.postMessage({
            type: 'RESULTS',
            id: data.id,
            results,
          });
        } catch (err: any) {
          self.postMessage({ type: 'ERROR', id: data.id, error: err?.message || String(err) });
        }
        break;
      }

      case 'DELETE_EPISODE': {
        try {
          await initDB();
          const epId = data.episodeId ?? data.episode_id;
          deleteEpisode(epId);
          self.postMessage({ type: 'DELETED', episodeId: epId, id: data.id });
        } catch (err: any) {
          self.postMessage({ type: 'ERROR', id: data.id, error: err?.message || String(err) });
        }
        break;
      }

      default:
        console.warn('Unknown message type in fts-worker:', data.type);
    }
  };
}
