// Opt in with a local checkout only. No deployment URL, credentials or provider accepted.
// Seed disposable D1/KV/R2 through real application handlers; no response mocks.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';
const btn=(scope,name)=>scope.getByRole('button',{name,exact:true});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvlkAAAAASUVORK5CYII=','base64');
const folder='native-settings-local',name='local-exhibit.png',checks=[];
await withNavigationFixture(resolve(process.argv[2]||'.'),fixture=>fixture.withPages(async({origin,browser,adminContext})=>{
  assert.match(origin,/^http:\/\/localhost:\d+$/);
  const api=adminContext.request,headers={Origin:origin};
  const ctx=await browser.newContext({baseURL:origin,viewport:{width:360,height:800},storageState:{cookies:await adminContext.cookies(),origins:[]}});
  try{
    const page=await ctx.newPage(),code=[],requests=[],posts=[],errors=[];page.setDefaultTimeout(30000);
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
    page.on('pageerror',e=>errors.push(e.name));page.on('request',r=>{
      const u=new URL(r.url());if(/\.(?:js|mjs|css)$/.test(u.pathname))code.push(u.pathname);
      if(u.pathname==='/api/manage/show'&&r.method()==='POST')posts.push(r.postDataJSON().action);
      if(u.pathname==='/api/admin/d1-upgrade'&&r.method()==='POST')requests.push(r.postDataJSON().action);
    });
    const state=async()=>(await(await api.get('/api/admin/d1-upgrade')).json());
    assert.equal((await state()).phase,'idle','empty disposable migration fixture expected');
    await page.goto('/?view=settings&group=maintenance');const settings=page.locator('[data-native-settings]');
    await btn(settings,'数据库维护').click();const db=page.locator('[data-settings-panel=database]');
    const start=btn(db,'开始或重启迁移');await start.waitFor();const baseline=code.length;
    const documentId=await page.evaluate(()=>performance.timeOrigin);
    await start.click();await btn(db,'取消').click();assert.equal((await state()).phase,'idle');assert.deepEqual(requests,[]);
    await start.click();await btn(db,'确认操作').click();
    const series=btn(db,'连续推进已开始的迁移');await series.waitFor();assert.deepEqual(requests,['start']);
    await series.click();await db.locator('.ns-review').filter({hasText:'最多 12 批'}).waitFor();await btn(db,'确认操作').click();
    await db.getByText('D1 已接管',{exact:true}).waitFor();const reached=await state();assert.equal(reached.phase,'ready');assert.equal(reached.cleanup.phase,'idle');
    assert.ok(requests.includes('continue'));assert.ok(!requests.some(x=>x.includes('cleanup')));checks.push('migration cancel made zero writes; separately confirmed bounded continuation reached D1 ready and did not start cleanup');
    assert.ok((await api.post('/api/manage/folders',{headers,data:{path:folder}})).ok());
    const upload=await api.post('/api/manage/upload/direct',{headers,multipart:{storageMode:'r2',folderPath:folder,file:{name,mimeType:'image/png',buffer:png}}});
    assert.ok(upload.ok(),'local R2 fixture creation');
    const lookup=async()=>(await(await api.get('/api/manage/list?'+new URLSearchParams({view:'browser',scope:'folder',folder}))).json()).keys.find(r=>r.metadata.fileName===name);
    const entry=await lookup();assert.ok(entry?.id && entry.metadata.storageType==='r2');
    await page.locator('a[data-section=files]').click();const files=page.locator('[data-native-view=files]');
    await btn(files,'打开文件夹 '+folder).click();await btn(files,'文件操作：'+name).click();await btn(files,'准备公开到影像展').click();
    const publish=page.locator('[data-settings-panel=publication]');await publish.waitFor();assert.ok(!page.url().includes(entry.id));
    await publish.getByLabel('公开标题（可留空）').fill('本机合成作品');await publish.getByLabel('公开标签（可留空）').fill('合成标签');
    await btn(publish,'核对公开内容').click();const warning=publish.locator('.ns-review');assert.ok((await warning.textContent()).includes(folder));assert.ok((await warning.textContent()).includes(name));
    assert.match(await warning.textContent(),/无需登录/);assert.deepEqual(posts,[]);await btn(publish,'取消').click();
    assert.equal((await(await api.get('/api/show')).json()).items.length,0);
    await btn(publish,'核对公开内容').click();await btn(publish,'确认公开').click();await publish.getByText(/已收到发布回执/).waitFor();
    assert.deepEqual(posts,['publish-indexed']);const listing=await(await api.get('/api/show')).json();assert.equal(listing.items[0].title,'本机合成作品');
    assert.equal(listing.items[0].tag,'合成标签');checks.push('Files -> same-document review of the named media/folder/audience; cancel writes nothing; exactly one indexed POST on confirm, independently read on the public fixture');
    await btn(publish,'核对已展示作品').click();
    const show=page.locator('[data-settings-panel=show]'),row=show.locator('li').filter({hasText:'本机合成作品'});
    await btn(row,'编辑作品').click();await show.getByLabel('作品标题（留空沿用文件名）').fill('本机合成改名');
    await show.getByLabel('作品说明').fill('隔离验证');await show.getByLabel('作品标签').fill('合成');
    await btn(show,'检查作品修改').click();await btn(show,'确认操作').click();
    const updated=show.locator('li').filter({hasText:'本机合成改名'});await updated.waitFor();
    const stored=(await(await api.get('/api/manage/show')).json()).items[0];assert.equal(stored.caption,'隔离验证');assert.equal(stored.tag,'合成');
    await btn(updated,'撤下作品').click();await btn(show,'确认操作').click();await updated.waitFor({state:'detached'});
    assert.equal((await(await api.get('/api/manage/show')).json()).items.length,0);
    const original=await api.get('/file/'+encodeURIComponent((await lookup()).name));assert.ok(original.ok());assert.deepEqual(await original.body(),png);
    checks.push('exhibition edit verified by independent GET; withdrawal preserved original R2 bytes');
    await btn(show,'关闭此项').click();await settings.getByRole('link',{name:'‹ 全部设置'}).click();
    await settings.locator('[data-settings-group=storage]').click();await btn(settings,'用量与配额').click();
    const d1=page.locator('[data-settings-panel=usage] .ns-admin-sub').filter({has:page.getByRole('heading',{name:'D1',exact:true})});
    await d1.locator('summary').click();await d1.getByRole('heading',{name:'各业务表行数'}).waitFor();assert.ok(await d1.getByText(/^files：\d+$/).count());
    assert.equal(await page.evaluate(()=>performance.timeOrigin),documentId);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    assert.deepEqual(code.slice(baseline),[]);assert.deepEqual(errors,[]);checks.push('D1 table stats in the same document, no JS/CSS request while switching, 360px fits');
  }finally{await ctx.close();}
}));
console.log(JSON.stringify({lane:'local Pages/D1/KV/R2 only, no external services or real account',checks},null,2));
