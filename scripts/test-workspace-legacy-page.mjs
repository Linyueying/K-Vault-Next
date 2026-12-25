import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as admin } from '../functions/admin/[[path]].js';
import { onRequestGet, onRequestHead, onRequestPost } from '../functions/upload.js';
import { onRequest as middleware } from '../functions/_middleware.js';
import { unusedKV, unusedD1 } from './fixtures/deployment-binding-shapes.mjs';

function fixture(path, method = 'GET', assetResponse) {
  const log = [];
  const request = new Request('http://localhost' + path, {
    method, headers: { Cookie: 'test-only=1', 'If-None-Match': '"old-shell"', Referer: 'http://localhost/private' },
  });
  const context = {
    request,
    env: { DB: unusedD1(), img_url: unusedKV(), ASSETS: { async fetch(req) {
      log.push(req);
      return assetResponse || new Response(req.method === 'HEAD' ? null : '<div id="workspace">index</div>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8', Etag: '"new-shell"' },
      });
    } } },
    async next() { return new Response('legacy next', { status: 404 }); },
  };
  return { context, log };
}

for (const [route, handler] of [
  ['/admin/files?q=sample&folder=directory&locate=example', admin],
  ['/admin/transfers?retry=example', admin],
  ['/admin/system?airdrop=open', admin],
  ['/admin.html?q=sample', middleware],
  ['/upload?folder=directory', onRequestGet],
  ['/upload.html?retry=example', middleware],
  ['/upload.html/?folder=directory', middleware],
]) {
  test('legacy navigation retains original route ' + route, async () => {
    const { context, log } = fixture(route);
    const response = await handler(context);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '<div id="workspace">index</div>');
    assert.equal(response.headers.get('Location'), null);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(log.length, 1);
    assert.equal(log[0].url, 'http://localhost/');
    assert.equal(log[0].method, 'GET');
    assert.deepEqual([...log[0].headers], []);
  });
}

test('legacy HEAD is bodyless; static and non-navigation paths stay separate', async () => {
  const head = fixture('/upload?folder=directory', 'HEAD');
  const result = await onRequestHead(head.context);
  assert.equal(result.status, 200);
  assert.equal(head.log[0].url, 'http://localhost/');
  assert.equal(head.log[0].method, 'HEAD');
  assert.equal(result.body, null);
  for (const route of ['/admin/asset.js', '/admin/asset.css']) {
    const { context, log } = fixture(route);
    assert.equal((await admin(context)).status, 404);
    assert.equal(log.length, 0);
  }
  for (const route of ['/admin.html', '/upload.html']) {
    const { context, log } = fixture(route, 'POST');
    const response = await middleware(context);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('Allow'), 'GET, HEAD');
    assert.equal(log.length, 0);
  }
  const independent = fixture('/vault.html');
  assert.equal((await middleware(independent.context)).status, 404);
  assert.equal(independent.log.length, 0);
  assert.equal(typeof onRequestPost, 'function');
});

test('missing or redirecting legacy document fails closed without changing browser location', async () => {
  for (const assetResponse of [
    new Response(null, { status: 301, headers: { Location: '/index.html' } }),
    new Response('bogus', { headers: { 'Content-Type': 'text/plain' } }),
  ]) {
    const { context } = fixture('/admin/files', 'GET', assetResponse);
    const response = await admin(context);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Location'), null);
  }
});

test('canonical upload POST remains the original storage handler', async () => {
  const upload = await readFile(new URL('../functions/upload.js', import.meta.url), 'utf-8');
  assert.match(upload, /export const onRequestPost = observeUploadRequest\('direct', handleDirectUpload\)/);
});

test('retired document data is test-only: aliases return the native app, fixture bytes cannot be served by Pages', async () => {
  const {access} = await import('node:fs/promises');
  const {historicDocumentBytes} = await import('./historic-document.mjs');
  const routes=JSON.parse(await readFile(new URL('../_routes.json',import.meta.url),'utf8'));
  const match=(rule,path)=>new RegExp('^'+rule.split('*').map(x=>x.replace(/[^a-zA-Z0-9_/-]/g,'\\$&')).join('.*')+'$').test(path);
  for(const stem of ['admin','upload']){
    await assert.rejects(access(new URL('../'+stem+'.html',import.meta.url)),{code:'ENOENT'});
    assert.ok(historicDocumentBytes(stem+'.html')?.includes(Buffer.from('id="app"')));
    for(const method of ['GET','HEAD']){
      const pathname='/scripts/fixtures/legacy-workspace/'+stem+'.fixture';
      assert.ok(routes.include.some(rule=>match(rule,pathname)) && !routes.exclude.some(rule=>match(rule,pathname)),
        'the private test fixture must reach Functions, not a static bypass');
      const {context,log}=fixture(pathname,method);
      const response=await middleware(context);
      assert.equal(response.status,404);assert.equal(log.length,0,'do not consult ASSETS for a test fixture');
      assert.match(response.headers.get('Content-Type'),/^text\/plain/);
    }
  }
});
