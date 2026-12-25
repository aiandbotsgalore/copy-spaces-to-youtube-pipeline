-- Migration 0002: Zero-Cookie Public X List Watchers for spacepipe.app Cloud Users

CREATE TABLE IF NOT EXISTS cloud_watchers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  list_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  filter_handles TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_checked_at TEXT,
  last_dispatched_at TEXT,
  last_error TEXT,
  spaces_queued_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, list_id)
);

CREATE INDEX IF NOT EXISTS idx_cloud_watchers_user
  ON cloud_watchers(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cloud_watchers_enabled
  ON cloud_watchers(enabled, last_checked_at);
