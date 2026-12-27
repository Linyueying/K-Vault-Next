-- ============================================================================
-- 0043_bundle_mutation_generation.sql — 0043_bundle_mutation_generation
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

ALTER TABLE bundles ADD COLUMN mutation_generation TEXT CHECK(
    mutation_generation IS NULL OR
    (length(mutation_generation)=32 AND mutation_generation NOT GLOB '*[^0-9a-f]*'));
