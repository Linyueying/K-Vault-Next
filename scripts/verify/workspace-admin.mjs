import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';

// Isolated local Pages Functions, native Chromium and disposable SQLite/KV/R2.
// No test accepts a hosted URL or uses production credentials.
const root = resolve(process.argv[2] || fileURLToPath(new URL('../..', import.meta.url)));
const views = ['files','settings'];
const settings = '/?view=settings';
const scoped = '/?q=%E7%A8%80%E6%9C%89&scope=all&type=image&view=files';
const evidence = await withNavigationFixture(root, async fixture => {
  await fixture.withPages(async env => { await env.activateD1(); });
  const dir = join(fixture.state,'v3','d1','miniflare-D1DatabaseObject');
  const db = new DatabaseSync(join(dir,(await readdir(dir)).find(f=>f.endsWith('.sqlite') && f!=='metadata.sqlite')));
  try {
    const s = db.prepare(`INSERT INTO files (id, kv_key, file_name,storage,folder_path,file_size,uploaded_at,file_type)
      VALUES(?,?,?,'r2',?,100,1800000000000,'document')`);
    db.exec('BEGIN');
    for (let i=0;i<12043;i++) {
      const id='p3-'+String(i).padStart(5,'0');
      const name=i===215?'稀有当前.PNG':i===478?'稀有深处.JPG':'note-'+i+'.txt';
      s.run(id,'r2:'+id+'.bin',name,i%2 ? 'album/a' : 'album/b');
    }
    db.exec('COMMIT');
  } finally {db.close();}
  return fixture.withPages(async fx => {
    const unauth = await fx.guestContext.newPage(), observedUnprivileged = [];
    unauth.on('request', r=> { const p=new URL(r.url()).pathname;if(p.startsWith('/api/manage/')||/^\/assets\/js\/workspace\/(?:admin|management)(?:-template)?\.js$/.test(p)) observedUnprivileged.push(p);});
// The shell may redirect to the promo document; unauthorized actors must not see private modules/feeds.
    await unauth.goto(scoped);
    await unauth.waitForURL(u=>/^\/promo(?:\.html)?$/.test(u.pathname));
    assert.deepEqual(observedUnprivileged, []);
    assert.equal((await fx.guestContext.request.get('/api/manage/list?view=browser&scope=all&type=image')).status(),401);
    await unauth.close();
    const results = [];
    for (const [width,color] of [[1100,'light'],[360,'dark'],[1100,'dark'],[360,'light']]) {
      const page = await fx.adminContext.newPage();
      page.on('console', e => {if(e.type()==='error') console.error('PAGE',e.text())});
      const errors = [], req=[], pages=[];
      page.on('pageerror', e=>errors.push(e.message));
      page.on('request', r=> {const url=new URL(r.url()); req.push([r.method(),url.pathname,url.search]);});
      page.on('response',r=>{if(new URL(r.url()).pathname==='/api/manage/list') pages.push(r);});
      const before = performance.now();
      await page.setViewportSize({width,height:780}); await page.emulateMedia({colorScheme:color});
      await page.addInitScript(theme=>localStorage.setItem('theme',theme),color);
      await page.goto(settings);
      const view = page.locator('#admin-app'), menu = view.getByRole('region',{name:'设置',exact:true});
      await menu.waitFor();
      const coldSettingsMs = Math.round(performance.now() - before);
      assert.equal(await menu.getByRole('link').count(),6);
      assert.ok(!req.some(([,p])=>p==='/api/manage/list'||p==='/api/manage/folders'));
      assert.equal(await page.evaluate(()=>document.documentElement.dataset.theme),color);
      const readsBefore = req.length;
      await menu.getByRole('link',{name:/本机偏好/}).click();
      const uploadDefault = view.getByRole('button',{name:'上传台默认节点'});
      await uploadDefault.waitFor();
      const motion = view.getByRole('switch',{name:'灵动引擎'});
      const original = await motion.isChecked();
      await motion.locator('..').click();
      assert.equal(await page.evaluate(()=>localStorage.getItem('liveEngine')),original ? '0':'1');
      await motion.locator('..').click();
      assert.ok(req.slice(readsBefore).every(([m])=>m==='GET'));
      await page.goBack(); await menu.waitFor();
      await menu.getByRole('link',{name:/站点与展示/}).click();
      await view.getByRole('heading',{name:'网站信息'}).waitFor();
      assert.ok(!req.some(([,p])=>p==='/api/manage/list'||p==='/api/manage/folders'));
      const timeOrigin = await page.evaluate(()=>performance.timeOrigin);
      // Apply a bookmark on the same document to exercise the shared router.
      await page.evaluate(href => { history.pushState(null,'',href); dispatchEvent(new PopStateEvent('popstate')); },scoped);
      const files = view.locator('[data-section="files"]');
      const next = files.getByRole('button',{name:'继续查找'});
      await next.waitFor();
      assert.equal(pages.length,1);
      assert.equal((await pages[0].json()).keys.length,0);
      await next.click();
      const row = files.getByRole('listitem',{name:'稀有当前.PNG',exact:true});
      await row.waitFor();
      assert.equal(pages.length,2);
      await next.click();
      await files.getByRole('listitem',{name:'稀有深处.JPG',exact:true}).waitFor();
      assert.equal(pages.length,3);
      assert.equal(await page.evaluate(()=>performance.timeOrigin),timeOrigin);
      const payload = (await Promise.all(pages.map(r=>r.body()))).reduce((n,b)=>n+b.length,0);
      assert.ok(payload<12000);
      const mainNav=page.getByRole('navigation',{name:'工作台',exact:true});
      await mainNav.getByRole('link',{name:'设置',exact:true}).click();
      await menu.waitFor();
      await page.goBack();
      await files.waitFor();
      const dock=view.getByRole('navigation',{name:'后台板块',exact:true});
      await dock.getByRole('button',{name:'分享',exact:true}).press('Enter');
      await page.waitForURL(u=>u.pathname==='/admin/shares');
      const shares = view.locator('[data-section="shares"]');
      await shares.waitFor();
      await shares.getByRole('tab',{name:/收文件/}).first().click();
      await page.waitForURL(u=>u.searchParams.get('tab')==='collect');
      await view.getByRole('button',{name:'回收站',exact:true}).first().click();
      await page.waitForURL(u=>u.pathname==='/admin/trash');
      await view.locator('[data-section="trash"]').waitFor();
      await page.reload();
      await view.locator('[data-section="trash"]').waitFor();
      assert.deepEqual(errors,[]);
      const duplicates = await page.locator('[id]').evaluateAll(nodes=>{
        const set=new Set(), duplicates=[];for (const n of nodes){if(set.has(n.id))duplicates.push(n.id);set.add(n.id);}return duplicates;
      });
      assert.deepEqual(duplicates,[]);
      results.push({width,color,coldSettingsMs,scopedResponses:3,scopedBytes:payload,totalFixtureRows:12043});
      await page.close();
    }
    const upload = await fx.adminContext.newPage();
    let releaseFolder;
    const release = new Promise(resolve => { releaseFolder = resolve; });
    let seenFolder;
    const held = new Promise(resolve => { seenFolder = resolve; });
    await upload.route('**/api/manage/folders?*', async route => {
      seenFolder();
      await release;
      await route.continue();
    });
    try {
      await upload.goto('/?folder=album%2Fa&view=files');
      await held;
      const trigger = upload.locator('#admin-app .file-upload-trigger');
      await trigger.waitFor();
      assert.equal(await trigger.isDisabled(),true,'explicit upload must not briefly target root');
      assert.equal(await trigger.getAttribute('title'),'正在定位上传目录');
      assert.equal(await upload.locator('dialog.admin-upload-dialog[open]').count(),0);
      releaseFolder();
      await upload.waitForFunction(() => !document.querySelector('.file-upload-trigger').disabled);
      await trigger.click();
      const location = upload.locator('#admin-upload-location');
      await location.waitFor();
      assert.equal(await location.innerText(),'目标目录：album/a');
    } finally { releaseFolder(); await upload.close(); }
    return { viewportMatrix:results, delayedExplicitFolder:'prevented-until-confirmed' };
  });
});
console.log(JSON.stringify({views,evidence},null,2));
