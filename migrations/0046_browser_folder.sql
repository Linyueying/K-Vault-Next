-- ============================================================================
-- 0046_browser_folder.sql — 0046_browser_folder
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

CREATE INDEX IF NOT EXISTS idx_files_browser_folder ON files(folder_path, id)
    WHERE is_folder = 0 AND trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_files_browser_legacy ON files(id)
    WHERE is_folder = 0 AND trashed_at IS NULL AND (
      (folder_path != '' AND (
        instr(folder_path, char(92)) OR instr('/' || folder_path || '/', '/' || '/')
        OR instr('/' || folder_path || '/', '/./') OR instr('/' || folder_path || '/', '/../')
        OR ('/' || folder_path || '/') GLOB ('*/[' || char(9,10,11,12,13,32,160,5760,8192) || '-' || char(8202,8232,8233,8239,8287,12288,65279) || ']*')
        OR ('/' || folder_path || '/') GLOB ('*[' || char(9,10,11,12,13,32,160,5760,8192) || '-' || char(8202,8232,8233,8239,8287,12288,65279) || ']/' || '*')
      ))
      OR instr(storage_extra, '"folderPath"') OR instr(storage_extra, '"path"') OR instr(storage_extra, char(92) || 'u')
    );
