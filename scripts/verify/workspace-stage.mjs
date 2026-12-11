// @ts-check
// Stage 1–3 release gate: workspace routes are switched; the other twelve
// documents are still independently served by Pages, with their original CSPs.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';
import {verifyWorkspaceRoutes,verifyWorkspaceLoginGuard} from './single-workspace.mjs';

const source = resolve(process.argv[2] || '.');
const old = ['login','share','show','webdav','promo','gallery','collect','collect-admin','preview','vault','paste','index2'];
const physical=(await readdir(source,{withFileTypes:true})).filter(e=>e.isFile() && e.name.endsWith('.html')).map(e=>e.name).sort();
assert.deepEqual(physical,['index.html',...old.map(name=>name+'.html')].sort(),
  'Only the inactive admin/upload assets retire; all 12 independent documents still ship');
const workspace = ['/','/index.html','/admin','/admin.html','/admin/files','/admin/shares','/admin/transfers','/admin/trash',
  '/admin/system','/admin/access','/admin/storage','/upload','/upload.html'];
const result = await withNavigationFixture(source, fixture=>fixture.withPages(async env => {
  const shell = await readFile(join(source,'index.html'),'utf8');
  let reads = 0;
  for(const path of workspace) {
    const r = await env.guestContext.request.get(path+'?stage=workspace');
    assert.equal(r.status(),200,path);
    assert.equal(await r.text(),shell,path);
    reads++;
  }
  for(const name of old) {
    const text = await readFile(join(source,name+'.html'),'utf8');
    assert.notEqual(text,shell);
    for(const suffix of ['', '.html']) {
      const path = '/'+name+suffix+'?stage=workspace';
      const r = await env.guestContext.request.get(path);
      assert.equal(r.status(),200,path);
      assert.equal(await r.text(),text,'legacy asset changed: '+name);
      if(['vault','collect','collect-admin'].includes(name)) {
        assert.equal(r.headers()['x-frame-options'],'DENY',name);
        assert.equal(r.headers()['cache-control'],'no-store',name);
      } else if(name==='preview') assert.match(r.headers()['content-security-policy'],/frame-src 'self'/);
      reads++;
    }
  }
  const uploadReads=[];
  for (const path of ['/upload','/upload.html','/upload/','/upload.html/']) {
    for (const method of ['GET','HEAD']) {
      const r=await env.guestContext.request.fetch(path+'?retry=workspace-compat',{method,maxRedirects:0});
      assert.equal(r.status(),200,method+' '+path);
      assert.equal(r.headers().location,undefined,path);
      assert.match(r.headers()['content-type'],/^text\/html\b/);
      assert.equal(await r.text(),method==='HEAD'?'':shell,path);
      uploadReads.push(method+' '+path);
    }
  }
  await env.activateD1();
  const fixture=Buffer.from('K-Vault: verifying real upload method routing.\n');
  const args={multipart:{storageMode:'r2',file:{name:'route-proof.txt',mimeType:'text/plain',buffer:fixture}},maxRedirects:0};
  const denied=await env.guestContext.request.post('/upload',args);
  assert.equal(denied.status(),401);
  assert.equal((await denied.json()).code,'GUEST_UPLOAD_DISABLED');
  const accepted=await env.adminContext.request.post('/upload',args);
  assert.equal(accepted.status(),200);
  assert.match(accepted.headers()['content-type'],/^application\/json/);
  const result=await accepted.json();
  const path=(Array.isArray(result)?result[0]:result).src;
  assert.match(path,/^\/file\//);
  const reread=await env.adminContext.request.get(path);
  assert.equal(reread.status(),200);
  const bytes=await reread.body();
  assert.deepEqual(bytes,fixture);
  const aliasPost=await env.adminContext.request.post('/upload.html',args);
  assert.equal(aliasPost.status(),405,'HTML alias cannot accept writes');
  const uploadContract={reads:uploadReads.length,guestPost:401,adminPost:200,aliasPost:405,
    bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  return {reads,uploadContract,legacyDocuments:old.length,workspaceRoutes:workspace.length,
    workspace:await verifyWorkspaceRoutes(env),loginGuard:await verifyWorkspaceLoginGuard(env)};
}));
console.log(JSON.stringify(result));
