/**
 * Local keyword index for the transcript archive (SQLite FTS5 via Node's built-in `node:sqlite`).
 *
 * Why this exists: the old keyword search re-read and re-parsed ~470 MB of transcript JSON on every
 * query (10-20 s each) and compared raw letters, so accents ("Solís") and quote marks broke it.
 * This index is built once in the background, kept in `.cache/` (git-ignored, safe to delete), and
 * answers queries in milliseconds. Accents are folded on both sides (`Solís` == `solis`).
 */
import fs from 'fs';
import path from 'path';

/** Lower-cases and strips accent marks so "Solís", "SOLIS" and "solis" compare equal. */
export function foldText(input: string): string {
  return String(input ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export interface FtsQueryPlan {
  /** Tried in order; results from every tier are combined (phrase matches first). */
  primary: string[];
  /** Looser "any word" query, used only when `primary` finds nothing. */
  fallback: string[];
}

/**
 * Turns what the user typed into FTS5 query text.
 *  - "quoted text"      -> exact phrase
 *  - several words      -> exact phrase first, then all words anywhere in the same turn
 *  - a single word      -> that word (also matches longer words starting with it)
 * Every term is wrapped in double quotes, so user input can never be read as FTS5 syntax.
 */
export function buildFtsQueryPlan(raw: string): FtsQueryPlan {
  const parts: Array<{ terms: string[]; quoted: boolean }> = [];
  for (const m of String(raw ?? '').matchAll(/["“”]([^"“”]*)["“”]|(\S+)/g)) {
    const quoted = m[1] !== undefined;
    const terms = foldText(quoted ? m[1] : m[2]).match(/[\p{L}\p{N}]+/gu) ?? [];
    if (terms.length > 0) parts.push({ terms, quoted });
  }
  if (parts.length === 0) return { primary: [], fallback: [] };

  const anyQuoted = parts.some(p => p.quoted);
  const allTerms = parts.flatMap(p => p.terms);
  const andExpr = parts
    .map(p => (p.quoted || p.terms.length > 1 ? `"${p.terms.join(' ')}"` : `"${p.terms[0]}"*`))
    .join(' AND ');

  const primary: string[] = [];
  if (!anyQuoted && allTerms.length > 1) primary.push(`"${allTerms.join(' ')}"`);
  primary.push(andExpr);

  const fallback: string[] = [];
  if (!anyQuoted && allTerms.length > 1) {
    const loose = allTerms.filter(t => t.length > 2);
    if (loose.length > 0) fallback.push(loose.map(t => `"${t}"*`).join(' OR '));
  }
  return { primary, fallback };
}

export interface FtsSource {
  tag: string;
  filePath: string;
  size: number;
  mtimeMs: number;
}

export interface FtsRow {
  id: number;
  tag: string;
  idx: number;
  speaker: string;
  start: number;
  end: number;
  text: string;
  chunkId: string | null;
  srcType: string | null;
  srcClass: string | null;
  nature: string | null;
  docLoc: string | null;
  fileSrcType: string | null;
  fileSrcClass: string | null;
  fileNature: string | null;
  fileDocLoc: string | null;
  score: number;
}

export interface FtsWindowTurn {
  idx: number;
  speaker: string;
  text: string;
  start: number;
  end: number;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): any[];
  get(...params: unknown[]): any;
}
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function loadSqlite(): { DatabaseSync: new (file: string) => SqliteDb } | null {
  try {
    const mod = (process as any).getBuiltinModule?.('node:sqlite');
    return mod?.DatabaseSync ? mod : null;
  } catch {
    return null;
  }
}

/** True when this Node build ships `node:sqlite` (Node 22.5+). */
export function isFtsSupported(): boolean {
  return loadSqlite() !== null;
}

const SCHEMA_VERSION = '1';
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const json = (v: unknown): string | null => {
  if (!v || typeof v !== 'object') return null;
  try { return JSON.stringify(v); } catch { return null; }
};

export class TranscriptFtsIndex {
  private readonly db: SqliteDb;
  private readonly insertTurn: SqliteStatement;
  private readonly deleteTag: SqliteStatement;
  private readonly upsertFile: SqliteStatement;
  private readonly searchAll: SqliteStatement;
  private readonly searchTag: SqliteStatement;
  private readonly windowStmt: SqliteStatement;

  private constructor(db: SqliteDb) {
    this.db = db;
    this.insertTurn = db.prepare(
      'INSERT INTO turns(tag, idx, speaker, t_start, t_end, text, chunk_id, src_type, src_class, nature, doc_loc) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    );
    this.deleteTag = db.prepare('DELETE FROM turns WHERE tag = ?');
    this.upsertFile = db.prepare(
      'INSERT OR REPLACE INTO files(tag, path, size, mtime, seg_count, src_type, src_class, nature, doc_loc) VALUES (?,?,?,?,?,?,?,?,?)'
    );
    const select =
      'SELECT t.id, t.tag, t.idx, t.speaker, t.t_start, t.t_end, t.text, t.chunk_id, t.src_type, t.src_class, t.nature, t.doc_loc, ' +
      'f.src_type AS f_src_type, f.src_class AS f_src_class, f.nature AS f_nature, f.doc_loc AS f_doc_loc, bm25(turns_fts) AS score ' +
      'FROM turns_fts JOIN turns t ON t.id = turns_fts.rowid JOIN files f ON f.tag = t.tag WHERE turns_fts MATCH ?';
    this.searchAll = db.prepare(`${select} ORDER BY score LIMIT ?`);
    this.searchTag = db.prepare(`${select} AND t.tag = ? ORDER BY score LIMIT ?`);
    this.windowStmt = db.prepare(
      'SELECT idx, speaker, text, t_start, t_end FROM turns WHERE tag = ? AND idx BETWEEN ? AND ? ORDER BY idx'
    );
  }

  /** Opens (or creates) the index file. Returns null when `node:sqlite` is unavailable. */
  static open(dbPath: string): TranscriptFtsIndex | null {
    const sqlite = loadSqlite();
    if (!sqlite) return null;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;');
    db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);');
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value?: string } | undefined;
    if (row?.value !== SCHEMA_VERSION) {
      db.exec(`
        DROP TRIGGER IF EXISTS turns_ai; DROP TRIGGER IF EXISTS turns_ad;
        DROP TABLE IF EXISTS turns_fts; DROP TABLE IF EXISTS turns; DROP TABLE IF EXISTS files;
        DELETE FROM meta;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS files(
        tag TEXT PRIMARY KEY, path TEXT, size INTEGER, mtime REAL, seg_count INTEGER,
        src_type TEXT, src_class TEXT, nature TEXT, doc_loc TEXT
      );
      CREATE TABLE IF NOT EXISTS turns(
        id INTEGER PRIMARY KEY, tag TEXT NOT NULL, idx INTEGER NOT NULL, speaker TEXT,
        t_start REAL, t_end REAL, text TEXT NOT NULL,
        chunk_id TEXT, src_type TEXT, src_class TEXT, nature TEXT, doc_loc TEXT
      );
      CREATE INDEX IF NOT EXISTS turns_tag_idx ON turns(tag, idx);
      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        text, content='turns', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
        INSERT INTO turns_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS turns_ad AFTER DELETE ON turns BEGIN
        INSERT INTO turns_fts(turns_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
    `);
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema', ?)").run(SCHEMA_VERSION);
    return new TranscriptFtsIndex(db);
  }

  /** True once a full pass over every transcript has finished at least once. */
  isBuilt(): boolean {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'built'").get() as { value?: string } | undefined;
    return row?.value === '1';
  }

  stats(): { episodes: number; turns: number } {
    const f = this.db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number };
    const t = this.db.prepare('SELECT COUNT(*) AS n FROM turns').get() as { n: number };
    return { episodes: Number(f.n), turns: Number(t.n) };
  }

  /**
   * Brings the index in line with the given transcript files: indexes new/changed ones, drops
   * missing ones, leaves unchanged ones alone. Yields to the event loop between files so the
   * dev server stays responsive during the first (long) build.
   */
  async sync(sources: FtsSource[]): Promise<{ indexed: number; removed: number; unchanged: number; failed: number }> {
    const known = new Map<string, { path: string; size: number; mtime: number }>();
    for (const r of this.db.prepare('SELECT tag, path, size, mtime FROM files').all()) {
      known.set(String(r.tag), { path: String(r.path), size: Number(r.size), mtime: Number(r.mtime) });
    }
    const wanted = new Set(sources.map(s => s.tag));
    let removed = 0;
    for (const tag of known.keys()) {
      if (wanted.has(tag)) continue;
      this.removeTag(tag);
      removed++;
    }

    let indexed = 0;
    let unchanged = 0;
    let failed = 0;
    for (const src of sources) {
      const prev = known.get(src.tag);
      if (prev && prev.path === src.filePath && prev.size === src.size && prev.mtime === src.mtimeMs) {
        unchanged++;
        continue;
      }
      try {
        this.indexFile(src);
        indexed++;
      } catch {
        failed++;
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('built', '1')").run();
    return { indexed, removed, unchanged, failed };
  }

  private removeTag(tag: string): void {
    this.db.exec('BEGIN');
    try {
      this.deleteTag.run(tag);
      this.db.prepare('DELETE FROM files WHERE tag = ?').run(tag);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private indexFile(src: FtsSource): void {
    const data = JSON.parse(fs.readFileSync(src.filePath, 'utf8'));
    const segs: any[] = Array.isArray(data?.segments) ? data.segments : Array.isArray(data) ? data : [];
    this.db.exec('BEGIN');
    try {
      this.deleteTag.run(src.tag);
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const text = typeof s?.text === 'string' ? s.text.trim() : '';
        if (!text) continue;
        this.insertTurn.run(
          src.tag, i, typeof s.speaker === 'string' ? s.speaker : '', num(s.start), num(s.end), text,
          str(s.chunkId), str(s.sourceType), str(s.sourceClassification), str(s.contentNature), json(s.documentLocation)
        );
      }
      this.upsertFile.run(
        src.tag, src.filePath, src.size, src.mtimeMs, segs.length,
        str(data?.sourceType), str(data?.sourceClassification), str(data?.contentNature), json(data?.documentLocation)
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Runs one FTS5 MATCH expression (from {@link buildFtsQueryPlan}); best matches first. */
  search(match: string, limit: number, tag?: string): FtsRow[] {
    const rows = tag ? this.searchTag.all(match, tag, limit) : this.searchAll.all(match, limit);
    return rows.map(r => ({
      id: Number(r.id),
      tag: String(r.tag),
      idx: Number(r.idx),
      speaker: String(r.speaker ?? ''),
      start: Number(r.t_start),
      end: Number(r.t_end),
      text: String(r.text),
      chunkId: r.chunk_id ?? null,
      srcType: r.src_type ?? null,
      srcClass: r.src_class ?? null,
      nature: r.nature ?? null,
      docLoc: r.doc_loc ?? null,
      fileSrcType: r.f_src_type ?? null,
      fileSrcClass: r.f_src_class ?? null,
      fileNature: r.f_nature ?? null,
      fileDocLoc: r.f_doc_loc ?? null,
      score: Number(r.score),
    }));
  }

  /** The turns around `idx` (inclusive range) for showing context under a hit. */
  window(tag: string, fromIdx: number, toIdx: number): FtsWindowTurn[] {
    return this.windowStmt.all(tag, Math.max(0, fromIdx), toIdx).map(r => ({
      idx: Number(r.idx),
      speaker: String(r.speaker ?? ''),
      text: String(r.text),
      start: Number(r.t_start),
      end: Number(r.t_end),
    }));
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
