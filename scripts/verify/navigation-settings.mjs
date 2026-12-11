// Real browser -> local Pages Functions -> isolated KV, D1 and R2. No mocked business responses.
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const group = '/admin/system#security-settings';
const fields = ['guestAllowed','guestReceiveAllowed','enabled','maxFileSize','dailyLimit','ttlMinutes','statsRetention'];
const snapshot = a => Object.fromEntries(fields.map(k => [k,a[k]]));
/** Exercise the deployed front-end and its actual settings/airdrop handlers in a test-only binding set. */
export async function verifySettings({origin,adminContext,guestContext,activateD1,login}) {
  await activateD1();
  const page = await adminContext.newPage(), guest = await guestContext.newPage();
  const requests = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => requests.push([r.method(),new URL(r.url()).pathname]));
  const api = '/api/manage/settings', check = '/api/auth/check';
  const read = async () => { const r = await adminContext.request.get(api); assert.equal(r.status(),200); return r.json(); };
  const entry = await read(), original = snapshot(entry.airdrop);
  const setPolicy = async enabled => {
    const control = page.getByRole('switch',{name:'允许访客发起投送',exact:true});
    await control.waitFor({state:'attached'});
    if (await control.isChecked() === enabled) return;
    const result = page.waitForResponse(r => new URL(r.url()).pathname === api && r.request().method()==='POST');
    await control.locator('..').click();
    const response = await result;
    assert.deepEqual(Object.keys(response.request().postDataJSON()),['airdrop']);
    assert.equal(response.status(),200);
    assert.equal((await read()).airdrop.guestAllowed,enabled);
  };
  try {
    await page.setViewportSize({width:360,height:760});
    await page.goto('/admin/system');
    const menu = page.getByRole('region',{name:'设置',exact:true});
    await menu.waitFor(); assert.equal(await menu.getByRole('link').count(),6);
    assert.equal(requests.some(([,p])=>p.startsWith('/api/manage/')), false, 'overview requests no private list or configuration');
    await menu.getByRole('link',{name:/本机偏好/}).click();
    const on = page.getByRole('switch',{name:'并行上传'});
    await on.locator('..').click();
    assert.equal(await page.evaluate(()=>localStorage.getItem('parallelUpload')),'1');
    await on.locator('..').click();
    const deviceNode = page.getByRole('button',{name:'上传台默认节点'});
    await deviceNode.click();
    await page.getByRole('option',{name:/R2/}).click();
    assert.equal(await page.evaluate(()=>localStorage.getItem('storageMode')),'r2');
    const consolePage = await adminContext.newPage();
    try {
      await consolePage.goto('/upload');
      const upload = consolePage.locator('#upload-app');
      await upload.locator('.upload-destination').getByText('Cloudflare R2',{exact:true}).waitFor();
      const announcement = upload.locator('.chunk-launch').getByRole('button',{name:'开始上传',exact:true});
      if (await announcement.isVisible()) await announcement.click();
      await upload.getByRole('button',{name:'上传选项',exact:true}).click();
      const selectedNode = upload.locator('button.settings-row.selected');
      await selectedNode.getByText('Cloudflare R2',{exact:true}).waitFor();
      assert.equal(await selectedNode.count(),1,'one selected task node');
      assert.equal(await selectedNode.isEnabled(),true,'the saved R2 is available and actually selected');
    } finally { await consolePage.close(); }
    await page.goBack(); await menu.waitFor();
    await menu.getByRole('link',{name:/访问与安全/}).click();
    const control = page.getByRole('switch',{name:'允许访客发起投送',exact:true});
    await control.waitFor({state:'attached'});
    assert.equal(requests.some(([m,p])=>m!=='GET' && p.startsWith('/api/')),false,'entering or changing a device preference never writes the server');
    assert.equal(requests.filter(([,p])=>p===api).length,1,'one shared settings read for security group');
    assert.equal(requests.some(([,p])=>['/api/manage/list','/api/manage/folders','/api/admin/tokens'].includes(p)),false);
    assert.ok(requests.some(([,p])=>p==='/api/manage/airdrop-stats'),'the security group loads its own usage statistics');
    await setPolicy(true);
    await page.reload(); await control.waitFor({state:'attached'});
    assert.equal(await control.isChecked(),true);
    const caps = await guestContext.request.get(check); assert.equal(caps.status(),200);
    assert.equal((await caps.json()).airdrop.guestAllowed,true);
    // The private home gate is independent of guest-send permission; initiate the actual operation as a guest.
    await guest.goto('/');
    const start = await guest.evaluate(async () => {
      const r=await fetch('/api/airdrop/create',{method:'POST'}), obj=await r.json();
      if (!r.ok) return {start:r.status};
      const c=await fetch('/api/airdrop/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:obj.code,token:obj.senderToken})});
      return {start:r.status,created:obj.ok,cancel:c.status,finished:(await c.json()).status};
    });
    assert.deepEqual(start,{start:200,created:true,cancel:200,finished:'cancelled'});
    await setPolicy(false);
    const deniedCaps=await guestContext.request.get(check);
    assert.equal((await deniedCaps.json()).airdrop.guestAllowed,false);
    const denied=await guestContext.request.post('/api/airdrop/create'); assert.ok([401,403].includes(denied.status()));
    const beforeBad=snapshot((await read()).airdrop);
    const invalid = await page.evaluate(async original => (await fetch('/api/manage/settings',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({airdrop:{...original,ttlMinutes:-2}})})).status,beforeBad);
    assert.equal(invalid,400); assert.deepEqual(snapshot((await read()).airdrop),beforeBad);
    // Draft was loaded in an authorized tab. Revoke its session before the next save.
    const logout=await adminContext.request.post('/api/auth/logout'); assert.equal(logout.status(),200);
    const expired=page.waitForResponse(r=>new URL(r.url()).pathname===api && r.request().method()==='POST');
    await control.locator('..').click(); assert.equal((await expired).status(),401);
    await login(page,group); await control.waitFor({state:'attached'});
    assert.equal(await control.isChecked(),false);
    assert.deepEqual(snapshot((await read()).airdrop),beforeBad);
    // A settings-first document starts the two file feeds on its first file visit only,
    // preserving both the document and original settings deep link on Back.
    const beforeFeeds = requests.filter(([,p])=>p==='/api/manage/list' || p==='/api/manage/folders').length;
    assert.equal(beforeFeeds,0);
    const feeds = Promise.all(['/api/manage/list','/api/manage/folders'].map(path =>
      page.waitForResponse(r=>new URL(r.url()).pathname===path)));
    const navCount = await page.evaluate(()=>performance.timeOrigin);
    await page.locator('.dock').getByRole('link',{name:'文件',exact:true}).click();
    for (const response of await feeds) assert.equal(response.status(),200);
    assert.equal(await page.evaluate(()=>performance.timeOrigin),navCount);
    await page.goBack(); await control.waitFor({state:'attached'});
    assert.equal(new URL(page.url()).hash,'#security-settings');
    // Inspect the remaining groups and legacy service/storage aliases through real controls.
    await page.setViewportSize({width:1100,height:800});
    const noWriteStart = requests.length;
    for (const [name, heading] of [['存储与传输','存储与上传'],['站点与展示','网站信息'],['系统维护','数据库状态']]) {
      await page.getByRole('link',{name:'返回全部设置'}).click();
      await menu.getByRole('link',{name:new RegExp(name)}).press('Enter');
      await page.getByRole('heading',{name:heading,exact:true}).waitFor();
    }
    const tokenLoad = page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/tokens');
    await page.goto('/admin/access');
    await page.getByRole('heading',{name:'接入服务',exact:true}).waitFor();
    assert.equal((await tokenLoad).status(),200);
    assert.equal(requests.slice(noWriteStart).some(([,p])=>p==='/api/manage/webdav-root'),false);
    const mount = page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/webdav-root');
    await page.getByRole('button',{name:/WebDAV/}).click();
    assert.equal((await mount).status(),200);
    await page.getByRole('dialog',{name:'WebDAV 设置'}).getByRole('button',{name:'关闭'}).click();
    await page.goto('/admin/storage');
    await page.getByRole('heading',{name:'存储与上传',exact:true}).waitFor();
    assert.equal(requests.slice(noWriteStart).some(([m,p])=>p.startsWith('/api/') && (m!=='GET' || ['/api/manage/list','/api/manage/folders'].includes(p))),false);
    assert.deepEqual(errors,[]);
    return {overviewPrivateReads:0,settingsFileListReads:0,initialSaves:0,securityGroupReads:1,deviceCrossPage:true,allSixGroups:true,legacyAliases:2,
      guestSend:'created-and-cancelled',guestDenied:denied.status(),invalidInput:invalid,expiredSession:401};
  } finally {
    // A restore of an env default is DELETE, not storing a lookalike override.
    let restore;
    if (entry.airdrop.source === 'kv') restore=await adminContext.request.post(api,{data:{airdrop:original}});
    else restore=await adminContext.request.delete(api+'?group=airdrop');
    assert.equal(restore.status(),200,'restore original source and policy');
    assert.deepEqual(snapshot((await read()).airdrop),original);
    await page.close(); await guest.close();
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root=path.resolve(process.argv[2]||fileURLToPath(new URL('../..',import.meta.url)));
  const result=await withNavigationFixture(root,fx=>fx.withPages(verifySettings));
  console.log(JSON.stringify(result));
}
