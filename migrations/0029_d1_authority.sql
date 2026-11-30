-- ============================================================================
-- 0029_d1_authority.sql — 0029_d1_authority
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

CREATE TABLE IF NOT EXISTS deployment_d1_upgrade (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    database_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT '{}',
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    ready_at INTEGER
  );

CREATE TABLE IF NOT EXISTS deployment_d1_imported (
    source_key TEXT PRIMARY KEY
  );
