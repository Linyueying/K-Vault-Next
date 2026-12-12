// Exercise authored legacy documents over actual loopback Pages/workerd.
// No remote host, provider credentials, or production data.
import assert from 'node:assert/strict';
import { access, cp, mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { withLocalPages } from './local-pages-runtime.mjs';

// Historical Phase 2/3 check. Give it a checkout which still has the two
// authored and routable documents; never inject a fixture into current Pages.
const root = resolve(process.argv[2] || resolve(import.meta.dirname, '../..'));
try {await Promise.all(['admin.html','upload.html'].map(f=>access(join(root,f))));}
catch {throw Error('这是旧双文档验收脚本；请提供保留原文档的阶段 2/3 工作树。当前入口使用 phase4-route-compatibility。');}
const cli = resolve(process.env.KVAULT_WRANGLER_CLI || join(root, 'node_modules/wrangler/bin/wrangler.js'));
const fixture = await mkdtemp(join(tmpdir(), 'native-stage2-routes-'));
const site = join(fixture, 'site');
const state = join(fixture, 'state');
const interruption = new AbortController();
const stop = () => interruption.abort(new Error('route smoke interrupted'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
let count = 0;
try {
  await mkdir(site);
  await mkdir(state);
  for (const entry of await readdir(root, {withFileTypes:true})) {
    if ((entry.isDirectory() && ['assets','functions'].includes(entry.name)) ||
        (entry.isFile() && (/^[a-zA-Z0-9_-]+\.html$/.test(entry.name) || ['_headers','_routes.json','_redirects'].includes(entry.name)))) {
      await cp(join(root,entry.name),join(site,entry.name),{recursive:true,verbatimSymlinks:true});
    }
  }
  await withLocalPages(site, fixture, state, async origin => {
    const get = (path, method='GET') => fetch(origin+path,{
      method,redirect:'manual',signal:AbortSignal.timeout(8000),
    });
    const cases = [
      ['/admin', '/assets/js/admin.js'], ['/admin/', '/assets/js/admin.js'],
      ['/admin.html', '/assets/js/admin.js'], ['/admin.html/', '/assets/js/admin.js'],
      ['/admin/files?folder=sample%2Fchild&q=x%2By','/assets/js/admin.js'],
      ['/admin/system?group=storage','/assets/js/admin.js'],
      ['/upload?folder=sample%2Fchild','/assets/js/index.js'],
      ['/upload/','/assets/js/index.js'], ['/upload.html','/assets/js/index.js'],
      ['/upload.html/','/assets/js/index.js'],
    ];
    for (const [path, expected] of cases) {
      const response = await get(path);
      assert.equal(response.status,200,path);
      assert.equal(response.headers.get('location'), null,path);
      assert.match(response.headers.get('content-type')||'',/^text\/html\b/i,path);
      assert.equal(response.headers.get('cache-control'),'no-store',path);
      const html = await response.text();
      assert.ok(html.includes(expected),path+' must serve the actual legacy document');
      assert.ok(!html.includes('/assets/js/native-workspace/'),path+' must not mount the new entry');
      const head = await get(path,'HEAD');
      assert.equal(head.status,200,path+' HEAD');
      assert.equal(head.headers.get('location'),null);
      assert.equal(await head.text(),'');
      count+=2;
    }
    for (const path of ['/admin.html','/upload.html']) {
      const response = await get(path,'POST');
      assert.equal(response.status,405,path);
      assert.equal(response.headers.get('allow'),'GET, HEAD');
      count++;
    }
    assert.equal((await get('/admin/test-fixture.css')).status,404);
    count++;
  },{cli,interruption,user:'native-stage2-fixture',sitePassword:'local-only-route-fixture'});
  console.log(JSON.stringify({checks:count,environment:'loopback Pages/workerd only',providerRequests:0}));
} finally {
  process.off('SIGINT',stop);
  process.off('SIGTERM',stop);
  await rm(fixture,{recursive:true,force:true});
}
