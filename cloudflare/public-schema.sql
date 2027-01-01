-- SpacePipe Public Cloud D1 Schema (spacepipe-public-db)
-- Strictly isolated from any personal/studio databases.
-- Enforces atomic quota invariants via CHECK constraints so Cloudflare D1
-- db.batch() transactions roll back cleanly on cap collisions.

PRAGMA foreign_keys = ON;

-- Single-row global storage tracker (unlimited pool default: 100 TB)
CREATE TABLE IF NOT EXISTS global_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_bytes_used INTEGER NOT NULL DEFAULT 0,
  total_bytes_reserved INTEGER NOT NULL DEFAULT 0,
  global_quota_bytes INTEGER NOT NULL DEFAULT 109951162777600,
  updated_at TEXT NOT NULL,
  CHECK (total_bytes_used >= 0),
  CHECK (total_bytes_reserved >= 0),
  CHECK (total_bytes_used + total_bytes_reserved <= global_quota_bytes)
);

INSERT OR IGNORE INTO global_stats (id, total_bytes_used, total_bytes_reserved, global_quota_bytes, updated_at)
VALUES (1, 0, 0, 109951162777600, datetime('now'));

-- Public cloud user accounts (unlimited default quota: 1 TB per user)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  display_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  feed_slug TEXT NOT NULL UNIQUE,
  podcast_title TEXT NOT NULL DEFAULT 'My SpacePipe Archive',
  podcast_description TEXT NOT NULL DEFAULT 'Archived Spaces and audio episodes.',
  podcast_author TEXT NOT NULL DEFAULT '',
  artwork_r2_key TEXT,
  storage_bytes_used INTEGER NOT NULL DEFAULT 0,
  storage_bytes_reserved INTEGER NOT NULL DEFAULT 0,
  storage_quota_bytes INTEGER NOT NULL DEFAULT 1099511627776,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleting')),
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL,
  CHECK (storage_bytes_used >= 0),
  CHECK (storage_bytes_reserved >= 0),
  CHECK (storage_bytes_used + storage_bytes_reserved <= storage_quota_bytes)
);

CREATE TABLE IF NOT EXISTS oauth_identities (
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS idx_oauth_identities_user_id
  ON oauth_identities(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions(user_id);

CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_url TEXT,
  source_id TEXT,
  title TEXT NOT NULL,
  host_handle TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'downloading', 'splitting', 'transcribing', 'ready', 'failed', 'deleting')),
  error_message TEXT,
  internal_error TEXT,
  live_wait_until TEXT,
  youtube_status TEXT NOT NULL DEFAULT 'approved'
    CHECK (youtube_status IN ('approved', 'unlisted')),
  transcript_r2_key TEXT,
  audio_cleared_at TEXT,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Prevent duplicate active downloads per user while allowing retries of failed/deleting rows
CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_user_source_active
  ON spaces(user_id, source_id)
  WHERE source_id IS NOT NULL AND status NOT IN ('failed', 'deleting');

CREATE INDEX IF NOT EXISTS idx_spaces_user_recorded
  ON spaces(user_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS space_parts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  part_token TEXT NOT NULL UNIQUE,
  r2_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'audio/mp4'
    CHECK (mime_type IN ('audio/mp4', 'audio/mpeg')),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  start_sec INTEGER NOT NULL DEFAULT 0,
  end_sec INTEGER,
  is_archive_only INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_space_parts_space_id
  ON space_parts(space_id, part_number ASC);

CREATE TABLE IF NOT EXISTS clips (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  start_sec REAL NOT NULL DEFAULT 0,
  end_sec REAL NOT NULL DEFAULT 0,
  part_token TEXT NOT NULL UNIQUE,
  r2_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'audio/mp4'
    CHECK (mime_type IN ('audio/mp4', 'audio/mpeg')),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  audio_cleared_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_clips_user_created
  ON clips(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ingest_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK (job_type IN ('url_ingest', 'local_upload', 'transcribe')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'downloading', 'splitting', 'ready', 'failed')),
  stage_label TEXT NOT NULL DEFAULT 'Queued',
  progress_pct INTEGER NOT NULL DEFAULT 0,
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  audio_duration_sec INTEGER NOT NULL DEFAULT 0,
  completion_id TEXT UNIQUE,
  attempts INTEGER NOT NULL DEFAULT 1,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TEXT,
  failure_category TEXT,
  error_message TEXT,
  internal_error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_user_created
  ON ingest_jobs(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_retry
  ON ingest_jobs(status, next_retry_at);

CREATE TABLE IF NOT EXISTS pending_uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL UNIQUE,
  expected_size_bytes INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_uploads_status_expires
  ON pending_uploads(status, expires_at);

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

CREATE TABLE IF NOT EXISTS managed_list_members (
  list_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  x_user_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (list_id, handle)
);

CREATE INDEX IF NOT EXISTS idx_managed_list_members_list
  ON managed_list_members(list_id, added_at DESC);

CREATE TABLE IF NOT EXISTS auto_heal_events (
  id TEXT PRIMARY KEY,
  error_signature TEXT NOT NULL,
  category TEXT NOT NULL,
  action_taken TEXT NOT NULL,
  status TEXT NOT NULL,
  details TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auto_heal_sig_created
  ON auto_heal_events(error_signature, created_at DESC);

-- Built-in AI Prompt Director daily quotas & atomic idempotency tracking
CREATE TABLE IF NOT EXISTS director_usage_daily (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_utc TEXT NOT NULL,
  requests_used INTEGER NOT NULL DEFAULT 0,
  daily_limit INTEGER NOT NULL DEFAULT 30,
  last_request_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, day_utc),
  CHECK (requests_used >= 0 AND requests_used <= daily_limit)
);

CREATE TABLE IF NOT EXISTS director_global_daily (
  day_utc TEXT PRIMARY KEY,
  requests_used INTEGER NOT NULL DEFAULT 0,
  daily_limit INTEGER NOT NULL DEFAULT 100,
  updated_at TEXT NOT NULL,
  CHECK (requests_used >= 0 AND requests_used <= daily_limit)
);

CREATE TABLE IF NOT EXISTS director_idempotency (
  request_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  units INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_director_idempotency_user_created
  ON director_idempotency(user_id, created_at DESC);

-- Per-user speaker name memory & quick-pick suggestions (strictly scoped by user_id)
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

-- Per-Space AI episode summaries, suggested titles, and timestamped chapters (strictly scoped by user_id)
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

-- Per-Space AI "Best Clips" suggestions cache (strictly scoped by user_id)
CREATE TABLE IF NOT EXISTS space_clip_suggestions (
  space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  suggestions_json TEXT NOT NULL DEFAULT '[]',
  model TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_space_clip_suggestions_user_updated
  ON space_clip_suggestions(user_id, updated_at DESC);
