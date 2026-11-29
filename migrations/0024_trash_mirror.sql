-- ============================================================================
-- 0024_trash_mirror.sql — 0024_trash_mirror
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

CREATE TABLE IF NOT EXISTS file_trash_mirror (
    file_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    pending INTEGER NOT NULL DEFAULT 1,
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0
  );

CREATE TRIGGER IF NOT EXISTS file_trash_mirror_on_change
   AFTER UPDATE OF trashed_at ON files
   WHEN OLD.trashed_at IS NOT NEW.trashed_at
   BEGIN
     INSERT INTO file_trash_mirror (file_id) VALUES (NEW.id)
     ON CONFLICT(file_id) DO UPDATE SET version = version + 1, pending = 1;
   END;
