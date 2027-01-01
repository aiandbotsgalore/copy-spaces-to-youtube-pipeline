-- Additive migration: per-Space AI episode summaries, suggested titles, and chapter markers.
-- Strictly scoped by user_id with ON DELETE CASCADE so deleting a Space or account cleans up automatically.

CREATE TABLE IF NOT EXISTS space_summaries (
  space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  suggested_title TEXT NOT NULL DEFAULT '',
  chapters_json TEXT NOT NULL DEFAULT '[]',
  model TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_space_summaries_user_updated
  ON space_summaries(user_id, updated_at DESC);
