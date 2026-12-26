// Real share UI, middleware and local route handlers; all fixture storage and HTTP stay on loopback.
import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {extname} from 'node:path';
import {createFixture,fixtures,groupPass,memberPass} from './bundle-member-fixture.mjs';
import {onRequest as middleware} from '../functions/_middleware.js';
import {onRequest as shortlink} from '../functions/s/[slug].js';
import {onRequest as manageAuth} from '../functions/api/manage/_middleware.js';
import {onRequest as manageBundle} from '../functions/api/manage/share-bundle.js';

const required=process.env.KVAULT_FIRST_PAINT_BROWSER || process.env.KVAULT_PLAYWRIGHT_MODULE;
for(const keyMode of ['explicit v1','automatic D1 v2'])test('browser: scoped share member password, thumbnail, preview, download and independent file lock ('+keyMode+')', {
  skip:!required && 'Set KVAULT_PLAYWRIGHT_MODULE to run Chromium',
},async t=>{
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const automatic=keyMode==='automatic D1 v2';
  const f=await createFixture(automatic?{secret:''}:{}); t.after(f.close);
  const types={'.html':'text/html; charset=utf-8','.mjs':'text/javascript','.js':'text/javascript','.css':'text/css',
    '.woff2':'font/woff2','.woff':'font/woff','.png':'image/png','.ico':'image/x-icon','.svg':'image/svg+xml'};
  const log=[];
  let origin='';
  const server=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,origin), name=url.pathname;
      const request=new Request(url,{method:req.method,headers:req.headers});
      const next=async()=>{
        if(name.startsWith('/s/')) return shortlink({env:f.env,request,params:{slug:name.slice(3)}});
        if(name==='/api/share-info'||name.startsWith('/file/')||name.startsWith('/thumb/')) return f.dispatch(request);
        if(['/share.html','/preview.html'].includes(name) || name.startsWith('/assets/')) {
          try {return new Response(await readFile(new URL('..'+name,import.meta.url)),{headers:{'Content-Type':types[extname(name)]||'application/octet-stream'}});}
          catch{return new Response(null,{status:404});}
        }
        return new Response(null,{status:404});
      };
      const reply=await middleware({env:f.env,request,params:{},next,waitUntil(){}});
      log.push({name,path:url.pathname+url.search,status:reply.status,method:req.method});
      res.writeHead(reply.status,Object.fromEntries(reply.headers));
      res.end(reply.body ? Buffer.from(await reply.arrayBuffer()) : undefined);
    } catch {res.writeHead(500).end();}
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening'); origin='http://127.0.0.1:'+server.address().port;
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  if(automatic){
    await t.test('pending protected bundle asks the sharer to save settings, not the visitor to configure a secret',async t=>{
      const context=await browser.newContext();t.after(()=>context.close());
      await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
      const page=await context.newPage();page.setDefaultTimeout(7000);
      await page.goto(origin+'/s/scope-a');
      await page.getByPlaceholder('访问密码').fill(groupPass);
      await page.getByRole('button',{name:'解锁',exact:true}).click();
      await page.getByText(/请联系分享者重新保存合集设置/).waitFor();
      assert.equal(f.env._db.prepare('SELECT state FROM bundle_visitor_key').get().state,0);
    });
    // Legitimate local operator saves the existing bundle through actual root
    // and management authentication. Never initialize in a visitor request.
    Object.assign(f.env,{BASIC_USER:'fixture-admin',BASIC_PASS:'synthetic-local-password'});
    const request=new Request(origin+'/api/manage/share-bundle',{method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Basic '+btoa('fixture-admin:synthetic-local-password'),'Origin':origin},
      body:JSON.stringify({action:'update',slug:'scope-a'})});
    const route={request,env:f.env,params:{},data:{},waitUntil(){},next:()=>manageBundle(route)};
    const result=await middleware({...route,next:()=>manageAuth[0]({...route,next:()=>manageAuth[1](route)})});
    assert.equal(result.status,200);
    assert.equal(f.env._db.prepare('SELECT state FROM bundle_visitor_key').get().state,1);
  }
  for(const [device,options] of Object.entries({
    desktop:{viewport:{width:1280,height:800}},
    mobile:{viewport:{width:390,height:844},hasTouch:true,isMobile:true},
  })) await t.test(device,async t=>{
    const context=await browser.newContext(options); t.after(()=>context.close());
    const page=await context.newPage(); page.setDefaultTimeout(7000);
    const errors=[]; page.on('pageerror',err=>errors.push(err.message));
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
    await page.goto(origin+'/s/scope-a');
    await page.getByPlaceholder('访问密码').fill(groupPass);
    await page.getByRole('button',{name:'解锁',exact:true}).click();
    const imageRow=page.locator('li[data-ql-key]').filter({hasText:fixtures[0].name});
    await imageRow.waitFor();
    const memberPath=await imageRow.getAttribute('data-ql-key');
    assert.match(memberPath,/^\/file\/__kvault_internal\/bundle\/scope-a\//);
    await page.waitForFunction(()=>document.querySelector('li[data-ql-key] img')?.naturalWidth>0);
    // Browser security properties are observed, not inferred from the response header text.
    const browserCookie=(await context.cookies()).find(c=>c.name==='kv_bundle_visit');
    assert.ok(browserCookie?.httpOnly && browserCookie.secure && browserCookie.sameSite==='Strict');
    assert.equal(browserCookie.path,'/file/__kvault_internal/bundle/scope-a/');
    assert.equal(browserCookie.value.startsWith('v2.'),automatic);
    assert.equal(memberPath.includes('.v2.'),automatic);
    assert.equal(await page.evaluate(()=>document.cookie.includes('kv_bundle_visit')),false);
    await imageRow.getByRole('button',{name:'预览 '+fixtures[0].name}).click();
    await page.locator('dialog.ql-dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    const imageDownload=page.waitForEvent('download');
    await imageRow.getByTitle('下载',{exact:true}).click();
    const download=await imageDownload; assert.equal(download.suggestedFilename(),fixtures[0].name);
    const locked=page.locator('li[data-ql-key]').filter({hasText:fixtures[2].name});
    await locked.getByRole('button',{name:'预览 '+fixtures[2].name}).click();
    const prompt=page.getByRole('dialog',{name:'这个文件另设了密码'});
    await prompt.getByLabel('文件密码').fill(memberPass);
    await prompt.getByRole('button',{name:'解锁文件'}).click();
    await page.locator('dialog.ql-dialog[open]').waitFor();
    await page.frameLocator('dialog.ql-dialog iframe').getByText('independent secret',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    // A new browser context only has the URL, not the previous visitor's cookies.
    const outsider=await browser.newContext();
    try { const fresh=await outsider.request.get(origin+memberPath); assert.equal(fresh.status(),401); }
    finally {await outsider.close();}
    assert.deepEqual(errors,[]);
  });
  assert.ok(log.some(x=>x.name.startsWith('/file/__kvault_internal/bundle/') && x.path.includes('thumbnail=1') && x.status===200));
  assert.ok(log.some(x=>x.name.startsWith('/file/__kvault_internal/bundle/') && x.method==='POST' && x.status===204));
  assert.ok(log.some(x=>x.name.startsWith('/file/__kvault_internal/bundle/') && x.path.includes('dl=1') && x.status===200));
  assert.ok(log.every(x=>!x.path.includes('password=') && !x.path.includes('private-origin-id-')));
});
