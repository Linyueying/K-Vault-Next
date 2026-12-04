-- ============================================================================
-- 0034_telegram_upload_permits.sql — 0034_telegram_upload_permits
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

CREATE TABLE IF NOT EXISTS telegram_upload_sessions (
    upload_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, chat_id TEXT NOT NULL,
    file_size INTEGER NOT NULL, chunk_size INTEGER NOT NULL, total_chunks INTEGER NOT NULL,
    contract TEXT NOT NULL, remote INTEGER NOT NULL, expires_at INTEGER NOT NULL, next_index INTEGER NOT NULL DEFAULT 0
  );

CREATE INDEX IF NOT EXISTS idx_telegram_sessions_expiry ON telegram_upload_sessions(expires_at);

CREATE TABLE IF NOT EXISTS telegram_channel_permits (
    chat_id TEXT PRIMARY KEY, upload_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
    attempt TEXT NOT NULL, ticket TEXT NOT NULL, sha256 TEXT NOT NULL, sending INTEGER NOT NULL,
    until_ms INTEGER NOT NULL, next_start_ms INTEGER NOT NULL
  );
