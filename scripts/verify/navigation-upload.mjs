// Real, disposable, loopback Pages only. Run: node scripts/verify/navigation-upload.mjs [checkout]
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pathname = response => new URL(response.url()).pathname;
async function readFile(env, path, name, folder, bytes) {
  assert.ok(path.startsWith('/file/'));
  const resp = await env.adminContext.request.get(env.origin + '/api/manage/list?folderPath=' + encodeURIComponent(folder));
  assert.equal(resp.status(), 200);
  const matching = (await resp.json()).keys.filter(row => row.metadata.fileName === name && row.metadata.folderPath === folder);
  assert.equal(matching.length, 1, 'one logical publication in the intended folder');
  assert.equal(matching[0].name, decodeURIComponent(path.slice('/file/'.length)));
  const delivery = await env.adminContext.request.get(env.origin + path);
  assert.equal(delivery.status(), 200);
  const actual = await delivery.body();
  assert.equal(actual.length, bytes.length); assert.equal(hash(actual), hash(bytes));
  return {bytes:actual.length, sha256:hash(actual)};
}
async function json(res) { assert.equal(res.status(),200,pathname(res)); return res.json(); }
// Drag from the visible hero, keep its real request pending, and submit the new native
// search. Workspace navigation must preserve the owner, encoded query and single receipt;
// dedicated destinations, unlike workspace search, must still offer the safe new-tab handoff.
async function homeDropWhileSearching(env, page) {
  const name = 'nav-dropped.txt', bytes = Buffer.from('one drop, one receipt');
  const gate = Promise.withResolvers();
  let requests = 0;
  const hold = async route => {
    if (route.request().method() === 'POST') { requests++; await gate.promise; }
    await route.continue();
  };
  await page.route('**/upload', hold);
  try {
    const selection = page.locator('.home-hero');
    await page.waitForFunction(() => !document.getElementById('quickUploadBtn').disabled);
    const receipt = page.waitForResponse(r => pathname(r) === '/upload' && r.request().method() === 'POST');
    const started = page.waitForRequest(req => pathname(req) === '/upload' && req.method() === 'POST');
    const cue = await selection.evaluate((hero, sample) => {
      const files = new DataTransfer();
      files.items.add(new File([new Uint8Array(sample.bytes)], sample.name, { type: 'text/plain' }));
      const send = type => hero.dispatchEvent(new DragEvent(type, {dataTransfer:files, bubbles:true, cancelable:true}));
      const accepted = !send('dragenter') && !send('dragover');
      const visible = getComputedStyle(document.getElementById('dragMask')).display !== 'none';
      send('drop');
      return {accepted, visible};
    }, {name, bytes:[...bytes]});
    assert.deepEqual(cue, {accepted:true, visible:true});
    await started;

    const stamp = await page.evaluate(() => performance.timeOrigin);
    const input = page.getByRole('searchbox', {name:'搜索全盘文件'});
    const query = '图 & 音 + 100%';
    await input.fill(' ' + query + ' ');
    await input.press('Enter');
    await page.waitForURL(url => url.pathname === '/admin/files');
    await page.locator('[data-section="files"]:visible').waitFor();
    assert.deepEqual([...new URL(page.url()).searchParams], [['q',query], ['scope','all']]);
    assert.equal(await page.evaluate(() => performance.timeOrigin), stamp);
    const modal = page.getByRole('dialog', {name:'本页还有传输任务'});
    assert.equal(await modal.count(), 0, 'in-document search does not prompt or navigate away');
    await page.locator('.kv-bottom-dock:visible').getByText('首页',{exact:true}).click();
    await input.waitFor();

    const vault = page.locator('a[href="/vault.html"]:visible').first();
    await vault.click();
    const destination = modal.getByRole('link', {name:'在新标签页打开'});
    await destination.waitFor();
    const intended = new URL(await destination.getAttribute('href'));
    assert.equal(intended.origin, env.origin);
    assert.equal(intended.pathname, '/vault.html');
    await modal.getByRole('button', {name:'留在本页'}).click();
    await modal.waitFor({state:'hidden'});
    assert.equal(await vault.evaluate(el => el === document.activeElement), true);
    await vault.click();
    const [other] = await Promise.all([page.waitForEvent('popup'), destination.click()]);
    try {
      await other.waitForURL(url => /^\/vault(?:\.html)?$/.test(url.pathname));
      assert.equal(await other.evaluate(() => window.opener), null);
      assert.equal(new URL(page.url()).pathname, '/');
    } finally { await other.close(); }
    gate.resolve();
    const [published] = await json(await receipt);
    await page.locator('#recentList').getByText(name, {exact:true}).waitFor();
    const verified = await readFile(env, published.src, name, '', bytes);
    assert.equal(requests, 1);
    return verified;
  } finally { gate.resolve(); await page.unroute('**/upload', hold); }
}

// Hold only the real directory read. A visible toolbar must not capture the provisional
// root before ?folder= has been verified. This reproduces the original race without sleeps.
async function openVerifiedFolder(page, origin, folder) {
  const gate = Promise.withResolvers();
  const held = page.waitForRequest(r => pathname(r)==='/api/manage/folders');
  const folderRead = url => url.pathname==='/api/manage/folders';
  const defer = async route => { await gate.promise; await route.continue(); };
  await page.route(folderRead, defer);
  try {
    await page.goto(origin+'/admin/files?folder='+encodeURIComponent(folder));
    await held;
    const trigger = page.locator('.file-upload-trigger');
    await trigger.waitFor();
    assert.equal(await trigger.isDisabled(), true, 'explicit destination not resolved yet');
    const stayed = await page.locator('[data-section="files"]').evaluate(section => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['not submitted'], 'not-queued.txt', {type:'text/plain'}));
      const blocked = !section.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:transfer}));
      return blocked && !document.querySelector('dialog[open]');
    });
    assert.equal(stayed, true, 'early drop neither opens a queue nor navigates to the local file');
    gate.resolve();
    await page.locator('.toolbar-crumbs').getByText(folder,{exact:true}).waitFor();
    assert.equal(await trigger.isEnabled(), true);
  } finally { gate.resolve(); await page.unroute(folderRead, defer); }
}

async function missingUploadLocation(env, ctx) {
  const page = await ctx.newPage();
  try {
    await page.setViewportSize(env.viewport);
    const folder = 'nav-not-created-yet', trigger = page.locator('.file-upload-trigger');
    const unavailable = page.getByTitle('未找到上传目标，请选择目录或刷新');
    await page.goto(env.origin+'/admin/files?folder='+folder);
    await unavailable.waitFor();
    assert.equal(await trigger.isDisabled(),true,'a missing folder never enables uploading to root');
    await json(await ctx.request.post('/api/manage/folders',{data:{path:folder}}));
    await page.getByRole('button',{name:'刷新文件列表'}).click();
    await page.locator('.toolbar-crumbs').getByText(folder,{exact:true}).waitFor();
    assert.equal(await trigger.isEnabled(),true,'refresh resolved the new folder');

    await page.goto(env.origin+'/admin/files?locate=missing-synthetic-id');
    await unavailable.waitFor();
    assert.equal(await trigger.isDisabled(),true);
    await page.getByRole('navigation',{name:'文件工具'}).getByRole('link',{name:'全部文件',exact:true}).click();
    await page.waitForURL(url=>url.pathname==='/admin/files' && !url.search);
    assert.equal(await trigger.isEnabled(),true,'user explicitly chose root');
  } finally { await page.close(); }
}

async function homeAndFolder(env) {
  const {adminContext: ctx, origin} = env, page = await ctx.newPage();
  try {
    await page.setViewportSize(env.viewport);
    page.setDefaultTimeout(30000);
    const folder = 'nav-transfer-stage3';
    const homeBytes = Buffer.from('homepage upload, local fixture\n');
    const homeResponsePage = await page.goto(origin + '/');
    assert.equal(homeResponsePage?.status(),200,'home HTML');
    assert.equal(new URL(page.url()).pathname,'/','home route');
    const homeControl = page.locator('#quickUploadBtn');
    await homeControl.waitFor();
    assert.equal(await homeControl.count(),1,'one mounted home upload control');
    const homeResponse = page.waitForResponse(r => pathname(r)==='/upload' && r.request().method()==='POST');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'),homeControl.click()]);
    await chooser.setFiles({name:'nav-home-upload.txt',mimeType:'text/plain',buffer:homeBytes});
    const [receipt] = await json(await homeResponse);
    const home = await readFile(env,receipt.src,'nav-home-upload.txt','',homeBytes);
    const dropped = await homeDropWhileSearching(env,page);

    await json(await ctx.request.post(origin+'/api/manage/folders',{data:{path:folder}}));
    await openVerifiedFolder(page,origin,folder);
    const options = page.waitForResponse(r=>pathname(r)==='/api/manage/upload/options');
    await page.locator('.file-upload-trigger').click();
    assert.equal((await options).status(),200);
    const dialog = page.getByRole('dialog',{name:'上传文件',exact:true});
    await dialog.getByText('目标目录：'+folder,{exact:true}).waitFor();
    await dialog.getByText('R2',{exact:true}).waitFor();
    const name = 'nav-folder-upload.bin', bytes = Buffer.alloc(256 * 1024, 71);
    await dialog.locator('input[type=file]').setInputFiles({name,mimeType:'application/octet-stream',buffer:bytes});
    // Hold the outgoing request at the browser transport until Settings is visible.
    // continue() forwards the original body, credentials and real server response.
    const gate = Promise.withResolvers();
    await page.route('**/api/manage/upload/direct', async route => { await gate.promise; return route.continue(); });
    let sends = 0;
    page.on('request', r => { if (pathname(r)==='/api/manage/upload/direct' && r.method()==='POST') sends++; });
    const sent = page.waitForRequest(r => pathname(r)==='/api/manage/upload/direct');
    const done = page.waitForResponse(r => pathname(r)==='/api/manage/upload/direct');
    await dialog.getByRole('button',{name:'开始上传',exact:true}).click();
    await sent;
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    const stamp = await page.evaluate(()=>performance.timeOrigin);
    const dock = page.locator('.kv-bottom-dock');
    await dock.getByText('首页',{exact:true}).click();
    await page.locator('#quickUploadBtn').waitFor();
    assert.equal(await page.evaluate(()=>performance.timeOrigin),stamp);
    assert.equal(sends,1);
    await dock.getByText('设置',{exact:true}).click();
    await page.locator('[data-section="system"]:visible').waitFor();
    assert.equal(await page.evaluate(()=>performance.timeOrigin),stamp);
    const active = await page.evaluate(()=>window.KVaultTransferCenter.hasLocalActive());
    assert.equal(active,true);
    await dock.getByText('文件',{exact:true}).click();
    await page.locator('.file-upload-trigger').click();
    await dialog.getByText(name,{exact:true}).waitFor();
    assert.equal(sends,1,'reopening the queue does not start another upload');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await dock.getByText('设置',{exact:true}).click();
    await page.locator('[data-section="system"]:visible').waitFor();
    gate.resolve();
    const [accepted] = await json(await done);
    await page.waitForFunction(()=>!window.KVaultTransferCenter.hasLocalActive());
    const refresh = page.waitForResponse(r=>pathname(r)==='/api/manage/list' && r.request().method()==='GET');
    await dock.getByText('文件',{exact:true}).click();
    assert.equal((await refresh).status(),200);
    await page.locator('[data-section="files"]').getByRole('listitem',{name,exact:true}).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('folder'),folder);
    assert.equal(await page.evaluate(()=>performance.timeOrigin),stamp);
    assert.equal(sends,1);

    await missingUploadLocation(env,ctx);
    return {home, dropped, folder:await readFile(env,accepted.src,name,folder,bytes)};
  } finally { await page.close(); }
}
async function chunkAndCancel(env) {
  const {adminContext:ctx,origin} = env, owner=await ctx.newPage();
  const dir=await mkdtemp(join(tmpdir(),'nav-transfer-bytes-'));
  try {
    await owner.setViewportSize(env.viewport);
    owner.setDefaultTimeout(30000);
    const folder='nav-transfer-stage3', bytes=Buffer.alloc(21*1024*1024+9,9);
    const name='nav-resume.bin', cancelled='nav-cancel.bin';
    await writeFile(join(dir,name),bytes); await writeFile(join(dir,cancelled),bytes);
    const promises = new Map();
    const held = () => {
      const reached=Promise.withResolvers(), release=Promise.withResolvers();
      promises.set('hold',{reached,release});return {reached,release};
    };
    // Inject a single transport break before chunk 1; all accepted writes, status, complete & downloads hit real Functions/R2.
    await owner.route(/\/api\/chunked-upload\/chunk\?/, async route=>{
      const gate=promises.get('hold');
      if (gate && Number(new URL(route.request().url()).searchParams.get('chunkIndex'))>0) {
        gate.reached.resolve(); await gate.release.promise;
        return route.abort('connectionreset').catch(()=>{});
      }
      return route.continue();
    });
    const inits=[],completed=[];
    owner.on('response', async res=>{
      if (res.status()!==200 || res.request().method()!=='POST') return;
      if (pathname(res)==='/api/chunked-upload/init') inits.push(await res.json().catch(()=>({})));
      if (pathname(res)==='/api/chunked-upload/complete') completed.push(await res.json().catch(()=>({})));
    });
    const gate=held();
    await owner.goto(origin+'/upload?from=files&folder='+folder);
    await owner.locator('.upload-zone .upload-destination').waitFor();
    assert.equal(await owner.locator('[data-upload-return]').getAttribute('href'),'/admin/files?folder='+folder);
    const choose=async file=>{
      const [dialog]=await Promise.all([owner.waitForEvent('filechooser'),owner.getByRole('button',{name:'选择文件',exact:true}).click()]);
      await dialog.setFiles(join(dir,file));
    };
    const first=() => owner.waitForResponse(r=>pathname(r)==='/api/chunked-upload/chunk' && new URL(r.url()).searchParams.get('chunkIndex')==='0' && r.status()===200);
    const firstReceipt=first();
    await choose(name); await Promise.all([firstReceipt,gate.reached.promise]);
    const stamp=await owner.evaluate(()=>performance.timeOrigin);
    // Native modified clicks still create a read-only observer. No held upload is replayed there.
    const normalLink = owner.getByRole('link',{name:'查看传输',exact:true});
    assert.equal(await normalLink.evaluate(link => {
      let handled;
      window.addEventListener('click', event => { handled=event.defaultPrevented; event.preventDefault(); },{once:true});
      link.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true,button:0}));
      return handled;
    }),false,'native modified navigation is not intercepted by workspace or by leave guard');
    const [remote] = await Promise.all([owner.waitForEvent('popup'),
      owner.getByRole('link',{name:'在新标签页查看传输',exact:true}).click()]);
    await remote.waitForURL('**/admin/transfers');
    const remoteRow=remote.locator('[data-section="transfers"]').getByRole('listitem').filter({hasText:name});
    await remoteRow.waitFor();
    assert.equal(await remoteRow.getByRole('button',{name:/^(暂停|取消|继续)$/}).count(),0);
    assert.equal(await remote.evaluate(()=>window.KVaultTransferCenter.hasLocalActive()),false);
    await remote.close();
    await owner.locator('[data-upload-return]').click();
    await owner.locator('.toolbar-crumbs').getByText(folder,{exact:true}).waitFor();
    const dock = owner.locator('.kv-bottom-dock:visible');
    await dock.getByText('设置',{exact:true}).click();
    await owner.locator('[data-section="system"]:visible').waitFor();
    const hiddenUploadIntercepted=await owner.evaluate(()=>{
      const clipboard=new DataTransfer();
      clipboard.items.add(new File(['not submitted'],'nav-hidden-paste.txt',{type:'text/plain'}));
      return !document.body.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:clipboard}));
    });
    assert.equal(hiddenUploadIntercepted,false,'hidden advanced view must not steal clipboard files from Settings');
    await dock.getByText('首页',{exact:true}).click();
    await owner.locator('#quickUploadBtn').waitFor();
    assert.equal(await owner.evaluate(()=>performance.timeOrigin),stamp);
    assert.equal(await owner.getByRole('dialog',{name:'本页还有传输任务'}).count(),0);
    assert.equal(await owner.evaluate(()=>window.KVaultTransferCenter.hasLocalActive()),true);
    // Return through browser history to the original upload URL, not a new workbench.
    for (const part of ['/admin/system','/admin/files','/upload']) {
      await owner.goBack(); await owner.waitForURL(url=>url.pathname===part);
    }
    await owner.locator('#upload-app .upload-zone').waitFor();
    assert.equal(await owner.evaluate(()=>performance.timeOrigin),stamp);
    assert.equal(new URL(owner.url()).searchParams.get('folder'),folder);
    const row=owner.locator('.task').filter({hasText:name});
    await row.getByRole('button',{name:'暂停',exact:true}).click();
    await row.getByRole('button',{name:'继续上传',exact:true}).waitFor();
    promises.delete('hold'); gate.release.resolve();
    const receipt=owner.waitForResponse(r=>pathname(r)==='/api/chunked-upload/complete' && r.status()===200);
    await row.getByRole('button',{name:'继续上传',exact:true}).click();
    const result=await (await receipt).json();
    await owner.locator('.row__title[title="'+name+'"]').waitFor();
    assert.equal(completed.length,1);
    assert.ok(inits.length>=2 && inits[0].uploadId && inits[0].uploadId===inits.at(-1).uploadId);
    const digest=await readFile(env,result.src,name,folder,bytes);

    const second=held(), nextFirst=first(); await choose(cancelled); await Promise.all([second.reached.promise,nextFirst]);
    const cancelRow=owner.locator('.task').filter({hasText:cancelled});
    await cancelRow.getByRole('button',{name:'暂停',exact:true}).click();
    await cancelRow.getByRole('button',{name:'取消上传',exact:true}).click();
    const confirmation=owner.getByRole('alertdialog');
    if (await confirmation.isVisible()) await confirmation.locator('button').last().click();
    promises.delete('hold'); second.release.resolve();
    await owner.locator('.task').filter({hasText:cancelled}).waitFor({state:'hidden'});
    await owner.reload();
    await owner.locator('.upload-zone .upload-destination').waitFor();
    assert.equal(await owner.locator('.task').filter({hasText:cancelled}).count(),0);
    const listing=await json(await ctx.request.get(origin+'/api/manage/list?folderPath='+folder));
    assert.equal(listing.keys.filter(row=>row.metadata.fileName===cancelled).length,0);
    assert.equal(completed.length,1,'cancel or reload must not publish');
    return {resumed:digest,published:completed.length,cancelPublished:false,remoteOwner:false};
  } finally { await owner.close(); await rm(dir,{recursive:true,force:true}); }
}
/** Exercise matching product JS and server handlers without accessing hosted or production data. */
export async function runUploadStage(env, {narrow = false} = {}) {
  env = {...env, viewport:{width:narrow ? 360 : 1100, height:narrow ? 780 : 800}};
  await env.activateD1();
  await env.adminContext.addInitScript(()=>{localStorage.setItem('kvChunkLaunchSeen:v1','1');localStorage.setItem('storageMode','r2');});
  return {...await homeAndFolder(env), ...await chunkAndCancel(env)};
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repo=resolve(process.argv[2] || '.');
  console.log(JSON.stringify(await withNavigationFixture(repo, fixture=>fixture.withPages(env=>runUploadStage(env,{narrow:process.argv.includes('--narrow')}))), null, 2));
}
