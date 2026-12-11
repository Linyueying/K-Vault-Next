-- ============================================================================
-- 0037_file_request_telegram.sql — 0037_file_request_telegram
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

CREATE TABLE IF NOT EXISTS collect_preferences (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), backend TEXT NOT NULL CHECK(backend IN ('telegram','r2'))
  );

ALTER TABLE collect_links ADD COLUMN backend TEXT NOT NULL DEFAULT 'r2';

ALTER TABLE collect_links ADD COLUMN telegram_bot_id TEXT;

ALTER TABLE collect_links ADD COLUMN telegram_chat_id TEXT;

ALTER TABLE collect_multipart_parts ADD COLUMN telegram_status TEXT;

ALTER TABLE collect_multipart_parts ADD COLUMN telegram_message_id INTEGER;

ALTER TABLE collect_multipart_parts ADD COLUMN telegram_file_id TEXT;

ALTER TABLE collect_multipart_parts ADD COLUMN telegram_sent_at INTEGER;

ALTER TABLE collect_multipart_parts ADD COLUMN telegram_cleanup_after INTEGER NOT NULL DEFAULT 0;
