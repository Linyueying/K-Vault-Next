// Admin-only view tests. Browser cases use the real admin page, registry and scheduler;
// all requests are intercepted, and no storage provider or real file is involved.
import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import { readPageSource } from './source-pages.mjs';
import { readAdminAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const root = new URL('../', import.meta.url);
const html = await readPageSource('admin.html');
const src = readAdminAppSource();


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
    window:win, Vue:{createApp(o) { component=o; return {mount(){}}; }}, URLSearchParams,
    setTimeout:options.setTimeout ?? setTimeout, clearTimeout:options.clearTimeout ?? clearTimeout,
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
  const dock = html.match(/<nav class="dock kv-bottom-dock"[\s\S]*?<\/nav>/)[0];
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

test('only local lifecycle changes announce; sync, read-only history and progress ticks are silent', t => {
  const {app,emit,events,flushBatch}=notificationHarness(t);
  const r = row('mock.txt','running');
  emit([r],{type:'sync',local:false,row:r}); emit([r],{type:'update',local:true,row:r});
  assert.equal(app._transferNoteDelay,undefined);
  emit([r],{type:'begin',local:true,row:r});
  flushBatch();
  assert.match(app.transferNotice,/下载已开始：mock.txt/);
  emit([r],{type:'finish',local:true,row:{...r,status:'handed-off'}});
  flushBatch();
  assert.equal(app.transferNotice,'下载已交给浏览器：mock.txt');
  assert.equal(app.transferUnseen,true);
  assert.equal(app.activeSection,'files');
  app.activeSection='transfers';
  app.onSectionEnter('transfers');
  assert.equal(app.transferNotice,'下载已交给浏览器：mock.txt', 'before admission the transfer view is not initialized');
  app.fileWorkspaceAuth='ready';
  app.onSectionEnter('transfers');
  assert.equal(app.transferNotice,'');
  assert.equal(app.transferUnseen,false);
  app.runTransferAction('cancel','id');
  assert.ok(events.some(([action,id])=>action==='cancel' && id==='id'));
});

function notificationHarness(t) {
  let nextId = 0;
  const timers = new Map();
  const h = harness({
    setTimeout(callback, delay) {
      const id = ++nextId;
      timers.set(id, {callback, delay});
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  h.app.subscribeTransfers();
  t.after(() => h.app._unsubscribeTransfers());
  return {...h, flushBatch() {
    const batches = [...timers].filter(([, timer]) => timer.delay === 120);
    assert.equal(batches.length, 1, 'only one notification timer per batch');
    const [id, timer] = batches[0];
    timers.delete(id);
    timer.callback();
  }};
}

test('transfer notice summarizes distinct tasks in a shared batch', t => {
  const {app, emit, flushBatch} = notificationHarness(t);
  const motion = row('motion.txt', 'done');
  const pending = row('pending.txt', 'running', 'move');

  app.activeSection = 'transfers';
  emit([motion], {type:'finish', local:true, row:motion});
  app.activeSection = 'files';
  emit([motion, pending], {type:'begin', local:true, row:pending});
  flushBatch();

  assert.equal(app.transferNotice, '1 项已完成，1 项已开始');
  assert.equal(app.transferAnnouncement, app.transferNotice);
  assert.deepEqual(app.transferLiveRows, [motion, pending]);
});

test('transfer notice includes the filename when the prior batch has flushed', t => {
  const {app, emit, flushBatch} = notificationHarness(t);
  const motion = row('motion.txt', 'done');
  const pending = row('pending.txt', 'running', 'move');

  app.activeSection = 'transfers';
  emit([motion], {type:'finish', local:true, row:motion});
  flushBatch();
  assert.equal(app.transferAnnouncement, '下载已完成：motion.txt');
  assert.equal(app.transferNotice, '');

  app.activeSection = 'files';
  emit([motion, pending], {type:'begin', local:true, row:pending});
  flushBatch();
  assert.equal(app.transferNotice, '移动已开始：pending.txt');
  assert.equal(app.transferAnnouncement, app.transferNotice);
  assert.deepEqual(app.transferLiveRows, [motion, pending]);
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
      const doc = workspaceFixtureFile(path);
      if (['/index.html','/admin.html','/upload.html'].includes(doc)) return route.fulfill({
        contentType:'text/html', body:historicDocumentBytes(doc) ?? readFileSync(new URL('.'+doc,root),'utf8'),
      });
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
  assert.equal(events[2][1].isFolder, true);
  assert.equal(events[3][1].status,'done');
  await app.moveFolderInto('目标/子目录','目标',{silent:true});
  assert.equal(events.length,4, 'no-op is not a transfer');
  app.refresh=async()=>{throw Error('refresh unavailable')};
  await assert.rejects(app.moveTo([file('A')],'目标'),/refresh unavailable/);
  assert.equal(events.filter(e=>e[0]==='finish').length,3);
});

for (const [width, mode] of [[320, 'list'], [380, 'list'], [1180, 'grid']]) {
  test(`browser: admin ${mode}, trash, upload queue and transfer rows distinguish file formats at ${width}px`, {
    skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout:60_000,
  }, async t => {
    const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,
      args:['--no-sandbox','--disable-dev-shm-usage']});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width,height:820}, hasTouch:width<400,
      colorScheme:width<400?'dark':'light'});
    const origin = 'http://127.0.0.1:49224', errors = [], trashWrites = [];
    const trashRows = [
      {kind:'folder',id:'d1',name:'已删除目录.pdf'},
      {kind:'file',id:'f1',name:'归档.tar.gz',size:8,storage:'telegram',folderPath:'资料/原目录',trashedAt:1734083910000},
      {kind:'folder',id:'d2',name:'处理中目录',processing:true,operation:'trash'},
      {kind:'file',id:'f2',name:'待继续删除.txt',purging:true},
    ];
    const fixtures = [['资料.ZIP','archive'], ['报告.pdf','pdf'], ['README','file']];
    const files = fixtures.map(([name], i) => ({name:'r2:format-' + i,
      metadata:{fileName:name,fileSize:8,storageType:'r2',TimeStamp:i + 1}}));
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(({mode,dark}) => {
      localStorage.setItem('adminViewMode', mode);
      localStorage.setItem('theme', dark ? 'dark' : 'light');
    }, {mode, dark:width<400});
    await page.route('**/*', async route => {
      const {origin:where,pathname:path} = new URL(route.request().url());
      if (where !== origin) return route.abort();
      const doc = workspaceFixtureFile(path);
      if (['/index.html','/admin.html','/upload.html'].includes(doc)) return route.fulfill({
        contentType:'text/html', body:historicDocumentBytes(doc) ?? readFileSync(new URL('.'+doc,root),'utf8'),
      });
      if (path === '/api/auth/check') return route.fulfill({json:{authenticated:true,authRequired:true}});
      if (path === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
      if (path === '/api/manage/list') return route.fulfill({json:{keys:files,after:null}});
      if (path === '/api/manage/folders') return route.fulfill({json:{folders:[{path:'目录.pdf'}]}});
      if (path === '/api/manage/trash') {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON();
          trashWrites.push(body);
          const matching = trashRows.findIndex(item => item.id === body.id);
          if (matching >= 0 && body.action === 'restore') trashRows.splice(matching, 1);
          return route.fulfill({json:{success:true}});
        }
        return route.fulfill({json:{success:true, entries:trashRows}});
      }
      if (path === '/api/manage/upload/options') return route.fulfill({json:{options:[
        {id:'r2',label:'R2',maxBytes:1024,directThreshold:1024},
      ]}});
      if (path.startsWith('/api/')) return route.fulfill({json:{success:true}});
      if (path.startsWith('/assets/')) {
        try {
          return await route.fulfill({contentType:mime[extname(path)] || 'application/octet-stream',
            body:await readFile(new URL('.' + path,root))});
        } catch { return route.fulfill({status:404}); }
      }
      return route.fulfill({status:404});
    });
    const mask = async (loc,family) => {
      const icon = loc.locator('.kv-file-icon--' + family);
      await icon.waitFor();
      assert.equal(await icon.evaluate(el => !!el.closest('[aria-hidden="true"]')), true);
      const result = await icon.evaluate(el => {
        const style = getComputedStyle(el), rect = el.getBoundingClientRect();
        return { mask:style.maskImage, width:rect.width, height:rect.height };
      });
      assert.ok(result.width > 0 && result.height > 0 && result.mask !== 'none');
      return result.mask;
    };
    await page.goto(origin + '/admin/files');
    const masks = [];
    for (const [name,family] of [['目录.pdf','folder'],...fixtures]) {
      const file = page.locator('[data-file-entry]').filter({hasText:name});
      await file.locator(mode === 'grid' ? '.card-thumb' : '.row-thumb').waitFor();
      masks.push(await mask(file,family));
    }
    assert.equal(new Set(masks).size,4, 'four distinct silhouettes, not four classes for the same glyph');
    await page.getByRole('button',{name:'上传',exact:true}).click();
    const dialog = page.getByRole('dialog',{name:'上传文件'});
    await dialog.locator('input[type=file]').setInputFiles({name:'无后缀',mimeType:'application/pdf',buffer:Buffer.from('fixture')});
    await mask(dialog.getByRole('listitem').filter({hasText:'无后缀'}),'pdf');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.locator('.hdr-menu-wrap > button').click();
    await page.getByRole('menuitem',{name:'回收站'}).click();
    const trash = page.getByRole('list',{name:'已删除项目'});
    await mask(trash.getByRole('listitem').filter({hasText:'已删除目录.pdf'}),'folder');
    await mask(trash.getByRole('listitem').filter({hasText:'归档.tar.gz'}),'archive');
    const archive = trash.getByRole('listitem').filter({hasText:'归档.tar.gz'});
    const styled = await trash.evaluate(el => {
      const [first, second] = el.children;
      const style = getComputedStyle(second), surface = getComputedStyle(el.parentElement);
      return { shared: el.classList.contains('vault-list') && first.classList.contains('vault-row'),
        divider: style.borderTopWidth, surface: surface.backgroundColor, row: style.backgroundColor,
        height: second.getBoundingClientRect().height };
    });
    assert.equal(styled.shared, true, 'reuse the file list shell and rows');
    assert.equal(styled.divider, '1px');
    assert.equal(styled.row, 'rgba(0, 0, 0, 0)');
    assert.notEqual(styled.surface, styled.row);
    assert.ok(styled.height <= 104);
    const leading = await archive.evaluate(el => {
      const row = el.getBoundingClientRect(), title = el.querySelector('.row-name').getBoundingClientRect();
      const check = el.querySelector('.trash-row-check').getBoundingClientRect();
      const icon = el.querySelector('.row-thumb').getBoundingClientRect();
      return { titleStart: title.left - row.left, nameWidth: title.width,
        target: [check.width, check.height], inRow: check.left >= row.left, clearOfIcon: check.right <= icon.left + 1 };
    });
    assert.ok(leading.titleStart <= 80, 'the checkbox and icon should not take a third of a narrow row');
    assert.ok(leading.nameWidth >= 140);
    assert.ok(leading.target.every(size => size >= 44) && leading.inRow && leading.clearOfIcon);

    assert.match(await archive.textContent(), /资料\/原目录.*Telegram/s);
    await archive.getByRole('checkbox', {name:'选择 归档.tar.gz'}).check();
    assert.match(await archive.getAttribute('class'), /\bselected\b/);
    const batch = page.getByRole('group', {name:'批量操作'});
    await batch.getByRole('button', {name:'恢复', exact:true}).waitFor();
    await archive.getByRole('checkbox', {name:'选择 归档.tar.gz'}).uncheck();

    const archiveAction = archive.getByRole('button', {name:'归档.tar.gz的更多操作'});
    const box = await archiveAction.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44 && box.x + box.width <= width);
    await archiveAction.click();
    const actions = page.getByRole('dialog', {name:'归档.tar.gz的操作'});
    await actions.getByRole('menuitem', {name:'彻底删除', exact:true}).click();
    const confirm = page.locator('.dialog-overlay').filter({hasText:'删除后无法从回收站恢复'});
    assert.match(await confirm.textContent(), /Telegram 文件会先尝试删除频道消息/);
    await confirm.getByRole('button', {name:'取消', exact:true}).click();
    assert.deepEqual(trashWrites, [], 'opening and cancelling do not change storage');

    await trash.getByRole('button', {name:'处理中目录的更多操作'}).click();
    await page.getByRole('dialog', {name:'处理中目录的操作'}).getByRole('menuitem', {name:'继续回收'}).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', {name:'处理中目录的操作'}).waitFor({state:'hidden'});
    await trash.getByRole('button', {name:'待继续删除.txt的更多操作'}).click();
    const pending = page.getByRole('dialog', {name:'待继续删除.txt的操作'});
    assert.equal(await pending.getByRole('menuitem', {name:'恢复',exact:true}).isDisabled(), true);
    await pending.getByRole('menuitem', {name:'继续删除'}).waitFor();
    await page.keyboard.press('Escape');
    await pending.waitFor({state:'hidden'});

    await archiveAction.click();
    await actions.getByRole('menuitem', {name:'恢复', exact:true}).click();
    await archive.waitFor({state:'hidden'});
    assert.deepEqual(trashWrites, [{action:'restore', kind:'file', id:'f1', trashedAt:1734083910000}]);

    await page.locator('[data-dock-slot="3"]').click();
    await page.evaluate(() => {
      const c=window.KVaultTransferCenter;
      c.begin({kind:'move',name:'目录.pdf',isFolder:true}).finish({status:'done'});
      c.begin({kind:'download',name:'报告.pdf'}).finish({status:'done'});
      c.begin({kind:'upload',name:'资料.zip'});
      c.begin({kind:'upload',name:'README'});
    });
    const hub = page.getByRole('list',{name:'传输任务'});
    for (const [name,family] of [['目录.pdf','folder'],['资料.zip','archive'],...fixtures.slice(1)]) {
      await mask(hub.getByRole('listitem').filter({hasText:name}),family);
    }
    const pdf = hub.getByRole('listitem').filter({hasText:'报告.pdf'});
    assert.equal(await pdf.getByText('下载',{exact:true}).count(),1, 'format does not replace the direction label');
    assert.deepEqual(errors,[]);
  });
}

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

function hasRenderedIcon(row) {
  return row.locator('.kv-transfer-card__icon').evaluate(el => {
    const svg=el.querySelector('svg'), path=svg?.querySelector('path');
    if (path) {
      const {width,height}=svg.getBoundingClientRect(), box=svg.getBBox();
      return width > 0 && height > 0 && box.width > 0 && box.height > 0 &&
        getComputedStyle(path).stroke !== 'none';
    }
    const icon=el.querySelector('i');
    if (!icon) return false;
    const {width,height}=icon.getBoundingClientRect();
    const glyph=getComputedStyle(icon,'::before').content;
    return width > 0 && height > 0 && !['none','normal','""'].includes(glyph);
  });
}

const mime={'.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
for (const [name,width,height,dark] of [['narrow',360,740,true],['desktop',1100,700,false]]) {
  test(`browser: admin ${name} download feedback, Transfers navigation and upload task icons`, {
    skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout:60_000,
  },async t=>{
    const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width,height},hasTouch:width<400,colorScheme:dark?'dark':'light'});
    const origin='http://127.0.0.1:49221', errors=[];
    const uploadReceived=Promise.withResolvers(), uploadReceipt=Promise.withResolvers();
    page.on('pageerror',e=>errors.push(e.message));
    const files=Array.from({length:24},(_,i)=>({name:'r2:fixture-'+i,metadata:{fileName:'目录样本-'+i+'.txt',fileSize:4,storageType:'r2',TimeStamp:i+1}}));
    await page.addInitScript(({dark})=>{
      localStorage.setItem('adminViewMode','list');
      localStorage.setItem('theme',dark?'dark':'light');
    },{dark});
    await page.route('**/*', async route=>{
      const u=new URL(route.request().url()), path=u.pathname;
      if (u.origin!==origin) return route.abort();
      const doc = workspaceFixtureFile(path);
      if (['/index.html','/admin.html','/upload.html'].includes(doc)) return route.fulfill({
        contentType:'text/html', body:historicDocumentBytes(doc) ?? readFileSync(new URL('.'+doc,root),'utf8'),
      });
      if (path==='/api/auth/check') return route.fulfill({json:{authenticated:true,authRequired:true}});
      if (path==='/api/manage/list') return route.fulfill({json:{keys:files,after:null}});
      if (path==='/api/manage/folders') return route.fulfill({json:{folders:[]}});
      if (path==='/api/manage/upload/options') return route.fulfill({json:{options:[
        {id:'r2',label:'R2',maxBytes:1024,directThreshold:1024},
      ]}});
      if (path==='/api/manage/upload/direct') {
        uploadReceived.resolve(route.request().method());
        await uploadReceipt.promise;
        return route.fulfill({json:[{src:'/file/upload-icon-fixture'}]});
      }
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
    const rect=await notice.boundingBox(), dock=await page.locator('.kv-bottom-dock').boundingBox();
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

    await page.locator('[data-dock-slot="0"]').click();
    const uploadButton=page.getByRole('button',{name:'上传',exact:true});
    const toolbarIcon=await uploadButton.locator('svg').boundingBox();
    const toolbarFits=await uploadButton.evaluate(el => {
      const {left,right}=el.getBoundingClientRect();
      return left >= 0 && right <= document.documentElement.clientWidth;
    });
    await uploadButton.click();
    const uploader=page.getByRole('dialog',{name:'上传文件'});
    await uploader.waitFor();
    await uploader.locator('input[type=file]').setInputFiles({
      name:'上传图标.txt',mimeType:'text/plain',buffer:Buffer.from('test'),
    });
    await uploader.getByRole('button',{name:'开始上传',exact:true}).click();
    await uploader.getByRole('button',{name:'在传输中查看',exact:true}).click();
    assert.equal(await uploadReceived.promise,'POST');
    const task=hub.locator('li').filter({hasText:'上传图标.txt'});
    await task.getByText('进行中',{exact:true}).waitFor();
    const taskIcon=await hasRenderedIcon(task);
    uploadReceipt.resolve();
    await task.getByText('已完成',{exact:true}).waitFor();
    assert.ok(taskIcon && await hasRenderedIcon(task),'upload task has a rendered icon before and after confirmation');
    assert.ok(toolbarIcon?.width > 0 && toolbarIcon.height > 0,
      'upload toolbar icon stays visible at this viewport width');
    assert.ok(toolbarFits,'upload remains inside the viewport');
    assert.ok(await hasRenderedIcon(hub.locator('li').filter({hasText:title})),'download keeps a rendered icon');
    await page.evaluate(() => {
      KVaultTransferCenter.begin({kind:'move',name:'移动图标项'}).finish({status:'done'});
      KVaultTransferCenter.begin({kind:'airdrop',name:'投送图标项'}).finish({status:'done'});
    });
    for (const label of ['移动图标项','投送图标项']) {
      assert.ok(await hasRenderedIcon(hub.locator('li').filter({hasText:label})),label+' is rendered');
    }
    assert.deepEqual(errors,[]);
  });
}
