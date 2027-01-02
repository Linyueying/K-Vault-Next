/**
 * Step 5 测试：分享总览 (shares.js) + 文件夹操作 (folders.js) 迁到 SQL。
 *
 * 覆盖：
 *   [A] 文件夹标记：写入 / 列出 / 删除（is_folder 列）
 *   [B] folderFileCounts：SQL GROUP BY 计数 + 父路径展开 + marker 合并
 *   [C] moveFolderTree：整棵树 folder_path 改写（含子目录）+ id/kv_key 同步
 *   [D] clearFolderPath：递归 / 非递归清空
 *   [E] folderHasContent：非递归删除的前置校验
 *   [F] listSharedRecords：只返回真正开启分享的行（hasActiveShare 语义对齐）
 *   [G] LIKE 特殊字符转义（% _ 出现在目录名中不得通配）
 *   [H] D1 未绑定 → 全部返回 disabled（调用方回落 KV）
 *   [I] 文件夹行不得混入文件列表（is_folder 过滤）
 *
 * 运行：node scripts/test-folders-shares.mjs
 */

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  listFolderMarkers,
  folderFileCounts,
  upsertFolderMarker,
  deleteFolderMarkers,
  moveFolderTree,
  clearFolderPath,
} from '../functions/utils/metadata-d1.js';
import {
  listFolderStats,
  listMarkers,
  ensureFolderMarker,
  removeFolderMarkers,
  moveFolder,
  clearFolder,
  folderHasContent,
  listSharedRecords,
  listAllRecords,
} from '../functions/utils/file-record.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as shareList } from '../functions/api/manage/shares.js';
import { invalidateFileList, nodesFromFolderMap } from '../functions/utils/file-list.js';

let pass = 0;
let fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function makeEnv() {
  return makeMigratedEnv();
}

/** 直接插一行（绕过业务层，用于造数据）。 */
function rawInsert(env, over = {}) {
  env._db.prepare(
    `INSERT INTO files (id, kv_key, is_folder, storage, storage_key, file_name,
       file_size, folder_path, uploaded_at, share_slug, share_password_hash,
       share_expires_at, share_max_downloads, share_download_count)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    over.id, over.kv_key ?? null, over.is_folder ?? 0, over.storage ?? 'r2',
    over.storage_key ?? null, over.file_name ?? 'f.png', over.file_size ?? 100,
    over.folder_path ?? null, over.uploaded_at ?? 1000,
    over.share_slug ?? null, over.share_password_hash ?? null,
    over.share_expires_at ?? null, over.share_max_downloads ?? 0,
    over.share_download_count ?? 0
  );
}

async function main() {
  // ==========================================================================
  console.log('[A] 文件夹标记：写入 / 列出 / 删除');
  {
    const env = makeEnv();
    await upsertFolderMarker(env, 'photos');
    await upsertFolderMarker(env, 'photos/2024');
    await upsertFolderMarker(env, 'docs');

    const listed = await listFolderMarkers(env);
    check('列出 3 个标记', listed.folders.length === 3, `实际 ${listed.folders.length}`);
    check('路径正确', listed.folders.map((f) => f.path).join(',') === 'docs,photos,photos/2024',
      listed.folders.map((f) => f.path).join(','));
    check('id 形如 folder:<path>', listed.folders[0].id === 'folder:docs', listed.folders[0].id);

    // upsert 幂等：再写一次不应产生新行
    await upsertFolderMarker(env, 'photos');
    const again = await listFolderMarkers(env);
    check('重复 upsert 幂等（仍 3 行）', again.folders.length === 3, `实际 ${again.folders.length}`);
    check('storage 列为 folder', env._db.prepare("SELECT storage FROM files WHERE id='folder:photos'").get().storage === 'folder');

    await deleteFolderMarkers(env, 'docs', false);
    const afterDelete = await listFolderMarkers(env);
    check('删除单目录后剩 2 个', afterDelete.folders.length === 2, `实际 ${afterDelete.folders.length}`);
  }

  // ==========================================================================
  console.log('[B] folderFileCounts：SQL 计数 + 父路径展开 + marker 合并');
  {
    const env = makeEnv();
    rawInsert(env, { id: 'f1', folder_path: 'photos' });
    rawInsert(env, { id: 'f2', folder_path: 'photos' });
    rawInsert(env, { id: 'f3', folder_path: 'photos/2024' });
    rawInsert(env, { id: 'f4', folder_path: 'docs' });
    rawInsert(env, { id: 'f5', folder_path: null });        // 根目录，不应出现在目录计数里
    rawInsert(env, { id: 'folder:photos', is_folder: 1, folder_path: 'photos', storage: 'folder', file_name: 'photos' });

    const stats = await folderFileCounts(env);
    const map = stats.folders;
    check('photos 计数 2（只算直接子文件）', map.photos?.count === 2, String(map.photos?.count));
    check('photos/2024 计数 1', map['photos/2024']?.count === 1, String(map['photos/2024']?.count));
    check('docs 计数 1', map.docs?.count === 1);
    check('photos 标记为 true', map.photos?.marker === true);
    check('docs 无标记', map.docs?.marker === false);
    check('根目录文件不计入任何目录', Object.keys(map).every((k) => k !== ''));
    check('总数不受影响（folderFileCounts 只数文件）', map.photos.count + map['photos/2024'].count + map.docs.count === 4);
  }

  {
    // Depth before English base collation. Equal keys retain insertion order,
    // including markers appended after file-bearing directories.
    const folders = { 'é/资料': { count: 2 }, é: { count: 0 }, E: { count: 1 }, a: { count: 1 } };
    const nodes = nodesFromFolderMap(folders, [{ path: 'e\u0301' }, { path: 'é/资料' }]);
    const actual = nodes.map(n => [n.path, n.name, n.parentPath, n.depth, n.fileCount]);
    const expected = [
      ['a', 'a', '', 1, 1], ['é', 'é', '', 1, 0], ['E', 'E', '', 1, 1],
      ['e\u0301', 'e\u0301', '', 1, 0], ['é/资料', '资料', 'é', 2, 2],
    ];
    check('目录节点按深度和名称稳定排序，保留等价标签、空标记及直接计数',
      JSON.stringify(actual) === JSON.stringify(expected), JSON.stringify(actual));
  }

  // ==========================================================================
  console.log('[C] moveFolderTree：整棵树改写（含子目录）');
  {
    const env = makeEnv();
    rawInsert(env, { id: 'm1', kv_key: 'r2:a.png', folder_path: 'old', file_name: 'a.png' });
    rawInsert(env, { id: 'm2', kv_key: 'r2:b.png', folder_path: 'old/sub', file_name: 'b.png' });
    rawInsert(env, { id: 'm3', kv_key: 'r2:c.png', folder_path: 'old/sub/deep', file_name: 'c.png' });
    rawInsert(env, { id: 'm4', kv_key: 'r2:d.png', folder_path: 'other', file_name: 'd.png' });
    rawInsert(env, { id: 'folder:old', is_folder: 1, folder_path: 'old', storage: 'folder', file_name: 'old' });
    rawInsert(env, { id: 'folder:old/sub', is_folder: 1, folder_path: 'old/sub', storage: 'folder', file_name: 'sub' });

    const res = await moveFolderTree(env, 'old', 'new');
    check('updatedFiles = 3', res.updatedFiles === 3, String(res.updatedFiles));
    check('updatedMarkers = 2', res.updatedMarkers === 2, String(res.updatedMarkers));

    const paths = env._db.prepare("SELECT id, folder_path FROM files WHERE is_folder=0 ORDER BY id").all();
    check('old → new', paths.find((p) => p.id === 'm1').folder_path === 'new', paths.find((p) => p.id === 'm1').folder_path);
    check('old/sub → new/sub', paths.find((p) => p.id === 'm2').folder_path === 'new/sub', paths.find((p) => p.id === 'm2').folder_path);
    check('old/sub/deep → new/sub/deep', paths.find((p) => p.id === 'm3').folder_path === 'new/sub/deep', paths.find((p) => p.id === 'm3').folder_path);
    check('other 不受影响', paths.find((p) => p.id === 'm4').folder_path === 'other');

    const markers = env._db.prepare("SELECT id, folder_path FROM files WHERE is_folder=1 ORDER BY folder_path").all();
    check('标记 id 同步改写成 folder:new', markers.some((m) => m.id === 'folder:new'), JSON.stringify(markers));
    check('标记 id 同步改写成 folder:new/sub', markers.some((m) => m.id === 'folder:new/sub'), JSON.stringify(markers));
    check('无残留 folder:old 标记', !markers.some((m) => String(m.id).startsWith('folder:old')));
  }

  // ==========================================================================
  console.log('[D] clearFolderPath：递归 / 非递归');
  {
    const env = makeEnv();
    rawInsert(env, { id: 'c1', folder_path: 'work' });
    rawInsert(env, { id: 'c2', folder_path: 'work/2024' });
    rawInsert(env, { id: 'c3', folder_path: 'keep' });

    const nonRec = await clearFolderPath(env, 'work', false);
    check('非递归只清 1 个', nonRec === 1, String(nonRec));
    check('work/2024 未受影响', env._db.prepare("SELECT folder_path FROM files WHERE id='c2'").get().folder_path === 'work/2024');

    rawInsert(env, { id: 'c4', folder_path: 'work2' });
    rawInsert(env, { id: 'c5', folder_path: 'work2/sub' });
    const rec = await clearFolderPath(env, 'work2', true);
    check('递归清 2 个', rec === 2, String(rec));
    check('子目录文件 folder_path 置空', env._db.prepare("SELECT folder_path FROM files WHERE id='c5'").get().folder_path === null);
    check('keep 目录始终未动', env._db.prepare("SELECT folder_path FROM files WHERE id='c3'").get().folder_path === 'keep');
  }

  // ==========================================================================
  console.log('[E] folderHasContent：非递归删除前置校验');
  {
    const env = makeEnv();
    rawInsert(env, { id: 'h1', folder_path: 'full' });
    rawInsert(env, { id: 'folder:parent', is_folder: 1, folder_path: 'parent', storage: 'folder', file_name: 'parent' });
    rawInsert(env, { id: 'folder:parent/child', is_folder: 1, folder_path: 'parent/child', storage: 'folder', file_name: 'child' });

    const withFiles = await folderHasContent(env, 'full');
    check('含文件的目录 hasFiles=true', withFiles.hasFiles === true);
    check('含文件的目录 hasChildFolders=false', withFiles.hasChildFolders === false);

    const withChild = await folderHasContent(env, 'parent');
    check('含子目录 hasChildFolders=true', withChild.hasChildFolders === true);
    check('含子目录 hasFiles=false', withChild.hasFiles === false);

    const empty = await folderHasContent(env, 'nothing');
    check('空目录两者皆 false', empty.hasFiles === false && empty.hasChildFolders === false);
  }

  // ==========================================================================
  console.log('[F] listSharedRecords：hasActiveShare 语义对齐');
  {
    const env = makeEnv();
    rawInsert(env, { id: 's1', kv_key: 'r2:s1.png', file_name: 's1.png', share_slug: 'abc' });
    rawInsert(env, { id: 's2', kv_key: 'r2:s2.png', file_name: 's2.png', share_password_hash: 'hash' });
    rawInsert(env, { id: 's3', kv_key: 'r2:s3.png', file_name: 's3.png', share_expires_at: Date.now() + 86400000 });
    rawInsert(env, { id: 's4', kv_key: 'r2:s4.png', file_name: 's4.png', share_max_downloads: 5, share_download_count: 2 });
    // ❌ 只有残留计数、无分享配置 —— 不应出现（revoke 后的脏数据）
    rawInsert(env, { id: 's5', kv_key: 'r2:s5.png', file_name: 's5.png', share_download_count: 9 });
    // ❌ 普通文件
    rawInsert(env, { id: 's6', kv_key: 'r2:s6.png', file_name: 's6.png' });
    // ❌ 文件夹标记不该混进来
    rawInsert(env, { id: 'folder:x', is_folder: 1, folder_path: 'x', storage: 'folder', file_name: 'x', share_slug: 'zzz' });

    const res = await listSharedRecords(env);
    const ids = res.files.map((f) => f.name).sort();
    check('返回 4 条', res.files.length === 4, `实际 ${res.files.length}: ${ids.join(',')}`);
    check('含 slug 的 s1 在列', ids.includes('r2:s1.png'));
    check('含密码的 s2 在列', ids.includes('r2:s2.png'));
    check('含过期的 s3 在列', ids.includes('r2:s3.png'));
    check('旧分享标记的 s4 在列', ids.includes('r2:s4.png'));
    check('残留计数的 s5 不在列（revoke 语义正确）', !ids.includes('r2:s5.png'));
    check('普通文件 s6 不在列', !ids.includes('r2:s6.png'));
    check('文件夹标记不在列', !ids.includes('folder:x'));
    const s4 = res.files.find((f) => f.name === 'r2:s4.png');
    check('历史计数不再返回', !('shareDownloadCount' in s4.metadata));
  }

  // ==========================================================================
  console.log('[F2] 权威 D1 分享列表的读取回执');
  {
    const env = makeEnv();
    env.KVAULT_REQUIRE_D1 = '1';
    let scans = 0, fault = '';
    env.img_url = {
      async get(){return null},
      async list(){
        scans++;
        return {list_complete:true,keys:[{name:'r2:stale-share',metadata:{
          fileName:'stale.txt',TimeStamp:1,storageType:'r2',shareSlug:'stale-share',
        }}]};
      },
    };
    const now = Date.now();
    for (const row of [
      {id:'slug',kv_key:'r2:slug.txt',file_name:'slug.txt',uploaded_at:40,share_slug:'fixture-slug'},
      {id:'password',kv_key:'r2:password.txt',file_name:'password.txt',uploaded_at:30,share_password_hash:'synthetic-hash'},
      {id:'expiry',kv_key:'r2:expiry.txt',file_name:'expiry.txt',uploaded_at:20,share_expires_at:now-86400000},
      {id:'quota',kv_key:null,file_name:'quota.txt',uploaded_at:10,share_max_downloads:7},
      {id:'not-shared',kv_key:'r2:plain.txt',share_download_count:9},
      {id:'trashed-share',kv_key:'r2:trashed.txt',share_slug:'trashed-fixture'},
      {id:'folder:marked',kv_key:'folder:marked',is_folder:1,storage:'folder',folder_path:'marked',share_slug:'folder-fixture'},
    ]) rawInsert(env,row);
    env._db.prepare("UPDATE files SET trashed_at=88 WHERE id='trashed-share'").run();
    const prepare=env.DB.prepare;
    env.DB.prepare=sql=>{
      if (!/SELECT \* FROM files/i.test(sql) || !/share_slug IS NOT NULL/.test(sql)) return prepare(sql);
      if(fault==='throw') throw Error('fixture D1 shares read unavailable');
      const stmt=prepare(sql);
      return {...stmt,async all(){
        const actual=await stmt.all();
        if(fault==='false') return {success:false,results:[]};
        if(fault==='missing') return {results:actual.results};
        if(fault==='wrongSuccess') return {...actual,success:'true'};
        if(fault==='badResults') return {success:true,results:null};
        if(fault==='badRow') return {success:true,results:[{...actual.results[0],id:null,file_size:'garbage'}]};
        if(fault==='duplicateRow') return {success:true,results:[actual.results[0],actual.results[0]]};
        if(fault==='outOfScope') return {success:true,results:[{...actual.results[0],trashed_at:1}]};
        if(fault==='notShared') return {success:true,results:[{...actual.results[0],share_slug:null,share_password_hash:null,share_expires_at:null,share_max_downloads:0}]};
        return actual;
      }};
    };
    const request=(e=env,query='')=>shareList({env:e,request:new Request('https://fixture.invalid/api/manage/shares'+query)});
    const good=await request(), body=await good.json();
    check('真实D1分享列表保留 slug/密码/过期/历史配额及原排序，排除回收普通文件标记',
      good.status===200&&body.success&&body.source==='d1'&&body.count===4&&
      body.shares.map(s=>s.kvKey).join(',')==='r2:slug.txt,r2:password.txt,r2:expiry.txt,quota'&&
      body.stats.total===4&&body.stats.active===3&&body.stats.expired===1&&body.stats.passwordProtected===1);
    check('分享 URL、密码/有效期及 includeStats 参数不变且不暴露哈希',
      body.shares[0].sharePath==='/s/fixture-slug'&&body.shares[1].passwordProtected===true&&
      !Object.hasOwn(body.shares[1],'sharePasswordHash')&&body.shares[2].expired===true&&
      !Object.hasOwn(await (await request(env,'?includeStats=0')).json(),'stats'));
    for(fault of ['throw','false','missing','wrongSuccess','badResults','badRow','duplicateRow','outOfScope','notShared']){
      invalidateFileList();
      const response=await request(), failure=await response.json();
      check('D1 '+fault+'：权威查询失败503且不返回假成功、列表或统计',
        response.status===503&&response.headers.get('Cache-Control')?.includes('no-store')&&
        failure.success===false&&failure.code==='D1_UNAVAILABLE'&&
        !Object.hasOwn(failure,'shares')&&!Object.hasOwn(failure,'stats'));
    }
    fault='';
    const missing=await request({img_url:env.img_url,KVAULT_REQUIRE_D1:'1'});
    check('已要求D1但绑定缺失：503无KV回落',missing.status===503);
    const unhealthy=await request({...env,KVAULT_REQUIRE_D1:undefined,img_url:{...env.img_url,async get(){throw Error('fixture authority unavailable')}}});
    check('权威标记不可读：503无KV回落',unhealthy.status===503);
    const markerEnv={...env,KVAULT_REQUIRE_D1:undefined,img_url:{...env.img_url,async get(key){
      return key==='config:d1-authority'?{databaseId:'fixture-authority',activatedAt:1}:null;
    }}};
    const markerGood=await request(markerEnv);
    fault='false';
    const markerBad=await request(markerEnv);
    fault='';
    check('仅由正式权威标记激活的D1同样区分真实4条与失败伪空',
      markerGood.status===200&&(await markerGood.json()).count===4&&markerBad.status===503);
    check('权威路径或权威故障始终零KV扫描',scans===0,String(scans));
    const emptyEnv={...makeEnv(),KVAULT_REQUIRE_D1:'1',img_url:env.img_url};
    const empty=await request(emptyEnv), emptyBody=await empty.json();
    check('明确成功的空D1分享列表才返回真实0',empty.status===200&&emptyBody.count===0&&emptyBody.stats.total===0);
    invalidateFileList();
    const legacy=await request({img_url:env.img_url}), legacyBody=await legacy.json();
    check('未接管迁移兼容期仍可读取旧分享',legacy.status===200&&legacyBody.count===1&&
      legacyBody.shares[0].shareSlug==='stale-share'&&scans===1);
  }

  // ==========================================================================
  console.log('[G] LIKE 特殊字符转义');
  {
    const env = makeEnv();
    // 目录名里含 % 和 _ —— 若不转义会被当通配符，误伤其他目录
    rawInsert(env, { id: 'p1', folder_path: '100%done' });
    rawInsert(env, { id: 'p2', folder_path: '100Xdone' });   // % 若未转义会匹配到这行
    rawInsert(env, { id: 'p3', folder_path: 'a_b' });
    rawInsert(env, { id: 'p4', folder_path: 'aXb' });        // _ 若未转义会匹配到这行

    const cleared = await clearFolderPath(env, '100%done', false);
    check('含%的目录非递归只清自己', cleared === 1, String(cleared));
    check('100Xdone 未被误伤', env._db.prepare("SELECT folder_path FROM files WHERE id='p2'").get().folder_path === '100Xdone');

    const cleared2 = await clearFolderPath(env, 'a_b', false);
    check('含_的目录非递归只清自己', cleared2 === 1, String(cleared2));
    check('aXb 未被误伤', env._db.prepare("SELECT folder_path FROM files WHERE id='p4'").get().folder_path === 'aXb');

    // 递归场景：前缀里的特殊字符同样要转义
    const env2 = makeEnv();
    rawInsert(env2, { id: 'q1', folder_path: '50%off/sub' });
    rawInsert(env2, { id: 'q2', folder_path: '50Xoff/sub' });
    const r = await clearFolderPath(env2, '50%off', true);
    check('递归时 % 也正确转义', r === 1, String(r));
    check('50Xoff 未被误伤', env2._db.prepare("SELECT folder_path FROM files WHERE id='q2'").get().folder_path === '50Xoff/sub');
  }

  // ==========================================================================
  console.log('[H] D1 未绑定 → 全部 disabled（回落 KV 的信号）');
  {
    const bare = { img_url: { async list() { return { keys: [] }; } } };
    const checks = [
      ['listFolderStats', await listFolderStats(bare)],
      ['listMarkers', await listMarkers(bare)],
      ['ensureFolderMarker', await ensureFolderMarker(bare, 'x')],
      ['removeFolderMarkers', await removeFolderMarkers(bare, 'x')],
      ['moveFolder', await moveFolder(bare, 'a', 'b')],
      ['clearFolder', await clearFolder(bare, 'x')],
      ['folderHasContent', await folderHasContent(bare, 'x')],
      ['listSharedRecords', await listSharedRecords(bare)],
    ];
    for (const [name, res] of checks) {
      check(`${name} → disabled`, res.disabled === true, JSON.stringify(res));
    }
  }

  // ==========================================================================
  console.log('[I] 文件夹行不得混入文件列表');
  {
    const env = makeEnv();
    rawInsert(env, { id: 'file1', kv_key: 'r2:real.png', file_name: 'real.png' });
    rawInsert(env, { id: 'folder:ghost', is_folder: 1, folder_path: 'ghost', storage: 'folder', file_name: 'ghost' });

    const all = await listAllRecords(env);
    check('listAllRecords 只返回文件（1 条）', all.files.length === 1, `实际 ${all.files.length}`);
    check('文件名是 real.png', all.files[0]?.metadata?.fileName === 'real.png', all.files[0]?.metadata?.fileName);
    check('total 也只数文件', all.total === 1, String(all.total));
  }

  console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('测试异常:', error);
  process.exit(1);
});
