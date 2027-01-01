-- Migration 0007: Per-user speaker name memory & quick-pick suggestions
-- Strictly scoped per signed-in user_id (auto-deleted on account deletion via CASCADE).

CREATE TABLE IF NOT EXISTS user_speakers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'Speaker',
  color TEXT NOT NULL DEFAULT '',
  avatar_emoji TEXT NOT NULL DEFAULT '',
  host_handles TEXT NOT NULL DEFAULT '',
  use_count INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, name_key)
);

CREATE INDEX IF NOT EXISTS idx_user_speakers_user_recent
  ON user_speakers(user_id, use_count DESC, last_used_at DESC);
