// @ts-check
// Only for disposable migrated SQLite/KV fixtures that exercise the ordinary
// v1 explicit-dedup path. No production binding, flag, or mocked authority result.
/** @param {import('node:sqlite').DatabaseSync} db
 * @param {{put:(key:string,value:string)=>Promise<unknown>}} kv
 * @param {string} [databaseId] @returns {Promise<void>} */
export async function seedExplicitDedupAuthority(db, kv, databaseId = 'explicit-dedup-fixture-db') {
  const now = Date.now();
  db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run(databaseId, now);
  await kv.put('config:d1-authority', JSON.stringify({ databaseId, activatedAt: now }));
}
