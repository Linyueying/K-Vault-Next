// Local-only browser acceptance. Requires the isolated phase 0 fixture.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';

const source = resolve(process.argv[2] || '.');
const privatePath = path => path.startsWith('/api/manage/') || path.startsWith('/api/admin/');
const profile = (width, theme) => ({viewport:{width,height:800}, colorScheme:theme});
const fileView = '[data-workspace-view="admin"]:visible [data-section="files"]:visible';
const settingsView = '[data-workspace-view="admin"]:visible [data-section="system"]:visible';
const uploadView = '[data-workspace-view="uploads"]:visible .upload-zone';

async function run(env, width, theme) {
  const ctx = await env.browser.newContext({baseURL:env.origin,...profile(width,theme)});
  await ctx.addInitScript(chosen => localStorage.setItem('theme', chosen),theme);
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  const requests = [];
  page.on('request', req => requests.push(new URL(req.url()).pathname));
  const nav = name => page.getByRole('navigation',{name:'工作台',exact:true}).getByRole('link',{name,exact:true});
  const bookmark = '/admin/files?q=stage4%20%26%20recheck&scope=all#bookmark';
  try {
    await page.goto(bookmark);
    await page.waitForURL(url => /^\/promo(?:\.html)?$/.test(url.pathname));
    const login = page.locator('[data-promo-login]');
    await login.waitFor();
    await page.waitForFunction(() => new URL(document.querySelector('[data-promo-login]').href).searchParams.get('redirect')?.startsWith('/admin/files?'));
    const loginUrl = new URL(await login.getAttribute('href'),env.origin);
    assert.equal(loginUrl.searchParams.get('redirect'),bookmark);
    assert.deepEqual(requests.filter(privatePath), []);
    await env.login(page,bookmark);
    const search = page.locator(fileView+' input[type="search"]').first();
    await search.waitFor();
    await page.waitForFunction(selector => document.querySelector(selector)?.value === 'stage4 & recheck', '[data-section=files] input[type=search]');
    assert.equal(await search.inputValue(),'stage4 & recheck');
    assert.equal(new URL(page.url()).hash,'#bookmark');
    assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
    const original = await page.evaluate(() => performance.timeOrigin);
    await nav('设置').click();
    await page.locator(settingsView).waitFor();
    await nav('高级上传').click();
    await page.locator(uploadView).waitFor();
    await page.goBack();
    await page.locator(settingsView).waitFor();
    await page.goBack();
    await search.waitFor();
    assert.equal(await search.inputValue(),'stage4 & recheck');
    await page.goForward();
    await page.locator(settingsView).waitFor();
    assert.equal(await page.evaluate(() => performance.timeOrigin), original);
    await page.reload();
    await page.locator(settingsView).waitFor();
    assert.notEqual(await page.evaluate(() => performance.timeOrigin), original);
    await page.goto('/admin/storage?airdrop=1#settings');
    await page.locator(settingsView).waitFor();
    await page.goto('/upload.html?folder=');
    await page.locator(uploadView).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('folder'),'');
    await nav('首页').click();
    await page.locator('#workspaceMain:visible').waitFor();
    if (width === 1100 && theme === 'light') {
      const documentBeforeHandoff = await page.evaluate(() => performance.timeOrigin);
      await page.locator('#quickUploadInput').setInputFiles({
        name: 'phase4-advanced-handoff.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(20 * 1024 * 1024 + 1),
      });
      await page.locator(uploadView).waitFor();
      assert.equal(new URL(page.url()).pathname, '/upload');
      assert.equal(await page.evaluate(() => performance.timeOrigin), documentBeforeHandoff);
      await nav('首页').click();
      await page.locator('#workspaceMain:visible').waitFor();
    }
    const vault = page.locator('[data-workspace-view="home"] a[href="/vault.html"]:visible').first();
    const homeDocument = await page.evaluate(() => performance.timeOrigin);
    await vault.click();
    await page.waitForURL(url => /^\/vault(?:\.html)?$/.test(url.pathname));
    assert.notEqual(await page.evaluate(() => performance.timeOrigin),homeDocument);
    assert.equal(await page.locator('#workspace-entry').count(),0);
    return {width,theme};
  } finally { await ctx.close(); }
}
const results = await withNavigationFixture(source, fx => fx.withPages(async env => {
  await env.activateD1();
  const profiles = [];
  for (const width of [1100,360]) {
    for (const theme of ['light','dark']) profiles.push(await run(env,width,theme));
  }
  return profiles;
}));
console.log(JSON.stringify(results));
