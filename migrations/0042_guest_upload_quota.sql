-- ============================================================================
-- 0042_guest_upload_quota.sql — 0042_guest_upload_quota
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

CREATE TABLE IF NOT EXISTS guest_upload_daily (
    quota_day TEXT NOT NULL,
    subject TEXT NOT NULL,
    legacy_floor INTEGER NOT NULL CHECK (legacy_floor >= 0),
    admitted INTEGER NOT NULL CHECK (admitted >= 0),
    PRIMARY KEY (quota_day, subject)
  );

CREATE TRIGGER IF NOT EXISTS prune_guest_upload_daily AFTER INSERT ON guest_upload_daily BEGIN
    DELETE FROM guest_upload_daily WHERE rowid IN (
      SELECT rowid FROM guest_upload_daily WHERE quota_day < date(NEW.quota_day, '-1 day')
      ORDER BY quota_day, subject LIMIT 32
    );
  END;
