-- ============================================================================
-- 0027_passkeys.sql — 0027_passkeys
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

CREATE TABLE IF NOT EXISTS auth_passkeys (
    id TEXT PRIMARY KEY NOT NULL,
    username TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );

CREATE INDEX IF NOT EXISTS idx_auth_passkeys_account
    ON auth_passkeys (username, rp_id, created_at) WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_auth_sessions_passkey
    ON auth_sessions (passkey_id) WHERE passkey_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_passkey_transactions (
    digest TEXT PRIMARY KEY NOT NULL,
    purpose TEXT NOT NULL,
    username TEXT NOT NULL,
    origin TEXT NOT NULL,
    session_id TEXT NOT NULL,
    target TEXT NOT NULL,
    challenge TEXT NOT NULL,
    passkey_id TEXT,
    expires_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS idx_auth_passkey_transactions_expiry
    ON auth_passkey_transactions (expires_at);

CREATE TRIGGER IF NOT EXISTS auth_passkey_revoke_sessions
    AFTER UPDATE OF revoked_at ON auth_passkeys
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      DELETE FROM auth_sessions WHERE passkey_id = NEW.id;
    END;
