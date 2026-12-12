// Native Phase 2 acceptance on disposable loopback Pages/D1/KV/R2.
// This script is not a hosted deployment or real-provider test.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const source=resolve(process.argv[2]||'.');
const privateRead=path=>/^\/api\/(?:manage(?:\/|$)|admin(?:\/|$)|status$)/.test(path);
const uiCode=path=>/^\/assets\/.*\.(?:m?js|css)$/.test(path);
const view=section=>'[data-native-view="'+section+'"]';
const checks=[];

await withNavigationFixture(source,f=>f.withPages(async env=>{
  const {origin,browser,adminContext,activateD1}=env;
  await activateD1();
  const cookies=await adminContext.cookies();
  let scriptless;
  try {
    scriptless=await browser.newContext({baseURL:origin,javaScriptEnabled:false,viewport:{width:360,height:800}});
    const page=await scriptless.newPage();
    const paths=[];
    page.on('request',r=>paths.push(new URL(r.url()).pathname));
    await page.goto('/',{waitUntil:'domcontentloaded'});
    await page.locator('[data-native-skeleton]').waitFor();
    await page.locator('nav[aria-label="工作台分区"]').waitFor();
    assert.equal(paths.some(privateRead),false);
    checks.push('visible static skeleton and navigation with scripts disabled');
  } finally {await scriptless?.close();}

  for (const [width,theme] of [[1100,'light'],[360,'dark'],[1100,'dark'],[360,'light']]) {
    const ctx=await browser.newContext({baseURL:origin,viewport:{width,height:800},colorScheme:theme,
      storageState:{cookies,origins:[{origin,localStorage:[{name:'theme',value:theme}]}]}});
    const hold=Promise.withResolvers(), seen=Promise.withResolvers();
    try {
      const page=await ctx.newPage(), requests=[], errors=[];
      page.on('request',request=>requests.push(new URL(request.url()).pathname));
      page.on('pageerror',error=>errors.push(error.message));
      await page.route(/\/api\/auth\/check(?:\?|$)/,async route=>{
        seen.resolve();
        await hold.promise;
        await route.continue();
      });
      await page.goto('/',{waitUntil:'domcontentloaded'});
      const bound=AbortSignal.timeout(8000);
      await Promise.race([seen.promise,new Promise((_,reject)=>bound.addEventListener('abort',()=>reject(new Error('auth never requested')),{once:true}))]);
      const root=page.locator('#workspace-entry');
      const nav=page.getByRole('navigation',{name:'工作台分区',exact:true});
      const content=page.locator('#workspace-content');
      await nav.waitFor();
      await content.waitFor();
      assert.equal(await root.getAttribute('data-auth-state'),'pending');
      assert.equal(requests.some(privateRead),false,'auth gate leaked an early private call');
      assert.equal(await page.getByText('正在加载工作台',{exact:false}).count(),0);
      hold.resolve();
      await page.locator('#workspace-entry[data-auth-state="admin"][data-workspace-ready]').waitFor();
      await page.locator(view('home')).waitFor();
      assert.equal(await nav.count(),1);
      assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
      await page.evaluate(()=>{
        window.__nativeTestBody=document.body;
        window.__nativeTestHome=document.querySelector('[data-native-view="home"]');
      });
      await page.waitForLoadState('networkidle');
      const transitions=[];
      for (const section of ['files','settings','home']) {
        const start=requests.length;
        await nav.locator('a[data-section="'+section+'"]').click();
        await page.locator(view(section)).waitFor();
        transitions.push(...requests.slice(start).filter(uiCode));
        assert.equal(await nav.count(),1);
      }
      assert.deepEqual(transitions,[],'section navigation fetched code or CSS');
      assert.equal(await page.evaluate(()=>window.__nativeTestBody===document.body &&
        window.__nativeTestHome===document.querySelector('[data-native-view="home"]')),true,'navigation recreated the document or Home component');
      await page.goBack();
      await page.locator(view('settings')).waitFor();
      await page.goForward();
      await page.locator(view('home')).waitFor();
      assert.equal(requests.filter(path=>path==='/api/auth/check').length,1,'same-document history repeated auth bootstrap');
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
      assert.deepEqual(errors,[]);
      checks.push(width+' '+theme+': held auth, one navigation, shared DOM, code-free switches and history');
    } finally {hold.resolve();await ctx.close();}
  }

  const guest=await browser.newContext({baseURL:origin,viewport:{width:360,height:800}});
  try {
    const page=await guest.newPage(), requests=[];
    page.on('request',request=>requests.push(new URL(request.url()).pathname));
    const returnTo='/?view=settings&group=storage#review-fixture';
    await page.goto(returnTo);
    await page.waitForURL(url=>/^\/promo(?:\.html)?$/.test(url.pathname));
    assert.equal(new URL(page.url()).searchParams.get('from'),returnTo);
    const loginHref=await page.locator('[data-promo-login]').getAttribute('href');
    assert.equal(new URL(loginHref||'',origin).searchParams.get('redirect'),returnTo);
    assert.equal(requests.some(privateRead),false,'signed-out promo sent a private request');
    assert.equal((await guest.request.get('/api/manage/list?view=browser')).status(),401);
    checks.push('signed-out promo, exact login return and protected API remains denied');
  } finally {await guest.close();}
}));
console.log(JSON.stringify({environment:'isolated loopback Pages, D1/KV/R2 only',checks},null,2));
