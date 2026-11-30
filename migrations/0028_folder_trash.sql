-- ============================================================================
-- 0028_folder_trash.sql — 0028_folder_trash
-- ============================================================================
--
-- ⚠️ 本文件由 scripts/gen-migrations.py 从 functions/utils/schema.js
--    **自动生成**，请勿手工编辑（改动会被覆盖）。
--
--    运行时并不需要本文件 —— Cloudflare Pages Functions 没有文件系统，
--    读不到 .sql；实际建表由 schema.js 的 ensureSchema() 在首次访问 D1 时
--    自动完成（懒迁移）。本文件仅用于人工排查与本地兜底。
--
--    唯一来源：functions/utils/schema.js
--    重新生成：python3 scripts/gen-migrations.py
-- ============================================================================

ALTER TABLE files ADD COLUMN trash_group TEXT;

ALTER TABLE files ADD COLUMN purge_started INTEGER NOT NULL DEFAULT 0;

ALTER TABLE files ADD COLUMN purge_payload_done INTEGER NOT NULL DEFAULT 0;

ALTER TABLE files ADD COLUMN purge_lease_until INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_files_purge_tombstones ON files(updated_at) WHERE purge_started = 2;

CREATE INDEX IF NOT EXISTS idx_files_purge_lease ON files(purge_lease_until) WHERE purge_lease_until > 0;

CREATE INDEX IF NOT EXISTS idx_files_trash_group ON files(trash_group) WHERE trash_group IS NOT NULL;

CREATE TABLE IF NOT EXISTS folder_trash (
    id TEXT PRIMARY KEY,
    original_path TEXT NOT NULL,
    restore_path TEXT,
    trashed_at INTEGER NOT NULL,
    purging INTEGER NOT NULL DEFAULT 0
  );

DROP TRIGGER IF EXISTS file_trash_mirror_on_change;

CREATE TRIGGER IF NOT EXISTS file_trash_mirror_on_change
   AFTER UPDATE OF trashed_at ON files
   WHEN NEW.is_folder = 0 AND OLD.trashed_at IS NOT NEW.trashed_at
   BEGIN
     INSERT INTO file_trash_mirror (file_id) VALUES (NEW.id)
     ON CONFLICT(file_id) DO UPDATE SET version = version + 1, pending = 1;
   END;
