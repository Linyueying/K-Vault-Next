-- ============================================================================
-- 0045_bundle_visitor_key.sql — 0045_bundle_visitor_key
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

CREATE TABLE bundle_visitor_key (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    state INTEGER NOT NULL CHECK(state IN (0,1)),
    database_id TEXT,
    signing_key TEXT,
    CHECK((state=0 AND database_id IS NULL AND signing_key IS NULL) OR
          (state=1 AND database_id IS NOT NULL AND length(database_id)>0 AND
           signing_key IS NOT NULL AND length(signing_key)=64 AND signing_key NOT GLOB '*[^0-9a-f]*'))
  );

INSERT INTO bundle_visitor_key(singleton,state) VALUES(1,0);
