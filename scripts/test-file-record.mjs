// 用 node:sqlite 模拟 D1，验证 file-record.js 的 D1 优先 + KV 回落行为
import { makeMigratedEnv } from './test-utils.mjs';

// ---- 构造 D1 兼容壳 ----
// 迁移按序全量应用（0001 + 0002 + ...），避免新增迁移后此处 schema 落后
const { DB } = makeMigratedEnv();

// ---- 构造 KV 兼容壳 ----
function makeKV() {
  const store = new Map();
  return {
    async put(k, v, o) { store.set(k, { value: v, metadata: o?.metadata }); },
    async get(k) { const e = store.get(k); return e ? e.value : null; },
    async getWithMetadata(k) { const e = store.get(k); return e ? { value: e.value, metadata: e.metadata } : null; },
    async delete(k) { store.delete(k); },
    async list() { return { keys: [...store.keys()].map(n => ({ name: n })), list_complete: true }; },
    _store: store,
  };
}

const { getRecordWithKey, registerFileRecord, putRecordIndex, deleteRecordIndex } =
  await import('../functions/utils/file-record.js');

let pass = 0, fail = 0;
function check(name, cond) { if (cond) { pass++; console.log('  ✅', name); } else { fail++; console.log('  ❌', name); } }

// ===== 场景 1：D1 已绑定，记录在 D1 =====
console.log('\n[场景1] D1 已绑定，记录在 D1');
{
  const env = { DB, img_url: makeKV() };
  await registerFileRecord(env, 'r2:abc.png', { fileName: 'abc.png', fileSize: 100, storageType: 'r2', TimeStamp: 1000, r2Key: 'abc.png' });
  const r = await getRecordWithKey(env, 'r2:abc.png');
  check('D1 命中，返回 record', !!r.record?.metadata);
  check('fileName 正确', r.record?.metadata?.fileName === 'abc.png');
  check('kvKey 正确', r.kvKey === 'r2:abc.png');
  check('r2Key 还原', r.record?.metadata?.r2Key === 'abc.png');
}

// ===== 场景 2：裸 ID 查 D1 =====
console.log('\n[场景2] 用裸 ID 查（D1 主键直达）');
{
  const env = { DB, img_url: makeKV() };
  const r = await getRecordWithKey(env, 'abc.png');
  check('裸 ID 命中 D1', !!r.record?.metadata);
  check('kvKey 回填为 r2:abc.png', r.kvKey === 'r2:abc.png');
}

// ===== 场景 3：D1 未绑定 → 回落 KV =====
console.log('\n[场景3] D1 未绑定，回落 KV');
{
  const kv = makeKV();
  await kv.put('r2:xyz.png', '', { metadata: { fileName: 'xyz.png', fileSize: 50, storageType: 'r2' } });
  const env = { img_url: kv };   // 无 DB
  await putRecordIndex(env, 'r2:xyz.png'); // D1 未绑定应安全 no-op
  const r = await getRecordWithKey(env, 'r2:xyz.png');
  check('KV 命中', r.record?.metadata?.fileName === 'xyz.png');
  const r2 = await getRecordWithKey(env, 'xyz.png');  // 裸 ID 前缀探测
  check('裸 ID 前缀探测命中', r2.record?.metadata?.fileName === 'xyz.png');
}

// ===== 场景 4：D1 miss → 回落 KV（D1 写失败兜底）=====
console.log('\n[场景4] D1 绑定但记录只在 KV（写失败兜底）');
{
  const kv = makeKV();
  await kv.put('s3:only-kv.bin', '', { metadata: { fileName: 'only-kv.bin', storageType: 's3' } });
  const env = { DB, img_url: kv };
  const r = await getRecordWithKey(env, 's3:only-kv.bin');
  check('D1 miss 后 KV 兜住', r.record?.metadata?.fileName === 'only-kv.bin');
}

// ===== 场景 5：putRecordIndex 兼容无 metadata（从 KV 自动补登记 / 缺失静默跳过）=====
console.log('\n[场景5] putRecordIndex 兼容无 metadata 路径');
{
  const kv = makeKV();
  await kv.put('r2:up1.png', '', {
    metadata: { TimeStamp: 1, fileName: 'up1.png', fileSize: 10, storageType: 'r2', r2Key: 'up1.png', ListType: 'None', Label: 'None', liked: false },
  });
  const env = { DB, img_url: kv };
  await putRecordIndex(env, 'r2:up1.png');
  const r = await getRecordWithKey(env, 'r2:up1.png');
  check('KV 有元数据时自动登记 D1', r.record?.metadata?.fileName === 'up1.png' && r.record?.metadata?.r2Key === 'up1.png');
  await putRecordIndex(env, 'r2:missing.png');            // KV 无 metadata → 静默 no-op
  await deleteRecordIndex(env, 'r2:missing.png');         // no-op
  check('缺失元数据及 deleteRecordIndex 均不抛错', true);
}

// ===== 场景 6：putRecordIndex 带 metadata 时顺手写 D1 =====
console.log('\n[场景6] putRecordIndex 传 metadata → 写 D1');
{
  const env = { DB, img_url: makeKV() };
  await putRecordIndex(env, 'r2:viaput.png', { metadata: { fileName: 'viaput.png', storageType: 'r2', TimeStamp: 3000 } });
  const r = await getRecordWithKey(env, 'r2:viaput.png');
  check('通过 putRecordIndex 写入 D1 成功', r.record?.metadata?.fileName === 'viaput.png');
}

// ===== 场景 7：metadata 缺 storageKey 字段 → 从 kvKey 兜底推导 =====
console.log('\n[场景7] metadata 无 r2Key，从 kvKey 兜底推导');
{
  const env = { DB, img_url: makeKV() };
  await registerFileRecord(env, 'r2:fallback.png', { fileName: 'fallback.png', storageType: 'r2', TimeStamp: 4000 });
  const r = await getRecordWithKey(env, 'r2:fallback.png');
  check('storage_key 从 kvKey 推导成功', r.record?.metadata?.r2Key === 'fallback.png');
  const stored = await DB.prepare('SELECT file_size, content_sha, share_title, share_description FROM files WHERE id=?')
    .bind('fallback.png').first();
  check('旧元数据缺大小、摘要和分享文案：写入 0 / NULL，读出不伪造文案',
    stored?.file_size === 0 && stored.content_sha === null && stored.share_title === null &&
    stored.share_description === null && r.record.metadata.fileSize === 0 &&
    !Object.hasOwn(r.record.metadata, 'shareTitle') && !Object.hasOwn(r.record.metadata, 'shareDescription'));
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
