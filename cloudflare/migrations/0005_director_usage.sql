-- Migration 0005: Built-in AI Prompt Director daily quotas & atomic idempotency tracking
-- Uses SQL CHECK constraints so Cloudflare D1 db.batch() rolls back ALL statements atomically
-- if either the per-user cap, whole-site cap, or duplicate idempotency key fails.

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
