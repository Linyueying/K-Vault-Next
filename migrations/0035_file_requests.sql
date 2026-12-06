-- ============================================================================
-- 0035_file_requests.sql — 0035_file_requests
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

CREATE TABLE IF NOT EXISTS collect_bucket (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), marker TEXT NOT NULL, bucket_nonce TEXT, ready INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE IF NOT EXISTS collect_links (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
    folder_path TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    max_files INTEGER NOT NULL, max_file_bytes INTEGER NOT NULL, max_total_bytes INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0, target_lost INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE IF NOT EXISTS collect_entries (
    id TEXT PRIMARY KEY, link_id TEXT NOT NULL REFERENCES collect_links(id),
    retry_key TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL,
    object_key TEXT NOT NULL UNIQUE, r2_etag TEXT, created_at INTEGER NOT NULL, cleanup_after INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
    UNIQUE(link_id,retry_key)
  );

CREATE INDEX IF NOT EXISTS idx_collect_entries_link ON collect_entries(link_id, state, created_at);

CREATE INDEX IF NOT EXISTS idx_collect_cleanup ON collect_entries(state, cleanup_after, created_at);

CREATE INDEX IF NOT EXISTS idx_collect_target ON collect_links(folder_path) WHERE target_lost=0;

CREATE TRIGGER IF NOT EXISTS collect_folder_removed AFTER DELETE ON files
    WHEN OLD.is_folder=1 BEGIN
      UPDATE collect_links SET target_lost=1, revoked=1 WHERE folder_path=OLD.folder_path AND target_lost=0;
    END;

CREATE TRIGGER IF NOT EXISTS collect_folder_changed AFTER UPDATE OF id, folder_path, trashed_at, is_folder ON files
    WHEN OLD.is_folder=1 AND (OLD.id IS NOT NEW.id OR OLD.folder_path IS NOT NEW.folder_path OR NEW.trashed_at IS NOT NULL OR NEW.is_folder<>1)
    BEGIN
      UPDATE collect_links SET target_lost=1, revoked=1 WHERE folder_path=OLD.folder_path AND target_lost=0;
    END;
