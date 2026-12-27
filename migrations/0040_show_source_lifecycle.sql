-- ============================================================================
-- 0040_show_source_lifecycle.sql — 0040_show_source_lifecycle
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

CREATE INDEX IF NOT EXISTS idx_show_source ON show_entries(source_ref);

CREATE TRIGGER IF NOT EXISTS show_source_deleted AFTER DELETE ON files BEGIN
    UPDATE show_entries SET source_ref='retired:' || hex(randomblob(16))
    WHERE source_ref='d1:' || OLD.id OR file_key=OLD.kv_key;
  END;

CREATE TRIGGER IF NOT EXISTS show_source_inserted AFTER INSERT ON files BEGIN
    UPDATE show_entries SET source_ref='retired:' || hex(randomblob(16))
    WHERE source_ref='d1:' || NEW.id OR file_key=NEW.kv_key;
  END;

CREATE TRIGGER IF NOT EXISTS show_source_changed AFTER UPDATE OF
    id, kv_key, is_folder, storage, storage_key, storage_extra, content_sha, file_size, uploaded_at, created_at ON files
    WHEN OLD.id IS NOT NEW.id OR OLD.kv_key IS NOT NEW.kv_key OR OLD.is_folder IS NOT NEW.is_folder
      OR OLD.storage IS NOT NEW.storage OR OLD.storage_key IS NOT NEW.storage_key OR OLD.storage_extra IS NOT NEW.storage_extra
      OR OLD.content_sha IS NOT NEW.content_sha OR OLD.file_size IS NOT NEW.file_size
      OR OLD.uploaded_at IS NOT NEW.uploaded_at OR OLD.created_at IS NOT NEW.created_at
    BEGIN
      UPDATE show_entries SET source_ref='retired:' || hex(randomblob(16))
      WHERE source_ref IN ('d1:' || OLD.id, 'd1:' || NEW.id) OR file_key IN (OLD.kv_key, NEW.kv_key);
    END;
