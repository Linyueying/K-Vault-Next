import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';
const source = resolve(process.argv[2] || '.');
const shell = await readFile(source + '/index.html', 'utf8');
const independent = ['promo','login','share','collect','preview','show','vault','webdav','index2','collect-admin','gallery','paste'];
const aliases = ['/admin','/admin/','/admin.html','/admin.html/','/admin/files','/admin/shares','/admin/trash','/admin/transfers',
  '/admin/system','/admin/settings','/admin/storage','/admin/access','/upload','/upload/','/upload.html','/upload.html/'];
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
  // Verify the actual login handoff, not just the HTML returned by the alias.
  const bookmark='/admin/system?source=a&source=b#security-settings';
  const page=await env.guestContext.newPage(),privateReads=[],errors=[];
  try {
    await page.setViewportSize({width:360,height:800});
    page.on('pageerror',e=>errors.push(e.name));
    page.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(/^\/api\/(admin|manage)\//.test(path))privateReads.push(path);
    });
    await page.goto(bookmark);
    await page.waitForURL(u=>u.pathname==='/promo'||u.pathname==='/promo.html');
    assert.equal(new URL(page.url()).searchParams.get('from'),bookmark);
    const login=page.locator('[data-promo-login]');
    await login.waitFor();
    await page.waitForFunction(path=>new URL(document.querySelector('[data-promo-login]').href).searchParams.get('redirect')===path,bookmark);
    const target=new URL(await login.getAttribute('href'),env.origin);
    assert.equal(target.origin,env.origin);
    assert.match(target.pathname,/^\/login(?:\.html)?$/);
    assert.deepEqual(privateReads,[]);
    await env.login(page,target.searchParams.get('redirect'));
    const security=page.locator('[data-native-view=settings]').getByRole('heading',{name:'访问与安全',exact:true});
    await security.waitFor();
    assert.equal(page.url(),env.origin+bookmark);
    const doc=await page.evaluate(()=>performance.timeOrigin);
    await page.locator('nav a[data-section=shares]').click();
    await page.locator('[data-native-view=shares]').waitFor();
    await page.goBack();await security.waitFor();
    assert.equal(page.url(),env.origin+bookmark);
    assert.equal(await page.evaluate(()=>performance.timeOrigin),doc);
    await page.reload();await security.waitFor();
    assert.equal(page.url(),env.origin+bookmark);
    assert.equal(privateReads.includes('/api/manage/list'),false);
    assert.deepEqual(errors,[]);
  } finally {await page.close();}
  return {documentReads:aliases.length*2,independent:independent.length,securityBookmark:'login / Back / reload',sha256:createHash('sha256').update(data).digest('hex')};
}));
console.log(proof);
