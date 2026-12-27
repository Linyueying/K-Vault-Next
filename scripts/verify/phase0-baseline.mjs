// @ts-check
// Opt-in: node scripts/verify/phase0-baseline.mjs [checkout] [new evidence directory]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism, platform, arch, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const sharePassword = 'synthetic-share-local-only';
const files = page => page.locator('[data-section="files"]');
const fileRow = (page, name) => files(page).getByRole('listitem', {name, exact:true});
const span = (flow, name, started, method, path, status) =>
  flow?.push({name,method,path,status,ms:+(performance.now() - started).toFixed(1)});
const downloadRoute = url => new URL(url).pathname.replace(/^\/file\/.+$/, '/file/:key');
const apiPath = (res, path) => new URL(res.url()).pathname === path;

async function json(response, status = 200) {
  // Error output must not contain cookies or passwords, even synthetic ones.
  assert.equal(response.status(), status, response.request?.()?.method?.() ?? new URL(response.url()).pathname);
  return response.json();
}

/**
 * Use the original admin controls to create a folder, upload fixed R2 bytes, refresh
 * and download them. Then create a protected shortlink with the real management API.
 * @param {any} env Active withNavigationFixture scope, never an existing site.
 * @param {string} [label] Distinct synthetic label for the old and candidate builds.
 * @param {Array<Record<string,unknown>>} [flow] Optional step timings.
 * @returns {Promise<{folder:string,name:string,key:string,slug:string,bytes:number,sha256:string}>}
 */
export async function seedBaseline({origin, adminContext}, label = 'baseline', flow) {
  assert.match(label, /^[a-z0-9-]{1,24}$/);
  const folder = 'nav-' + label;
  const name = folder + '.txt';
  const slug = folder + '-share';
  const body = Buffer.from('navigation rehearsal: ' + label + '\nASCII / 中文 / \0\n');
  const page = await adminContext.newPage();
  try {
    await page.goto(origin + '/admin/files');
    await files(page).locator('.file-new-folder').click();
    const folderDialog = page.locator('.folder-create-dialog:visible').filter({has:page.locator('#folder-create-name')});
    await folderDialog.locator('#folder-create-name').fill(folder);
    let started = performance.now();
    const [created] = await Promise.all([
      page.waitForResponse(r => apiPath(r, '/api/manage/folders') && r.request().method() === 'POST'),
      folderDialog.getByRole('button', {name:'创建', exact:true}).click(),
    ]);
    assert.equal((await json(created)).path, folder);
    span(flow,'folder-create',started,'POST','/api/manage/folders',created.status());
    // Creating a folder selects it; uploading must retain that current directory.
    await files(page).locator('.file-upload-trigger').click();
    const modal = page.getByRole('dialog', {name:'上传文件', exact:true});
    await modal.getByText('目标目录：' + folder, {exact:true}).waitFor();
    await modal.getByText('R2', {exact:true}).waitFor();
    await modal.locator('input[type=file]').setInputFiles({name, mimeType:'text/plain', buffer:body});
    started = performance.now();
    const [submitted] = await Promise.all([
      page.waitForResponse(r => apiPath(r,'/api/manage/upload/direct') && r.request().method() === 'POST'),
      modal.getByRole('button',{name:'开始上传', exact:true}).click(),
    ]);
    const [receipt] = await json(submitted);
    assert.match(receipt.src, /^\/file\//);
    const key = decodeURIComponent(receipt.src.slice('/file/'.length));
    await modal.getByText('已上传', {exact:true}).waitFor();
    span(flow,'small-upload-confirmed',started,'POST','/api/manage/upload/direct',submitted.status());
    await modal.getByRole('button', {name:'关闭',exact:true}).click();
    // Independent page load and fresh index read: never trust the optimistic row.
    await page.goto(origin + '/admin/files?folder=' + encodeURIComponent(folder));
    const row = fileRow(page, name);
    await row.getByRole('button', {name:name + '的更多操作'}).click();
    const menu = page.getByRole('dialog',{name:name + '的操作',exact:true});
    started = performance.now();
    const [down] = await Promise.all([page.waitForEvent('download'),
      menu.getByRole('menuitem',{name:'下载',exact:true}).click()]);
    assert.equal(down.suggestedFilename(), name);
    assert.deepEqual(await readFile(await down.path()), body);
    assert.match(new URL(down.url()).pathname,/^\/file\//);
    span(flow,'admin-download-bytes-read',started,'GET',downloadRoute(down.url()),null);
    started = performance.now();
    const sharedResponse = await adminContext.request.post(origin + '/api/manage/share/' + encodeURIComponent(key), {
      data:{action:'create',slug,password:sharePassword},
    });
    const shared = await json(sharedResponse);
    span(flow,'protected-share-create',started,'POST','/api/manage/share/:key',sharedResponse.status());
    assert.equal(shared.active, true);
    assert.equal(shared.kvKey, key);
    return {folder, name, key, slug, bytes:body.length, sha256:hash(body)};
  } finally { await page.close(); }
}

/**
 * Look up a previous upload and folder with independent requests, follow its real
 * shortlink as a guest, require the password gate, and compare downloaded bytes.
 * @param {any} env withNavigationFixture scope.
 * @param {Awaited<ReturnType<typeof seedBaseline>>} record Persisted fixture metadata.
 * @param {Array<Record<string,unknown>>} [flow] Optional step timings.
 * @returns {Promise<void>}
 */
export async function verifyBaseline({origin, adminContext, guestContext}, record, flow) {
  const {folder, name, key, slug, bytes, sha256} = record;
  const list = await json(await adminContext.request.get(origin + '/api/manage/list?folderPath=' + encodeURIComponent(folder)));
  assert.equal(list.keys.filter(entry => entry.name === key && entry.metadata.fileName === name &&
    entry.metadata.fileSize === bytes && entry.metadata.folderPath === folder).length, 1);
  const folders = await json(await adminContext.request.get(origin + '/api/manage/folders?fresh=1'));
  assert.ok(folders.folders.some(entry => entry.path === folder && entry.fileCount >= 1));
  const escaped = encodeURIComponent(key);
  const denied = await guestContext.request.get(origin + '/file/' + escaped, {maxRedirects:0});
  assert.equal(denied.status(), 401, 'protected bytes cannot be fetched without share authorization');
  const path = '/s/' + slug;
  const redirect = await guestContext.request.get(origin + path, {maxRedirects:0});
  assert.equal(redirect.status(), 302);
  const target = new URL(redirect.headers().location, origin);
  assert.equal(target.origin, origin);
  assert.equal(target.pathname, '/share.html');
  assert.equal(target.searchParams.get('s'), slug);
  const page = await guestContext.newPage();
  try {
    let started = performance.now();
    const [challenge] = await Promise.all([
      page.waitForResponse(r => apiPath(r,'/api/share-info') && r.status() === 401),
      page.goto(origin + path),
    ]);
    assert.equal((await json(challenge,401)).error, 'SHARE_PASSWORD_REQUIRED');
    span(flow,'share-password-challenge',started,challenge.request().method(),'/api/share-info',challenge.status());
    const gate = page.locator('.password-gate-form');
    await gate.locator('input[type=password]').fill(sharePassword);
    started = performance.now();
    const [granted] = await Promise.all([page.waitForResponse(r => apiPath(r,'/api/share-info') && r.status() === 200),
      gate.locator('[type=submit]').click()]);
    const info = await json(granted);
    span(flow,'share-password-authorize',started,granted.request().method(),'/api/share-info',granted.status());
    assert.equal(info.fileName,name);
    assert.equal(info.fileSize,bytes);
    started = performance.now();
    const [download] = await Promise.all([page.waitForEvent('download'),
      page.getByRole('button',{name:/下载文件/}).click()]);
    assert.equal(download.suggestedFilename(),name);
    const content = await readFile(await download.path());
    assert.equal(content.length,bytes);
    assert.equal(hash(content),sha256);
    assert.match(new URL(download.url()).pathname,/^\/file\//);
    span(flow,'shared-download-bytes-read',started,'GET',downloadRoute(download.url()),null);
  } finally { await page.close(); }
}

async function homeRoles(page, role, guestAllowed) {
  await page.locator('main').waitFor();
  const auth = await page.request.get('/api/auth/check');
  const result = await json(auth);
  assert.equal(result.authenticated, role === 'admin');
  const status = await page.request.get('/api/status');
  if (role === 'admin') {
    assert.equal((await json(status)).r2.connected, true);
    await page.locator('#workspaceMain').waitFor();
  } else {
    const guest = await json(status, guestAllowed ? 200 : 401);
    assert.equal(guest.authenticated,false);
    assert.ok(!('capabilities' in guest) && !('r2' in guest));
    if (guestAllowed) {
      assert.equal(guest.guestUpload.enabled, true);
      await page.locator('#workspaceMain').waitFor();
      await page.locator('#privateGate').waitFor({state:'hidden'});
    } else await page.locator('#privateGate').waitFor();
    assert.equal((await page.request.get('/api/manage/list?view=browser')).status(),401);
  }
}

/**
 * Generate matched cold-context screenshots and request counts at network idle.
 * fileReadyMs ends at the first actionable fixture row, not page load/LCP.
 * @param {any} env Navigation fixture.
 * @param {Awaited<ReturnType<typeof seedBaseline>>} record Data set.
 * @param {string} outDir Private output directory for metadata and screenshots.
 * @param {number} samples Independent cold context repeats.
 * @returns {Promise<Array<Record<string,any>>>}
 */
export async function measureBaseline({origin,browser,adminContext},record,outDir,samples) {
  await mkdir(outDir,{recursive:true});
  const cookies = await adminContext.cookies();
  const rows = [];
  const profiles = [
    ['desktop',1100,800,'light'],['mobile',360,800,'dark'],
    ['desktop',1100,800,'dark'],['mobile',360,800,'light'],
  ];
  async function capture(screens) {
    for (const [viewport,w,h,theme] of profiles) {
      for (const [role,screen] of screens) for(let sample=1;sample<=samples;sample++) {
        const context = await browser.newContext({baseURL:origin,viewport:{width:w,height:h},colorScheme:theme,
          storageState:{cookies:role === 'admin' ? cookies : [],origins:[{origin,localStorage:[{name:'theme',value:theme}]}]}});
        try {
          context.setDefaultTimeout(30000);
          const page = await context.newPage();
          const counts = new Map();
          let total = 0;
          page.on('request',req => {
            const url = new URL(req.url());
            if (url.origin !== origin) return;
            total++;
            if (url.pathname.startsWith('/api/')) {
              const route = req.method() + ' ' + url.pathname;
              counts.set(route,(counts.get(route) ?? 0) + 1);
            }
          });
          const path = screen === 'files' ? '/admin/files?folder=' + encodeURIComponent(record.folder) :
            screen === 'settings' ? '/admin/system' : screen === 'promo' ? '/promo.html' :
              screen === 'upload' ? '/upload' : '/';
          await page.addInitScript(() => {
            let lcp = 0;
            const observer = new PerformanceObserver(list => {
              const entries = list.getEntries();
              if (entries.length) lcp = entries[entries.length - 1].startTime;
            });
            observer.observe({type:'largest-contentful-paint',buffered:true});
            Object.defineProperty(window,'__kvBaselineLcp',{get:()=>lcp});
          });
          // Timestamp in the browser: measuring until Playwright's host-side
          // locator polling returns can add an entire polling interval.
          if (screen === 'files') await page.addInitScript(name => {
            const selector = '[data-section="files"] [data-file-entry][role="listitem"][aria-label="' + CSS.escape(name) + '"]';
            const checkFrame = () => {
              const row = document.querySelector(selector);
              if (row && row.getClientRects().length && !row.closest('[hidden],[inert],[v-cloak],[aria-hidden="true"]') &&
                  getComputedStyle(row).visibility === 'visible') {
                performance.mark('kvault-fixture-file-row-visible');
              } else requestAnimationFrame(checkFrame);
            };
            requestAnimationFrame(checkFrame);
          }, record.name);
          await page.goto(origin + path,{waitUntil:'commit'});
          const surface = screen === 'files' ? fileRow(page,record.name) :
            screen === 'settings' ? page.locator('[data-section="system"]') :
              screen === 'promo' ? page.locator('#hero-title') : screen === 'upload' ? page.locator('.upload-zone__cta:enabled') :
                role === 'guest' ? page.locator('#privateGate') : page.locator('#workspaceMain');
          await surface.waitFor();
          const browserTiming = await page.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return {surfaceReadyMs:Math.round(performance.now())};
          });
          let fileTiming = {};
          if (screen === 'files') {
            await page.waitForFunction(() => performance.getEntriesByName('kvault-fixture-file-row-visible', 'mark').length > 0);
            fileTiming = await page.evaluate(() => {
              const resources = performance.getEntriesByType('resource');
              const indexReads = resources.filter(entry => ['/api/manage/list','/api/manage/folders'].includes(new URL(entry.name).pathname));
              const navigation = performance.getEntriesByType('navigation')[0];
              return {
                fileReadyMetric: 'navigation-to-visible-row-frame-v1',
                fileReadyMs: Math.round(performance.getEntriesByName('kvault-fixture-file-row-visible', 'mark')[0].startTime),
                documentResponseEndMs: Math.round(navigation.responseEnd),
                indexReadCompleteMs: indexReads.length ? Math.round(Math.max(...indexReads.map(entry => entry.responseEnd))) : null,
              };
            });
          }
          // Counts stop after the document's own requests. Role probes below use the
          // APIRequestContext and are not attributed to the page.
          await page.waitForLoadState('networkidle',{timeout:15000});
          const apis = Object.fromEntries([...counts].sort());
          const requests = total;
          if (screen === 'home') await homeRoles(page,role,role === 'upload-guest');
          if (role !== 'admin') assert.ok(!Object.keys(apis).some(k => k.includes('/api/manage/')));
          const paint = await page.evaluate(() => {
            const fcp = performance.getEntriesByName('first-contentful-paint','paint')[0]?.startTime;
            const lcp = Reflect.get(window,'__kvBaselineLcp');
            return {fcpMs:Math.round(fcp ?? 0),lcpMs:Math.round(lcp ?? 0),appliedTheme:document.documentElement.dataset.theme};
          });
          assert.ok(paint.fcpMs > 0 && paint.lcpMs > 0,'first paint/LCP was not reported');
          assert.equal(paint.appliedTheme,theme,'app did not apply the requested color scheme');
          const filename = sample === 1 ? [viewport,theme,role,screen].join('-') + '.png' : null;
          if (filename) await page.screenshot({path:join(outDir,filename),animations:'disabled'});
          let stepsHomeToFolder = null;
          if (role === 'admin' && screen === 'home' && sample === 1) {
            // Old home has a dedicated work card; the new dock uses a normal link.
            await page.locator('a:is([href="/admin/files"],#adminTile):visible').first().click();
            await fileRow(page,record.folder + '，文件夹').click();
            await fileRow(page,record.name).waitFor();
            stepsHomeToFolder = 2;
          }
          rows.push({viewport,width:w,theme,role,page:screen,sample,requests,apiRequests:apis,...browserTiming,...paint,
            ...fileTiming,stepsHomeToFolder,screenshot:filename});
        } finally { await context.close(); }
      }
    }
  }
  const settings = origin + '/api/manage/settings';
  const initial = (await json(await adminContext.request.get(settings))).guest;
  assert.equal(initial.enabled,false,'baseline uses the private-site default');
  await capture([['guest','home'],['guest','promo'],['admin','home'],['admin','files'],['admin','settings'],['admin','upload']]);
  try {
    await json(await adminContext.request.post(settings,{data:{guest:{enabled:true}}}));
    await capture([['upload-guest','home']]);
  } finally {
    if (initial.source === 'env') await json(await adminContext.request.delete(settings + '?group=guest'));
    else await json(await adminContext.request.post(settings,{data:{guest:{
      enabled:initial.enabled,maxFileSize:initial.maxFileSize,dailyLimit:initial.dailyLimit,
    }}}));
    assert.deepEqual((await json(await adminContext.request.get(settings))).guest,initial);
  }
  return rows;
}

/**
 * @param {any} env Active local fixture.
 * @param {Array<Record<string,unknown>>} flow
 */
async function measureSettings({origin,adminContext},flow) {
  const page = await adminContext.newPage();
  const route = '/api/manage/settings';
  const matches = (/** @type {any} */ response,/** @type {string} */ method) =>
    apiPath(response,route) && response.request().method() === method;
  let initial;
  try {
    let stamp = performance.now();
    const [read] = await Promise.all([
      page.waitForResponse(r=>matches(r,'GET')),page.goto(origin+'/admin/system?settings=storage'),
    ]);
    initial = (await json(read)).guest;
    assert.equal(initial.enabled,false);
    // Toggle the actual setting and then independently read it back. Some builds display settings in a
    // collapsed group; click the group before looking for the checkbox.
    let field = page.locator('#guest-settings-enabled');
    if (!await field.isVisible()) {
      const group = page.getByRole('button',{name:'存储与上传',exact:true});
      if (await group.isVisible()) await group.click();
    }
    await field.waitFor();
    span(flow,'settings-ui-read',stamp,'GET',route,read.status());
    const toggle = page.locator('label.switch').filter({has:page.getByRole('switch',{name:'允许访客上传',exact:true})});
    stamp = performance.now();
    const [written] = await Promise.all([
      page.waitForResponse(r=>matches(r,'POST')), toggle.click(),
    ]);
    await json(written);
    span(flow,'settings-ui-write',stamp,'POST',route,written.status());
    stamp = performance.now();
    const readback = await adminContext.request.get(origin+route);
    assert.equal((await json(readback)).guest.enabled,true);
    span(flow,'settings-independent-readback',stamp,'GET',route,readback.status());
  } finally {
    if (initial?.source === 'env') await json(await adminContext.request.delete(origin+route+'?group=guest'));
    else if (initial) await json(await adminContext.request.post(origin+route,{data:{guest:{
      enabled:initial.enabled,maxFileSize:initial.maxFileSize,dailyLimit:initial.dailyLimit,
    }}}));
    if (initial) assert.deepEqual((await json(await adminContext.request.get(origin+route))).guest,initial);
    await page.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = resolve(process.argv[2] || join(import.meta.dirname,'../..'));
  const out = process.argv[3] ? resolve(process.argv[3]) : await mkdtemp(join(tmpdir(),'kvault-navigation-evidence-'));
  const commit = execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  await withNavigationFixture(root,f=>f.withPages(async env=>{
    await env.activateD1();
    const samples = Number(process.env.KVAULT_BASELINE_SAMPLES || 3);
    assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 5,'sample count must be 1..5');
    const flow = [];
    const loginPage = await env.guestContext.newPage();
    try {
      const began = performance.now();
      const result = loginPage.waitForResponse(r => apiPath(r,'/api/auth/login') && r.request().method() === 'POST');
      await env.login(loginPage,'/');
      span(flow,'login-ui-and-redirect',began,'POST','/api/auth/login',(await result).status());
      await env.guestContext.clearCookies();
    } finally { await loginPage.close(); }
    const record = await seedBaseline(env,'baseline',flow);
    await verifyBaseline(env,record,flow);
    await measureSettings(env,flow);
    const measurements = await measureBaseline(env,record,out,samples);
    await writeFile(join(out,'baseline.json'),JSON.stringify({commit,environment:'Wrangler Pages local D1/KV/R2',
      browser:env.browser.version(),node:process.version,platform:platform(),arch:arch(),logicalCPUs:availableParallelism(),
      sampleCount:samples,fixture:{bytes:record.bytes,sha256:record.sha256},flow,measurements},null,2)+'\n');
    console.log('PASS: role checks, directory upload, fresh list, native and protected share downloads, matched screenshots: ' + out);
  }));
}
