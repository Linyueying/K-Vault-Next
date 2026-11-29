/**
 * 重命名：D1 缺行时的「补插」回归测试。
 *
 * ============================================================================
 * 防的是什么（真实线上故障）
 * ============================================================================
 *
 * 用户在管理后台重命名文件，弹出：
 *
 *     Image metadata not found for ID: BQACAgUAAyEGAAS...hkIgAA...
 *
 * 但这文件明明就在列表里、也能正常下载 —— 报「找不到」自相矛盾。
 *
 * ## 根因
 *
 * D1 引入**之前**上传的历史文件（本机实测是 Telegram 后端那批），
 * 记录只存在 KV，`files` 表里从来没有对应行。
 *
 * `editName` 走的是 `updateFileMetadataFields`（纯 UPDATE）：
 *
 *     UPDATE files SET file_name = ? WHERE id = ?
 *
 * 表里没这行 → `changes === 0` → 旧代码直接 `404 Image metadata not found`。
 *
 * 而「点赞」（toggleLike）走的是 `registerFileRecord`（UPSERT），
 * 遇到同样情况会补插一行、照常成功 —— **两个接口行为不一致本身就是 bug**。
 *
 * ## 修法
 *
 * `updated === 0` 时不再报错，改为用手里已有的 metadata 补插一行
 * （与 toggleLike 对齐），顺带把这条历史记录纳入 D1 管辖。
 *
 * ## 本套件锁住的行为
 *
 *   [1] **老文件（D1 无行）**：命名成功，且 D1 里被补出一行（含新名字）
 *   [2] **正常文件（D1 有行）**：走 UPDATE 快路径，不产生重复行
 *   [3] **补插也失败**：回落到 KV 写，仍返回成功（不让 D1 抖动阻断改名）
 *   [4] **文件真的不存在**（KV 也查不到）：仍然 404，不能变成"什么都成功"
 *
 * 运行：node scripts/test-rename-backfill.mjs
 */
import { onRequest } from '../functions/api/manage/editName/[id].js';

import { makeMigratedEnv } from './test-utils.mjs';

let pass = 0;
let fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

// ---------------------------------------------------------------- KV 桩
/** 极简 KV：一个 Map，支持 getWithMetadata / put / get / delete。 */
function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    _store: store,
    async getWithMetadata(key) {
      const hit = store.get(key);
      return hit ? { name: key, metadata: JSON.parse(JSON.stringify(hit)) } : null;
    },
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, _v, opts) {
      if (opts && opts.metadata) store.set(key, JSON.parse(JSON.stringify(opts.metadata)));
      else store.set(key, '');
    },
    async delete(key) { store.delete(key); },
  };
}

/** 构造一次 editName 请求上下文。 */
async function rename(env, fileId, newName) {
  const url = `https://x/api/manage/editName/${encodeURIComponent(fileId)}?newName=${encodeURIComponent(newName)}`;
  const res = await onRequest({
    request: new Request(url),
    params: { id: encodeURIComponent(fileId) },
    env,
  });
  return { status: res.status, body: await res.json() };
}

// ============================================================ 场景数据
const TG_ID = 'BQACAgUAAyEGAAShkW1dAAMFaQv2xyzABCdefGhIJklMnOpQrStUvW';
const TG_KEY = `${TG_ID}.md`;                       // Telegram：无前缀，kvKey = `${fileId}.${ext}`
/**
 * ⚠️ D1 的 files.id 对 Telegram 文件来说 = **kvKey 本身**（带扩展名）。
 *
 * 因为 `deriveIndexId()` 只剥离**已知存储前缀**（`img:` / `r2:` / `vid:` …），
 * 而 Telegram 的 kvKey 没有前缀，于是原样返回 —— 带上 `.md` 后缀。
 * 这一点很容易写错（我第一版测试就拿裸 fileId 去查表，结果误判为"没插进去"），
 * 所以这里用 TG_D1_ID 明确区分"存储 fileId"与"D1 主键"。
 */
const TG_D1_ID = TG_KEY;
const TG_META = {
  fileName: 'K-Vault-Next-vs-K-Vault.md',
  fileSize: 8192,
  TimeStamp: 1759000000000,
  storageType: 'telegram',
  storage: 'telegram',
};

console.log('\n[1] 老文件（D1 无行）→ 补插后改名成功');
{
  // 关键前提：KV 查得到（所以列表里看得见），D1 表里空
  const env = { ...makeMigratedEnv(), img_url: makeKv({ [TG_KEY]: TG_META }) };
  const { status, body } = await rename(env, TG_KEY, '新名字.md');

  check('返回 200（不再报 Image metadata not found）', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  check('新文件名已返回', body.fileName === '新名字.md', JSON.stringify(body.fileName));

  const row = env._db.prepare("SELECT * FROM files WHERE id = ?").get(TG_D1_ID);
  check('D1 里补出了这一行', !!row, 'SQLite 没有对应文件行');
  check('补出的行带着新名字', row?.file_name === '新名字.md', JSON.stringify(row?.file_name));
  check('补出的行未丢原始大小', Number(row?.file_size) === 8192, JSON.stringify(row?.file_size));
}

console.log('\n[2] 正常文件（D1 已有行）→ 走 UPDATE，不产生重复');
{
  const env = {
    ...makeMigratedEnv(),
    img_url: makeKv({ [TG_KEY]: TG_META }),
  };
  env._db.prepare(`INSERT INTO files (id, kv_key, file_name, file_size, storage, uploaded_at, created_at, updated_at)
    VALUES (?, ?, ?, 8192, 'telegram', 1, 1, 1)`).run(TG_D1_ID, TG_KEY, '旧名.md');
  const count = env._db.prepare('SELECT count(*) AS total FROM files');
  const before = count.get().total;
  const { status, body } = await rename(env, TG_KEY, '改后.md');

  check('返回 200', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  check('行数不变（未插重复行）', count.get().total === before, `${before} → ${count.get().total}`);
  check('文件名已更新', env._db.prepare("SELECT * FROM files WHERE id = ?").get(TG_D1_ID)?.file_name === '改后.md');
}

console.log('\n[3] 补插失败 → 回落 KV，仍返回成功（不阻断改名）');
{
  const env = { ...makeMigratedEnv(), img_url: makeKv({ [TG_KEY]: TG_META }) };
  env._db.exec(`CREATE TRIGGER fail_backfill BEFORE INSERT ON files
    BEGIN SELECT RAISE(ABORT, 'Simulated insert failure'); END`);
  const { status, body } = await rename(env, TG_KEY, '兜底名.md');

  check('返回 200（D1 抖动不该阻断改名）', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  const kvMeta = env.img_url._store.get(TG_KEY);
  check('KV 里的文件名已更新', kvMeta?.fileName === '兜底名.md', JSON.stringify(kvMeta?.fileName));
}

console.log('\n[4] 文件真的不存在（KV 也查不到）→ 仍然 404');
{
  const env = { ...makeMigratedEnv(), img_url: makeKv({}) };
  const { status, body } = await rename(env, 'nonexistent-id.md', '随便.md');

  check('返回 404（不能把"查不到"也当成功）', status === 404, `status=${status}`);
  check('success = false', body.success === false, JSON.stringify(body));
}

console.log('\n[5] 无 D1 绑定（纯 KV 环境）→ KV 改名照常');
{
  const env = { img_url: makeKv({ [TG_KEY]: TG_META }) };
  const { status, body } = await rename(env, TG_KEY, '纯KV环境.md');

  check('返回 200', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  check('KV 已更新', env.img_url._store.get(TG_KEY)?.fileName === '纯KV环境.md');
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
