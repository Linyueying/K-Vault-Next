-- ============================================================================
-- 0036_file_request_multipart.sql — 0036_file_request_multipart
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

CREATE TABLE IF NOT EXISTS collect_multipart (
    entry_id TEXT PRIMARY KEY REFERENCES collect_entries(id),
    upload_id TEXT, op_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    touched_at INTEGER NOT NULL, init_attempts INTEGER NOT NULL DEFAULT 0,
    complete_attempts INTEGER NOT NULL DEFAULT 0
  );

CREATE INDEX IF NOT EXISTS idx_collect_multipart_touch ON collect_multipart(touched_at,entry_id);

CREATE TABLE IF NOT EXISTS collect_multipart_parts (
    entry_id TEXT NOT NULL REFERENCES collect_multipart(entry_id),
    number INTEGER NOT NULL, attempt INTEGER NOT NULL, bytes INTEGER NOT NULL,
    sha256 TEXT, etag TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(entry_id,number)
  );
