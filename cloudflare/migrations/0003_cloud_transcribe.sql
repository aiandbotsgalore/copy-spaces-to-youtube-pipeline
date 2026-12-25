-- Migration 0003: Track audio duration on transcribe jobs to enforce 5 hours/day per-user cap

ALTER TABLE ingest_jobs ADD COLUMN audio_duration_sec INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_user_type_created
  ON ingest_jobs(user_id, job_type, created_at DESC);
