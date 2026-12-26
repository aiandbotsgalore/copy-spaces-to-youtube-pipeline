-- Fast cross-user lookup of already-downloaded/transcribed public Spaces by source_id
CREATE INDEX IF NOT EXISTS idx_spaces_source_ready
  ON spaces(source_id, status, updated_at DESC)
  WHERE source_id IS NOT NULL;
