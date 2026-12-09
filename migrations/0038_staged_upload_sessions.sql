-- ============================================================================
-- 0038_staged_upload_sessions.sql — 0038_staged_upload_sessions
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

CREATE TABLE IF NOT EXISTS staged_upload_sessions (
    upload_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, resume_key TEXT NOT NULL,
    contract TEXT, phase TEXT NOT NULL CHECK(phase IN ('uploading','writing','stored','done','canceled')),
    digest TEXT, receipt TEXT, outcome TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS idx_staged_session_resume ON staged_upload_sessions(owner_id,resume_key,created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staged_session_expiry ON staged_upload_sessions(expires_at);
