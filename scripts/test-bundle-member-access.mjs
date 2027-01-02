import assert from 'node:assert/strict';
import test from 'node:test';
import {buildBundlePasswordFields,deleteBundle} from '../functions/utils/share-bundle.js';
import {buildPasswordFields} from '../functions/utils/share-options.js';
import {createFixture,fixtures,groupPass,memberPass,cookiePair,png} from './bundle-member-fixture.mjs';

async function session(t,options) {
  const f=await createFixture(options); t.after(f.close);
  const result=await f.list(); assert.equal(result.status,200);
  const data=await result.json(), cookie=cookiePair(result), path=data.files[0].fileUrl;
  return {f,data,cookie,path,result};
}
const headers=cookie=>({'Cookie':cookie});
function privateResult(r,code) {
  assert.equal(r.status,code);
  assert.match(r.headers.get('Cache-Control')||'',/private.*no-store/);
  assert.match(r.headers.get('Cache-Control'),/no-transform/);
  assert.equal(r.headers.get('CDN-Cache-Control'),'no-store');
  assert.equal(r.headers.get('Cloudflare-CDN-Cache-Control'),'no-store');
  assert.equal(r.headers.get('Location'),null);
}

test('snapshot listing emits scoped addresses, protected cookies and no provider keys or passwords',async t=>{
  const {f,data,cookie,path,result}=await session(t);
  const shortlink=await f.fetchRoute('/s/scope-a');
  assert.equal(shortlink.status,302);
  const destination=new URL(shortlink.headers.get('Location'));
  assert.equal(destination.pathname,'/share.html');
  assert.equal(destination.searchParams.get('b'),'scope-a');
  assert.equal(destination.searchParams.has('password'),false);
  assert.equal((await f.list('scope-a','')).status,401);
  assert.equal((await f.list('scope-a','wrong')).status,403);
  assert.ok(data.passwordProtected && !data.filePasswordRequired);
  assert.ok(data.files[2].memberPasswordRequired && !data.files[0].memberPasswordRequired);
  assert.match(result.headers.get('set-cookie'),/Path=\/file\/__kvault_internal\/bundle\/scope-a\/;.+HttpOnly; Secure; SameSite=Strict/);
  for(const secret of [groupPass,memberPass,...fixtures.map(e=>e.id)]) assert.ok(!JSON.stringify(data).includes(secret));
  assert.ok(!cookie.includes(groupPass) && !path.includes('?'));
  const other=await f.list('scope-b'), otherData=await other.json();
  assert.notEqual(path,otherData.files[0].fileUrl);
  privateResult(await f.fetchRoute(otherData.files[0].fileUrl,{headers:headers(cookie)}),401);
  // A copied address conveys a member locator, not a logged-in browser.
  privateResult(await f.fetchRoute(path),401);
  privateResult(await f.fetchRoute(path,{method:'HEAD',headers:{Cookie:'kv_bundle_visit=invalid'}}),401);
  assert.equal(f.reads.object,0);
});
test('authorized GET, HEAD, ranges, conditional requests and bitmap thumbnails all retain the same scope',async t=>{
  const {f,cookie,path}=await session(t);
  let r=await f.fetchRoute(path,{headers:headers(cookie)}); privateResult(r,200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),png);
  const etag=r.headers.get('ETag'); assert.ok(etag);
  r=await f.fetchRoute(path,{method:'HEAD',headers:headers(cookie)}); privateResult(r,200); assert.equal(r.body,null);
  r=await f.fetchRoute(path,{headers:{...headers(cookie),Range:'bytes=0-3'}}); privateResult(r,206);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),png.subarray(0,4));
  r=await f.fetchRoute(path,{headers:{...headers(cookie),'If-None-Match':etag}}); privateResult(r,304);
  r=await f.fetchRoute(path+'?thumbnail=1',{headers:headers(cookie)}); privateResult(r,200);
  assert.equal(r.headers.get('X-Thumbnail'),'1'); assert.deepEqual(Buffer.from(await r.arrayBuffer()),png);
  assert.ok(f.records.delete('thumb:r2:'+fixtures[0].id));
  r=await f.fetchRoute(path+'?thumbnail=1',{headers:headers(cookie)}); privateResult(r,200);
  assert.equal(r.headers.get('X-Thumbnail'),null); assert.deepEqual(Buffer.from(await r.arrayBuffer()),png);
  const objects=f.reads.object;
  privateResult(await f.fetchRoute(path+'?thumbnail=1&thumbOnly=1',{headers:headers(cookie)}),404);
  assert.equal(f.reads.object,objects);
  const before={...f.reads};
  for(const [suffix,init] of [['?thumbnail=1',{}],['',{headers:{Range:'bytes=0-3'}}],['',{headers:{'If-None-Match':etag}}],['?preview=1',{method:'HEAD'}]])
    privateResult(await f.fetchRoute(path+suffix,init),401);
  assert.deepEqual(f.reads,before);
  const alias=await f.fetchRoute(path.replace('/file/','/thumb/'));
  assert.equal(alias.status,302); assert.equal(new URL(alias.headers.get('Location')).pathname,path);
});
test('password rotation, expiry, revocation and slug re-creation invalidate saved access, not standalone public files',async t=>{
  const {f,cookie,path}=await session(t), slug='scope-a';
  await f.update(slug,await buildBundlePasswordFields('rotated'));
  privateResult(await f.fetchRoute(path,{headers:headers(cookie)}),401);
  let refreshed=cookiePair(await f.list(slug,'rotated'));
  privateResult(await f.fetchRoute(path,{headers:headers(refreshed)}),200);
  await f.update(slug,{expiresAt:Date.now()-60_000});
  privateResult(await f.fetchRoute(path,{headers:{...headers(refreshed),Range:'bytes=0-3'}}),410);
  await deleteBundle(f.env,slug);
  privateResult(await f.fetchRoute(path,{headers:headers(refreshed)}),404);
  await f.update(slug,{slug,createdAt:Date.now(),type:'files',fileIds:['r2:'+fixtures[0].id]});
  privateResult(await f.fetchRoute(path,{headers:headers(refreshed)}),404);
  assert.equal((await f.fetchRoute('/file/'+encodeURIComponent('r2:'+fixtures[0].id))).status,200);
});
test('snapshot reorder does not switch bytes; removal and trash deny before storage',async t=>{
  const {f,cookie,path}=await session(t);
  await f.update('scope-a',{fileIds:[1,0].map(i=>'r2:'+fixtures[i].id)});
  let r=await f.fetchRoute(path,{headers:headers(cookie)}); privateResult(r,200); assert.deepEqual(Buffer.from(await r.arrayBuffer()),png);
  await f.update('scope-a',{fileIds:['r2:'+fixtures[1].id]});
  const before={...f.reads};
  privateResult(await f.fetchRoute(path,{method:'HEAD',headers:headers(cookie)}),404);
  const live=(await (await f.list('live-photos','')).json()).files.find(x=>x.fileName===fixtures[1].name).fileUrl;
  f.env._db.prepare('UPDATE files SET trashed_at=10000 WHERE kv_key=?').run('r2:'+fixtures[1].id);
  privateResult(await f.fetchRoute(live+'?thumbnail=1'),404);
  assert.deepEqual(f.reads,before);
});
test('unconfirmed D1 snapshot membership receipt cannot serve removed member bytes',async t=>{
  const {f,cookie,path}=await session(t);
  const originalDb=f.env.DB;
  const retained='r2:'+fixtures[1].id, removed='r2:'+fixtures[0].id;
  await f.update('scope-a',{fileIds:[retained]});
  const before={...f.reads};
  // The old list is deliberately returned in a receipt that does not confirm
  // a current D1 read. It is not evidence that the formerly selected member
  // is still authorized. Do not read bytes on this failure.
  let faults=0;
  const failed = [
    actual=>({...actual,success:false,results:[{file_id:removed},...actual.results]}),
    actual=>({results:[{file_id:removed},...actual.results]}),
    actual=>({...actual,success:true,results:undefined}),
    actual=>({...actual,success:true,results:[{file_id:removed},{file_id:''},...actual.results]}),
    actual=>({...actual,success:true,results:[{file_id:removed},{file_id:removed},...actual.results]}),
  ];
  let fault=failed[0];
  f.env.DB={...originalDb,prepare(sql){
    const statement=originalDb.prepare(sql);
    if(!sql.includes('SELECT m.file_id FROM bundles b CROSS JOIN bundle_files m'))return statement;
    return {...statement,bind(...args){
      const bound=statement.bind(...args);
      // D1 fixture batches execute the actual SQL transaction through this
      // method. Preserve the original receipt fault matrix on its member result.
      return {...bound,execute(){
        const actual=bound.execute();
        faults++;
        assert.deepEqual(actual.results.map(row=>row.file_id),[retained]);
        return fault(actual);
      }};
    }};
  }};
  for(const transform of failed){
    fault=transform;
    const unconfirmed=await f.fetchRoute(path,{headers:headers(cookie)});
    assert.equal(unconfirmed.status,503,'a failed membership receipt is not authorization; provider read delta '+(f.reads.object-before.object));
    privateResult(unconfirmed,503);
    assert.deepEqual(f.reads,before);
  }
  assert.equal(faults,failed.length);
  f.env.DB=originalDb;
  privateResult(await f.fetchRoute(path,{headers:headers(cookie)}),404);
  assert.deepEqual(f.reads,before);
  const current=await f.list();
  assert.equal(current.status,200);
  const rows=(await current.json()).files;
  assert.deepEqual(rows.map(row=>row.fileName),[fixtures[1].name]);
  const retainedResponse=await f.fetchRoute(rows[0].fileUrl,{headers:headers(cookiePair(current))});
  privateResult(retainedResponse,200);
  assert.deepEqual(Buffer.from(await retainedResponse.arrayBuffer()),fixtures[1].bytes);
});
test('live-folder membership is current: recursive scope, root boundary, move out and similarly named sibling',async t=>{
  const {f}=await session(t);
  const listing=async()=> (await (await f.list('live-photos','')).json()).files;
  f.env._db.prepare('UPDATE files SET share_title=?,share_description=? WHERE kv_key=?')
    .run('独立文件标题','独立文件说明','r2:'+fixtures[0].id);
  const original=await listing(); assert.equal(original.length,2);
  assert.ok(original.every(row=>!Object.hasOwn(row,'shareTitle')&&!Object.hasOwn(row,'shareDescription')));
  assert.ok(!JSON.stringify(original).includes('独立文件标题')&&!JSON.stringify(original).includes('独立文件说明'));
  const child=original.find(e=>e.fileName===fixtures[1].name).fileUrl;
  const direct=original.find(e=>e.fileName===fixtures[0].name).fileUrl;
  privateResult(await f.fetchRoute(child),200);
  f.env._db.prepare('UPDATE files SET folder_path=? WHERE kv_key=?').run('Photos/other','r2:'+fixtures[2].id);
  assert.ok(!(await listing()).some(e=>e.fileName===fixtures[2].name));
  await f.update('live-photos',{includeSubfolders:false}); privateResult(await f.fetchRoute(child),404);
  privateResult(await f.fetchRoute(direct),200);
  f.env._db.prepare('UPDATE files SET folder_path=? WHERE kv_key=?').run('photos-extra','r2:'+fixtures[0].id);
  privateResult(await f.fetchRoute(direct,{headers:{Range:'bytes=0-1'}}),404);
  await f.update('live-photos',{folderPath:'',includeSubfolders:false});
  privateResult(await f.fetchRoute(child),404);
});
test('standalone password and expiry still apply; scoped file grants cannot authorize another route',async t=>{
  const {f,data,cookie}=await session(t), locked=data.files[2].fileUrl;
  const raw='/file/'+encodeURIComponent('r2:'+fixtures[2].id);
  const before={...f.reads};
  const need=await f.fetchRoute(locked,{headers:headers(cookie)}); privateResult(need,401);
  assert.equal(need.headers.get('X-KVault-Access-Required'),'file');
  privateResult(await f.fetchRoute(locked+'?unlock=1',{method:'POST',headers:{...headers(cookie),'X-File-Password':'wrong'}}),403);
  assert.deepEqual(f.reads,before);
  const grant=await f.fetchRoute(locked+'?unlock=1',{method:'POST',headers:{...headers(cookie),'X-KVault-File-Password':encodeURIComponent(memberPass)}});
  privateResult(grant,204); assert.ok(grant.headers.get('set-cookie').includes('Path='+locked+';'));
  const both=cookie+'; '+cookiePair(grant);
  privateResult(await f.fetchRoute(locked,{headers:headers(both)}),200);
  assert.equal((await f.fetchRoute(raw,{headers:headers(both)})).status,401);
  assert.equal((await f.fetchRoute(raw+'?password='+encodeURIComponent(memberPass))).status,200);
  const next=await buildPasswordFields('new file password');
  f.env._db.prepare('UPDATE files SET share_password_hash=?,share_password_salt=? WHERE kv_key=?')
    .run(next.sharePasswordHash,next.sharePasswordSalt,'r2:'+fixtures[2].id);
  privateResult(await f.fetchRoute(locked,{headers:headers(both)}),401);
  f.env._db.prepare('UPDATE files SET share_expires_at=1 WHERE kv_key=?').run('r2:'+fixtures[2].id);
  privateResult(await f.fetchRoute(locked,{headers:headers(both)}),410);
  assert.equal((await f.fetchRoute(raw)).status,410);
});
test('missing signing secret denies protected browsing; unrelated account/bot secrets are never substituted',async t=>{
  const f=await createFixture({secret:''}); t.after(f.close);
  f.env.BASIC_PASS='unused test'; f.env.TG_BOT_TOKEN='unused';
  assert.equal((await f.list('scope-a','')).status,401);
  const blocked=await f.list(); assert.equal(blocked.status,503); assert.equal((await blocked.json()).error,'BUNDLE_VISITOR_KEY_REQUIRED');
  assert.equal(blocked.headers.get('Set-Cookie'),null);
  const publicRows=(await (await f.list('live-photos','')).json()).files;
  privateResult(await f.fetchRoute(publicRows[0].fileUrl),200);
  f.env.TG_FILE_URL_SECRET='compatible test alias';
  assert.equal((await f.list()).status,200);
});
test('visitor receipts expire, are origin-bound and cannot be reused after signing-key rotation',async t=>{
  const {f,cookie,path}=await session(t), before={...f.reads};
  privateResult(await f.route(new Request('https://other-fixture.invalid'+path,{headers:headers(cookie)})),401);
  const now=Date.now(); const fake=t.mock.method(Date,'now',()=>now+13*3600*1000);
  privateResult(await f.fetchRoute(path,{headers:headers(cookie)}),401);
  fake.mock.restore();
  f.env.FILE_URL_SECRET='rotated test signing secret';
  privateResult(await f.fetchRoute(path,{headers:headers(cookie)}),401);
  const changed=await f.list(), newCookie=cookiePair(changed), newPath=(await changed.json()).files[0].fileUrl;
  assert.notEqual(path,newPath); privateResult(await f.fetchRoute(path,{headers:headers(newCookie)}),404);
  assert.deepEqual(f.reads,before);
  privateResult(await f.fetchRoute(newPath,{headers:headers(newCookie)}),200);
});
test('legacy KV folder revalidates a current record, not just the cached listing',async t=>{
  const {f}=await session(t,{kvOnly:true});
  const before={...f.reads};
  assert.equal((await f.fetchRoot('/api/share-info?b=live-photos')).status,503,'normal HTTP cannot use an old KV-only fixture');
  assert.deepEqual(f.reads,before);
  const rows=(await (await f.list('live-photos','')).json()).files;
  const row=rows.find(x=>x.fileName===fixtures[0].name);
  assert.match(row.fileUrl,/\/k\d+\./);
  privateResult(await f.fetchRoute(row.fileUrl),200);
  const record=f.records.get('r2:'+fixtures[0].id);
  record.metadata={...record.metadata,folderPath:'private'};
  privateResult(await f.fetchRoute(row.fileUrl),404);
});
