import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';
const source = resolve(process.argv[2] || '.');
const shell = await readFile(source + '/index.html', 'utf8');
const independent = ['promo','login','share','collect','preview','show','vault'];
const aliases = ['/admin','/admin/','/admin.html','/admin/files','/admin/shares','/admin/trash','/admin/transfers','/admin/system','/upload','/upload/','/upload.html','/upload.html/'];
const proof = await withNavigationFixture(source, fx => fx.withPages(async env => {
  const guest = env.guestContext.request, admin = env.adminContext.request;
  for (const path of aliases) {
    for (const method of ['GET','HEAD']) {
      const res = await guest.fetch(path+'?q=x%26y&folder=sample&locate=f&retry=r&airdrop=123456', {method,maxRedirects:0});
      assert.equal(res.status(), 200, method+' '+path+' '+await res.text().then(s => s.slice(0, 100)));
      assert.equal(res.headers().location, undefined);
      assert.equal(await res.text(), method === 'HEAD' ? '' : shell, method+' '+path);
      assert.equal(res.headers()['cache-control'], 'no-store');
    }
  }
  for (const name of independent) {
    const res = await guest.get('/'+name+'?q=sample', {maxRedirects:0});
    assert.equal(res.status(),200,name);
    assert.equal(await res.text(), await readFile(source+'/'+name+'.html','utf8'),name);
    if (['collect','vault'].includes(name)) {
      assert.equal(res.headers()['x-frame-options'],'DENY');
      assert.equal(res.headers()['cache-control'],'no-store');
    }
    if (name==='preview') assert.match(res.headers()['content-security-policy'], /frame-src 'self'/);
  }
  await env.activateD1();
  const data=Buffer.from('K-Vault phase 4 loopback routing receipt');
  const fixture = {multipart:{storageMode:'r2',file:{name:'phase4-compat-route.txt',mimeType:'text/plain',buffer:data}}};
  assert.equal((await guest.post('/upload',fixture)).status(),401);
  assert.equal((await admin.post('/upload.html',fixture)).status(),405);
  const reply=await admin.post('/upload',fixture);
  assert.equal(reply.status(),200);
  const [receipt]=await reply.json();
  assert.match(receipt.src, /^\/file\//);
  const reread=await admin.get(receipt.src);
  assert.equal(reread.status(),200);
  assert.deepEqual(await reread.body(),data);
  return {documentReads:aliases.length*2,independent:independent.length,sha256:createHash('sha256').update(data).digest('hex')};
}));
console.log(proof);
