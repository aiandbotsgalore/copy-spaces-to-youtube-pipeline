-- SpacePipe Studio D1 Full-Text Search Schema (Compact Block-Indexed FTS5)
-- Groups consecutive spoken turns per block and indexes turns_json directly via
-- external-content FTS5 (no duplicate text_blob column), cutting storage ~40%.

CREATE TABLE IF NOT EXISTS episodes (
  release_tag TEXT PRIMARY KEY,
  release_id INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  host_handle TEXT NOT NULL DEFAULT '',
  host_handle_lower TEXT NOT NULL DEFAULT '',
  published_at TEXT NOT NULL DEFAULT '',
  audio_url TEXT NOT NULL DEFAULT '',
  segment_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_episodes_host_lower ON episodes(host_handle_lower);
CREATE INDEX IF NOT EXISTS idx_episodes_published ON episodes(published_at DESC);

CREATE TABLE IF NOT EXISTS transcript_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_tag TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  start_sec REAL NOT NULL DEFAULT 0,
  end_sec REAL,
  speakers_csv TEXT NOT NULL DEFAULT '',
  turns_json TEXT NOT NULL,
  FOREIGN KEY (release_tag) REFERENCES episodes(release_tag) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_blocks_release_tag ON transcript_blocks(release_tag, block_index);

CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
  turns_json,
  content='transcript_blocks',
  content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS transcript_blocks_ai AFTER INSERT ON transcript_blocks BEGIN
  INSERT INTO blocks_fts(rowid, turns_json) VALUES (new.id, new.turns_json);
END;

CREATE TRIGGER IF NOT EXISTS transcript_blocks_ad AFTER DELETE ON transcript_blocks BEGIN
  INSERT INTO blocks_fts(blocks_fts, rowid, turns_json) VALUES ('delete', old.id, old.turns_json);
END;

CREATE TRIGGER IF NOT EXISTS transcript_blocks_au AFTER UPDATE ON transcript_blocks BEGIN
  INSERT INTO blocks_fts(blocks_fts, rowid, turns_json) VALUES ('delete', old.id, old.turns_json);
  INSERT INTO blocks_fts(rowid, turns_json) VALUES (new.id, new.turns_json);
END;
