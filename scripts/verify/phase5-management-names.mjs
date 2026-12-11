// @ts-check
// Loopback-only comparison. Requires the exact pre-rename checkout as the second argument.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';
const [candidateRoot,previousRoot] = process.argv.slice(2);
assert.ok(candidateRoot && previousRoot, 'usage: node scripts/verify/phase5-management-names.mjs <candidate> <exact pre-rename checkout>');
const current = resolve(candidateRoot);
const previous = resolve(previousRoot);
const base='/assets/js/workspace/';
const alias = new Map([['admin.js','management.js'],['admin-template.js','management-template.js']]);
/** @param {string} path */
const seenRoute = path => path.startsWith(base) ? alias.get(path.slice(base.length)) || path.slice(base.length) : null;
const oldLoader = await readFile(join(previous,base,'workspace.js'),'utf8');
const oldAdapter = await readFile(join(previous,base,'admin.js'),'utf8');
const profiles = /** @type {const} */ ([
  [1100,'light'], [360,'dark'], [1100,'dark'], [360,'light'],
]);
/** @typedef {(typeof profiles)[number]} Profile */

/** @param {any} env @param {Profile} profile @param {boolean} [forceOldWorkspace] @param {boolean} [forceOldAdapter] */
async function capture(env, profile, forceOldWorkspace = false, forceOldAdapter = false) {
  const {origin,adminContext} = env;
  const page = await adminContext.newPage();
  try {
    const [width,theme] = profile;
    await page.setViewportSize({ width,height:800 });
    await page.emulateMedia({ colorScheme:theme });
    await page.addInitScript(theme => localStorage.setItem('theme',theme),theme);
    /** @type {string[]} */
    const requests = [];
    page.on('request',r=>{
      const path = new URL(r.url()).pathname;
      if (path.startsWith(base)) requests.push(path);
    });
    if (forceOldWorkspace) await page.route(url => url.pathname===base+'workspace.js',
      route => route.fulfill({status:200,contentType:'text/javascript; charset=utf-8',body:oldLoader}));
    if (forceOldAdapter) await page.route(url => url.pathname===base+'admin.js',
      route => route.fulfill({status:200,contentType:'text/javascript; charset=utf-8',body:oldAdapter}));
    const response = await page.goto(origin+'/admin/files');
    assert.equal(response?.status(),200);
    await page.locator('[data-section="files"]').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
    const documentId = await page.evaluate(() => {
      const id = crypto.randomUUID();
      Reflect.set(window,'kvNamingDocument',id);
      return id;
    });
    const settings = page.getByRole('navigation',{name:'工作台',exact:true}).getByRole('link',{name:'设置',exact:true});
    if (theme === 'dark') await settings.click();
    else await settings.press('Enter');
    await page.locator('[data-section="system"]').waitFor();
    assert.equal(new URL(page.url()).pathname,'/admin/system');
    assert.equal(await page.evaluate(() => Reflect.get(window,'kvNamingDocument')),documentId);
    return requests;
  } finally { await page.close(); }
}

/** @param {any} env */
async function unknownAsset(env) {
  const r = await env.guestContext.request.get(env.origin+base+'missing-phase5-fixture.js',{maxRedirects:0});
  return {status:r.status(),type:r.headers()['content-type']};
}
const prior = await withNavigationFixture(previous,f=>f.withPages(async env=>{
  const requests = [];
  for (const profile of profiles) requests.push(await capture(env,profile));
  return {requests,missing:await unknownAsset(env)};
}));
/** @param {string[]} paths */
const normalized = paths => paths.map(seenRoute).sort();
await withNavigationFixture(current,f=>f.withPages(async env=>{
  assert.deepEqual(await unknownAsset(env),prior.missing);
  assert.equal((await env.guestContext.request.get(env.origin+'/api/manage/list')).status(),401);
  const anonymous = await env.guestContext.newPage();
  try {
    const sensitiveRequests = [];
    anonymous.on('request',r=>{
      const path = new URL(r.url()).pathname;
      if (path.startsWith('/api/manage/') || ['management.js','management-template.js'].includes(seenRoute(path))) sensitiveRequests.push(path);
    });
    const bookmark = '/admin.html?folder=fixture-folder&locate=record';
    await anonymous.goto(env.origin+bookmark);
    await anonymous.waitForURL(u=>u.pathname==='/promo.html' || u.pathname==='/promo');
    await anonymous.waitForLoadState('networkidle');
    assert.equal(new URL(anonymous.url()).searchParams.get('from'),bookmark);
    const login = anonymous.locator('a[href^="/login.html?redirect="]').first();
    assert.equal(new URL(await login.getAttribute('href'),env.origin).searchParams.get('redirect'),bookmark);
    assert.deepEqual(sensitiveRequests,[]);
    await env.login(anonymous,bookmark);
    await anonymous.locator('[data-section="files"]').waitFor();
    assert.equal(anonymous.url(),env.origin+bookmark);
  } finally { await anonymous.close(); }
  for (const [oldName,newName] of alias) {
    const {guestContext,origin} = env;
    const expected = await readFile(join(current,base,newName));
    let headers;
    for (const file of [oldName,newName]) {
      const path=origin+base+file+'?phase5=probe';
      const r=await guestContext.request.get(path,{maxRedirects:0});
      assert.equal(r.status(),200,file);
      assert.equal(r.headers().location,undefined,file);
      assert.match(r.headers()['content-type'],/(application|text)\/javascript/i);
      assert.deepEqual(await r.body(),expected,file);
      assert.match(r.headers()['cache-control'],/\bno-cache\b/);
      assert.ok(r.headers().etag,file+': expected ETag');
      const h=await guestContext.request.head(path,{maxRedirects:0});
      assert.equal(h.status(),200,file);
      assert.equal(h.headers().location,undefined,file);
      assert.equal((await h.body()).length,0,file);
      for (const key of ['cache-control','content-type','etag']) {
        if (headers) assert.equal(r.headers()[key],headers[key],file+': '+key);
        assert.equal(h.headers()[key],r.headers()[key],file+': HEAD '+key);
      }
      headers=r.headers();
      console.log(file, 'GET+HEAD 200; bytes matched; no browser redirect', headers['content-type'],headers['cache-control']);
    }
  }
  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i];
    const candidate = await capture(env,profile);
    const oldShell = await capture(env,profile,true);
    const oldAdapterShell = await capture(env,profile,true,true);
    const expected = normalized(prior.requests[i]);
    assert.deepEqual(normalized(candidate),expected);
    assert.deepEqual(normalized(oldShell),expected);
    assert.deepEqual(normalized(oldAdapterShell),expected);
    assert.ok(oldShell.includes(base+'admin.js'));
    for (const name of alias.keys()) {
      assert.ok(!candidate.includes(base+name),'new shell requested a legacy module');
      assert.ok(oldAdapterShell.includes(base+name),'cached shell path was not exercised');
    }
    console.log(profile.join('/'), expected.length, 'workbench modules; old shell, old adapter and current document stay mounted');
  }
}));
