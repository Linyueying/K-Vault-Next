// Opt-in integration acceptance; real loopback Pages Functions, disposable R2/D1/KV.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = resolve(process.argv[2] || '.');
const shots = process.argv[3] && resolve(process.argv[3]);
const runner = process.env.KVAULT_PHASE0_FIXTURE
  ? pathToFileURL(process.env.KVAULT_PHASE0_FIXTURE).href : './navigation-pages-fixture.mjs';
const { withNavigationFixture } = await import(runner);
const sha = data => createHash('sha256').update(data).digest('hex');
const route = value => new URL(value).pathname;
const forbidden = request => /^\/api\/(?:manage\/|admin\/|status$)/.test(request) ||
  /\/assets\/(?:js\/home-workbench\.js|css\/home-workbench\.css)/.test(request);
const trace = page => {
  const requests = [], errors = [];
  page.on('request', req => requests.push(route(req.url())));
  page.on('pageerror', error => errors.push(error.message));
  return { requests, errors };
};

const result = await withNavigationFixture(source, fixture => fixture.withPages(async env => {
  const { origin, browser, login, adminContext, guestContext, activateD1 } = env;
  await activateD1();
  const authCookies = await adminContext.cookies();
  const assessments = [];
  if (shots) await mkdir(shots, { recursive: true });
  for (const [width, colorScheme] of [[1100, 'light'], [360, 'dark'], [1100, 'dark'], [360, 'light']]) {
    const ctx = await browser.newContext({ baseURL: origin, viewport: { width, height: 800 }, colorScheme,
      storageState: { cookies: authCookies, origins:[{origin,localStorage:[{name:'theme',value:colorScheme}]}] } });
    try {
      const page = await ctx.newPage();
      const settings = trace(page);
      const start = performance.now();
      await page.goto('/?view=settings&folder=synthetic#storage');
      await page.locator('[data-workspace-legacy]').waitFor();
      assert.equal(await page.locator('[data-workspace-legacy]').getAttribute('href'), '/admin/system?folder=synthetic#storage');
      assert.equal(settings.requests.some(forbidden), false, 'cold settings must eagerly request neither home nor private list');
      assert.deepEqual(settings.requests.filter(x => x.startsWith('/api/')), ['/api/auth/check']);
      const readyMs = +(performance.now() - start).toFixed(1);
      if (shots) await page.screenshot({path:join(shots,`settings-${width}-${colorScheme}.png`)});
      await page.evaluate(() => { window.documentMarker = document.body; });
      await page.getByRole('navigation', {name:'工作台', exact:true}).getByRole('link', {name:'首页',exact:true}).click();
      await page.locator('#workspaceMain').waitFor();
      assert.equal(await page.evaluate(() => window.documentMarker === document.body), true);
      await page.goBack();
      assert.equal(new URL(page.url()).hash, '#storage');
      assert.equal(await page.locator('[data-workspace-view="home"]').isVisible(), false);
      await page.goForward();
      assert.equal(await page.locator('#workspaceMain').isVisible(), true);
      assert.equal(await page.evaluate(() => window.documentMarker === document.body), true);
      assert.equal(settings.requests.filter(x => x === '/api/auth/check').length, 1);
      if (shots) await page.screenshot({path:join(shots,`home-${width}-${colorScheme}.png`)});
      assert.deepEqual(settings.errors, []);
      assessments.push({ width, colorScheme, settingsReadyMs: readyMs, settingsApiReads: 1 });
    } finally { await ctx.close(); }
  }

  const guestPage = await guestContext.newPage();
  const guestTrace = trace(guestPage);
  const returnTo = '/?view=settings&folder=synthetic#guest';
  await guestPage.goto(returnTo);
  await guestPage.waitForURL(url => /^\/promo(?:\.html)?$/.test(url.pathname));
  const loginHref = await guestPage.locator('[data-promo-login]').getAttribute('href');
  assert.equal(new URL(loginHref,origin).searchParams.get('redirect'), returnTo);
  assert.equal(guestTrace.requests.some(forbidden), false);
  assert.equal((await guestContext.request.get('/api/manage/list?view=browser')).status(), 401);
  if (shots) await guestPage.screenshot({path:join(shots,'promo-guest.png')});
  await login(guestPage, returnTo);
  await guestPage.locator('[data-workspace-legacy]').waitFor();
  assert.equal(new URL(guestPage.url()).pathname + new URL(guestPage.url()).search + new URL(guestPage.url()).hash, returnTo);
  await Promise.all([
    guestPage.waitForURL(url => url.pathname === '/admin/system' && url.hash === '#guest'),
    guestPage.locator('[data-workspace-legacy]').click(),
  ]);
  await guestPage.locator('[data-section="system"]').waitFor();
  await guestPage.close();

  // No external Telegram calls: verify guest capability/UI without placing a bot upload.
  const settingsUrl = '/api/manage/settings';
  const saved = await adminContext.request.post(settingsUrl, {data:{guest:{enabled:true}}});
  assert.equal(saved.status(), 200);
  const freshGuest = await browser.newContext({baseURL:origin, viewport:{width:360,height:800}});
  try {
    const page = await freshGuest.newPage();
    const guest = trace(page);
    await page.goto('/');
    await page.waitForURL(url => /^\/promo(?:\.html)?$/.test(url.pathname));
    assert.equal(guest.requests.some(forbidden), false);
    await page.getByRole('link', {name:'访客上传',exact:true}).click();
    await page.locator('#workspaceMain').waitFor();
    assert.equal(await page.locator('[data-workspace-mode="guest-upload"]').count(), 1);
    assert.equal(await page.getByRole('navigation', {name:'工作台',exact:true}).getByRole('link', {name:'设置'}).count(), 0);
    assert.equal((await freshGuest.request.get('/api/manage/list?view=browser')).status(), 401);
    if (shots) await page.screenshot({path:join(shots,'home-restricted-guest-360.png')});
  } finally { await freshGuest.close(); }

  const page = await adminContext.newPage();
  await page.goto('/');
  await page.locator('#workspaceMain').waitFor();
  const payload = Buffer.from('K-Vault phase 2 isolated R2 quick upload\n');
  const hold = Promise.withResolvers();
  const stored = Promise.withResolvers();
  let writes = 0;
  await page.route('**/upload', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes += 1;
    try {
      const receipt = await route.fetch();
      stored.resolve(receipt);
      await hold.promise;
      await route.fulfill({response:receipt});
    } catch (error) { stored.reject(error); throw error; }
  });
  try {
    await page.locator('#quickUploadInput').setInputFiles({name:'phase2-synthetic.txt',mimeType:'text/plain',buffer:payload});
    await page.getByRole('navigation',{name:'工作台',exact:true}).getByRole('link',{name:'设置',exact:true}).click();
    await page.locator('.workspace-shell__transfers:visible').waitFor();
    const response = await stored.promise;
    assert.equal(response.status(), 200);
    const uploaded = await response.json();
    const path = (Array.isArray(uploaded) ? uploaded[0] : uploaded).src;
    assert.match(path, /^\/file\//);
    hold.resolve();
    await page.locator('.workspace-shell__transfers').waitFor({state:'hidden'});
    await page.getByRole('navigation',{name:'工作台',exact:true}).getByRole('link',{name:'首页',exact:true}).click();
    await page.locator('#quickUploadStatusTitle').getByText(/已上传|phase2-synthetic/).waitFor();
    const independent = await adminContext.request.get(path);
    assert.equal(independent.status(), 200);
    assert.deepEqual(await independent.body(), payload);
    assert.equal(writes, 1, 'do not restart the upload across workspace views');
  } finally { hold.resolve(); await page.close(); }

  const oldRoutes = [];
  for (const [legacy, file] of [['/admin/files?folder=synthetic','admin.html'],['/admin/system?tab=site','admin.html'],['/upload?retry=synthetic','upload.html']]) {
    const old = await adminContext.request.get(legacy, {maxRedirects:0});
    assert.equal(old.status(), 200);
    assert.equal(await old.text(), await readFile(join(source,file),'utf8'));
    oldRoutes.push(legacy.split('?')[0]);
  }
  return { assessments, oldRoutes, realR2: { bytes:payload.length, sha256:sha(payload), writes }, hostedPreview:false };
}));
console.log(JSON.stringify(result));
