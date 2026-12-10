// Admin-only view tests. Browser cases use the real admin page, registry and scheduler;
// all requests are intercepted, and no storage provider or real file is involved.
import { readAdminAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const root = new URL('../', import.meta.url);
const html = readFileSync(new URL('admin.html', root), 'utf8');
const src = readAdminAppSource(html);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function harness(options = {}) {
  const events = [], requests = [];
  let component, subscribed;
  const center = {
    subscribe(fn) { subscribed = fn; fn([], {type:'init'}); return () => { subscribed = null; }; },
    begin(input) {
      events.push(['begin', input]);
      return {update: patch => events.push(['update', patch]), finish: patch => events.push(['finish', patch])};
    },
    cancel: id => events.push(['cancel',id]),
    setHistoryEnabled: flag => events.push(['auth',flag]),
  };
  const win = {KVaultTransferCenter:center, KVaultPasskey:{supported:() => false}, KVaultTransferRecords:options.history};
  runInNewContext(src, {
    location:{pathname:'/admin/files',origin:'https://unit.test'}, localStorage:{getItem:() => null,setItem(){}},
    window:win, Vue:{createApp(o) { component=o; return {mount(){}}; }}, URLSearchParams,setTimeout,clearTimeout,
    KVault:{escapeHtml:s=>s,errorMessage:(r, fallback) => r?.error || fallback},
    fetch: async (url, init) => { requests.push([url,init]); return options.fetch?.(url, init); },
  });
  const app = {...component.data(), ...component.methods, clearSelection(){}, refresh:async()=>{}, showToast(){},
    entryName:file => file.metadata?.fileName || file.name, askConfirm:async()=>true,
    normalizeFolderPath:path=>path};
  for (const key of ['transferRows','visibleTransferRecords','transferActiveCount','transferDockLabel']) {
    Object.defineProperty(app, key, {get:component.computed[key].bind(app)});
  }
  return {app,events,requests,emit:(rows,change) => subscribed(rows,change)};
}
const ok = value => ({ok:true,status:200,json:async()=>value});
const file = (name='hello.txt') => ({name, metadata:{fileName:name,fileSize:12}});
const row = (id, status, kind='download') => ({id,kind,status,name:id,local:true});

test('top-level transfer dock has its own route, keyboard target and viewport feedback', () => {
  const dock = html.match(/<nav class="dock admin-dock"[\s\S]*?<\/nav>/)[0];
  assert.equal([...dock.matchAll(/data-dock-slot="/g)].length,4);
  assert.match(dock,/data-dock-slot="3"[\s\S]*?activeSection==='transfers'[\s\S]*?goSection\('transfers'\)/);
  assert.doesNotMatch(dock.split('data-dock-slot="1"')[0],/transfers/);
  const sheet = html.match(/<link rel="stylesheet" href="(\/assets\/css\/admin\.css)">/);
  assert.ok(sheet, 'admin loads its own stylesheet');
  assert.match(readFileSync(new URL('.' + sheet[1], root), 'utf8'),/\.transfer-notice\{position:fixed/);
  assert.match(html,/aria-live="polite" aria-atomic="true">\{\{ transferAnnouncement \}\}/);
  assert.match(html,/class="transfer-notice[\s\S]+?@click="openTransferNotice">查看传输/);
  assert.ok(html.indexOf('/assets/js/transfer-center.js') < html.indexOf('/assets/js/download-engine.js'));
  assert.match(html,/viewAdminUploadTransfers">在传输中查看/);
});

test('live and legacy rows dedupe by upload ID; active/uncertain results never surface a blind retry', () => {
  let reads = 0;
  const old = ['restored','running','uncertain','failed'].map(id => ({id,name:id,status:'failed',size:10,mode:'r2'}));
  old.push({id:'old-unknown', name:'old-unknown', status:'failed', outcomeUnknown:true});
  const {app} = harness({history:{list() { reads++; return old; }}});
  app.activeSection = 'transfers';
  app.loadTransferRecords();
  assert.equal(reads,0, 'no saved filenames before verified admin auth');
  app.transferHistoryEnabled = true;
  app.loadTransferRecords();
  assert.equal(reads,1);
  app.transferLiveRows = [row('restored','done','upload'),row('running','running','upload'),row('uncertain','unknown','upload'),row('handed','handed-off')];
  assert.equal(app.visibleTransferRecords.length,6);
  assert.deepEqual([...app.transferRows.filter(r=>r.retryLegacy).map(r=>r.id)], ['failed']);
  app.transferKind='upload'; app.transferFilter='attention';
  assert.deepEqual([...app.visibleTransferRecords.map(r=>r.id)].sort(), ['failed','old-unknown','uncertain']);
  app.transferKind='download'; app.transferFilter='ended';
  assert.equal(app.visibleTransferRecords[0].status,'handed-off');
  assert.equal(app.transferActiveCount,1);
});

test('only local lifecycle changes announce; sync, read-only history and progress ticks are silent', async () => {
  const {app,emit,events}=harness();
  app.subscribeTransfers();
  const r = row('mock.txt','running');
  emit([r],{type:'sync',local:false,row:r}); emit([r],{type:'update',local:true,row:r});
  assert.equal(app._transferNoteDelay,undefined);
  emit([r],{type:'begin',local:true,row:r});
  await wait(150);
  assert.match(app.transferNotice,/下载已开始：mock.txt/);
  emit([r],{type:'finish',local:true,row:{...r,status:'handed-off'}});
  await wait(150);
  assert.equal(app.transferNotice,'下载已交给浏览器：mock.txt');
  assert.equal(app.transferUnseen,true);
  assert.equal(app.activeSection,'files');
  app.activeSection='transfers';
  app.onSectionEnter('transfers');
  assert.equal(app.transferNotice,'');
  assert.equal(app.transferUnseen,false);
  app.runTransferAction('cancel','id');
  assert.ok(events.some(([action,id])=>action==='cancel' && id==='id'));
  app._unsubscribeTransfers();
});

for (const [width, dark] of [[320, true], [1440, false]]) {
  test(`browser: admin transfer hierarchy, filters and long tasks fit at ${width}px`, {
    skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 60_000,
  }, async t => {
    const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
      args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 850 },
      hasTouch: dark, colorScheme: dark ? 'dark' : 'light', reducedMotion: 'reduce' });
    const origin = 'http://127.0.0.1:49223', errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(mode => localStorage.setItem('theme', mode), dark ? 'dark' : 'light');
    await page.route('**/*', async route => {
      const url = new URL(route.request().url()), path = url.pathname;
      if (url.origin !== origin) return route.abort();
      if (path === '/admin/transfers') return route.fulfill({contentType:'text/html', body:html});
      if (path === '/api/auth/check') return route.fulfill({json:{authenticated:true, authRequired:true}});
      if (path.startsWith('/api/')) return route.fulfill({json:{success:true, keys:[], folders:[]}});
      if (path.startsWith('/assets/')) {
        try {
          return await route.fulfill({contentType:mime[extname(path)] || 'application/octet-stream',
            body:await readFile(new URL('.' + path, root))});
        } catch { return route.fulfill({status:404}); }
      }
      return route.fulfill({status:404});
    });
    await page.goto(origin + '/admin/transfers');
    const hub = page.locator('[data-section="transfers"]');
    await hub.getByRole('heading', { name:'传输', exact:true }).waitFor();
    await hub.getByText('暂无传输任务', {exact:true}).waitFor();
    assert.equal(await hub.getByRole('heading', {name:'任务列表'}).count(), 1);
    assert.equal(await hub.getByText('0 项任务', {exact:true}).count(), 1);
    const longName = '现场视频备份-' + 'transfer'.repeat(15) + '.mp4';
    await page.evaluate(name => {
      const center = window.KVaultTransferCenter;
      const upload = center.begin({ kind:'upload', name, total:100, onPause(){}, onCancel(){} });
      upload.update({ status:'running', bytes:64 });
      const failed = center.begin({ kind:'move', name:'素材归档.zip' });
      failed.finish({ status:'failed', detail:'此文件尚未移动' });
      const download = center.begin({ kind:'download', name:'交付说明.pdf' });
      download.finish({ status:'done' });
    }, longName);
    await hub.getByText('1 项进行中', {exact:true}).waitFor();
    assert.equal(await hub.getByText('3 项任务', {exact:true}).count(), 1);
    const row = hub.getByRole('listitem').filter({hasText:longName});
    assert.equal(await row.getByText('64%', {exact:true}).count(), 1);
    const action = row.getByRole('button', {name:'暂停 ' + longName});
    const cardBounds = await row.boundingBox(), actionBounds = await action.boundingBox();
    assert.ok(actionBounds.x >= cardBounds.x && actionBounds.x + actionBounds.width <= cardBounds.x + cardBounds.width);
    if (dark) assert.ok(actionBounds.height >= 44, 'narrow task actions have a 44px touch target');
    for (const filter of await hub.getByRole('group').all()) {
      const box = await filter.boundingBox();
      for (const button of await filter.getByRole('button').all()) {
        const child = await button.boundingBox();
        assert.ok(child.x >= box.x && child.x + child.width <= box.x + box.width + 1,
          'all filter buttons fit without being clipped');
      }
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      'tasks and filters do not create horizontal page overflow');
    const move = hub.getByRole('group', {name:'按传输类型筛选'}).getByRole('button', {name:'移动'});
    await move.focus();
    await page.keyboard.press('Enter');
    assert.equal(await move.getAttribute('aria-pressed'), 'true');
    await hub.getByText('1 项任务', {exact:true}).waitFor();
    assert.equal(await hub.getByRole('listitem').count(), 1);
    await hub.getByRole('group', {name:'按传输状态筛选'}).getByRole('button', {name:'已结束'}).click();
    await hub.getByText('没有符合条件的任务').waitFor();
    await hub.getByRole('button', {name:'查看全部'}).click();
    await hub.getByText('3 项任务', {exact:true}).waitFor();
    assert.deepEqual(errors, []);
  });
}

test('file/folder moves report provider-confirmed results: partial counts, no phantom bytes or duplicate completions', async () => {
  const {app,events} = harness({fetch:async url => ok(url.endsWith('move-folder') ? {success:true,moved:1,requested:2} : {success:true})});
  app.folderPath='';
  await app.moveTo([file('A'),file('B')], '目标');
  assert.equal(events[0][1].kind,'move');
  assert.equal(events[1][1].status,'failed');
  assert.match(events[1][1].detail,/1\/2/);
  assert.equal(events[1][1].bytes,undefined);
  await app.moveFolderInto('A/子目录','目标',{silent:true});
  assert.deepEqual(events.map(([phase])=>phase), ['begin','finish','begin','finish']);
  assert.equal(events[3][1].status,'done');
  await app.moveFolderInto('目标/子目录','目标',{silent:true});
  assert.equal(events.length,4, 'no-op is not a transfer');
  app.refresh=async()=>{throw Error('refresh unavailable')};
  await assert.rejects(app.moveTo([file('A')],'目标'),/refresh unavailable/);
  assert.equal(events.filter(e=>e[0]==='finish').length,3);
});

test('no response from a move retains uncertainty; confirmed R2 byte progress is separate from the final receipt', async () => {
  const interrupted=harness({fetch:async()=>{throw Error('reply lost')}});
  await assert.rejects(interrupted.app.moveTo([file()],'target'),/reply lost/);
  assert.equal(interrupted.events.at(-1)[1].status,'unknown');
  const denied=harness({fetch:async()=>({ok:false,status:409,json:async()=>({success:false,error:'冲突'})})});
  await assert.rejects(denied.app.moveFolderInto('old','new'),/冲突/);
  assert.equal(denied.events.at(-1)[1].status,'failed');
  const parts=[{success:true,done:false,bytes:12,total:12},{success:true,done:true,bytes:12,total:12}];
  const {app,events,requests} = harness({fetch:async()=>ok(parts.shift())});
  app.askConfirm=async()=>false;
  await app.moveToR2(file());
  assert.equal(requests.length,0);
  app.askConfirm=async()=>true;
  await app.moveToR2(file());
  assert.deepEqual(events.map(([phase])=>phase),['begin','update','finish']);
  assert.match(events[1][1].detail,/正在校验/);
  assert.equal(events[2][1].status,'done');
});

const mime={'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
for (const [name,width,height,dark] of [['narrow',360,740,true],['desktop',1100,700,false]]) {
  test(`browser: admin ${name} below-fold download, fixed feedback and independent Transfers navigation`, {
    skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout:60_000,
  },async t=>{
    const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width,height},hasTouch:width<400,colorScheme:dark?'dark':'light'});
    const origin='http://127.0.0.1:49221', errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const files=Array.from({length:24},(_,i)=>({name:'r2:fixture-'+i,metadata:{fileName:'目录样本-'+i+'.txt',fileSize:4,storageType:'r2',TimeStamp:i+1}}));
    await page.addInitScript(({dark})=>{
      localStorage.setItem('adminViewMode','list');
      localStorage.setItem('theme',dark?'dark':'light');
    },{dark});
    await page.route('**/*', async route=>{
      const u=new URL(route.request().url()), path=u.pathname;
      if (u.origin!==origin) return route.abort();
      if (/^\/admin\/(files|transfers)$/.test(path)) return route.fulfill({contentType:'text/html',body:html});
      if (path==='/api/auth/check') return route.fulfill({json:{authenticated:true,authRequired:true}});
      if (path==='/api/manage/list') return route.fulfill({json:{keys:files,after:null}});
      if (path==='/api/manage/folders') return route.fulfill({json:{folders:[]}});
      if (path.startsWith('/api/')) return route.fulfill({json:{success:true,phase:'ready'}});
      if (path.startsWith('/file/')) return route.fulfill({body:'test',contentType:'application/octet-stream',
        headers:{'Content-Disposition':'attachment; filename="sample.txt"'}});
      if (path.startsWith('/assets/')) {
        try { return await route.fulfill({contentType:mime[extname(path)]||'application/octet-stream', body:await readFile(new URL('.'+path,root))}); }
        catch { return route.fulfill({status:404}); }
      }
      return route.fulfill({status:404});
    });
    await page.goto(origin+'/admin/files');
    const last=page.locator('[data-file-entry]').nth(23);
    await last.waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'),dark?'dark':'light');
    const title=await last.getAttribute('aria-label');
    await last.scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(()=>scrollY>250), 'the actual trigger is well below the fold');
    await last.getByRole('button',{name:/更多操作/}).click();
    await page.getByRole('menuitem',{name:'下载',exact:true}).click();
    const notice=page.locator('.transfer-notice');
    await notice.getByText(/已交给浏览器/).waitFor();
    assert.equal(new URL(page.url()).pathname,'/admin/files');
    assert.ok(await page.evaluate(()=>scrollY>250), 'no automatic jump to the page header');
    const rect=await notice.boundingBox(), dock=await page.locator('.admin-dock').boundingBox();
    assert.ok(rect.x>=0 && rect.x+rect.width<=width+1 && rect.y>=0 && rect.y+rect.height<=dock.y+1,'notice is in the viewport above the reachable dock');
    await notice.getByRole('button',{name:'查看传输',exact:true}).click();
    assert.equal(new URL(page.url()).pathname,'/admin/transfers');
    const hub=page.locator('[data-section="transfers"]');
    await hub.getByText(title,{exact:true}).waitFor();
    assert.equal(await hub.locator('li').count(),1);
    assert.equal(await hub.locator('li .kv-transfer-card__status').textContent(),'已交给浏览器');
    assert.equal(await page.locator('[data-dock-slot="3"]').getAttribute('aria-current'),'page');
    assert.equal(await page.locator('[data-dock-slot="0"]').getAttribute('aria-current'),null);
    await hub.getByRole('button',{name:'上传',exact:true}).click();
    await hub.getByText('没有符合条件的任务').waitFor();
    await page.goBack();
    await page.locator('[data-section="files"]').waitFor();
    assert.equal(new URL(page.url()).pathname,'/admin/files');
    await page.locator('[data-dock-slot="2"]').focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await hub.waitFor();
    await page.reload();
    await hub.locator('li').getByText(title,{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
  });
}
