-- Migration 0006: Cache of handles added to SpacePipe's managed Public X List
-- Enables instant zero-write re-use when multiple users track the same @username.

CREATE TABLE IF NOT EXISTS managed_list_members (
  list_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  x_user_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (list_id, handle)
);

CREATE INDEX IF NOT EXISTS idx_managed_list_members_list
  ON managed_list_members(list_id, added_at DESC);
