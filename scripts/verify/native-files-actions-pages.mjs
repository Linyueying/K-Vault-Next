// Opt-in: node scripts/verify/native-files-actions-pages.mjs [local worktree].
// Starts only the existing disposable loopback Pages/D1/KV/R2 fixture. All writes below the
// seed step are triggered by actual native Vue controls. A delayed reply is forwarded unmodified.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const repo=resolve(process.argv[2] || fileURLToPath(new URL('../..',import.meta.url)));
const folder='files3-native-proof', name='same-name.txt', slug='files3-native-share';
const bytes=Buffer.from('private synthetic folder contents'), other=Buffer.from('distinct synthetic root contents');
const password='local-fixture-only-share-pass', trash='/api/manage/trash', collect='/api/manage/collect';
const button=(root,label)=>root.getByRole('button',{name:label,exact:true});
const hrefLink=(root,label)=>root.getByRole('link',{name:label,exact:true});
const close=dialog=>button(dialog,'关闭文件工具').click();
const pathname=req=>new URL(req.url()).pathname;
const listPath=path=>'/api/manage/list?'+new URLSearchParams({view:'browser',scope:'folder',folder:path});
async function sameNameRows(api,path){
  const res=await api.get(listPath(path));assert.equal(res.status(),200);
  return (await res.json()).keys.filter(r=>r.metadata?.fileName===name);
}
async function seed(api,path,buffer){
  const res=await api.post('/upload',{multipart:{folderPath:path,storageMode:'r2',file:{name,mimeType:'text/plain',buffer}}});
  assert.equal(res.status(),200);assert.match((await res.json())[0].src,/^\/file\/r2:/);
  const rows=await sameNameRows(api,path);assert.equal(rows.length,1);return rows[0].name;
}
const checks=await withNavigationFixture(repo,f=>f.withPages(async({origin,adminContext,guestContext,activateD1})=>{
  assert.match(origin,/^http:\/\/localhost:\d+$/);await activateD1();
  const api=adminContext.request, guest=guestContext.request;
  assert.ok((await api.post('/api/manage/folders',{data:{path:folder}})).ok());
  const key=await seed(api,folder,bytes), neighbor=await seed(api,'',other);assert.notEqual(key,neighbor);
  const writeShare='/api/manage/share/'+encodeURIComponent(key), info='/api/share-info?s='+slug;
  const page=await adminContext.newPage();await page.setViewportSize({width:360,height:800});
  const files=page.locator('[data-native-view="files"]'), dialog=files.getByRole('dialog');
  const shares=page.locator('[data-native-view="shares"]'), primary=shares.locator('.nshare-panel');
  const section=key=>page.locator('a[data-section="'+key+'"]');
  const fileTab=label=>hrefLink(files.getByRole('group',{name:'文件区域'}),label);
  const openBin=async()=>{
    await button(files,'更多操作').click();
    await button(dialog,'回收站').click();
  };
  const binPanel=files.locator('.nf-bin-panel'), confirmBin=label=>button(binPanel,'确认：'+label);
  const binBusy=binPanel.getByText(/^正在确认 \d+ 项操作/);
  const shareTab=label=>shares.getByRole('tablist',{name:'分享类型'}).getByRole('tab',{name:label,exact:true});
  const confirmShare=label=>button(primary,'确认：'+label);
  const shareBusy=primary.getByText(/^正在确认 \d+ 项操作/);
  const row=files.locator('[data-file-origin="index"]').filter({hasText:name});
  const confirm=label=>button(dialog,'确认：'+label);
  const busy=dialog.getByText(/^正在确认 \d+ 项操作/);
  const calls=[],errors=[],checks=[];
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',req=>{
    if(req.method()!=='POST'||![trash,collect,writeShare].includes(pathname(req)))return;
    const body=req.postDataJSON();calls.push([pathname(req),body.action]); // Never retain passwords/capability URLs.
  });
  const waitWrite=path=>page.waitForResponse(r=>r.request().method()==='POST'&&pathname(r)===path);
  const rowAction=async label=>{const menu=button(row,'文件操作：'+name);
    if((await menu.getAttribute('aria-expanded'))!=='true')await menu.click();await button(row,label).click();};
  const wrote=async(path,trigger,expected=200)=>{const [res]=await Promise.all([waitWrite(path),trigger()]);assert.equal(res.status(),expected);return res;};
  const release=Promise.withResolvers();
  try{
    await page.goto('/?'+new URLSearchParams({view:'files',folder}));await row.waitFor();
    await rowAction('分享文件');await dialog.getByLabel('短链名（可选）',{exact:true}).fill(slug);
    await dialog.getByLabel('访问口令（可选）',{exact:true}).fill(password);await button(dialog,'核对并继续').click();
    await confirm('创建分享').waitFor();assert.equal(await dialog.getByText(name,{exact:true}).count(),1);
    assert.equal(await dialog.locator('input[type=password]').count(),0);assert.equal(calls.length,0);
    assert.ok(await page.evaluate(pass=>!document.body.textContent.includes(pass)&&
      ![localStorage,sessionStorage].some(store=>Object.keys(store).some(k=>k.includes(pass)||store.getItem(k)?.includes(pass))),password));
    const created=await wrote(writeShare,()=>confirm('创建分享').click());assert.equal((await created.json()).kvKey,key);
    const receipt=hrefLink(dialog,'打开已确认分享');await receipt.waitFor();assert.equal(await receipt.getAttribute('href'),origin+'/s/'+slug);
    const denied=await guest.get(info);assert.equal(denied.status(),401);assert.equal((await denied.json()).error,'SHARE_PASSWORD_REQUIRED');
    const accepted=await guest.get(info,{headers:{'X-Share-Password':password}});assert.equal(accepted.status(),200);
    assert.equal((await accepted.json()).fileUrl,'/file/'+encodeURIComponent(key));
    await busy.waitFor({state:'hidden'});await close(dialog);await section('shares').click();
    const shareRow=primary.getByRole('listitem').filter({hasText:name});await shareRow.waitFor();
    assert.equal(await receipt.count(),0);assert.equal(await primary.getByText('分享已保存。',{exact:true}).count(),0);
    checks.push('confirmed password-protected single-file share maps to the exact D1 key; transient receipt cleared on reopen');

    // Browser receives no revoke acknowledgement until it has left the original panel.
    // The loopback handler still performs the actual revoke exactly once.
    const held=Promise.withResolvers();
    await page.route(u=>u.pathname===writeShare,async route=>{
      try{const res=await route.fetch();held.resolve(res.status());await release.promise;await route.fulfill({response:res});}
      catch(e){held.reject(e);await route.abort().catch(()=>{});}
    },{times:1});
    await button(shareRow,'更多操作').click();
    await button(shareRow,'撤销分享').click();await confirmShare('撤销分享').waitFor();
    assert.equal(calls.length,1);await confirmShare('撤销分享').click();
    const timeout=AbortSignal.timeout(30000);
    assert.equal(await Promise.race([held.promise,new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(Error('No real revoke acknowledgement')),{once:true}))]),200);
    assert.equal((await guest.get(info)).status(),404);await shareBusy.waitFor();
    assert.equal(await confirmShare('撤销分享').count(),0);await section('files').click();await openBin();
    await binPanel.getByRole('heading',{name:'回收站',exact:true}).waitFor();assert.equal(await binBusy.count(),0);assert.equal(await dialog.count(),0);
    const settled=waitWrite(writeShare);release.resolve();await settled;await binBusy.waitFor({state:'hidden'});
    assert.equal(await binPanel.getByText('分享已撤销。',{exact:true}).count(),0);assert.equal(await receipt.count(),0);
    await section('shares').click();await primary.getByText('暂无文件分享',{exact:true}).waitFor();
    assert.equal(await shareRow.count(),0);await section('files').click();await row.waitFor();
    checks.push('confirmed revoke really disables the public alias; its delayed real reply does not appear in a different panel');

    await rowAction('移入回收站');await confirm('移入回收站').waitFor();assert.equal(await dialog.getByText(name,{exact:true}).count(),1);
    // A staged destructive action is not a write. Leaving via the native Escape path must forget it.
    await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});await openBin();
    await binPanel.getByText('没有可显示的记录。',{exact:true}).waitFor();assert.equal(await confirmBin('移入回收站').count(),0);
    assert.equal(calls.some(([path])=>path===trash),false);await fileTab('全部文件').click();
    await rowAction('移入回收站');const moved=await wrote(trash,()=>confirm('移入回收站').click());
    assert.deepEqual(moved.request().postDataJSON(),{action:'trash',kind:'file',id:key});
    const entry=(await moved.json()).entry;assert.equal(entry.id,key);assert.ok(Number.isSafeInteger(entry.trashedAt)&&entry.trashedAt>0);
    await dialog.waitFor({state:'detached'});await openBin();
    const trashRow=binPanel.getByRole('listitem').filter({hasText:name});await trashRow.waitFor();await binBusy.waitFor({state:'hidden'});
    assert.deepEqual(await sameNameRows(api,folder),[]);assert.equal((await sameNameRows(api,''))[0].name,neighbor);
    const bin=await api.get(trash);assert.ok(bin.ok());assert.ok((await bin.json()).entries.some(r=>r.id===key&&r.trashedAt===entry.trashedAt));
    await button(trashRow,'恢复').click();await confirmBin('恢复').waitFor();assert.equal(await binPanel.getByText(name,{exact:true}).count(),1);
    const recovered=await wrote(trash,()=>confirmBin('恢复').click());
    assert.deepEqual(recovered.request().postDataJSON(),{action:'restore',kind:'file',id:key,trashedAt:entry.trashedAt});
    assert.equal((await recovered.json()).restoredFilePath,folder+'/'+name);
    await binPanel.getByText('没有可显示的记录。',{exact:true}).waitFor();await binBusy.waitFor({state:'hidden'});await fileTab('全部文件').click();await row.waitFor();
    assert.equal((await sameNameRows(api,folder))[0].name,key);assert.equal((await sameNameRows(api,''))[0].name,neighbor);
    for(const [id,expected] of [[key,bytes],[neighbor,other]]){const file=await api.get('/file/'+encodeURIComponent(id));assert.equal(file.status(),200);assert.deepEqual(await file.body(),expected);}
    checks.push('Escape canceled a pending recycle without writing; local R2 bytes, original folder, exact index identity and trash-version restore verified; same-name neighbor unchanged');

    // A one-time capability is an actual secret, unlike the persistent share list link. Inspect
    // it only inside the browser, never print/return it or put it into screenshots or traces.
    await section('shares').click();await shareTab('收文件').click();await button(primary,'新建收件链接').click();
    await primary.getByLabel('收件标题',{exact:true}).fill('一次性回执测试');await button(primary,'私有 R2').click();
    await button(primary,'核对并继续').click();await wrote(collect,()=>confirmShare('创建收件链接').click(),201);
    const secret=primary.getByLabel('一次性收件链接',{exact:true});await secret.waitFor();
    assert.ok(await secret.evaluate(el=>{const u=new URL(el.value), token=u.hash.slice(1);
      return u.origin===location.origin&&u.pathname==='/collect.html'&&!u.search&&/^[a-f0-9]{64}$/.test(token)&&
        ![localStorage,sessionStorage].some(store=>Object.keys(store).some(k=>k.includes(token)||store.getItem(k)?.includes(token)));}));
    await shareBusy.waitFor({state:'hidden'});await shareTab('文件分享').click();await shareTab('收文件').click();
    await primary.getByText('一次性回执测试',{exact:true}).waitFor();assert.equal(await secret.count(),0);
    assert.ok(await page.evaluate(()=>![...document.querySelectorAll('input,a,textarea')].some(el=>/\/collect\.html#[a-f0-9]{64}/.test(el.value||el.href||''))));
    await section('files').click();
    checks.push('once-only Collect link shown only after a real local R2 receipt; neither persisted nor redisplayed');
    assert.deepEqual(calls,[[writeShare,'create'],[writeShare,'revoke'],[trash,'trash'],[trash,'restore'],[collect,'create']]);assert.deepEqual(errors,[]);
    return checks;
  }finally{release.resolve();await page.close();}
}));
console.log(JSON.stringify({lane:'synthetic loopback Pages/D1/KV/R2 only',checks},null,2));
