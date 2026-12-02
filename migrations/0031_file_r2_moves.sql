-- ============================================================================
-- 0031_file_r2_moves.sql — 0031_file_r2_moves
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

CREATE TABLE IF NOT EXISTS file_r2_moves (
    file_id TEXT PRIMARY KEY,
    source_hash TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    upload_id TEXT,
    parts TEXT NOT NULL DEFAULT '[]',
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS idx_file_r2_moves_updated ON file_r2_moves(updated_at);
