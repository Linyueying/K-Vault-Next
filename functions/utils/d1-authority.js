import { ensureSchema } from './schema.js';

const AUTHORITY_KEY = 'config:d1-authority';
const CACHE_MS = 10_000;
const authorityCache = new WeakMap();
const databaseCache = new WeakMap();

export function hasD1Binding(env) {
  return typeof env?.DB?.prepare === 'function';
}

export async function readD1Authority(env) {
  const kv = env?.img_url;
  if (!kv?.get) return null;
  const cached = authorityCache.get(kv);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = await kv.get(AUTHORITY_KEY, 'json');
  authorityCache.set(kv, { value, expires: Date.now() + CACHE_MS });
  return value;
}

export async function recordD1Authority(env, databaseId) {
  const current = await readD1Authority(env);
  if (current && current.databaseId !== databaseId) throw new Error('D1 authority binding mismatch');
  if (!current) {
    const value = { databaseId, activatedAt: Date.now() };
    await env.img_url.put(AUTHORITY_KEY, JSON.stringify(value));
    authorityCache.set(env.img_url, { value, expires: Date.now() + CACHE_MS });
  }
}

function configuredD1Required(env) {
  return /^(1|true)$/i.test(String(env?.KVAULT_REQUIRE_D1 || ''));
}

export async function isD1Required(env) {
  return configuredD1Required(env) || Boolean(await readD1Authority(env));
}

export function d1Unavailable() {
  return Object.assign(new Error('D1 暂不可用，请检查部署绑定或稍后重试。'), {
    status: 503, code: 'D1_UNAVAILABLE',
  });
}

export async function requireOperationalD1(env) {
  const authority = await readD1Authority(env);
  if (!authority && !configuredD1Required(env)) return;
  if (!hasD1Binding(env) || !authority) throw d1Unavailable();
  const cached = databaseCache.get(env.DB);
  if (cached?.databaseId === authority.databaseId && cached.expires > Date.now()) return;
  try {
    const schema = await ensureSchema(env);
    if (!schema.ok) throw d1Unavailable();
    const row = await env.DB.prepare(
      'SELECT database_id FROM deployment_d1_upgrade WHERE singleton = 1 AND ready_at IS NOT NULL'
    ).first();
    if (row?.database_id !== authority.databaseId) throw d1Unavailable();
    databaseCache.set(env.DB, { databaseId: row.database_id, expires: Date.now() + CACHE_MS });
  } catch {
    throw d1Unavailable();
  }
}
