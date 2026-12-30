/**
 * Step 6 测试：合集分享 (share-bundle.js) 迁到 D1。
 *
 * 覆盖：
 *   [A] readBundle / writeBundle：快照型 round-trip，形状与 KV 版一致
 *   [B] 实时型（folder）合集：folderPath / includeSubfolders 正确持久化
 *   [C] 空壳判定：快照型无成员视为无效（与 KV 版语义对齐）
 *   [D] 成员顺序稳定（position 保序，含重复提交）
 *   [E] incrementBundleCount：原子自增（并发不丢）
 *   [F] isSlugTaken：合集与单文件分享的命名空间共享
 *   [G] listBundleRecords：一次取回全部合集 + 成员（无 N+1）
 *   [H] deleteBundleRecord：连同成员一并清理
 *   [I] listRecordsInFolder：目录成员过滤（根目录 / 精确 / 递归）
 *   [J] D1 未绑定 → 全部 disabled
 *
 * 运行：node scripts/test-bundles.mjs
 */

import {
  readBundleRecord,
  writeBundleRecord,
  deleteBundleRecord,
  listBundleRecords,
  isSlugTaken,
} from '../functions/utils/bundle-store.js';
import { listRecordsInFolder, listAuthoritativeFolderSnapshotKeys } from '../functions/utils/file-record.js';
import {
  buildBundleSlug,
  readBundle,
  writeBundle,
  deleteBundle,
  isBundleSlugAvailable,
  listFolderMembersLive,
  listAllBundles,
} from '../functions/utils/share-bundle.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as readShareInfo } from '../functions/api/share-info.js';
import { parseBundleMember, resolveBundleMember } from '../functions/utils/bundle-member.js';
import { onRequest as manageBundle } from '../functions/api/manage/share-bundle.js';
import { ensureSchema } from '../functions/utils/schema.js';
import { onRequest as rootMiddleware } from '../functions/_middleware.js';
import { onRequest as listManagementBundles } from '../functions/api/manage/share-bundles.js';
import { onRequest as manageMiddleware } from '../functions/api/manage/_middleware.js';
import { invalidateFileList } from '../functions/utils/file-list.js';
import { recordD1Authority, requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { createFixture, fixtures } from './bundle-member-fixture.mjs';

let pass = 0;
let fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

/** 造一个假 KV（供 D1 路径下的"KV 镜像写入"调用不报错）。 */
function makeKV() {
  const m = new Map();
  return {
    _map: m,
    async put(k, v, o) { m.set(k, { value: v, metadata: o?.metadata }); },
    async get(k) { const e = m.get(k); return e ? e.value : null; },
    async getWithMetadata(k) { const e = m.get(k); return e ? { value: e.value, metadata: e.metadata } : null; },
    async delete(k) { m.delete(k); },
    async list({ prefix = '', limit = 1000 } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit)
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function makeEnv() {
  const env = makeMigratedEnv();
  env.img_url = makeKV();
  return env;
}

function seedFile(env, { id, folder = null, name = 'f.png' }) {
  env._db.prepare(
    `INSERT INTO files (id, kv_key, is_folder, storage, storage_key, file_name,
       file_size, folder_path, uploaded_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(id, `r2:${id}`, 0, 'r2', id, name, 100, folder, 1000);
}

// The new snapshot query is executed by SQLite, including its real COUNT and
// ORDER/LIMIT. The shared fixture now models the normal all() success
// receipt; only the targeted fault injector may replace that receipt.
async function makeSnapshotEnv({ authoritative = true, force = false } = {}) {
  invalidateFileList();
  const env = makeEnv();
  // These fixtures isolate snapshot/membership routing, not signing-key setup.
  // Explicit local signing keeps that independent of the key initializer's
  // stricter fresh-identity requirement (including the post-admission marker test).
  env.FILE_URL_SECRET = 'synthetic-explicit-bundle-key';
  if (force) env.KVAULT_REQUIRE_D1 = '1';
  else if (authoritative) {
    env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,?,'{}',1)")
      .run('snapshot-fixture');
    const get = env.img_url.get.bind(env.img_url);
    env.img_url.get = async (key, type) => {
      const value = await get(key);
      return type === 'json' && typeof value === 'string' ? JSON.parse(value) : value;
    };
    await env.img_url.put('config:d1-migration', 'snapshot-fixture');
    await recordD1Authority(env, 'snapshot-fixture');
    await env.img_url.delete('config:d1-migration');
    await requireOperationalD1(env);
  }
  const trace = { lists: 0, queries: [], fault: null };
  env.img_url.list = async ({ prefix = '', limit = 1000 } = {}) => {
    trace.lists += 1;
    const keys = [...env.img_url._map].filter(([name]) => name.startsWith(prefix))
      .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .slice(0, limit).map(([name, entry]) => ({ name, metadata: entry.metadata }));
    return { keys, list_complete: true };
  };
  const db = env.DB;
  env.DB = {
    ...db,
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes('snapshot_total')) return stmt;
      return {
        bind(...args) {
          const bound = stmt.bind(...args);
          return {
            async all() {
              const response = await bound.all();
              trace.queries.push({ sql, args, rows: response.results.length });
              return trace.fault ? trace.fault(response) : response;
            },
          };
        },
      };
    },
  };
  return { env, trace };
}

async function snapshot(env, options = {}) {
  const response = await manageBundle({
    env,
    request: new Request('https://local.test/api/manage/share-bundle', {
      method: 'POST',
      body: JSON.stringify({ slug: 'snapshot', live: false, folderPath: '', ...options }),
    }),
  });
  return { response, body: await response.json() };
}

function persistedSnapshot(env, slug = 'snapshot') {
  return env._db.prepare(
    'SELECT file_id FROM bundle_files WHERE bundle_slug = ? ORDER BY position'
  ).all(slug).map(row => row.file_id);
}

async function checkFolderSnapshots() {
  console.log('[L] 权威 D1 目录快照：真实成员、完整计数、固定顺序和明确失败');
  const folder = 'A%_中';
  {
    const { env, trace } = await makeSnapshotEnv();
    seedFile(env, { id: 'z', folder, name: 'local.png' });
    seedFile(env, { id: 'a', folder: folder + '/子' });
    seedFile(env, { id: 'fallback', folder });
    env._db.prepare("UPDATE files SET kv_key = '' WHERE id = 'fallback'").run();
    seedFile(env, { id: 'null-key', folder });
    env._db.prepare("UPDATE files SET kv_key = NULL WHERE id = 'null-key'").run();
    seedFile(env, { id: 'moved', folder: 'elsewhere' });
    seedFile(env, { id: 'trashed', folder });
    env._db.prepare("UPDATE files SET trashed_at = 1000 WHERE id = 'trashed'").run();
    seedFile(env, { id: 'folder-marker', folder });
    env._db.prepare("UPDATE files SET is_folder = 1 WHERE id = 'folder-marker'").run();
    seedFile(env, { id: 'unnamed', folder, name: '' });
    for (const [id, fp] of [
      ['case', 'a%_中/子'], ['wildcards', 'AXY中/子'], ['sibling', folder + '0/子'],
      ['case-exact', 'a%_中'], ['unicode', 'A%_中间/子'],
      ['root-null', null], ['root-empty', ''],
    ]) seedFile(env, { id, folder: fp });

    for (const key of ['r2:moved', 'r2:trashed', 'r2:old-only']) {
      await env.img_url.put(key, '', { metadata: { fileName: key, TimeStamp: 1000, folderPath: folder } });
    }
    const expected = ['fallback', 'null-key', 'r2:a', 'r2:z'];
    const created = await snapshot(env, { folderPath: folder, includeSubfolders: true });
    check('D1-only 完整成员不漏选，陈旧 KV、回收站、相邻树和标记不入合集',
      created.response.status === 200 && created.body.fileIds?.join(',') === expected.join(',') &&
      created.body.scanned === 4 && created.body.fileCount === 4 && created.body.accepted === 4 &&
      created.body.type === 'files' && created.body.live === false && created.body.capped === false &&
      persistedSnapshot(env).join(',') === expected.join(','));
    check('单一 D1 目录快照读取、权威路径零 KV LIST',
      trace.queries.length === 1 && trace.queries[0].rows === 4 && trace.lists === 0);
    const exact = await snapshot(env, { slug: 'exact', folderPath: folder });
    check('非递归仅选本目录，保留实际 key 与裸 ID fallback',
      exact.response.status === 200 && exact.body.fileIds?.join(',') === 'fallback,null-key,r2:z');
    const root = await snapshot(env, { slug: 'root', folderPath: '' });
    check('根目录同时匹配 NULL 和空串，不包括子目录',
      root.response.status === 200 && root.body.fileIds?.join(',') === 'r2:root-empty,r2:root-null');
    const all = await snapshot(env, { slug: 'all', includeSubfolders: true });
    check('根目录递归包含全部活跃文件，不含隐藏标记和回收站',
      all.response.status === 200 && all.body.fileCount === 12 && !all.body.fileIds?.includes('r2:trashed'));
    const empty = await snapshot(env, { slug: 'empty', folderPath: 'no-such-folder' });
    check('明确空快照仍返回400且不创建；实时空目录仍允许分享',
      empty.response.status === 400 && empty.body.error === 'VALIDATION_FAILED' &&
      persistedSnapshot(env, 'empty').length === 0 &&
      env._db.prepare("SELECT COUNT(*) AS n FROM bundles WHERE slug = 'empty'").get().n === 0 &&
      (await snapshot(env, { slug: 'empty-live', folderPath: 'no-such-folder', live: true })).response.status === 200);
    seedFile(env, { id: 'later', folder });
    env._db.prepare("UPDATE files SET folder_path = 'elsewhere' WHERE id = 'z'").run();
    const read = await readShareInfo({ env, request: new Request('https://local.test/api/share-info?b=snapshot') });
    const readBody = await read.json();
    const saved = await readBundle(env, 'snapshot');
    const targets = readBody.files.map(row => parseBundleMember(row.fileUrl.slice('/file/'.length)));
    const resolved = await Promise.all(targets.map(target => target && resolveBundleMember(env, saved, target)));
    check('公开分享读取保持原 fileIds 顺序和实际成员定位，仅下发合集作用域地址',
      read.status === 200 && readBody.expectedCount === 4 && readBody.files.length === 4 &&
      targets.every((target, index) => target?.slug === 'snapshot' && target.kind === 's' && target.index === index) &&
      resolved.every(hit => hit?.record?.metadata) &&
      resolved.map(hit => hit?.kvKey).join(',') === expected.join(',') &&
      readBody.files.every((row, index) => !row.fileUrl.includes(encodeURIComponent(expected[index]))));
    check('创建后成员固定，目录后续变化不改已保存的快照',
      persistedSnapshot(env).join(',') === expected.join(','));
    for (const id of ['😁', 'z-e', '\uE000', 'A-e']) seedFile(env, { id, folder: 'key-order' });
    const ordered = await snapshot(env, { slug: 'key-order', folderPath: 'key-order' });
    check('非 ASCII key 按旧 KV 字节字典序（非 JS UTF-16 顺序）',
      ordered.response.status === 200 && ordered.body.fileIds?.join(',') === ['r2:A-e','r2:z-e','r2:\uE000','r2:😁'].join(','));
    env._db.close();
  }
  {
    const { env, trace } = await makeSnapshotEnv({ force: true });
    for (let i = 0; i < 100; i++) seedFile(env, { id: 'cap' + String(i).padStart(3, '0') });
    const boundary = await snapshot(env);
    check('恰好100个可创建，响应与持久化均完整',
      boundary.response.status === 200 && boundary.body.fileCount === 100 &&
      persistedSnapshot(env).length === 100 && trace.queries[0]?.rows === 100);
    for (let i = 100; i < 137; i++) seedFile(env, { id: 'cap' + String(i).padStart(3, '0') });
    const excess = await snapshot(env, { slug: 'too-many' });
    check('137个明确拒绝、报告实际总数（不是101），不会截断到100或写入新合集',
      excess.response.status === 400 && excess.body.messages?.[0]?.includes('137') &&
      trace.queries[1]?.rows <= 100 && env._db.prepare("SELECT COUNT(*) AS n FROM bundles WHERE slug = 'too-many'").get().n === 0);
    check('超过上限的更新不会替换原快照',
      (await snapshot(env, { action: 'update' })).response.status === 400 &&
      persistedSnapshot(env).length === 100 && trace.lists === 0);
    env._db.close();
  }
  {
    const { env, trace } = await makeSnapshotEnv();
    seedFile(env, { id: 'one', folder: 'docs' });
    seedFile(env, { id: 'two', folder: 'docs' });
    await writeBundle(env, { slug: 'snapshot', fileIds: ['old-member'] });
    for (const [label, fault] of [
      ['D1异常', () => { throw new Error('fixture query unavailable'); }],
      ['否定回执', r => ({ ...r, success: false })],
      ['缺成功标记', r => ({ results: r.results })],
      ['畸形成功标记', r => ({ ...r, success: 'true' })],
      ['缺结果集', r => ({ success: true })],
      ['缺计数行', r => ({ ...r, results: [] })],
      ['错误计数类型', r => ({ ...r, results: r.results.map(row => ({ ...row, snapshot_total: '2' })) })],
      ['截断页', r => ({ ...r, results: r.results.slice(0, 1) })],
      ['重复成员', r => ({ ...r, results: [r.results[0], r.results[0]] })],
      ['不同计数', r => ({ ...r, results: [{ ...r.results[0], snapshot_total: 1 }, r.results[1]] })],
      ['键与索引身份不匹配', r => ({ ...r, results: [{ ...r.results[0], file_key: 'r2:elsewhere' }, r.results[1]] })],
      ['不合法键', r => ({ ...r, results: [{ ...r.results[0], file_key: '' }, r.results[1]] })],
      ['跨目录成员', r => ({ ...r, results: [{ ...r.results[0], folder_path: 'DOCS' }, r.results[1]] })],
    ]) {
      trace.fault = fault;
      const result = await snapshot(env, { action: 'update', folderPath: 'docs' });
      check(label + ' → 503、no-store、不退 KV、不覆盖既有合集',
        result.response.status === 503 && result.body.error === 'D1_UNAVAILABLE' &&
        result.response.headers.get('Cache-Control')?.includes('no-store') &&
        persistedSnapshot(env).join(',') === 'old-member' && trace.lists === 0);
    }
    trace.fault = r => ({ ...r, results: [{ ...r.results[0], file_key: 'unexpected' }] });
    check('空目录计数行畸形 → 503 而非假空400',
      (await snapshot(env, { action: 'update', folderPath: 'empty' })).response.status === 503 &&
      persistedSnapshot(env).join(',') === 'old-member');
    trace.fault = null;
    env._db.prepare("UPDATE files SET kv_key = 'r2:one' WHERE id = 'two'").run();
    check('数据库真实重复 key 不被静默去重写出不完整合集',
      (await snapshot(env, { action: 'update', folderPath: 'docs' })).response.status === 503 &&
      persistedSnapshot(env).join(',') === 'old-member');
    env._db.close();
  }
  {
    const { env, trace } = await makeSnapshotEnv();
    delete env.DB;
    check('权威标记仍在但 D1 缺失 → 503，不扫旧KV也不写合集',
      (await snapshot(env)).response.status === 503 && trace.lists === 0 &&
      env.img_url._map.size === 1 && env._db.prepare('SELECT COUNT(*) AS n FROM bundles').get().n === 0);
    env._db.close();
  }
  {
    const { env, trace } = await makeSnapshotEnv({ authoritative: false });
    env.img_url.get = async () => { throw new Error('fixture authority marker unavailable'); };
    // Explicit historical internal-tool probe still distinguishes unknown mode.
    let unknown=false;
    try { await listAuthoritativeFolderSnapshotKeys(env,'',false,100); }
    catch(error) {unknown=error?.code==='D1_UNAVAILABLE';}
    check('接管状态未知的历史直接helper拒绝回退',unknown&&trace.lists===0);
    delete env.DB;
    check('无法确认权威源 → 503，不将未知状态降级成KV',
      (await snapshot(env)).response.status === 503 && trace.lists === 0 &&
      env._db.prepare('SELECT COUNT(*) AS n FROM bundles').get().n === 0);
    env._db.close();
  }
  {
    const { env, trace } = await makeSnapshotEnv({ authoritative: false });
    seedFile(env, { id: 'new-d1', folder: 'docs' });
    await env.img_url.put('r2:legacy', '', { metadata: { fileName: 'old.png', TimeStamp: 1000, folderPath: 'docs' } });
    check('未接管历史直接helper保留兼容选择',await listAuthoritativeFolderSnapshotKeys(env,'docs',false,100)===null);
    // The legacy direct no-DB tool retains its original KV result. Unready
    // ordinary HTTP with a bound DB is rejected by root admission instead.
    delete env.DB;
    const old = await snapshot(env, { folderPath: 'docs' });
    check('未接管迁移期保留旧 KV 可见成员及原接口',
      old.response.status === 200 && old.body.fileIds?.join(',') === 'r2:legacy' &&
      trace.queries.length === 0 && trace.lists === 1);
    env._db.close();
  }
}

// Ordinary authorized POSTs on a disposable migrated SQLite database. The
// first request is admitted by root; a second normal request sees the
// authority marker temporarily hidden by the fixture. No marker or real
// file is modified, and only synthetic bundle records can be created.
async function checkBoundFolderSnapshotAfterAdmission() {
  console.log('[M] 管理已入场固定目录快照：绑定D1不随并发标记读取变化');
  const folder='A%_中';
  for (const [label,count,readFault,healthyStatus] of [
    ['健康D1的固定成员',2,null,200],
    ['实际空目录',0,null,400],
    ['实际137条超限',137,null,400],
    ['D1选择查询抛错',2,()=>{throw Error('fixture snapshot read unavailable')},503],
    ['D1选择无成功回执',2,r=>({results:r.results}),503],
  ]) {
    const {env,trace}=await makeSnapshotEnv();
    env.BASIC_USER='fixture-admin';env.BASIC_PASS='fixture-pass';env.DISABLE_RATE_LIMIT='true';
    for(let i=0;i<count;i++)seedFile(env,{id:'fixture-'+String(i).padStart(3,'0'),folder:i%2?folder+'/子':folder});
    seedFile(env,{id:'outside',folder:'a%_中/子'});
    await env.img_url.put('r2:old-only','',{metadata:{fileName:'old.txt',TimeStamp:1,folderPath:folder,storageType:'r2'}});
    const originalFiles=JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
    let hidden=false,concurrent,admitted=0,oldReads=0;
    const get=env.img_url.get.bind(env.img_url),getMeta=env.img_url.getWithMetadata.bind(env.img_url);
    env.img_url.get=async(key,type)=>{
      if(hidden&&key==='config:d1-authority')return null;
      if(/^(r2:|folder:|bundle:|bundle_slug:|share_slug:)/.test(key))oldReads++;
      return get(key,type);
    };
    env.img_url.getWithMetadata=async key=>{
      if(/^(r2:|folder:|bundle:|bundle_slug:|share_slug:)/.test(key))oldReads++;
      return getMeta(key);
    };
    const send=async(slug,transition=false)=>{
      const request=new Request('https://synthetic.invalid/api/manage/share-bundle',{method:'POST',headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-pass'),'Content-Type':'application/json'},
        body:JSON.stringify({slug,live:false,folderPath:folder,includeSubfolders:true})});
      const ctx={env,request,data:{}};ctx.next=()=>manageBundle(ctx);
      const response=await rootMiddleware({...ctx,next:async()=>{
        admitted++;if(transition){hidden=true;trace.fault=readFault;concurrent=await send('concurrent-fixture')}
        return manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)});
      }});
      return {status:response.status,headers:response.headers,body:await response.json()};
    };
    const control=await send('control-fixture');
    const existing=JSON.stringify(env._db.prepare("SELECT * FROM bundles WHERE slug='control-fixture'").get());
    const existingMembers=JSON.stringify(persistedSnapshot(env,'control-fixture'));
    const reads=trace.queries.length;
    const selected=await send('selected-fixture',true);
    const row=env._db.prepare("SELECT * FROM bundles WHERE slug='selected-fixture'").get();
    const expected=['r2:fixture-000','r2:fixture-001'];
    const ids=persistedSnapshot(env,'selected-fixture');
    const correct=healthyStatus===200?Boolean(row)&&selected.body.fileIds?.join(',')===expected.join(',')&&
      selected.body.fileCount===2&&selected.body.scanned===2&&ids.join(',')===expected.join(','):
      !row&&ids.length===0&&(count!==137||selected.body.messages?.[0]?.includes('137'));
    check(label+'：真实固定D1选择／上限不变，故障不写新合集，零旧KV读取',
      control.status===(count===2?200:400)&&concurrent.status===503&&concurrent.body.code==='D1_UNAVAILABLE'&&admitted===2&&
      selected.status===healthyStatus&&correct&&selected.headers.get('Cache-Control')?.includes('no-store')&&
      trace.queries.length===reads+1&&trace.lists===0&&oldReads===0&&
      !env._db.prepare("SELECT 1 FROM bundles WHERE slug='concurrent-fixture'").get()&&
      JSON.stringify(env._db.prepare("SELECT * FROM bundles WHERE slug='control-fixture'").get())===existing&&
      JSON.stringify(persistedSnapshot(env,'control-fixture'))===existingMembers&&
      JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all())===originalFiles&&
      env.img_url._map.has('config:d1-authority')&&env.img_url._map.has('r2:old-only'),
      JSON.stringify({status:selected.status,ids,lists:trace.lists,oldReads,queries:trace.queries.length-reads}));
    env._db.close();
  }
}

// Only ordinary, authorized management GETs with synthetic rows; never query
// the public sharing route, any actual account, or storage provider here.
async function managementBundleList(env, path = '/api/manage/share-bundles', confirmed = true) {
  env.BASIC_USER = 'fixture-admin'; env.BASIC_PASS = 'fixture-pass'; env.DISABLE_RATE_LIMIT = 'true';
  if (confirmed) await requireOperationalD1(env);
  const request = new Request('https://synthetic.invalid' + path, {
    headers: { Authorization: 'Basic ' + btoa('fixture-admin:fixture-pass') },
  });
  const ctx = { env, request, data: {} };
  ctx.next = () => listManagementBundles(ctx);
  const response = await manageMiddleware[0]({ ...ctx, next: () => manageMiddleware[1](ctx) });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function checkConfirmedManagementBundleList() {
  console.log('[M] 权威管理合集列表：主行、固定成员、实时成员与逐项读明确确认');
  const { env, trace } = await makeSnapshotEnv();
  seedFile(env, { id: 'one', folder: 'docs', name: 'one.txt' });
  seedFile(env, { id: 'two', folder: 'docs', name: 'two.txt' });
  await writeBundle(env, { slug: 'fixed-admin', type: 'files', fileIds: ['r2:two','missing','r2:one'], title: '固定', createdAt: 10 });
  await writeBundle(env, { slug: 'live-admin', type: 'folder', folderPath: 'docs', includeSubfolders: false, createdAt: 20 });
  await writeBundle(env, { slug: 'empty-live', type: 'folder', folderPath: 'not-found', createdAt: 30 });
  // Historical shell/orphan rows were already omitted from the list. They
  // are not cleaned up or reinterpreted as successful members by this repair.
  env._db.prepare("INSERT INTO bundles (slug,type,created_at) VALUES('legacy-shell','files',40)").run();
  env._db.prepare("INSERT INTO bundle_files (bundle_slug,file_id,position) VALUES('legacy-orphan','old-id',0)").run();
  const persisted = () => JSON.stringify({ headers: env._db.prepare('SELECT * FROM bundles ORDER BY slug').all(),
    members: env._db.prepare('SELECT * FROM bundle_files ORDER BY bundle_slug,position,file_id').all(),
    files: env._db.prepare('SELECT * FROM files ORDER BY id').all() });
  const before = persisted();
  let stage = '', fault = null;
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const base = prepare(sql);
    const kind = sql.includes('SELECT * FROM bundles ORDER BY') ? 'headers'
      : sql.includes('SELECT bundle_slug, file_id FROM bundle_files') ? 'members'
      : sql.includes('SELECT * FROM files') && sql.includes('folder_path = ?') ? 'live'
      : sql.startsWith('SELECT * FROM files WHERE id = ? LIMIT 1') ? 'fixed' : '';
    if (!stage || stage !== kind) return base;
    const wrap = stmt => ({ ...stmt, async all() { return fault(await stmt.all()); },
      async first() { const row = await stmt.first(); return row ? fault(row) : row; },
      execute() { return fault(stmt.execute()); } });
    return { ...wrap(base), bind(...args) { return wrap(base.bind(...args)); } };
  };
  const list = () => managementBundleList(env);
  const normal = await list();
  const fixed = normal.body.bundles?.find(b => b.slug === 'fixed-admin');
  const live = normal.body.bundles?.find(b => b.slug === 'live-admin');
  const empty = normal.body.bundles?.find(b => b.slug === 'empty-live');
  check('正常明确响应保持固定顺序、真实缺失、实时成员、空目录及历史空壳排除',
    normal.status === 200 && normal.body.source === 'd1' && normal.body.count === 3 &&
    normal.body.bundles.map(b => b.slug).join(',') === 'empty-live,live-admin,fixed-admin' &&
    fixed?.files.map(f => f.fileName).join(',') === 'two.txt,one.txt' && fixed.missingCount === 1 &&
    live?.fileCount === 2 && empty?.fileCount === 0 && normal.body.stats?.totalFiles === 4 &&
    normal.body.stats?.missingFiles === 1 && trace.lists === 0 && persisted() === before);
  const noStats = await managementBundleList(env, '/api/manage/share-bundles?includeStats=0');
  check('原 includeStats=0、无公开成员标识及无写入',noStats.status===200 &&
    noStats.body.count===3 && !Object.hasOwn(noStats.body,'stats') &&
    Object.keys(fixed.files[0]).sort().join(',')==='fileName,fileSize,fileType,storageType' && persisted()===before);
  const standardFaults = [
    ['负回执', r => ({ success: false, results: [] })],
    ['缺成功确认', r => ({ results: r.results })],
    ['错误成功类型', r => ({ ...r, success: 'true' })],
    ['缺结果数组', r => ({ success: true })],
    ['查询异常', () => { throw Error('fixture read unavailable'); }],
  ];
  const bad = {
    headers: ['畸形合集主行', r => ({ ...r, results: [{ ...r.results[0], slug: null }] })],
    members: ['畸形成员标识', r => ({ ...r, results: [{ ...r.results[0], file_id: 17 }] })],
    live: ['畸形实时成员行', r => ({ ...r, results: [{ ...r.results[0], file_name: 42 }] })],
  };
  for (const section of ['headers','members','live']) {
    stage = section;
    for (const [label, fn] of [...standardFaults, bad[section], ['重复行', r => ({ ...r, results: [r.results[0], r.results[0]] })]]) {
      fault = fn;
      const failed = await list();
      check(section + ' ' + label + ' → 503/no-store、不报空/部分成功、不回退KV或写记录',
        failed.status === 503 && failed.body.code === 'D1_UNAVAILABLE' && failed.body.success === false &&
        !Object.hasOwn(failed.body,'bundles') && failed.headers.get('Cache-Control')?.includes('no-store') &&
        trace.lists === 0 && persisted() === before, JSON.stringify({status:failed.status,count:failed.body.count}));
    }
  }
  stage = 'fixed'; fault = () => { throw Error('fixture existing member read unavailable'); };
  const unknownMember = await list();
  check('固定集合现存成员读取异常不伪装不存在，整次管理列表503', unknownMember.status === 503 &&
    unknownMember.body.code === 'D1_UNAVAILABLE' && trace.lists===0 && persisted()===before);
  stage = ''; fault = null;
  const recovered = await list();
  check('故障后正常读恢复原列表与真实缺失计数，未误改任何记录',
    recovered.status===200 && JSON.stringify(recovered.body)===JSON.stringify(normal.body) && persisted()===before);
  env._db.close();
  const emptyFixture = await makeSnapshotEnv();
  const confirmedEmpty = await managementBundleList(emptyFixture.env);
  check('明确成功的空合集列表仍200 count0', confirmedEmpty.status===200 && confirmedEmpty.body.count===0 &&
    confirmedEmpty.body.bundles.length===0&&emptyFixture.trace.lists===0);
  emptyFixture.env._db.close();
  const legacy = { img_url: makeKV() };
  await writeBundle(legacy, { slug: 'legacy-live', type: 'folder', folderPath: 'old' });
  const old = await managementBundleList(legacy, '/api/manage/share-bundles', false);
  check('历史直接工具未接管KV兼容路径仍可读', old.status===200 && old.body.source==='kv' &&
    old.body.bundles?.[0]?.slug==='legacy-live');
}

// The same D1 directory predicate supplies both ordinary management live
// creation receipts and subsequent member display. These are legitimate
// administrator requests to isolated rows, not public member lookups.
async function checkLiteralManagementLiveFolderScope() {
  console.log('[O] 普通管理实时目录：按字面路径、大小写和分隔符确认成员');
  const { env, trace } = await makeSnapshotEnv();
  env.BASIC_USER='fixture-admin';env.BASIC_PASS='fixture-pass';env.DISABLE_RATE_LIMIT='true';
  const folder='Media%_中';
  const files=[
    ['exact',folder],['child',folder+'/子'],['case-exact','media%_中'],['case-child','media%_中/子'],
    ['wildcard','MediaAB中/子'],['sibling',folder+'0/子'],['unicode-neighbor',folder+'间/子'],
    ['root-null',null],['root-empty',''],['case-empty-neighbor','empty%_中/子'],
    ['trashed',folder+'/子'],['marker',folder],['unnamed',folder+'/子'],
  ];
  for(const [i,[id,path]] of files.entries()){
    seedFile(env,{id,folder:path,name:id==='unnamed'?'':id+'.txt'});
    env._db.prepare('UPDATE files SET uploaded_at=? WHERE id=?').run(1000+i,id);
  }
  env._db.prepare("UPDATE files SET trashed_at=1000 WHERE id='trashed'").run();
  env._db.prepare("UPDATE files SET is_folder=1 WHERE id='marker'").run();
  await env.img_url.put('r2:only-legacy','fixture-bytes',{metadata:{fileName:'legacy.txt',folderPath:folder,TimeStamp:1100}});
  const beforeFiles=JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
  const send=async(path,handler,body)=>{
    const request=new Request('https://synthetic.invalid'+path,{
      method:body?'POST':'GET',
      headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-pass'),'Content-Type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{})
    });
    const ctx={env,request,data:{}};ctx.next=()=>handler(ctx);
    const response=await rootMiddleware({...ctx,next:()=>manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)})});
    return {status:response.status,body:await response.json(),cache:response.headers.get('Cache-Control')};
  };
  const cases=[
    ['literal-live',folder,true,['child','exact']],
    ['literal-exact',folder,false,['exact']],
    ['literal-case','media%_中',true,['case-child','case-exact']],
    ['literal-empty','Empty%_中',true,[]],
    ['literal-root','',false,['root-empty','root-null']],
    ['literal-root-all','',true,files.slice(0,10).map(([id])=>id).reverse()]
  ];
  for(const [slug,folderPath,includeSubfolders,expected] of cases){
    const created=await send('/api/manage/share-bundle',manageBundle,{slug,folderPath,includeSubfolders,live:true});
    const persisted=env._db.prepare('SELECT type,folder_path,include_subfolders FROM bundles WHERE slug=?').get(slug);
    check('管理创建 '+slug+' → 确切实时成员数、保持已确认原合集范围、不存固定成员',
      created.status===200&&created.body.success===true&&created.body.type==='folder'&&
      created.body.fileCount===expected.length&&created.body.scanned===expected.length&&created.body.fileIds?.length===0&&
      persisted?.type==='folder'&&(persisted.folder_path||'')===folderPath&&Boolean(persisted.include_subfolders)===includeSubfolders&&
      !env._db.prepare('SELECT 1 FROM bundle_files WHERE bundle_slug=?').get(slug),
      JSON.stringify({status:created.status,count:created.body.fileCount,expected:expected.length,persisted}));
  }
  const persisted=()=>JSON.stringify({files:env._db.prepare('SELECT * FROM files ORDER BY id').all(),
    bundles:env._db.prepare('SELECT * FROM bundles ORDER BY slug').all(),members:env._db.prepare('SELECT * FROM bundle_files').all()});
  const beforeList=persisted();
  const listed=await send('/api/manage/share-bundles?includeStats=1',listManagementBundles);
  for(const [slug,, ,expected] of cases){
    const bundle=listed.body.bundles?.find(x=>x.slug===slug);
    check('管理列表 '+slug+' → 文件、顺序、实际计数均与字面目录树一致',
      listed.status===200&&bundle?.fileCount===expected.length&&
      bundle?.files.map(f=>f.fileName).join(',')===expected.map(id=>id+'.txt').join(','),
      JSON.stringify({status:listed.status,actual:bundle?.files.map(f=>f.fileName),expected}));
  }
  check('管理实时总数与真实成员一致，零旧KV扫、历史记录不变、GET不写入',
    listed.status===200&&listed.body.source==='d1'&&listed.body.count===cases.length&&
    listed.body.stats?.totalFiles===cases.reduce((n,[,, ,expected])=>n+expected.length,0)&&
    trace.lists===0&&JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all())===beforeFiles&&
    persisted()===beforeList&&env.img_url._map.get('r2:only-legacy')?.value==='fixture-bytes');
  env._db.close();
}

// Keep the metadata source selected by the management list. A slow D1
// statement can outlive the short-lived, non-authoritative marker memo.
async function checkManagementBundleMemberSource() {
  console.log('[N] 管理固定合集成员沿用已选择的 D1 数据源');
  const realNow = Date.now;
  for (const mode of ['normal', 'long-read', 'long-read-failure', 'trashed']) {
    const { env } = await makeSnapshotEnv();
    const currentId = 'member-current-' + mode;
    const missingId = 'member-missing-' + mode;
    seedFile(env, { id: currentId, name: '本轮正常文件.bin' });
    env._db.prepare('UPDATE files SET file_size = ?, storage_extra = ?, trashed_at = ? WHERE id = ?')
      .run(12, JSON.stringify({ fileType: 'audio' }), mode === 'trashed' ? 1000 : null, currentId);
    await writeBundle(env, { slug: 'management-member-source', type: 'files', fileIds: [
      'r2:' + currentId, 'r2:' + missingId,
    ] });
    for (const id of [currentId, missingId]) {
      await env.img_url.put('r2:' + id, '', { metadata: {
        TimeStamp: 1000, fileName: '旧副本文件.bin', fileSize: 7, storageType: 'r2', r2Key: id,
      } });
    }
    const persisted = () => JSON.stringify({
      files: env._db.prepare('SELECT * FROM files').all(),
      members: env._db.prepare('SELECT * FROM bundle_files ORDER BY position').all(),
    });
    const before = persisted();
    let delayed = false;
    const trace = { memberLists: 0, fileReads: 0, staleAuthority: 0, oldReads: 0, cacheReads: 0, cacheWrites: 0 };
    const kv = env.img_url;
    const get = kv.get.bind(kv);
    const getWithMetadata = kv.getWithMetadata.bind(kv);
    const put = kv.put.bind(kv);
    kv.get = async (key, type) => {
      if (key === 'config:d1-authority' && delayed) {
        trace.staleAuthority += 1;
        return null; // Simulated stale absence after the real ready check.
      }
      if (key.startsWith('reccache:')) trace.cacheReads += 1;
      return get(key, type);
    };
    kv.getWithMetadata = async key => {
      trace.oldReads += 1;
      return getWithMetadata(key);
    };
    kv.put = async (key, value, options) => {
      if (key.startsWith('reccache:')) trace.cacheWrites += 1;
      return put(key, value, options);
    };
    const db = env.DB;
    env.DB = {
      ...db,
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (sql === 'SELECT bundle_slug, file_id FROM bundle_files ORDER BY bundle_slug ASC, position ASC, file_id ASC') {
          const observed = result => {
            trace.memberLists += 1;
            if (mode.startsWith('long-read')) delayed = true;
            return result;
          };
          return { ...stmt, async all() { return observed(await stmt.all()); },
            execute() { return observed(stmt.execute()); } };
        }
        if (sql === 'SELECT * FROM files WHERE id = ? LIMIT 1') {
          return { ...stmt, bind(id) {
            const bound = stmt.bind(id);
            return { ...bound, async first() {
              trace.fileReads += 1;
              if (mode === 'long-read-failure' && id === currentId) throw Error('fixture metadata read unavailable');
              return bound.first();
            } };
          } };
        }
        return stmt;
      },
    };
    try {
      Date.now = () => realNow() + (delayed ? 11000 : 0);
      const response = await managementBundleList(env);
      const d1Only = trace.memberLists === 1 && trace.fileReads === 2 &&
        trace.oldReads === 0 && trace.cacheReads === 0 && trace.cacheWrites === 0 &&
        trace.staleAuthority === 0 && persisted() === before;
      const bundle = response.body.bundles?.[0];
      const detail = JSON.stringify({ status: response.status, bundle, trace });
      if (mode === 'long-read-failure') {
        check('长列表读取后 D1 文件查询异常仍返回503/no-store，不冒充空列表或旧文件',
          response.status === 503 && response.body.code === 'D1_UNAVAILABLE' &&
          response.body.success === false && !Object.hasOwn(response.body, 'bundles') &&
          response.headers.get('Cache-Control')?.includes('no-store') && d1Only, detail);
      } else if (mode === 'trashed') {
        check('D1 回收站固定成员与真缺失保持原 missing 口径',
          response.status === 200 && response.body.source === 'd1' && bundle?.fileCount === 0 &&
          bundle?.missingCount === 2 && response.body.stats?.missingFiles === 2 && d1Only, detail);
      } else {
        check(mode === 'normal' ? '固定合集正常 D1 成员和真缺失不读旧副本'
          : '已选择 D1 的长列表不因权威标记缓存到期改读旧 KV',
          response.status === 200 && response.body.source === 'd1' && bundle?.fileCount === 1 &&
          bundle?.missingCount === 1 && response.body.stats?.totalFiles === 1 &&
          response.body.stats?.missingFiles === 1 && JSON.stringify(bundle.files) ===
          JSON.stringify([{ fileName: '本轮正常文件.bin', fileSize: 12, fileType: 'audio', storageType: 'r2' }]) &&
          d1Only, detail);
      }
    } finally {
      Date.now = realNow;
      env._db.close();
    }
  }
  const legacy = { img_url: makeKV() };
  await legacy.img_url.put('r2:legacy-fixed-member', '', { metadata: {
    fileName: '旧式正常文件.bin', fileSize: 7, TimeStamp: 1000, storageType: 'r2',
  } });
  await writeBundle(legacy, { slug: 'legacy-fixed-list', type: 'files', fileIds: ['r2:legacy-fixed-member'] });
  const old = await managementBundleList(legacy, '/api/manage/share-bundles', false);
  check('明确 KV 来源的历史固定合集仍沿用兼容读取',
    old.status === 200 && old.body.source === 'kv' &&
    old.body.bundles?.[0]?.files?.[0]?.fileName === '旧式正常文件.bin' &&
    old.body.bundles?.[0]?.fileCount === 1 && old.body.bundles?.[0]?.missingCount === 0);
}

async function makeBundleWriteEnv() {
  const env = makeEnv();
  // The receipt injector concerns the bundle/member transaction, not key initialization.
  env.FILE_URL_SECRET = 'synthetic-explicit-bundle-key';
  env.KVAULT_REQUIRE_D1 = '1';
  for (const id of ['one', 'two', 'three']) seedFile(env, { id, folder: 'docs', name: id + '.png' });
  if (!(await ensureSchema(env)).ok) throw new Error('fixture schema unavailable');
  const trace = { calls: 0, receipts: [], kvMutations: 0, fault: null };
  const original = env.DB.batch.bind(env.DB);
  const prepare = env.DB.prepare.bind(env.DB);
  const readStatements = new WeakSet();
  env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (!/^\s*SELECT\b/i.test(sql)) return statement;
    readStatements.add(statement);
    const bind = statement.bind.bind(statement);
    return Object.assign(statement, {bind(...args){
      const bound = bind(...args); readStatements.add(bound); return bound;
    }});
  };
  env.DB.batch = async statements => {
    // This fixture measures and corrupts only mutation receipts; confirmed
    // read-only batches are an independent contract covered by earlier tests.
    if (statements.every(statement => readStatements.has(statement))) return original(statements);
    trace.calls += 1;
    const execute = async () => {
      const receipts = await original(statements);
      trace.receipts.push(receipts);
      return receipts;
    };
    return trace.fault ? trace.fault(statements, execute) : execute();
  };
  for (const method of ['put', 'delete']) {
    const original = env.img_url[method].bind(env.img_url);
    env.img_url[method] = async (...args) => { trace.kvMutations += 1; return original(...args); };
  }
  return { env, trace };
}

async function writeThroughHandler(env, options) {
  const response = await manageBundle({
    env,
    request: new Request('https://local.test/api/manage/share-bundle', {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  });
  return { response, body: await response.json() };
}

function savedMembers(env, slug) {
  return env._db.prepare(
    'SELECT file_id FROM bundle_files WHERE bundle_slug = ? ORDER BY position'
  ).all(slug).map(row => row.file_id);
}

function isUnconfirmed(result) {
  return result.response.status === 503 && result.body.success === false &&
    result.body.error === 'D1_UNAVAILABLE' &&
    result.response.headers.get('Cache-Control')?.includes('no-store') &&
    typeof result.body.slug === 'string' && result.body.message?.includes('刷新分享列表') &&
    !result.body.fileIds && !result.body.sharePath;
}

async function checkBundleReadSnapshots() {
  console.log('[O] 正式合集定义只读事务');
  const env = makeEnv();
  await ensureSchema(env);
  await writeBundleRecord(env, { slug: 'fixed-read', type: 'files', fileIds: ['second','first'], createdAt: 1 });
  await writeBundleRecord(env, { slug: 'live-read', type: 'folder', folderPath: 'docs', createdAt: 2 });
  const original = env.DB.batch.bind(env.DB);
  let batches = 0, incomplete = false;
  env.DB.batch = async statements => {
    const receipts = await original(statements);
    batches += 1;
    return incomplete ? receipts.slice(0, 1) : receipts;
  };
  const fixed = await readBundleRecord(env,'fixed-read',{strict:true});
  const live = await readBundleRecord(env,'live-read',{strict:true});
  const missing = await readBundleRecord(env,'absent-read',{strict:true});
  const listed = await listBundleRecords(env,{confirmed:true});
  check('四次正式读取使用四个完整只读事务，保留定义顺序、动态目录及真实空结果',
    batches===4 && fixed?.fileIds.join(',')==='second,first' &&
    /^[a-f0-9]{32}$/.test(fixed.mutationGeneration) &&
    live?.type==='folder' && live.fileIds.length===0 && missing===null &&
    listed.bundles.map(b=>b.slug).join(',')==='live-read,fixed-read');
  incomplete = true;
  let rejected = false;
  try { await readBundleRecord(env,'fixed-read',{strict:true}); }
  catch { rejected = true; }
  const listFailure = await listBundleRecords(env,{confirmed:true});
  check('缺少整个成员回执拒绝点查及列表，不返回部分结果',
    rejected && listFailure.bundles.length===0 && !!listFailure.error);
  const before = batches;
  const historical = await readBundleRecord(env,'fixed-read');
  const historicalList = await listBundleRecords(env);
  check('显式历史读取保留旧调用方式和有序结果',
    batches===before && historical?.fileIds.join(',')==='second,first' &&
    historicalList.bundles.length===2);
}

async function checkAutomaticBundleSlugs() {
  console.log('[自动短码] 仅自动生成新合集短链时使用128位安全随机数；旧码、自定义及查重不变');
  const { env } = await makeBundleWriteEnv();
  const existingBundle = '11'.repeat(16), existingFile = '22'.repeat(16), available = '33'.repeat(16);
  await writeBundle(env, { slug: existingBundle, fileIds: ['r2:one'] });
  await writeBundle(env, { slug: 'old-link1', fileIds: ['r2:one'] });
  env._db.prepare("UPDATE files SET share_slug = ? WHERE id = 'two'").run(existingFile);
  const realRandom = Math.random;
  const descriptor = Object.getOwnPropertyDescriptor(crypto, 'getRandomValues');
  let pseudoCalls = 0, secureCalls = [], bytes = [];
  try {
    // Deterministic entropy source: no collision probability or RNG security
    // is inferred from a statistical sample. Assert invocation and byte count.
    Math.random = () => { pseudoCalls += 1; return 0.25; };
    Object.defineProperty(crypto, 'getRandomValues', {configurable:true, value:target=>{
      secureCalls.push(target.byteLength);
      return target.fill(bytes.shift() ?? 0x11);
    }});
    bytes = [0x01];
    check('自动slug完整使用16字节、不使用Math.random且符合原字符/长度约束',
      buildBundleSlug() === '01'.repeat(16) && secureCalls.join(',') === '16' && pseudoCalls === 0);
    // A successful write now also creates its independent CAS generation;
    // that randomness is not an automatic slug and must remain intact.
    bytes = [0x11,0x22,0x33,0x44]; secureCalls = []; pseudoCalls = 0;
    const created = await writeThroughHandler(env, { fileIds: ['r2:three'] });
    check('真实合集创建路由避开已存在的合集和单文件短链，分配下一个安全候选',
      created.response.status === 200 && created.body.slug === available &&
      created.body.sharePath === '/s/' + available && secureCalls.join(',') === '16,16,16,16' &&
      env._db.prepare('SELECT mutation_generation FROM bundles WHERE slug=?').get(available).mutation_generation==='44'.repeat(16) &&
      pseudoCalls === 0 && savedMembers(env, available).join(',') === 'r2:three' &&
      savedMembers(env, existingBundle).join(',') === 'r2:one' &&
      env._db.prepare("SELECT share_slug FROM files WHERE id = 'two'").get().share_slug === existingFile);
    secureCalls = []; pseudoCalls = 0; bytes = Array(5).fill(0x11);
    const before = env._db.prepare('SELECT COUNT(*) AS n FROM bundles').get().n;
    const exhausted = await writeThroughHandler(env, { folderPath: 'empty' });
    check('真实合集创建连续5次冲突原样返回503，不写入或覆盖已有记录',
      exhausted.response.status === 503 && exhausted.body.error === 'SLUG_UNAVAILABLE' &&
      secureCalls.join(',') === '16,16,16,16,16' && pseudoCalls === 0 &&
      env._db.prepare('SELECT COUNT(*) AS n FROM bundles').get().n === before &&
      savedMembers(env, existingBundle).join(',') === 'r2:one');
    secureCalls = []; pseudoCalls = 0; bytes = [0x55,0x66];
    const custom = await writeThroughHandler(env, { slug: 'my-custom_1', folderPath: 'empty' });
    const oldUpdate = await writeThroughHandler(env, { action:'update', slug:'old-link1', title:'仍使用原短码' });
    const drawsAfterWrites=secureCalls.join(',');
    const oldInfo = await readShareInfo({env, request: new Request('https://local.test/api/share-info?b=old-link1')});
    const oldBody = await oldInfo.json();
    check('自定义合集与不变更旧码的更新仅生成独立CAS代际；公开读取不消耗随机数，旧码不迁移',
      custom.response.status === 200 && custom.body.slug === 'my-custom_1' &&
      oldUpdate.response.status === 200 && oldUpdate.body.slug === 'old-link1' &&
      (await readBundle(env,'old-link1'))?.title === '仍使用原短码' &&
      oldInfo.status === 200 && oldBody.title === '仍使用原短码' && oldBody.files?.length === 1 &&
      savedMembers(env,'old-link1').join(',') === 'r2:one' &&
      env._db.prepare('SELECT mutation_generation FROM bundles WHERE slug=?').get('my-custom_1').mutation_generation==='55'.repeat(16) &&
      env._db.prepare('SELECT mutation_generation FROM bundles WHERE slug=?').get('old-link1').mutation_generation==='66'.repeat(16) &&
      drawsAfterWrites==='16,16' && secureCalls.join(',')===drawsAfterWrites && pseudoCalls === 0);
  } finally {
    Math.random = realRandom;
    if (descriptor) Object.defineProperty(crypto, 'getRandomValues', descriptor);
    else delete crypto.getRandomValues;
    env._db.close();
  }
}

async function checkBundleWriteReceipts() {
  console.log('[L] 合集写入：仅在批次回执完整且必要写入量确认时报告成功');
  {
    const { env, trace } = await makeBundleWriteEnv();
    const create = await writeThroughHandler(env, {
      slug: 'normal', fileIds: ['r2:two', 'r2:one', 'r2:two', 'one'], title: 'fixture',
    });
    check('正常创建保留原顺序/响应；D1 按实际 key 去重，确认2个成员写入',
      create.response.status === 200 && create.body.fileIds?.join(',') === 'r2:two,r2:one,r2:one' &&
      savedMembers(env, 'normal').join(',') === 'r2:two,r2:one' &&
      trace.receipts[0].map(row => row.meta.changes).join(',') === '1,0,2');
    const update = await writeThroughHandler(env, {
      action: 'update', slug: 'normal', fileIds: ['r2:three'], title: 'changed',
    });
    check('正常更新原子清空旧成员，确认新集合回执及持久化',
      update.response.status === 200 && update.body.fileIds?.join(',') === 'r2:three' &&
      savedMembers(env, 'normal').join(',') === 'r2:three' &&
      trace.receipts[1].map(row => row.meta.changes).join(',') === '1,2,1');
    const clock = Date.now;
    try {
      Date.now = () => 1900000000000;
      const liveCreate = await writeThroughHandler(env, { slug: 'live-empty', folderPath: 'empty' });
      const liveNoop = await writeThroughHandler(env, { action: 'update', slug: 'live-empty' });
      check('实时空目录正常创建和完全相同的设置更新均成功；清空0条合法',
        liveCreate.response.status === 200 && liveNoop.response.status === 200 &&
        liveNoop.body.type === 'folder' && liveNoop.body.fileCount === 0 &&
        trace.receipts[2].map(row => row.meta.changes).join(',') === '1,0' &&
        trace.receipts[3].map(row => row.meta.changes).join(',') === '1,0');
    } finally {
      Date.now = clock;
    }
    check('成功的真实 SQLite 操作每次只执行一次批次，无 KV 镜像写/删',
      trace.calls === 4 && trace.kvMutations === 0);
    env._db.close();
  }
  {
    const { env, trace } = await makeBundleWriteEnv();
    await writeBundle(env, { slug: 'original', fileIds: ['r2:one'], title: 'before' });
    trace.fault = async statements => statements.map(() => ({ success: false, meta: { changes: 0 } }));
    const create = await writeThroughHandler(env, { slug: 'not-created', fileIds: ['r2:two'] });
    check('明确否定回执、不实际执行的合法 create 必须503且未写入',
      isUnconfirmed(create) && create.body.slug === 'not-created' && savedMembers(env, 'not-created').length === 0 &&
      env._db.prepare("SELECT COUNT(*) AS n FROM bundles WHERE slug = 'not-created'").get().n === 0);
    const update = await writeThroughHandler(env, {
      action: 'update', slug: 'original', fileIds: ['r2:two'], title: 'after',
    });
    check('明确失败 update 必须503，不虚报已换成员',
      isUnconfirmed(update) && savedMembers(env, 'original').join(',') === 'r2:one' &&
      env._db.prepare("SELECT title FROM bundles WHERE slug = 'original'").get().title === 'before' &&
      trace.calls === 3 && trace.kvMutations === 0);

    // This is a real SQLite statement error during the transaction, not a
    // synthetic false batch receipt. The shared wrapper rolls back the batch.
    trace.fault = null;
    env._db.exec(`CREATE TRIGGER fixture_reject_member BEFORE INSERT ON bundle_files
      WHEN NEW.file_id = 'r2:two' BEGIN SELECT RAISE(ABORT, 'fixture member write failed'); END`);
    const rollback = await writeThroughHandler(env, {
      action: 'update', slug: 'original', fileIds: ['r2:two'], title: 'after',
    });
    check('真实中途 SQL 错误整体回滚，仅一批次，原成员和头部完整保留',
      isUnconfirmed(rollback) && savedMembers(env, 'original').join(',') === 'r2:one' &&
      env._db.prepare("SELECT title FROM bundles WHERE slug = 'original'").get().title === 'before' &&
      trace.calls === 4 && trace.kvMutations === 0);
    env._db.close();
  }
  {
    const { env, trace } = await makeBundleWriteEnv();
    const cases = [
      ['batch 结果丢失', () => undefined],
      ['batch 数组截断', receipts => receipts.slice(0, 2)],
      ['batch 多余结果', receipts => [...receipts, receipts[0]]],
      ['批次中空洞', receipts => [receipts[0], , receipts[2]]],
      ['头部成功标记缺失', receipts => [{ meta: receipts[0].meta }, receipts[1], receipts[2]]],
      ['清空成员明确失败', receipts => [receipts[0], { success: false }, receipts[2]]],
      ['清空成员畸形成功标记', receipts => [receipts[0], { success: 'true' }, receipts[2]]],
      ['成员写入成功标记缺失', receipts => [receipts[0], receipts[1], { meta: receipts[2].meta }]],
      ['头部写入量0', receipts => [{ success: true, meta: { changes: 0 } }, receipts[1], receipts[2]]],
      ['头部写入量2', receipts => [{ success: true, meta: { changes: 2 } }, receipts[1], receipts[2]]],
      ['成员写入量少于唯一集合', receipts => [receipts[0], receipts[1], { success: true, meta: { changes: 1 } }]],
      ['成员写入量多于唯一集合', receipts => [receipts[0], receipts[1], { success: true, meta: { changes: 3 } }]],
      ['成员写入量缺失', receipts => [receipts[0], receipts[1], { success: true, changes: 2 }]],
      ['成员写入量类型错误', receipts => [receipts[0], receipts[1], { success: true, meta: { changes: '2' } }]],
      ['真实提交后响应异常', () => { throw new Error('fixture response lost after commit'); }],
    ];
    for (let index = 0; index < cases.length; index++) {
      const [label, transform] = cases[index];
      const slug = 'unknown-' + index;
      // Commit the real SQLite transaction, then corrupt/lose only the
      // receipt. The caller must not infer either failure or success of the
      // stored operation, retry or perform a compensating delete.
      trace.fault = async (_statements, execute) => transform(await execute());
      const before = trace.calls;
      const result = await writeThroughHandler(env, { slug, fileIds: ['r2:two', 'r2:one'] });
      check(label + ' → 未确认503，不重放/反删实际已提交成员',
        isUnconfirmed(result) && savedMembers(env, slug).join(',') === 'r2:two,r2:one' &&
        trace.calls === before + 1 && trace.kvMutations === 0 &&
        (await readBundle(env, slug))?.fileIds.join(',') === 'r2:two,r2:one');
    }
    trace.fault = async (_statements, execute) => {
      await execute();
      return null;
    };
    const unknownUpdate = await writeThroughHandler(env, {
      action: 'update', slug: 'unknown-0', fileIds: ['r2:three'],
    });
    check('提交后丢失 update 回执：不声称成功，不恢复旧成员或重复写',
      isUnconfirmed(unknownUpdate) && savedMembers(env, 'unknown-0').join(',') === 'r2:three' &&
      trace.calls === cases.length + 1 && trace.kvMutations === 0);
    trace.fault = async (_statements, execute) => (await execute()).slice(0, 1);
    const unknownLive = await writeThroughHandler(env, { slug: 'unknown-live', folderPath: 'empty' });
    check('实时空目录的2条批次也要求完整回执，不反删已提交目录分享',
      isUnconfirmed(unknownLive) && unknownLive.body.slug === 'unknown-live' &&
      (await readBundle(env, 'unknown-live'))?.type === 'folder' &&
      trace.calls === cases.length + 2 && trace.kvMutations === 0);
    env._db.close();
  }
}

async function main() {
  // ==========================================================================
  console.log('[A] 快照型合集 round-trip');
  {
    const env = makeEnv();
    const written = await writeBundle(env, {
      slug: 'abc123',
      type: 'files',
      fileIds: ['f1', 'f2', 'f3'],
      expiresAt: 1700000000000,
      passwordSalt: 'salt',
      passwordHash: 'hash',
      label: '测试合集',
    });
    check('writeBundle 返回 slug', written.slug === 'abc123');
    check('writeBundle 返回 fileIds', written.fileIds.join(',') === 'f1,f2,f3', written.fileIds.join(','));

    const read = await readBundle(env, 'abc123');
    check('readBundle 命中', Boolean(read));
    check('type = files', read.type === 'files');
    check('fileIds 保序', read.fileIds.join(',') === 'f1,f2,f3', read.fileIds.join(','));
    check('expiresAt', read.expiresAt === 1700000000000);
    check('passwordSalt', read.passwordSalt === 'salt');
    check('passwordHash', read.passwordHash === 'hash');
    check('label', read.label === '测试合集');
    check('folderPath 为空（快照型）', read.folderPath === '');
    check('includeSubfolders false', read.includeSubfolders === false);
    check('createdAt 被填充', read.createdAt > 0);
  }

  // ==========================================================================
  console.log('[B] 实时型（folder）合集');
  {
    const env = makeEnv();
    await writeBundle(env, {
      slug: 'folder01',
      type: 'folder',
      folderPath: 'photos/2024',
      includeSubfolders: true,
    });

    const read = await readBundle(env, 'folder01');
    check('type = folder', read.type === 'folder');
    check('folderPath 保留', read.folderPath === 'photos/2024', read.folderPath);
    check('includeSubfolders = true', read.includeSubfolders === true);
    check('fileIds 为空', read.fileIds.length === 0);

    // 实时型不该在 bundle_files 留下成员
    const members = env._db.prepare('SELECT * FROM bundle_files WHERE bundle_slug = ?').all('folder01');
    check('bundle_files 无残留成员', members.length === 0);
  }

  // ==========================================================================
  console.log('[C] 空壳判定：快照型无成员视为无效');
  {
    const env = makeEnv();
    // 直接插一行空的快照型（绕过 writeBundle 的校验）
    env._db.prepare(
      `INSERT INTO bundles (slug, type, expires_at, max_downloads, download_count, created_at)
       VALUES ('empty01','files',0,0,0,1000)`
    ).run();

    const read = await readBundle(env, 'empty01');
    check('readBundle 返回 null', read === null, JSON.stringify(read));

    const list = await listBundleRecords(env);
    check('listBundleRecords 跳过空壳', list.bundles.length === 0, `实际 ${list.bundles.length}`);
  }

  // ==========================================================================
  console.log('[D] 成员顺序稳定 + 重复提交不产生重复行');
  {
    const env = makeEnv();
    await writeBundle(env, { slug: 'order01', type: 'files', fileIds: ['c', 'a', 'b'] });
    let read = await readBundle(env, 'order01');
    check('顺序为 c,a,b', read.fileIds.join(',') === 'c,a,b', read.fileIds.join(','));

    // 整体覆盖：新顺序应完全替换
    await writeBundle(env, { slug: 'order01', type: 'files', fileIds: ['b', 'a'] });
    read = await readBundle(env, 'order01');
    check('覆盖后为 b,a', read.fileIds.join(',') === 'b,a', read.fileIds.join(','));

    const rows = env._db.prepare('SELECT COUNT(*) AS n FROM bundle_files WHERE bundle_slug = ?').all('order01');
    check('无残留旧成员（共 2 行）', rows[0].n === 2, String(rows[0].n));

    // 含重复 id 的输入
    await writeBundle(env, { slug: 'dup01', type: 'files', fileIds: ['x', 'x', 'y'] });
    const dup = env._db.prepare('SELECT COUNT(*) AS n FROM bundle_files WHERE bundle_slug = ?').all('dup01');
    check('重复 id 去重（共 2 行）', dup[0].n === 2, String(dup[0].n));
  }

  // ==========================================================================
  console.log('[F] isSlugTaken：命名空间共享');
  {
    const env = makeEnv();
    await writeBundle(env, { slug: 'taken01', type: 'files', fileIds: ['f1'] });
    seedFile(env, { id: 'shared1', name: 'shared.png' });
    env._db.prepare("UPDATE files SET share_slug = 'fileslug1' WHERE id = 'shared1'").run();

    const a = await isSlugTaken(env, 'taken01');
    check('合集占用的 slug 判为已占用', a.taken === true);

    const b = await isSlugTaken(env, 'fileslug1');
    check('单文件分享占用的 slug 判为已占用', b.taken === true);

    const c = await isSlugTaken(env, 'neverused');
    check('未使用的 slug 判为可用', c.taken === false);

    // 经门面函数
    const avail = await isBundleSlugAvailable(env, 'neverused');
    check('isBundleSlugAvailable 返回 true', avail === true);
    const notAvail = await isBundleSlugAvailable(env, 'taken01');
    check('isBundleSlugAvailable 对已占用返回 false', notAvail === false);
    const selfExclude = await isBundleSlugAvailable(env, 'taken01', { excludeBundleSlug: 'taken01' });
    check('排除自身时返回 true', selfExclude === true);
  }

  // ==========================================================================
  console.log('[G] listBundleRecords：一次取回全部 + 成员');
  {
    const env = makeEnv();
    await writeBundle(env, { slug: 'b1', type: 'files', fileIds: ['f1', 'f2'] });
    await writeBundle(env, { slug: 'b2', type: 'folder', folderPath: 'docs' });
    await writeBundle(env, { slug: 'b3', type: 'files', fileIds: ['f3'] });

    const res = await listBundleRecords(env);
    check('返回 3 个合集', res.bundles.length === 3, `实际 ${res.bundles.length}`);
    check('按 created_at 倒序', res.bundles[0].createdAt >= res.bundles[2].createdAt);

    const b1 = res.bundles.find((b) => b.slug === 'b1');
    check('b1 成员正确', b1.fileIds.join(',') === 'f1,f2', b1.fileIds.join(','));
    const b2 = res.bundles.find((b) => b.slug === 'b2');
    check('b2 是实时型带 folderPath', b2.type === 'folder' && b2.folderPath === 'docs');

    // 门面函数
    const facade = await listAllBundles(env);
    check('listAllBundles 返回 3 个', facade.bundles.length === 3);
  }

  // ==========================================================================
  console.log('[H] deleteBundleRecord：连带成员清理');
  {
    const env = makeEnv();
    await writeBundle(env, { slug: 'del01', type: 'files', fileIds: ['f1', 'f2'] });
    check('删除前有 2 个成员',
      env._db.prepare('SELECT COUNT(*) AS n FROM bundle_files WHERE bundle_slug=?').get('del01').n === 2);

    await deleteBundle(env, 'del01');

    check('bundles 行已删',
      env._db.prepare('SELECT COUNT(*) AS n FROM bundles WHERE slug=?').get('del01').n === 0);
    check('bundle_files 成员已清理',
      env._db.prepare('SELECT COUNT(*) AS n FROM bundle_files WHERE bundle_slug=?').get('del01').n === 0);
    check('readBundle 返回 null', (await readBundle(env, 'del01')) === null);
  }

  // ==========================================================================
  console.log('[I] listRecordsInFolder：目录成员过滤');
  {
    const env = makeEnv();
    seedFile(env, { id: 'r1', folder: null, name: 'root.png' });
    seedFile(env, { id: 'p1', folder: 'photos', name: 'p1.png' });
    seedFile(env, { id: 'p2', folder: 'photos', name: 'p2.png' });
    seedFile(env, { id: 'p3', folder: 'photos/2024', name: 'p3.png' });
    seedFile(env, { id: 'd1', folder: 'docs', name: 'd1.png' });

    const root = await listRecordsInFolder(env, '', false);
    check('根目录非递归 → 1 个', root.files.length === 1, `实际 ${root.files.length}`);
    check('根目录那 1 个是 root.png', root.files[0]?.metadata?.fileName === 'root.png');

    const rootAll = await listRecordsInFolder(env, '', true);
    check('根目录递归 → 全部 5 个', rootAll.files.length === 5, `实际 ${rootAll.files.length}`);

    const photos = await listRecordsInFolder(env, 'photos', false);
    check('photos 非递归 → 2 个', photos.files.length === 2, `实际 ${photos.files.length}`);

    const photosRec = await listRecordsInFolder(env, 'photos', true);
    check('photos 递归 → 3 个', photosRec.files.length === 3, `实际 ${photosRec.files.length}`);

    const docs = await listRecordsInFolder(env, 'docs', false);
    check('docs → 1 个', docs.files.length === 1);

    // 门面函数（经 normalizeKey）
    const live = await listFolderMembersLive(env, 'photos', true);
    check('listFolderMembersLive 递归 → 3 个', live.length === 3, `实际 ${live.length}`);
    check('条目含 storageType（normalizeKey 生效）', Boolean(live[0]?.metadata?.storageType));
    check('条目 name = kvKey', live[0]?.name?.startsWith('r2:'), live[0]?.name);
  }

  // ==========================================================================
  console.log('[J] D1 未绑定 → 读类返回 null / 写类返回 disabled');
  {
    const kvOnly = { img_url: makeKV() };

    // 读类：返回 null（形状与 readBundle 对齐），调用方据此回落 KV
    check('readBundleRecord → null', (await readBundleRecord(kvOnly, 'x')) === null);

    // 写类 / 列表类：返回 disabled 标记
    const written = await writeBundleRecord(kvOnly, { slug: 'x', fileIds: ['f'] });
    check('writeBundleRecord → disabled', written.disabled === true, JSON.stringify(written));

    const deleted = await deleteBundleRecord(kvOnly, 'x');
    check('deleteBundleRecord → disabled', deleted.disabled === true, JSON.stringify(deleted));

    const listed = await listBundleRecords(kvOnly);
    check('listBundleRecords → disabled', listed.disabled === true, JSON.stringify(listed));


    const taken = await isSlugTaken(kvOnly, 'x');
    check('isSlugTaken → disabled', taken.disabled === true, JSON.stringify(taken));

    const inFolder = await listRecordsInFolder(kvOnly, '', false);
    check('listRecordsInFolder → disabled', inFolder.disabled === true, JSON.stringify(inFolder));

    const allBundles = await listAllBundles(kvOnly);
    check('listAllBundles → disabled', allBundles.disabled === true, JSON.stringify(allBundles));

    // 门面层：D1 未绑定时 readBundle 必须回落到 KV（此处 KV 为空 → null）
    check('readBundle 回落 KV 后返回 null', (await readBundle(kvOnly, 'nothing')) === null);
  }

  console.log('[K] 分享页批量读取已确认由 D1 管理的文件快照');
  {
    const env = makeEnv();
    // This direct historical fixture toggles strict routing without performing
    // an operational takeover. Its independent explicit key preserves old reads.
    env.FILE_URL_SECRET = 'synthetic-explicit-bundle-key';
    env.KVAULT_REQUIRE_D1 = '1';
    for (const id of ['first', 'second', 'trashed', 'broken']) seedFile(env, { id, name: id });
    env._db.prepare('UPDATE files SET trashed_at = 1000 WHERE id = ?').run('trashed');
    env._db.prepare('UPDATE files SET storage_extra = ? WHERE id = ?')
      .run(JSON.stringify({ fileName: 'restored', fileType: 'audio', telegramChunked: true }), 'first');
    await writeBundle(env, {
      slug: 'batch-members',
      type: 'files',
      fileIds: ['doc:second', 'r2:first', 'missing', 'trashed', 'first', 'broken'],
    });
    const db = env.DB;
    let batched = [], singles = [];
    let failBatch = false, failSingle = false;
    env.DB = {
      ...db,
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (sql.startsWith('SELECT * FROM files WHERE id IN (')) {
          return { bind(...args) {
            batched.push(args);
            if (failBatch) return { async all() { throw new Error('fixture batch fault'); } };
            return stmt.bind(...args);
          } };
        }
        if (sql === 'SELECT * FROM files WHERE id = ? LIMIT 1') {
          return { bind(id) {
            singles.push(id);
            if (failSingle && id === 'broken') return { async first() { throw new Error('fixture single fault'); } };
            return stmt.bind(id);
          } };
        }
        return stmt;
      },
    };
    const read = async (slug = 'batch-members') => {
      const response = await readShareInfo({ env, request: new Request('https://local.test/api/share-info?b=' + slug) });
      return { response, body: await response.json() };
    };
    const normal = await read();
    check('快照成员查询仅执行一次，重复别名只绑定一个 ID',
      batched.length === 1 && batched[0].join(',') === 'second,first,missing,trashed,broken' && singles.length === 0);
    check('保持原顺序和别名；跳过缺失及回收站记录',
      normal.response.status === 200 && normal.body.expectedCount === 6 &&
      normal.body.files.map(f => f.fileName).join(',') === 'second,restored,restored,broken');
    check('沿用真实文件行元数据，签发不包含独立文件键的成员地址',
      normal.body.files[1]?.fileType === 'audio' && normal.body.files[1]?.telegramChunked === true &&
      /^\/file\/__kvault_internal\/bundle\/batch-members\/s1\.[a-f0-9]{64}$/.test(normal.body.files[1]?.fileUrl) &&
      !JSON.stringify(normal.body.files).includes('r2%3Afirst'));
    check('两个别名都保留历史分片字段，并按当前 R2 存储选择原生下载',
      [1, 2].every(index => normal.body.files[index]?.telegramChunked === true &&
        normal.body.files[index]?.downloadMode === 'native'));
    env._db.prepare('UPDATE files SET storage_extra = NULL, file_name = ? WHERE id = ?').run('updated', 'first');
    check('下次打开立即读取新名称，不复用旧结果', (await read()).body.files[1]?.fileName === 'updated');
    failBatch = true;
    singles = [];
    const fallback = await read();
    check('批量失败后逐个读取，全部确认时仍保留完整列表及顺序',
      fallback.response.status === 200 && fallback.body.files.map(f => f.fileName).join(',') === 'second,updated,updated,broken' &&
      singles.join(',') === 'second,first,missing,trashed,first,broken');
    failSingle = true;
    const failed = await read();
    check('批量失败且单条无法确认，返回503/no-store而不是部分列表',
      failed.response.status === 503 && failed.body.error === 'D1_UNAVAILABLE' &&
      !('files' in failed.body) && /no-store/.test(failed.response.headers.get('Cache-Control')));
    failSingle = false;
    await writeBundle(env, { slug: 'batch-expired', type: 'files', fileIds: ['first', 'second'], expiresAt: 1 });
    await writeBundle(env, { slug: 'batch-locked', type: 'files', fileIds: ['first', 'second'], passwordHash: 'fixture' });
    const queryCount = batched.length + singles.length;
    check('过期或需要密码时仍不查询任何成员',
      (await read('batch-expired')).response.status === 410 && (await read('batch-locked')).response.status === 401 &&
      batched.length + singles.length === queryCount);
    delete env.KVAULT_REQUIRE_D1;
    failBatch = false;
    batched = [];
    await env.img_url.put('doc:missing', '', { metadata: { fileName: 'legacy' } });
    check('D1 非权威时仍允许逐条查询及旧 KV 回退',
      (await read()).body.files.map(f => f.fileName).join(',') === 'second,updated,legacy,updated,broken' &&
      batched.length === 0);
  }

  await checkFolderSnapshots();
  await checkBoundFolderSnapshotAfterAdmission();
  await checkConfirmedManagementBundleList();
  await checkManagementBundleMemberSource();
  await checkLiteralManagementLiveFolderScope();

  await checkBundleReadSnapshots();
  await checkBundleWriteReceipts();
  await checkAutomaticBundleSlugs();

  console.log('[P] 合集普通公开读取：D1 故障区别于成员真缺失');
  {
    const f = await createFixture();
    const ids = fixtures.slice(0, 2).map(file => 'r2:' + file.id);
    const slug = 'ordinary-fixture';
    await writeBundle(f.env, { slug, type: 'files', fileIds: ids, createdAt: 1200 });
    const normal = await f.list(slug, '');
    const before = await normal.json();
    check('真实根入站＋正常合集，文件顺序和实际成员GET字节正确', normal.status === 200 &&
      before.files.map(file => file.fileName).join(',') === fixtures.slice(0, 2).map(file => file.name).join(','));
    const fileUrl = before.files[0].fileUrl;
    const delivery = await f.fetchRoute(fileUrl);
    check('正常成员真实R2请求200且原字节一致', delivery.status === 200 &&
      Buffer.from(await delivery.arrayBuffer()).equals(fixtures[0].bytes));
    const originalPrepare = f.env.DB.prepare;
    const originalGet = f.env.img_url.getWithMetadata;
    const originalList = f.env.img_url.list;
    let fault, singleReads = 0, legacyReads = 0;
    f.env.img_url.getWithMetadata = async (...args) => { ++legacyReads; return originalGet(...args); };
    f.env.img_url.list = async (...args) => { ++legacyReads; return originalList(...args); };
    f.env.DB.prepare = sql => {
      const statement = originalPrepare(sql);
      let kind = '';
      if (sql === 'SELECT * FROM bundles WHERE slug = ?') kind = 'header';
      else if (sql.includes('SELECT m.file_id FROM bundles b CROSS JOIN bundle_files m')) kind = 'relation';
      else if (sql.startsWith('SELECT * FROM files WHERE id IN (')) kind = 'batch';
      else if (sql === 'SELECT * FROM files WHERE id = ? LIMIT 1') kind = 'single';
      else if (sql.includes('rowid AS bundle_row')) kind = 'folder';
      if (!kind) return statement;
      return { ...statement, bind(...args) {
        const bound = statement.bind(...args);
        const unavailable = () => { throw new Error('Injected ordinary D1 read fault'); };
        return { ...bound,
          async first() {
            if (kind === 'single') ++singleReads;
            if (fault === kind || (kind === 'single' && fault === 'partial' && args[0] === fixtures[1].id) ||
              (kind === 'single' && fault === 'all')) return unavailable();
            return bound.first();
          },
          async all() {
            if (fault === kind || (kind === 'batch' && ['partial', 'all'].includes(fault))) return unavailable();
            const result = await bound.all();
            if (kind === 'relation' && fault === 'relation-unconfirmed') return { ...result, success: false };
            if (kind === 'batch' && fault === 'batch-unconfirmed') return { results: result.results.slice(0, 1) };
            return result;
          },
          execute() {
            // #240's header and relationship faults must reach the two
            // actual statements inside the confirmed read-only transaction.
            if (fault === kind) return unavailable();
            const result = bound.execute();
            if (kind === 'relation' && fault === 'relation-unconfirmed') return { ...result, success: false };
            return result;
          },
        };
      } };
    };
    const providerReads = f.reads.object;
    const unavailableList = async (label, name = slug) => {
      const response = await f.list(name, '');
      const body = await response.json();
      check(label, response.status === 503 && body.error === 'D1_UNAVAILABLE' && !('files' in body) &&
        /no-store/.test(response.headers.get('Cache-Control')) && f.reads.object === providerReads && legacyReads === 0,
        `status=${response.status}, count=${body.fileCount ?? '-'}, legacy=${legacyReads}`);
    };
    try {
      for (const [mode, label] of [['header','合集头读取失败'], ['relation','合集成员关系读取失败'],
        ['relation-unconfirmed','关系查询未确认'], ['partial','单一成员元数据无法确认'],
        ['all','所有成员元数据无法确认']]) {
        fault = mode;
        await unavailableList(label + '→503，无部分／误空列表');
        if (mode === 'header' || mode === 'relation' || mode === 'relation-unconfirmed') {
          const response = await f.fetchRoute(fileUrl, { method: 'HEAD' });
          check('已列出正常作用域成员在同一D1故障下仍503且不读provider（#191）', response.status === 503 &&
            /no-store/.test(response.headers.get('Cache-Control')) && f.reads.object === providerReads && response.body === null);
        }
      }
      fault = 'folder';
      await unavailableList('实时目录查询失败→503而非500或空列表','live-photos');
      for (const mode of ['batch', 'batch-unconfirmed']) {
        fault = mode;
        singleReads = 0;
        const response = await f.list(slug, '');
        const body = await response.json();
        check('批量' + mode + '时完整逐项D1确认成功，仍200且顺序不变', response.status === 200 && singleReads === 2 &&
          body.files?.map(file => file.fileName).join(',') === before.files.map(file => file.fileName).join(',') &&
          legacyReads === 0, `status=${response.status}, singles=${singleReads}, count=${body.fileCount}`);
      }
      fault = null;
      f.env._db.prepare('UPDATE files SET trashed_at = ? WHERE id = ?').run(1000, fixtures[1].id);
      const one = await f.list(slug, '');
      const oneBody = await one.json();
      check('确认一条已回收，保留剩余真实成员200和原期望总数', one.status === 200 && oneBody.fileCount === 1 &&
        oneBody.expectedCount === 2 && oneBody.files[0].fileName === before.files[0].fileName);
      f.env._db.prepare('UPDATE files SET trashed_at = ? WHERE id = ?').run(1000, fixtures[0].id);
      const empty = await f.list(slug, '');
      check('全部成员确认不再可用仍404/no-store', empty.status === 404 && /no-store/.test(empty.headers.get('Cache-Control')) && legacyReads === 0);
    } finally {
      f.env.DB.prepare = originalPrepare;
      f.env.img_url.getWithMetadata = originalGet;
      f.env.img_url.list = originalList;
      f.close();
    }
  }

  console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('测试异常:', error);
  process.exit(1);
});
