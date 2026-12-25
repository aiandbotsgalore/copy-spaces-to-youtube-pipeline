-- Migration 0004: Remove per-user (500 MB) and global (9.5 GB) storage restrictions
UPDATE users
   SET storage_quota_bytes = 1099511627776
 WHERE storage_quota_bytes < 1099511627776;

UPDATE global_stats
   SET global_quota_bytes = 109951162777600,
       updated_at = datetime('now')
 WHERE id = 1 AND global_quota_bytes < 109951162777600;
