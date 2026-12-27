// Use only a disposable loopback Pages preview with empty migration state.
import assert from 'node:assert/strict';
const origin=process.env.KVAULT_SETUP_PREVIEW;
const user=process.env.KVAULT_TEST_USER,password=process.env.KVAULT_TEST_PASS;
assert.match(origin||'',/^http:\/\/localhost:\d+$/);
assert.ok(user&&password,'Provide the isolated synthetic administrator');
const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,
  args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','--no-proxy-server']});
const context=await browser.newContext({baseURL:origin,viewport:{width:360,height:800}});
context.setDefaultTimeout(30000);
try {
  const page=await context.newPage(),errors=[],operations=[];
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',req=>{
    if (new URL(req.url()).pathname==='/api/admin/d1-upgrade'&&req.method()==='POST') operations.push(req.postDataJSON().action);
  });
  const api=context.request;
  assert.equal((await api.get('/api/admin/d1-upgrade')).status(),401);
  const assertBlocked=async path=>{
    const response=await api.get(path);
    assert.equal(response.status(),503);
    assert.equal((await response.json()).code,'D1_UNAVAILABLE');
    assert.equal(response.headers()['cache-control'],'no-store');
  };
  await assertBlocked('/api/status');
  const path='/?view=settings&group=maintenance';
  await page.goto(origin+'/login.html?redirect='+encodeURIComponent(path));
  await page.locator('#username').fill(user);
  await page.locator('#password').fill(password);
  const logged=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/auth/login'&&r.request().method()==='POST');
  await page.locator('#loginBtn').click();
  assert.equal((await logged).status(),200);
  await page.waitForURL(url=>url.pathname==='/'&&url.searchParams.get('group')==='maintenance');
  const state=async()=>{
    const response=await api.get('/api/admin/d1-upgrade');
    assert.equal(response.status(),200);
    return response.json();
  };
  const prior=await state();
  assert.equal(prior.phase,'idle');
  assert.equal(prior.canConfigureLegacyWrite,false);
  await assertBlocked('/api/manage/settings');
  await assertBlocked('/api/manage/list');
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
  const settings=page.locator('[data-native-settings]');
  await button(settings,'数据库维护').click();
  const db=page.locator('[data-settings-panel=database]');
  const start=button(db,'开始或重启迁移');
  await start.waitFor();
  assert.equal(await page.getByText('站点尚未配置完成',{exact:true}).count(),0);
  await start.click();await button(db,'取消').click();
  assert.equal((await state()).phase,'idle');
  assert.deepEqual(operations,[]);
  await start.click();await button(db,'确认操作').click();
  const series=button(db,'连续推进已开始的迁移');
  await series.waitFor();
  assert.deepEqual(operations,['start']);
  await assertBlocked('/api/manage/list');
  await series.click();await db.locator('.ns-review').filter({hasText:'最多 12 批'}).waitFor();
  await button(db,'确认操作').click();
  await db.getByText('D1 已接管',{exact:true}).waitFor();
  const after=await state();
  assert.equal(after.phase,'ready');
  assert.equal(after.cleanup.phase,'idle');
  assert.ok(operations.includes('continue'));
  assert.ok(operations.every(action=>['start','continue'].includes(action)));
  // The compatibility field remains readable/savable for older clients; it
  // is not an authority switch. Exercise normal settings through the actual
  // authenticated Pages endpoint, not a mocked response.
  const getSettings=async()=>{
    const response=await api.get('/api/manage/settings');
    assert.equal(response.status(),200);
    return response.json();
  };
  const saveSettings=async (body)=>{
    const response=await api.post('/api/manage/settings',{data:body,headers:{Origin:origin}});
    assert.equal(response.status(),200,await response.text());
    const view=await response.json();assert.equal(view.success,true);
    return view;
  };
  const resetSettings=async group=>{
    const response=await api.delete('/api/manage/settings?group='+group,{headers:{Origin:origin}});
    assert.equal(response.status(),200,await response.text());
    const view=await response.json();assert.equal(view.success,true);
    return view;
  };
  const baseSettings=await getSettings();
  assert.deepEqual(baseSettings.storage,{source:'env',writeKvLegacy:true});
  const enabled=await saveSettings({storage:{writeKvLegacy:true}});
  assert.deepEqual(enabled.storage,{source:'kv',writeKvLegacy:true});
  const disabled=await saveSettings({storage:{writeKvLegacy:false},upload:{chunkBackend:'kv'}});
  assert.deepEqual(disabled.storage,{source:'kv',writeKvLegacy:false});
  assert.equal(disabled.upload.chunkBackend,'kv');
  assert.deepEqual((await getSettings()).storage,disabled.storage);
  const reset=await resetSettings('storage');
  assert.deepEqual(reset.storage,baseSettings.storage);
  assert.equal(reset.upload.chunkBackend,'kv');
  await resetSettings('upload');
  const restored=await getSettings();
  assert.deepEqual(restored.upload,baseSettings.upload);
  assert.equal((await state()).canConfigureLegacyWrite,false);

  // Both obsolete boolean values must be shown as history, never as a
  // running double-write switch. The narrow viewport is the real workspace.
  for(const saved of [true,false]){
    if(!saved)await saveSettings({storage:{writeKvLegacy:false}});
    await page.reload();
    const card=settings.locator('[data-settings-card=storage]');
    await card.waitFor();
    assert.equal(await card.getByRole('switch').count(),0,'retired policy must not appear as a running switch');
    await card.getByText('旧 KV 索引双写已退役',{exact:true}).waitFor();
    await card.getByText('历史配置值：'+(saved?'开启':'关闭'),{exact:true}).waitFor();
    await card.getByText('来源：'+(saved?'部署配置或默认值':'后台 KV 设置'),{exact:true}).waitFor();
    await button(settings,'数据库维护').click();
    await db.getByText('D1 已接管',{exact:true}).waitFor();
    assert.equal(await db.getByRole('button',{name:/旧 KV 双写|恢复部署的双写策略/}).count(),0);
    await db.getByText('旧 KV 索引双写已退役。完成 D1 接管后仅使用 D1 权威文件索引。',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  }
  await resetSettings('storage');
  await page.locator('a[data-section=files]').click();
  const files=page.locator('[data-native-view=files]');
  await files.locator('.nf-sheet[aria-busy="false"]').waitFor({state:'attached'});
  const list=await api.get('/api/manage/list?view=browser&scope=folder&folder=');
  assert.equal(list.status(),200);
  assert.deepEqual((await list.json()).keys,[]);
  assert.equal((await api.get('/api/manage/settings')).status(),200);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  assert.deepEqual(errors,[]);
  assert.equal((await api.post('/api/auth/logout')).status(),200);
  console.log('PASS: Chromium blank dual-binding login, explicit UI migration, ready file page and no legacy fallback');
} finally {
  await context.close();
  await browser.close();
}
