-- SpacePipe Public Cloud D1 Migration 002: Self-Healing Retries, Live-Wait & Auto-Heal Audit
-- Preserves existing CHECK constraints on `spaces.status` and `ingest_jobs.status`.
-- Safe to apply selectively by checking PRAGMA table_info first.

ALTER TABLE ingest_jobs ADD COLUMN next_retry_at TEXT;
ALTER TABLE ingest_jobs ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
ALTER TABLE ingest_jobs ADD COLUMN failure_category TEXT;
ALTER TABLE ingest_jobs ADD COLUMN internal_error TEXT;

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_retry
  ON ingest_jobs(status, next_retry_at);

ALTER TABLE spaces ADD COLUMN internal_error TEXT;
ALTER TABLE spaces ADD COLUMN live_wait_until TEXT;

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
