/**
 * 运行时自动迁移（schema.js）测试。
 *
 * 覆盖：
 *   [1] 全新空库：首次访问自动建出全部三张表
 *   [2] 幂等：重复调用不报错、不重复执行（applied 为空）
 *   [3] 增量迁移：只建了 0001 的库，自动补上 0002/0003
 *   [4] ALTER 幂等：已存在 is_folder 列时不重复 ADD COLUMN（关键 —— 否则报错）
 *   [5] 并发去重：20 个并发调用只真正执行一次
 *   [6] D1 未绑定 → disabled，不报错
 *   [7] 迁移后的库能正常读写（端到端）
 *   [8] schema_migrations 记录了全部版本
 *   [9] 每个数据层导出函数都接入了 ensureSchema（防漏改）
 *   [15] 手动恢复用的 SQL 与运行时迁移逐份一致
 *
 * 运行：node scripts/test-schema.mjs
 */

import { DatabaseSync } from 'node:sqlite';
import { migrationFiles, wrapAsD1 } from './test-utils.mjs';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync, readdirSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, dirname, join } from 'node:path';

import {
  MIGRATIONS,
  TABLES,
  ensureSchema,
  resetSchemaCache,
  schemaStatus,
} from '../functions/utils/schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

/**
 * files 表的期望列数。
 *
 * 随迁移增加而变：0001 建 22 列，0002 加 is_folder，0004 加 file_type，
 * 0006 / 0007 分别加 share_title / share_description。
 * 这里写成常量是为了让新增迁移时只改一处 —— 若直接散落字面量，
 * 每加一个迁移都要翻遍整个测试文件找硬编码的数字。
 */
const FILE_COLUMN_COUNT = 31;

let pass = 0;
let fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

// Compare SQL tokens, not lines: ignore generated headers, comments and layout,
// but preserve quoted data, identifier boundaries, operators and statement order.
const migrationSqlToken = new RegExp([
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/,
  /[xX]?'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/,
  /0[xX][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?/,
  /[\w$\u0080-\uFFFF]+|->>|->|<>|[!<>=]=|<<|>>|\|\||[^ \t\r\n\f]/,
].map(part => part.source).join('|'), 'g');

function migrationSqlTokens(sql) {
  return (sql.match(migrationSqlToken) ?? []).filter(token => !token.startsWith('--') && !token.startsWith('/*'));
}

/** 全新空库。 */
function emptyEnv() {
  const db = new DatabaseSync(':memory:');
  return { _db: db, DB: wrapAsD1(db) };
}

/** 只应用了指定迁移的库（模拟旧版本部署）。 */
function partialEnv(uptoId) {
  const db = new DatabaseSync(':memory:');
  const dir = join(ROOT, 'migrations');
  const files = readdirSync(dir).filter((n) => n.endsWith('.sql')).sort();
  for (const file of files) {
    // 迁移 id 形如 '0001_files'，文件名形如 '0001_files.sql'
    const id = file.replace(/\.sql$/, '');
    if (id > uptoId) break;
    db.exec(readFileSync(join(dir, file), 'utf8'));
  }
  return { _db: db, DB: wrapAsD1(db) };
}

function tables(env) {
  return env._db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all().map((r) => r.name);
}

function columns(env, table) {
  try {
    return env._db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  } catch { return []; }
}

async function main() {
  // ==========================================================================
  console.log('[1] 全新空库：首次访问自动建表');
  {
    resetSchemaCache();
    const env = emptyEnv();
    check('初始无任何表', tables(env).length === 0, tables(env).join(','));

    const res = await ensureSchema(env);
    check('ensureSchema 返回 ok', res.ok === true, JSON.stringify(res));
    check('三张表全部建出',
      ['bundle_files', 'bundles', 'files'].every((t) => tables(env).includes(t)),
      tables(env).join(','));
    check(`files 表有 ${FILE_COLUMN_COUNT} 列`, columns(env, 'files').length === FILE_COLUMN_COUNT, String(columns(env, 'files').length));
    check('files 表含 is_folder', columns(env, 'files').includes('is_folder'));
    check('files 表含 file_type', columns(env, 'files').includes('file_type'));
    check(`applied 含 ${MIGRATIONS.length} 个迁移`, res.applied?.length === MIGRATIONS.length, JSON.stringify(res.applied));
  }

  // ==========================================================================
  console.log('[2] 幂等：重复调用不报错、不重复执行');
  {
    resetSchemaCache();
    const env = emptyEnv();
    const first = await ensureSchema(env);

    // 第二次：应命中 module 缓存
    const second = await ensureSchema(env);
    check('第二次 skipped=true', second.skipped === true, JSON.stringify(second));

    // 重置缓存后重新跑（模拟 isolate 重建）
    resetSchemaCache();
    const third = await ensureSchema(env);
    check('重置缓存后仍 ok', third.ok === true, JSON.stringify(third));
    check('重置缓存后 applied 为空（已执行过的不重复）',
      third.applied?.length === 0, JSON.stringify(third.applied));
    check('表数量未变（无重复建表）',
      tables(env).filter((t) => t === 'files').length === 1);
  }

  // ==========================================================================
  console.log('[3] 增量迁移：旧库自动补齐');
  {
    resetSchemaCache();
    // 只应用了 0001 —— 此时没有 is_folder 列，也没有 bundles 表
    const env = partialEnv('0001_files');
    check('初始无 bundles 表', !tables(env).includes('bundles'));
    check('初始无 is_folder 列', !columns(env, 'files').includes('is_folder'));

    const res = await ensureSchema(env);
    check('补齐成功', res.ok === true, JSON.stringify(res));
    check('bundles 表已建', tables(env).includes('bundles'));
    check('bundle_files 表已建', tables(env).includes('bundle_files'));
    check('is_folder 列已加', columns(env, 'files').includes('is_folder'));
    check('0002 与 0003 被应用',
      res.applied?.includes('0002_folder_markers') && res.applied?.includes('0003_share_bundles'),
      JSON.stringify(res.applied));
    // 0001 也会出现在 applied 里，这是**正确行为**：
    // .sql 建的库没有 schema_migrations 表，无法判断哪些跑过，于是全跑一遍。
    // 安全的前提是所有 DDL 都幂等（IF NOT EXISTS + guard），
    // 因此"多跑一次"只增加一次性开销，不产生副作用。
    check('0001 被重跑但无副作用（表结构仍正确）',
      columns(env, 'files').length === FILE_COLUMN_COUNT
        && columns(env, 'files').includes('is_folder')
        && columns(env, 'files').includes('file_type'));
  }

  // ==========================================================================
  console.log('[4] ALTER 幂等：已存在 is_folder 时不重复 ADD COLUMN');
  {
    resetSchemaCache();
    // 造一个「已有 is_folder 列，但 schema_migrations 没记录」的状态
    // —— 这是最容易踩坑的场景：guard 必须拦住重复的 ALTER
    const env = partialEnv('0002_folder_markers');
    check('前置：is_folder 已存在', columns(env, 'files').includes('is_folder'));

    // 不报错即通过（若 guard 失效，这里会抛 duplicate column name）
    const res = await ensureSchema(env);
    check('未因重复 ALTER 报错', res.ok === true, JSON.stringify(res));
    check('is_folder 仍只有一列',
      columns(env, 'files').filter((c) => c === 'is_folder').length === 1);
    check('0002 被记为已应用（applied 不含它）',
      !res.applied?.includes('0002_folder_markers'), JSON.stringify(res.applied));
  }

  // ==========================================================================
  console.log('[5] 并发去重：20 个并发只真正执行一次');
  {
    resetSchemaCache();
    const env = emptyEnv();
    const results = await Promise.all(Array.from({ length: 20 }, () => ensureSchema(env)));
    check('全部成功', results.every((r) => r.ok === true));
    // 并发时它们共享同一个 in-flight Promise，因此返回的是**同一对象引用**
    // —— 这是"只真正执行一次"的直接证据
    check('20 个并发返回同一结果对象（只执行一次）',
      results.every((r) => r === results[0]),
      `不同引用数 = ${new Set(results).size}`);
    check('表只建了一次', tables(env).filter((t) => t === 'files').length === 1);
  }

  // ==========================================================================
  console.log('[6] D1 未绑定 → disabled，不报错');
  {
    resetSchemaCache();
    const bare = { img_url: {} };
    const res = await ensureSchema(bare);
    check('返回 disabled=true', res.disabled === true, JSON.stringify(res));
    check('ok=false', res.ok === false);
  }

  // ==========================================================================
  console.log('[7] 迁移后的库能正常读写（端到端）');
  {
    resetSchemaCache();
    const env = emptyEnv();
    await ensureSchema(env);

    const { registerFileRecord, getRecordWithKey, listAllRecords } =
      await import('../functions/utils/file-record.js');
    // file-record 内部也走 metadata-d1 → 会触发 ensureSchema（已缓存）

    const ok = await registerFileRecord(env, 'r2:auto.png', {
      fileName: 'auto.png', fileSize: 123, TimeStamp: Date.now(), storageType: 'r2', r2Key: 'auto.png',
    });
    check('写入成功', ok.ok === true, JSON.stringify(ok));

    const hit = await getRecordWithKey(env, 'r2:auto.png');
    check('能读回', Boolean(hit?.record?.metadata), JSON.stringify(hit));
    check('fileName 正确', hit.record.metadata.fileName === 'auto.png');

    const all = await listAllRecords(env);
    check('列表有 1 条', all.files.length === 1, String(all.files.length));
  }

  // ==========================================================================
  console.log('[8] schema_migrations 记录完整');
  {
    resetSchemaCache();
    const env = emptyEnv();
    await ensureSchema(env);
    const rows = env._db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
    const versions = rows.map((r) => r.version);
    check(`${MIGRATIONS.length} 个版本全部记录`, versions.length === MIGRATIONS.length, versions.join(','));
    check('与 MIGRATIONS 清单一致',
      MIGRATIONS.every((m) => versions.includes(m.id)),
      `清单=${MIGRATIONS.map((m) => m.id).join(',')} 实际=${versions.join(',')}`);
  }

  // ==========================================================================
  console.log('[9] 数据层每个 async 导出都接入了 ensureSchema（防漏改）');
  {
    const fs = await import('node:fs');
    for (const file of ['metadata-d1.js', 'bundle-store.js']) {
      const src = fs.readFileSync(join(ROOT, 'functions/utils', file), 'utf8');
      // 找出所有 export async function 声明
      const decls = [...src.matchAll(/^export async function (\w+)\(/gm)].map((m) => m[1]);
      // 逐个检查：函数声明行的下一行是否是 ensureSchema 调用
      const lines = src.split('\n');
      const missing = [];
      for (let i = 0; i < lines.length; i += 1) {
        const m = lines[i].match(/^export async function (\w+)\(/);
        if (!m) continue;
        const next = (lines[i + 1] || '').trim();
        if (!next.includes('ensureSchema')) missing.push(m[1]);
      }
      check(`${file}: ${decls.length} 个 async 导出全部接入`,
        missing.length === 0,
        missing.length ? `漏了: ${missing.join(', ')}` : '');
    }
  }

  console.log('[9b] D1 目录清理首次调用先完成迁移，之后使用真实事务');
  {
    resetSchemaCache();
    const env = emptyEnv();
    const { clearFolderTreeConfirmed, upsertFolderMarker } = await import('../functions/utils/metadata-d1.js');
    const missing = await clearFolderTreeConfirmed(env, 'cold-folder', true);
    check('目录清理冷启动先建出 files 表，不存在的目录返回404',
      missing.status === 404 && tables(env).includes('files'));
    const marker = await upsertFolderMarker(env, 'cold-folder');
    check('显式目录标记写入成功', marker.ok === true);
    env._db.prepare("INSERT INTO files(id, storage, storage_key, file_name, folder_path, uploaded_at) VALUES ('cold-file','r2','fixture-object','data.bin','cold-folder/sub',1)").run();
    const result = await clearFolderTreeConfirmed(env, 'cold-folder', true);
    const rows = env._db.prepare('SELECT id, folder_path, storage_key FROM files ORDER BY id').all();
    check('实际 D1 批处理返回已确认两个变更，不影响文件载荷定位',
      result.status === 200 && result.clearedFiles === 1 && result.deletedMarkers === 1 &&
      rows.length === 1 && rows[0].id === 'cold-file' && rows[0].folder_path === null &&
      rows[0].storage_key === 'fixture-object');
  }

  console.log('[10] schemaStatus 只读体检');
  {
    // 10a 空库：表都不存在、迁移全缺、healthy=false
    const blank = emptyEnv();
    const s0 = await schemaStatus(blank);
    check('[10a] 空库 enabled=true', s0.enabled === true);
    check('[10a] 空库 healthy=false', s0.healthy === false);
    check('[10a] 空库 missing 列出全部迁移',
      s0.missing.length === MIGRATIONS.length, `missing=${s0.missing}`);
    check('[10a] 空库所有表都标记为不存在',
      TABLES.every((t) => s0.tables[t] === false), JSON.stringify(s0.tables));
    check('[10a] 空库不写任何东西（仍是空库）',
      blank._db.prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'"
      ).get().n === 0);

    // 10b 迁移后：健康
    resetSchemaCache();
    const ready = emptyEnv();
    await ensureSchema(ready);
    // 造一点数据，确认 counts 有值
    ready._db.prepare(
      `INSERT INTO files (id, storage, file_name, file_size, uploaded_at)
       VALUES ('f1','r2','a.png',10,1)`
    ).run();
    const s1 = await schemaStatus(ready);
    check('[10b] 迁移后 healthy=true', s1.healthy === true, JSON.stringify(s1));
    check('[10b] missing 为空', s1.missing.length === 0);
    check('[10b] applied 记录齐全', s1.applied.length === MIGRATIONS.length);
    check('[10b] files 行数 = 1', s1.counts?.files === 1, JSON.stringify(s1.counts));
    check('[10b] schema_migrations 也被统计', s1.counts?.schema_migrations === MIGRATIONS.length, String(s1.counts?.schema_migrations));
    check('[10b] is_folder 列存在', s1.columns['files.is_folder'] === true);

    // 10c counts=0 时跳过统计
    const s2 = await schemaStatus(ready, { counts: false });
    check('[10c] counts=0 时不统计行数', s2.counts === null);
    check('[10c] counts=0 仍判定健康', s2.healthy === true);

    // 10d D1 未绑定
    const s3 = await schemaStatus({});
    check('[10d] 未绑定 → enabled=false', s3.enabled === false);
    check('[10d] 未绑定 → healthy=false', s3.healthy === false);
    check('[10d] 未绑定给出人类可读原因', typeof s3.reason === 'string' && s3.reason.length > 0);

    // 10e 缺列能被检出（healthy=false 而不是静默降级）
    const broken = new DatabaseSync(':memory:');
    broken.exec('CREATE TABLE files (id TEXT PRIMARY KEY, file_name TEXT)');
    const s4 = await schemaStatus({ DB: wrapAsD1(broken) });
    check('[10e] 缺 is_folder 列 → 该列标记 false', s4.columns['files.is_folder'] === false);
    check('[10e] 缺列导致 healthy=false', s4.healthy === false);

    // 10f TABLES 从 DDL 自动提取，不手工维护
    check('[10f] TABLES 含 files/bundles/bundle_files',
      ['files', 'bundles', 'bundle_files'].every((t) => TABLES.includes(t)),
      TABLES.join(','));
  }

  console.log('[11] /api/admin/db-status 端点冒烟');
  {
    const { onRequest } = await import('../functions/api/admin/db-status.js');

    const call = async (env, search = '', method = 'GET', headers) => {
      const res = await onRequest({
        request: new Request(`https://example.test/api/admin/db-status${search}`, { method, headers }),
        env,
      });
      return { status: res.status, body: await res.json() };
    };

    // 11a 未绑定 D1
    const a = await call({});
    check('[11a] 200', a.status === 200);
    check('[11a] d1.enabled=false', a.body.d1?.enabled === false);
    check('[11a] verdict 提示未绑定',
      typeof a.body.verdict === 'string' && a.body.verdict.includes('未绑定'),
      a.body.verdict);

    // 11b 空库：给出"迁移未跑完"的结论
    const blank = { ...emptyEnv(), img_url: { async get() { return null; }, list() {}, put() {} } };
    const b = await call(blank);
    check('[11b] verdict 指明缺哪些迁移',
      b.body.verdict.includes('迁移未跑完'), b.body.verdict);
    check('[11b] 未带 apply 不建表（只读）',
      blank._db.prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'"
      ).get().n === 0);

    // 11c 旧的 GET 仍不写入，只有显式、同源 JSON POST 才建表
    resetSchemaCache();
    const fresh = { ...emptyEnv(), img_url: blank.img_url };
    const oldGet = await call(fresh, '?apply=1', 'GET');
    check('[11c] 旧 GET apply 返回 405 且不写入', oldGet.status === 405 && tables(fresh).length === 0);
    const crossed = await call(fresh, '?apply=1', 'POST', {
      'Content-Type': 'application/json', Origin: 'https://unrelated.example.test',
    });
    check('[11c] 拒绝跨站 apply', crossed.status === 403 && tables(fresh).length === 0);
    const malformed = await call(fresh, '?apply=1', 'POST');
    check('[11c] 拒绝非 JSON apply', malformed.status === 415 && tables(fresh).length === 0);
    const c = await call(fresh, '?apply=1', 'POST', {
      'Content-Type': 'application/json', Origin: 'https://example.test',
    });
    check('[11c] apply 后 healthy=true', c.body.d1?.healthy === true, JSON.stringify(c.body.d1));
    check('[11c] appliedNow 列出本次执行的迁移',
      Array.isArray(c.body.migrations?.appliedNow) && c.body.migrations.appliedNow.length === MIGRATIONS.length,
      JSON.stringify(c.body.migrations));
    check('[11c] verdict 为已就绪', c.body.verdict.includes('已就绪'), c.body.verdict);

    // A readable empty table is zero. A failed count/PRAGMA is unknown,
    // not zero or a proven absent column; exercise the read-only HTTP path.
    const partialRead = { DB: { prepare(sql) {
      if (sql === 'PRAGMA table_info(files)' || sql === 'SELECT COUNT(*) AS n FROM files') {
        throw new Error('fixture read unavailable');
      }
      return fresh.DB.prepare(sql);
    } } };
    const sampled = (await call(partialRead)).body.d1;
    check('[11c] 列探测失败是 null，不是确认缺列的 false',
      sampled.healthy === false && sampled.tables.files === true && sampled.columns['files.is_folder'] === null);
    check('[11c] 计数不可读是 null；实际空表仍是 0',
      sampled.counts.files === null && sampled.counts.upload_parts === 0);

    // 11d 方法限制
    const d = await call({}, '', 'POST');
    check('[11d] 非 GET 返回 405', d.status === 405);

    // 11e 不泄露业务数据：响应里不含文件名/路径
    resetSchemaCache();
    const withData = emptyEnv();
    await ensureSchema(withData);
    withData._db.prepare(
      `INSERT INTO files (id, storage, file_name, file_size, uploaded_at, folder_path)
       VALUES ('f1','r2','secret.png',10,1,'/private')`
    ).run();
    const e = await call(withData);
    const dump = JSON.stringify(e.body);
    check('[11e] 不泄露文件名', !dump.includes('secret.png'), dump.slice(0, 200));
    check('[11e] 不泄露目录路径', !dump.includes('/private'));
  }

  console.log('[12] 独立 D1、读探针失败及 0037 修复');
  {
    const one = emptyEnv(), two = emptyEnv();
    const [a, b] = await Promise.all([ensureSchema(one), ensureSchema(two)]);
    check('[12a] 两个独立数据库均执行迁移', a.ok && b.ok && a !== b &&
      tables(one).includes('collect_preferences') && tables(two).includes('collect_preferences'));
    const older = partialEnv('0001_files');
    const prepare = older.DB.prepare;
    let once = true;
    older.DB.prepare = sql => {
      const statement = prepare(sql);
      if (once && /PRAGMA table_info\(files\)/i.test(sql)) {
        statement.all = async () => { once = false; return { success: false }; };
      }
      return statement;
    };
    const failed = await ensureSchema(older);
    const mark = older._db.prepare('SELECT applied_at FROM schema_migrations WHERE version = ?');
    check('[12b] 列探针失败不记录 0002', !failed.ok && !mark.get('0002_folder_markers'));
    check('[12b] 同绑定的下一次调用恢复迁移', (await ensureSchema(older)).ok && Boolean(mark.get('0002_folder_markers')));

    const partial = partialEnv('0036_file_request_multipart');
    partial._db.exec(`
      INSERT INTO collect_links(id,token_hash,title,folder_path,expires_at,created_at,max_files,max_file_bytes,max_total_bytes)
        VALUES('col-1','fixture-hash','fixture','inbox',9000000000000,1,10,100,1000);
      INSERT INTO collect_entries(id,link_id,retry_key,name,bytes,object_key,created_at,state)
        VALUES('entry-1','col-1','retry-1','fixture.bin',2,'synthetic-fixture-key',1,'mp_open');
      INSERT INTO collect_multipart(entry_id,upload_id,touched_at) VALUES('entry-1','fixture-upload',1);
      INSERT INTO collect_multipart_parts(entry_id,number,attempt,bytes,sha256,etag)
        VALUES('entry-1',1,1,2,'saved-sha','saved-etag');
      ALTER TABLE collect_links ADD COLUMN backend TEXT NOT NULL DEFAULT 'r2';
      ALTER TABLE collect_multipart_parts ADD COLUMN telegram_status TEXT;
      CREATE TABLE schema_migrations(version TEXT PRIMARY KEY, applied_at INTEGER);
      INSERT INTO schema_migrations VALUES('0037_file_request_telegram',321);
    `);
    const before = await schemaStatus(partial, { counts: false });
    check('[12c] 标记存在但收件结构缺损时不健康', before.missing.every(m => !m.startsWith('0037')) &&
      !before.healthy && before.columns['collect_multipart_parts.telegram_file_id'] === false);
    const repaired = await ensureSchema(partial);
    const after = await schemaStatus(partial, { counts: false });
    const link = partial._db.prepare('SELECT backend, telegram_bot_id FROM collect_links').get();
    const part = partial._db.prepare('SELECT sha256, etag, telegram_cleanup_after FROM collect_multipart_parts').get();
    check('[12c] 0037 只补缺失字段，不重写既有 R2 回执', repaired.ok && after.healthy && link.backend === 'r2' &&
      link.telegram_bot_id === null && part.sha256 === 'saved-sha' && part.etag === 'saved-etag' && part.telegram_cleanup_after === 0);
    check('[12c] 修复不覆盖已有版本记账时间', partial._db.prepare(
      "SELECT applied_at FROM schema_migrations WHERE version = '0037_file_request_telegram'").get()?.applied_at === 321);
    const originalPreference = partial._db.prepare("INSERT INTO collect_preferences(singleton,backend) VALUES(1,'telegram')");
    originalPreference.run();
    await ensureSchema(partial, { force: true });
    check('[12c] 完整结构再次检查不覆盖现有 Telegram 设置',
      partial._db.prepare('SELECT backend FROM collect_preferences').get()?.backend === 'telegram');

    const drifted = partialEnv('0036_file_request_multipart');
    drifted._db.exec("ALTER TABLE collect_links ADD COLUMN backend TEXT NOT NULL DEFAULT 'telegram'");
    const invalid = await ensureSchema(drifted);
    check('[12d] 原有列默认值不匹配时停止，不记录 0037',
      !invalid.ok && /collect_links.backend/.test(invalid.error) &&
      !drifted._db.prepare("SELECT 1 FROM schema_migrations WHERE version = '0037_file_request_telegram'").get());

    const lostBatch = partialEnv('0036_file_request_multipart');
    const batch = lostBatch.DB.batch;
    const prepareBatch = lostBatch.DB.prepare;
    lostBatch.DB.prepare = sql => Object.assign(prepareBatch(sql), { sql });
    lostBatch.DB.batch = async statements => {
      if (statements.some(statement => /ADD COLUMN backend TEXT/i.test(statement.sql || ''))) {
        return statements.map(() => ({ success: false }));
      }
      return batch(statements);
    };
    const rejected = await ensureSchema(lostBatch);
    check('[12e] D1 显式返回失败的批次不会缓存就绪或记录 0037', !rejected.ok && /0037/.test(rejected.error) &&
      !lostBatch._db.prepare("SELECT 1 FROM schema_migrations WHERE version = '0037_file_request_telegram'").get() &&
      !columns(lostBatch, 'collect_links').includes('backend'));
    lostBatch.DB.batch = batch;
    check('[12e] 批次失败后恢复运行', (await ensureSchema(lostBatch)).ok);

    const triggerDb = emptyEnv();
    await ensureSchema(triggerDb);
    triggerDb._db.exec(`
      DROP TRIGGER collect_folder_changed;
      CREATE TRIGGER collect_folder_changed AFTER UPDATE ON files BEGIN SELECT 1; END;
    `);
    const triggerStatus = await schemaStatus(triggerDb, { counts: false });
    check('[12f] 同名空触发器不算结构健康', !triggerStatus.healthy &&
      triggerStatus.objects.collect_folder_changed === false && !(await ensureSchema(triggerDb)).ok);
    for (const env of [one, two, older, partial, drifted, lostBatch, triggerDb]) env._db.close();
  }

  console.log('[13] 管理中间件 + GET 实际入口也不触发写入');
  {
    const { onRequest: handler } = await import('../functions/api/admin/db-status.js');
    const { onRequest: middleware } = await import('../functions/api/admin/_middleware.js');
    const { createSession } = await import('../functions/utils/auth-sessions.js');
    const prior = partialEnv('0036_file_request_multipart');
    const env = { ...prior, BASIC_USER: 'schema-test', BASIC_PASS: 'synthetic-only', img_url: {
      async get() { return null; }, list() {}, put() { throw new Error('unexpected KV write'); },
    } };
    const full = { ...emptyEnv(), BASIC_USER: env.BASIC_USER, BASIC_PASS: env.BASIC_PASS, img_url: env.img_url };
    const token = await createSession(full.BASIC_USER, full, new Request('https://example.test'), { durationMs: 60_000 });
    const row = full._db.prepare('SELECT * FROM auth_sessions').get();
    const fields = Object.keys(row);
    env._db.prepare(`INSERT INTO auth_sessions(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`)
      .run(...Object.values(row));
    const request = new Request('https://example.test/api/admin/db-status?counts=0', {
      headers: { Cookie: 'k_vault_session=' + token },
    });
    const context = { request, env, next: () => handler({ request, env }) };
    const response = await middleware(context);
    const payload = await response.json();
    check('[13] 原有 session 可读诊断，不改旧数据库', response.status === 200 && payload.d1?.healthy === false &&
      payload.upgrade?.phase === 'unavailable' && !tables(prior).includes('collect_preferences') &&
      !tables(prior).includes('schema_migrations'));
    const basic = 'Basic ' + btoa(`${env.BASIC_USER}:${env.BASIC_PASS}`);
    const old = { ...partialEnv('0001_files'), BASIC_USER: env.BASIC_USER, BASIC_PASS: env.BASIC_PASS, img_url: env.img_url };
    const read = new Request('https://example.test/api/admin/db-status?counts=0', {
      headers: { Authorization: basic },
    });
    const recovery = await middleware({ request: read, env: old, next: () => handler({ request: read, env: old }) });
    check('[13] 缺少 session 表时 Basic 仍可诊断且不改库', recovery.status === 200 &&
      (await recovery.json()).d1?.healthy === false && !tables(old).includes('schema_migrations'));
    const post = new Request('https://example.test/api/admin/db-status?apply=1&counts=0', {
      method: 'POST', headers: { Authorization: basic, 'Content-Type': 'application/json' },
    });
    const apply = await middleware({ request: post, env: old, next: () => handler({ request: post, env: old }) });
    const applied = await apply.json();
    check('[13] Basic 恢复入口只修表，不自动接管', apply.status === 200 && applied.d1?.healthy === true &&
      applied.upgrade?.phase === 'idle' && !old._db.prepare('SELECT 1 FROM deployment_d1_upgrade').get());
    for (const database of [full, prior, old]) database._db.close();
  }

  console.log('[14] 旧影像展来源迁移、失败重试与保留');
  {
    const {onRequestGet: publicShow} = await import('../functions/api/show.js');
    const {onRequestGet: managedShow} = await import('../functions/api/manage/show.js');
    const old = partialEnv('0038_staged_upload_sessions');
    old._db.exec(`
      INSERT INTO files(id,kv_key,storage,file_name,file_size,uploaded_at) VALUES('art.jpg','r2:art.jpg','r2','当前图片.jpg',128,123);
      INSERT INTO show_entries(file_key,published_at,title,caption,tag) VALUES('r2:art.jpg',123,'名称','说明','标签');
      INSERT INTO show_entries(file_key,published_at,title) VALUES('r2:old.jpg',122,'旧展品');
    `);
    let legacyReads = 0;
    const env = {...old,img_url:{getWithMetadata:async () => {legacyReads++;return {metadata:{fileName:'旧图片.jpg'}};}}};
    const get = () => publicShow({env,request:new Request('https://example.test/api/show')});
    const {batch,prepare} = env.DB;
    env.DB.prepare = sql => Object.assign(prepare(sql),{sql});
    env.DB.batch = async list => list.some(s => s.sql?.includes('show_source_deleted')) ?
      list.map(() => ({success:false})) : batch(list);
    check('[14a] 生命周期规则未齐时停止展示', (await get()).status === 503 &&
      !old._db.prepare("SELECT 1 FROM schema_migrations WHERE version='0040_show_source_lifecycle'").get());
    env.DB.batch = batch;
    const response = await get();
    check('[14b] 重试可恢复，不按同键或同时间自动公开', response.status === 200 && !(await response.json()).items.length && !legacyReads);
    const managed = await managedShow({env,request:new Request('https://example.test/api/manage/show')});
    const {items} = await managed.json();
    check('[14c] 管理端保留旧文案，仅提供合格 D1 候选',items.length === 2 && items.every(i => i.sourcePending && !i.src) &&
      !items[0].candidate && items[1].candidate?.fileName === '当前图片.jpg' && items[1].title === '名称' &&
      items[1].caption === '说明' && items[1].tag === '标签' && !legacyReads);
    const forced = await ensureSchema(env,{force:true});
    check('[14d] 重复迁移不重绑、不删除',forced.ok && !forced.applied.length &&
      old._db.prepare('SELECT COUNT(*) AS n FROM show_entries WHERE source_ref IS NULL').get().n === 2 &&
      old._db.prepare('SELECT COUNT(*) AS n FROM files').get().n === 1);
    old._db.exec('DROP TRIGGER show_source_deleted');
    const status = await schemaStatus(env, {counts:false});
    check('[14e] 只恢复版本号而缺少来源触发器时停止展示', !status.healthy &&
      status.objects.show_source_deleted === false && (await get()).status === 503 && !legacyReads);
    old._db.close();
  }

  console.log('[15] 手动恢复 SQL 与运行时迁移清单一致');
  {
    const files = migrationFiles();
    const ids = files.map(file => basename(file, '.sql'));
    const expectedIds = MIGRATIONS.map(m => m.id);
    check('[15a] 迁移文件和顺序与运行时一致', isDeepStrictEqual(ids, expectedIds),
      `缺少：${expectedIds.filter(id => !ids.includes(id)).join(', ') || '无'}；` +
      `多余：${ids.filter(id => !expectedIds.includes(id)).join(', ') || '无'}。也请核对清单顺序。`);
    const runtime = new Map(MIGRATIONS.map(m => [m.id, m.statements]));
    const stale = files.filter(file => {
      const statements = runtime.get(basename(file, '.sql'));
      return statements && !isDeepStrictEqual(migrationSqlTokens(readFileSync(file, 'utf8')),
        migrationSqlTokens(statements.map(sql => sql + ';').join('\n')));
    });
    check('[15b] 每份 SQL 的语句及顺序与运行时一致', !stale.length,
      `请运行 npm run d1:migrations 并核对：${stale.map(file => basename(file)).join(', ')}`);
  }

  console.log('[16] 本地 SQL 生成器预检失败时不写任何迁移文件');
  {
    const fixture = mkdtempSync(join(tmpdir(), 'kvault-migration-generator-'));
    try {
      mkdirSync(join(fixture, 'scripts'));
      mkdirSync(join(fixture, 'functions', 'utils'), { recursive: true });
      const generator = join(fixture, 'scripts', 'gen-migrations.py');
      copyFileSync(join(ROOT, 'scripts', 'gen-migrations.py'), generator);
      const schema = join(fixture, 'functions', 'utils', 'schema.js');
      const target = join(fixture, 'migrations');
      const fixtureSource = (first, second, secondId = '0002_fixture') => [
        'const M0001_FIXTURE = [', first, '];',
        'const M0002_FIXTURE = [', second, '];',
        'export const MIGRATIONS = [',
        "  { id: '0001_fixture', statements: M0001_FIXTURE },",
        `  { id: '${secondId}', statements: M0002_FIXTURE },`,
        '];', '',
      ].join('\n');
      const runGenerator = () => spawnSync('python3', [generator], { cwd: fixture, encoding: 'utf8' });
      const snapshot = () => Object.fromEntries(readdirSync(target).sort()
        .map(name => [name, readFileSync(join(target, name), 'utf8')]));
      writeFileSync(schema, fixtureSource('  `CREATE TABLE old_first(id INTEGER)`,',
        '  `CREATE TABLE old_second(id INTEGER)`,'));
      const valid = runGenerator();
      check('[16a] 正常生成两份 SQL', valid.status === 0 &&
        readdirSync(target).sort().join(',') === '0001_fixture.sql,0002_fixture.sql');
      const before = snapshot();
      check('[16b] 正常生成保留实际 SQL', before['0001_fixture.sql'].includes('CREATE TABLE old_first(id INTEGER);') &&
        before['0002_fixture.sql'].includes('CREATE TABLE old_second(id INTEGER);'));

      // JS 运行时接受普通字符串，但生成器约定 SQL 模板字符串。不能跳过并报告成功。
      writeFileSync(schema, fixtureSource('  `CREATE TABLE changed_first(id INTEGER)`,',
        "  'CREATE TABLE changed_second(id INTEGER)',"));
      const fixtureRuntime = await import(pathToFileURL(schema).href);
      check('[16c] 不支持的生成格式仍是有效运行时迁移',
        fixtureRuntime.MIGRATIONS.length === 2 && fixtureRuntime.MIGRATIONS[1].statements[0] === 'CREATE TABLE changed_second(id INTEGER)');
      const invalid = runGenerator();
      check('[16d] 生成器明确报未解析的迁移和常量', invalid.status === 1 &&
        invalid.stderr.includes('0002_fixture') && invalid.stderr.includes('M0002_FIXTURE'),
        `退出码 ${invalid.status}；${(invalid.stderr || invalid.stdout).trim()}`);
      check('[16e] 生成失败前未改任何文件', isDeepStrictEqual(snapshot(), before));

      writeFileSync(schema, fixtureSource('  `CREATE TABLE changed_first(id INTEGER)`,',
        '  `CREATE TABLE changed_second(id INTEGER)`,', '0001_fixture'));
      const duplicate = runGenerator();
      check('[16f] 重复迁移 ID 不允许覆盖同一输出文件', duplicate.status === 1 &&
        duplicate.stderr.includes('0001_fixture') && isDeepStrictEqual(snapshot(), before));

      writeFileSync(schema, fixtureSource('  `CREATE TABLE changed_first(id INTEGER)`,',
        '  `CREATE TABLE changed_second(id INTEGER)`,').replace("id: '0002_fixture'", 'id: "0002_fixture"'));
      const unmapped = runGenerator();
      check('[16g] 未解析的 ID 映射不允许静默遗漏', unmapped.status === 1 &&
        unmapped.stderr.includes('0002_fixture') && isDeepStrictEqual(snapshot(), before));

      // 同一 statements 数组里混用模板字符串和普通字符串时，不能只留下模板那条。
      writeFileSync(schema, fixtureSource('  `CREATE TABLE changed_first(id INTEGER)`,',
        "  `CREATE TABLE kept_second(id INTEGER)`,\n  'CREATE TABLE dropped_second(id INTEGER)',"));
      const mixed = runGenerator();
      check('[16h] statements 数组混用普通字符串明确报错且不改文件', mixed.status === 1 &&
        mixed.stderr.includes('0002_fixture') && mixed.stderr.includes('M0002_FIXTURE') &&
        isDeepStrictEqual(snapshot(), before),
        `退出码 ${mixed.status}；${(mixed.stderr || mixed.stdout).trim()}`);

      writeFileSync(schema, fixtureSource('  `CREATE TABLE changed_first(id INTEGER)`,',
        '  `CREATE TABLE changed_second(id INTEGER)`,').replace("id: '0002_fixture'", 'id: `0002_fixture`'));
      const templateId = runGenerator();
      check('[16i] 模板字符串迁移 ID 不允许静默遗漏', templateId.status === 1 &&
        templateId.stderr.includes('0002_fixture') && isDeepStrictEqual(snapshot(), before),
        `退出码 ${templateId.status}；${(templateId.stderr || templateId.stdout).trim()}`);

      writeFileSync(schema, fixtureSource('  `CREATE TABLE order_first(id INTEGER)`,',
        '  `CREATE TABLE order_second(id INTEGER)`,')
        .replace("{ id: '0002_fixture', statements: M0002_FIXTURE },",
          '{ statements: M0002_FIXTURE, id: \'0002_fixture\' },'));
      const reordered = runGenerator();
      check('[16j] statements 写在 id 前仍完整生成两条迁移', reordered.status === 0 &&
        readFileSync(join(target, '0001_fixture.sql'), 'utf8').includes('CREATE TABLE order_first(id INTEGER);') &&
        readFileSync(join(target, '0002_fixture.sql'), 'utf8').includes('CREATE TABLE order_second(id INTEGER);'),
        `退出码 ${reordered.status}；${(reordered.stderr || reordered.stdout).trim()}`);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }

  console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('测试异常:', error);
  process.exit(1);
});
