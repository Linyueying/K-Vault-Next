// Opt-in: exercise the integrated Phase 3 index through its REAL Vue controls,
// real Pages Functions and disposable local D1/KV/R2. Never accepts a deployed URL.
// This is local integration, not vendor, physical-device, or external QA evidence.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const repo=resolve(process.argv[2] || '.'), folder='native-transfer-qa', upload='/api/manage/upload/';
const hash=b=>createHash('sha256').update(b).digest('hex');
const path=r=>new URL(r.url()).pathname;
const stage=(page,tail)=>page.waitForResponse(r=>path(r)===upload+tail && r.request().method()==='POST');
const nav=(page,key)=>page.locator('.nv-nav a[data-section="'+key+'"], [data-section="'+key+'"][aria-current], a[data-section="'+key+'"]').first();
const button=(p,n)=>p.getByRole('button',{name:n,exact:true});
const indexedRow=(p,n)=>p.locator('[data-native-view="files"] [data-file-origin="index"]').filter({hasText:n});
const queueRow=(p,n)=>p.locator('.ntx-list > li').filter({hasText:n});
const timeout=(p,label)=>new Promise((resolve,reject)=>{
  const t=setTimeout(()=>reject(Error('Timed out: '+label)),30000);
  p.then(resolve,reject).finally(()=>clearTimeout(t));
});
async function select(page, buttonName, name, buffer) {
  if(buttonName==='上传文件')await button(page,'添加').click();
  const chooser=page.waitForEvent('filechooser');
  await button(page,buttonName).click();
  await (await chooser).setFiles({name,mimeType:'application/octet-stream',buffer});
}
async function checkedRow(context,name,buffer,expected=true,target=folder) {
  const response=await context.request.get('/api/manage/list?'+new URLSearchParams({view:'browser',scope:'folder',folder:target}));
  assert.ok(response.ok());const found=(await response.json()).keys.filter(k=>k.metadata.fileName===name);
  assert.equal(found.length,expected?1:0,name);
  if(!expected)return;
  const entry=found[0];assert.equal(entry.metadata.folderPath||'',target);
  const file=await context.request.get('/file/'+encodeURIComponent(entry.name));
  assert.ok(file.ok());assert.equal(hash(await file.body()),hash(buffer));return hash(buffer);
}

await withNavigationFixture(repo,fixture=>fixture.withPages(async env=>{
  await env.activateD1();
  const setup=await env.adminContext.request.post('/api/manage/folders',{data:{path:folder}});
  assert.ok(setup.ok());
  const page=await env.adminContext.newPage(), errors=[],requests=[],inits=[];
  await page.setViewportSize({width:360,height:800});
  await page.addInitScript(()=>{localStorage.setItem('storageMode','r2');});
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(r.method()==='POST' && path(r).startsWith(upload)){requests.push(path(r));if(path(r)===upload+'init')inits.push(r.postDataJSON());}});
  const gates=[];
  const hold=()=>{const g={seen:Promise.withResolvers(),release:Promise.withResolvers()};gates.push(g);return g;};
  try {
    await page.goto(env.origin+'/?view=files&folder='+folder);
    await page.locator('.nf-sheet[aria-busy="false"]').waitFor({state:'attached'});
    await button(page,'添加').click();
    await button(page,'上传文件').and(page.locator('button:enabled')).waitFor();
    const documentId=await page.evaluate(()=>performance.timeOrigin);
    const first='native-direct.bin', small=Buffer.from('native transfer: actual local R2 and D1');
    const h=hold();
    await page.route(u=>u.pathname===upload+'direct',async r=>{
      const res=await r.fetch();assert.ok(res.ok());h.seen.resolve();
      await h.release.promise;await r.fulfill({response:res}).catch(()=>{});
    },{times:1});
    // On mobile the OS picker can background the document and dispatch change
    // while the still-same session awaits its foreground verification response.
    const picked=page.waitForEvent('filechooser');
    await button(page,'上传文件').click();
    const picker=await picked, auth=hold();
    await page.route(u=>u.pathname==='/api/auth/check',async r=>{
      auth.seen.resolve();await auth.release.promise;await r.continue().catch(()=>{});
    },{times:1});
    const visibility=s=>page.evaluate(state=>{
      Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>state});
      document.dispatchEvent(new Event('visibilitychange'));
    },s);
    await visibility('hidden');await visibility('visible');await auth.seen.promise;
    await picker.setFiles({name:first,mimeType:'application/octet-stream',buffer:small});
    assert.equal(requests.filter(p=>p===upload+'direct').length,0,'must not upload while auth is unconfirmed');
    auth.release.resolve();
    await timeout(h.seen.promise,'local origin stored bytes');
    // This assertion also ensures the candidate is integrated, not using /upload.
    await page.locator('[data-native-view="transfers"] [data-native-transfer-view]').waitFor();
    assert.equal(await page.getByRole('dialog',{name:'传输面板'}).count(),0);
    assert.equal(await queueRow(page,first).getByText('上传完成',{exact:true}).count(),0);
    await nav(page,'settings').click();await nav(page,'files').click();
    assert.equal(await page.evaluate(()=>performance.timeOrigin),documentId);
    const done=stage(page,'direct');h.release.resolve();assert.equal((await done).status(),200);
    await page.locator('[data-native-view="files"]').getByText(first,{exact:true}).first().waitFor();
    assert.equal(requests.filter(p=>p===upload+'direct').length,1);
    await indexedRow(page,first).waitFor();
    assert.equal(await page.locator('[data-file-origin]').filter({hasText:first}).count(),1,'receipt replaced by the exact index row');
    await checkedRow(env.adminContext,first,small);

    const lost='native-uncertain.bin';
    await page.route(u=>u.pathname===upload+'direct',async r=>{
      const res=await r.fetch();assert.ok(res.ok());await r.abort('connectionreset');
    },{times:1});
    await select(page,'上传文件',lost,small);
    const lostRow=queueRow(page,lost);
    await lostRow.getByText('结果待核对',{exact:true}).waitFor();
    assert.equal(await button(lostRow,'重试').count(),0);await checkedRow(env.adminContext,lost,small);
    assert.equal(requests.filter(p=>p===upload+'direct').length,2); // no blind replay
    await nav(page,'files').click();

    const big=Buffer.alloc(21*1024**2+11,19), name='native-resume.bin', stopped='native-cancel.bin';
    let chunkHold;
    await page.route(u=>u.pathname===upload+'chunk',async r=>{
      const g=chunkHold;
      if(g && Number(new URL(r.request().url()).searchParams.get('chunkIndex'))>0){
        g.seen.resolve();await g.release.promise;return r.abort('connectionreset').catch(()=>{});
      }
      await r.continue();
    });
    for(const disposition of ['resume','cancel']) {
      const filename=disposition==='resume'?name:stopped, h=chunkHold=hold();
      const firstPart=page.waitForResponse(r=>path(r)===upload+'chunk' && new URL(r.url()).searchParams.get('chunkIndex')==='0' && r.status()===200);
      await select(page,'上传文件',filename,big);await Promise.all([firstPart,timeout(h.seen.promise,'held multipart lane')]);
      const row=queueRow(page,filename);
      if(disposition==='resume') {
        await button(row,'暂停').click();await button(row,'继续').waitFor();
        const pausedId=await page.evaluate(filename=>{
          const key=Object.keys(localStorage).find(k=>k.startsWith('adminChunkResume:')&&JSON.parse(localStorage.getItem(k)).fileName===filename);
          if(!key)return null;
          const id=JSON.parse(localStorage.getItem(key)).uploadId;
          localStorage.removeItem(key);return id;
        },filename);
        assert.ok(pausedId,'confirmed part had a persisted checkpoint before simulated eviction');
        chunkHold=null;h.release.resolve();const complete=stage(page,'complete');
        await button(row,'继续').click();assert.equal((await complete).status(),200);
        await row.getByText('上传完成',{exact:true}).waitFor();
        assert.equal(inits.at(-1).uploadId,pausedId);assert.equal(inits.at(-1).resumeOnly,true);
        await checkedRow(env.adminContext,name,big);
      }else{
        const aborted=stage(page,'abort');
        await button(row,'取消').click();chunkHold=null;h.release.resolve();
        const result=await aborted;assert.ok(result.ok());assert.equal((await result.json()).ok,true);
        await row.getByText('已取消',{exact:true}).waitFor();
        await checkedRow(env.adminContext,stopped,big,false);
      }
      await nav(page,'files').click();
      if(disposition==='resume')await indexedRow(page,name).waitFor();
      else assert.equal(await indexedRow(page,stopped).count(),0);
      assert.equal(await page.evaluate(()=>performance.timeOrigin),documentId);
    }
    assert.equal(requests.filter(p=>p===upload+'complete').length,1);
    await nav(page,'home').click();
    for(const [buttonName,filename] of [['选择文件上传','native-home.bin'],['选择文件','native-queue.bin']]){
      const write=stage(page,'direct');
      await select(page,buttonName,filename,small);
      assert.ok((await write).ok());
      await queueRow(page,filename).getByText('上传完成',{exact:true}).waitFor();
      await checkedRow(env.adminContext,filename,small,true,'');
    }

    // A real admission change must discard the same held OS picker selection.
    const deniedChooser=page.waitForEvent('filechooser');
    await button(page,'选择文件').click();
    const deniedInput=await deniedChooser, deny=hold(), before=requests.length;
    await page.route(u=>u.pathname==='/api/auth/check',async r=>{
      deny.seen.resolve();await deny.release.promise;
      await r.fulfill({status:401,body:'session expired',contentType:'text/plain'}).catch(()=>{});
    },{times:1});
    await visibility('hidden');await visibility('visible');await deny.seen.promise;
    const blocked='native-denied-picker.bin';
    await deniedInput.setFiles({name:blocked,mimeType:'application/octet-stream',buffer:small});
    deny.release.resolve();
    await page.locator('[data-auth-state=error]').waitFor();
    assert.equal(requests.length,before);
    assert.equal(await queueRow(page,blocked).count(),0);
    await checkedRow(env.adminContext,blocked,small,false,'');
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({lane:'LOCAL_WORKERD_NATIVE_R2',externalProvider:false,checks:[
      'same-session foreground verification resumes the held picker once; invalid session never writes','all three entry points deliver actual bytes','direct and multipart receipts auto-refresh the index in place and on return','one document across tabs','stored bytes and D1 row SHA-256',
      'lost direct reply with one server write and retry disabled','same multipart session resume','confirmed cancel never published',
    ],smallSha256:hash(small),multipartSha256:hash(big)}));
  } finally {for(const g of gates)g.release.resolve();await page.close();}
}));
