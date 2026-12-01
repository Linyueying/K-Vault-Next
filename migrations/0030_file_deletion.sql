-- ============================================================================
-- 0030_file_deletion.sql — 0030_file_deletion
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

CREATE INDEX IF NOT EXISTS idx_files_storage_reference
    ON files(storage, storage_key) WHERE is_folder = 0 AND purge_started < 2;

CREATE INDEX IF NOT EXISTS idx_files_pending_payload
    ON files(storage, storage_key) WHERE purge_started = 1 AND purge_payload_done = 0;

CREATE TRIGGER IF NOT EXISTS files_archive_replaced_payload
   AFTER UPDATE OF storage, storage_key ON files
   WHEN OLD.is_folder = 0 AND OLD.trashed_at IS NULL AND NEW.trashed_at IS NULL
     AND OLD.storage_key IS NOT NULL
     AND (OLD.storage IS NOT NEW.storage OR OLD.storage_key IS NOT NEW.storage_key)
     AND json_extract(NEW.storage_extra, '$.contentVersion') IS NOT NULL
   BEGIN
     INSERT INTO files (
       id, storage, storage_key, storage_extra, file_name, file_size, file_type, mime,
       folder_path, uploaded_at, trashed_at, updated_at
     ) VALUES (
       'replaced-' || lower(hex(randomblob(16))), OLD.storage, OLD.storage_key, OLD.storage_extra,
       OLD.file_name, OLD.file_size, OLD.file_type, OLD.mime, OLD.folder_path, OLD.uploaded_at,
       NEW.updated_at, NEW.updated_at
     );
   END;

CREATE TRIGGER IF NOT EXISTS files_guard_purging_payload_insert
   BEFORE INSERT ON files
   WHEN NEW.is_folder = 0 AND NEW.storage_key IS NOT NULL AND EXISTS (
     SELECT 1 FROM files AS pending
      WHERE pending.is_folder = 0 AND pending.purge_started = 1 AND pending.purge_payload_done = 0
        AND ((pending.storage = NEW.storage AND pending.storage_key = NEW.storage_key)
          OR (pending.storage IN ('telegram', 'kv') AND NEW.storage IN ('telegram', 'kv') AND EXISTS (
            SELECT 1
              FROM json_tree(CASE WHEN json_valid(pending.storage_extra) THEN pending.storage_extra ELSE '{}' END) AS old_ref
              JOIN json_tree(CASE WHEN json_valid(NEW.storage_extra) THEN NEW.storage_extra ELSE '{}' END) AS new_ref
                ON CAST(new_ref.atom AS INTEGER) = CAST(old_ref.atom AS INTEGER)
             WHERE old_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND new_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND CAST(old_ref.atom AS INTEGER) > 0
          )))
   )
   BEGIN
     SELECT RAISE(ABORT, 'File storage object has a pending deletion');
   END;

CREATE TRIGGER IF NOT EXISTS files_guard_purging_payload_update
   BEFORE UPDATE OF storage, storage_key ON files
   WHEN NEW.is_folder = 0 AND NEW.storage_key IS NOT NULL AND EXISTS (
     SELECT 1 FROM files AS pending
      WHERE pending.is_folder = 0 AND pending.purge_started = 1 AND pending.purge_payload_done = 0
        AND ((pending.storage = NEW.storage AND pending.storage_key = NEW.storage_key)
          OR (pending.storage IN ('telegram', 'kv') AND NEW.storage IN ('telegram', 'kv') AND EXISTS (
            SELECT 1
              FROM json_tree(CASE WHEN json_valid(pending.storage_extra) THEN pending.storage_extra ELSE '{}' END) AS old_ref
              JOIN json_tree(CASE WHEN json_valid(NEW.storage_extra) THEN NEW.storage_extra ELSE '{}' END) AS new_ref
                ON CAST(new_ref.atom AS INTEGER) = CAST(old_ref.atom AS INTEGER)
             WHERE old_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND new_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND CAST(old_ref.atom AS INTEGER) > 0
          )))
   )
   BEGIN
     SELECT RAISE(ABORT, 'File storage object has a pending deletion');
   END;

CREATE TABLE IF NOT EXISTS airdrop_temp_cleanup (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    file_json TEXT NOT NULL,
    retry_at INTEGER NOT NULL DEFAULT 0
  );

CREATE INDEX IF NOT EXISTS idx_airdrop_temp_cleanup_due ON airdrop_temp_cleanup(retry_at, id);

CREATE INDEX IF NOT EXISTS idx_airdrop_temp_cleanup_room ON airdrop_temp_cleanup(code, retry_at, id);

CREATE TRIGGER IF NOT EXISTS airdrop_queue_temp_cleanup
   AFTER UPDATE OF status ON airdrop_sessions
   WHEN NEW.status IN ('done', 'failed', 'cancelled', 'expired')
     AND OLD.status NOT IN ('done', 'failed', 'cancelled', 'expired')
   BEGIN
     INSERT INTO airdrop_temp_cleanup(code, file_json)
     SELECT NEW.code, value FROM json_each(CASE WHEN json_valid(NEW.files_json) THEN NEW.files_json ELSE '[]' END)
     WHERE type = 'object' AND json_extract(value, '$.key') IS NOT NULL
       AND json_extract(value, '$.backend') IN ('r2', 'telegram');
   END;
