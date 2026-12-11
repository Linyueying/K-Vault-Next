import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/api/manage/list.js';
import { makeMigratedEnv } from './test-utils.mjs';

function page(env, params) {
  return onRequest({env, request: new Request('https://kvault.test/api/manage/list?' + new URLSearchParams({view:'browser', ...params}))});
}

test('D1 scoped pages use bounded keysets, include Unicode queries, and never return total counts', async () => {
  const env = makeMigratedEnv();
  env.img_url = {get: async () => null, list: () => { throw Error('unexpected KV path'); }};
  const insert = env._db.prepare(`INSERT INTO files
    (id, kv_key, file_name, file_size, file_type, folder_path, uploaded_at, trashed_at, is_folder, storage)
    VALUES(?,?,?,100,'document',?,1800000000000,?,?,'r2')`);
  for (let i = 0; i < 604; ++i) {
    const id = String(i).padStart(4,'0');
    // Test legacy rows whose persisted classification is still 'document'.
    const name = i === 401 ? 'ÉTÉ-相册.JPG' : i === 510 ? 'clip.OGG' : i === 580 ? 'été-hidden.JPG' : 'note.txt';
    insert.run(id,'object-' + id, name, i % 2 ? '2026/photos' : '', i === 580 ? 100 : null, i === 402 ? 1 : 0);
  }
  const marks = [];
  let after = '';
  do {
    const res = await page(env,{scope:'all',type:'image',q:'été',after});
    assert.equal(res.status,200);
    assert.match(res.headers.get('Cache-Control'),/^no-store/);
    const data = await res.json();
    assert.deepEqual(Object.keys(data), ['keys','after']);
    assert.ok(data.keys.length <= 200);
    marks.push(data.keys.map(item => item.metadata.fileName));
    after = data.after;
  } while (after);
  assert.deepEqual(marks,[[],[],['ÉTÉ-相册.JPG'],[]]);
  const audio = await page(env,{scope:'all',type:'audio',after:'d:0509'});
  const video = await page(env,{scope:'all',type:'video',after:'d:0509'});
  assert.deepEqual((await audio.json()).keys, []);
  assert.deepEqual((await video.json()).keys.map(key => key.name), ['object-0510']);
  const folder = await page(env,{scope:'folder',q:'相册',folder:'2026/photos',after:'d:0399'});
  const root = await page(env,{scope:'folder',q:'相册',folder:'',after:'d:0399'});
  assert.equal((await folder.json()).keys.length,1);
  assert.equal((await root.json()).keys.length,0);
});
test('KV scoped sparse pages advance their own cursor and filter metadata before returning', async () => {
  const calls = [];
  const env = {img_url:{
    get: async () => null,
    list: async ({cursor,limit}) => {
      calls.push([limit,cursor]); return cursor ? {
        keys:[{name:'record-2',metadata:{fileName:'相册.png',TimeStamp:1,folderPath:'2026/other'}}],
        list_complete:true,
      } : {
        keys:[{name:'record-1',metadata:{fileName:'note.txt',TimeStamp:1}},
          {name:'folder:secret',metadata:{fileName:'相册.png',TimeStamp:1}},
          {name:'deleted',metadata:{fileName:'相册.png',TimeStamp:1,trashedAt:2}}],
        cursor:'next', list_complete:false,
      };
    },
  }};
  const query = {scope:'all',type:'image',q:'相册'};
  const first = await page(env,query);
  assert.deepEqual(await first.json(),{keys:[],after:'k:next'});
  const second = await page(env,{...query,after:'k:next'});
  assert.deepEqual((await second.json()).keys.map(row => row.name),['record-2']);
  assert.deepEqual(calls,[[200,undefined],[200,'next']]);
  assert.equal((await page(env,{...query,after:'d:42'})).status,400);
  assert.equal((await page(env,{...query,q:'x'.repeat(241)})).status,400);
  assert.equal((await page(env,{...query,type:'unknown'})).status,400);
});
