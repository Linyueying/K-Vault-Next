// @ts-check
// Stage 1–3 release gate: workspace routes are switched; the other twelve
// documents are still independently served by Pages, with their original CSPs.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';
import {verifyWorkspaceRoutes,verifyWorkspaceLoginGuard} from './single-workspace.mjs';

const source = resolve(process.argv[2] || '.');
const old = ['login','share','show','webdav','promo','gallery','collect','collect-admin','preview','vault','paste','index2'];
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
  return {reads,legacyDocuments:old.length,workspaceRoutes:workspace.length,
    workspace:await verifyWorkspaceRoutes(env),loginGuard:await verifyWorkspaceLoginGuard(env)};
}));
console.log(JSON.stringify(result));
