// @ts-check
// Paired, local-only release rehearsal. The runner accepts Git revisions, never a URL or live bindings.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';
import { seedBaseline, verifyBaseline, measureBaseline } from './navigation-baseline.mjs';

const root = resolve(import.meta.dirname, '../..');
const {values: args} = parseArgs({options:{
  baseline: {type:'string'}, candidate: {type:'string', default:'HEAD'},
  evidence: {type:'string'}, samples:{type:'string', default:'3'},
}});
assert.match(args.baseline || '', /^[0-9a-f]{40}$/, 'supply --baseline <full commit SHA>');
const revision = ref => execFileSync('git', ['rev-parse','--verify','--end-of-options',ref + '^{commit}'], {cwd:root,encoding:'utf8'}).trim();
const base = revision(args.baseline), candidate = revision(args.candidate);
assert.notEqual(base,candidate,'choose distinct baseline and candidate commits');
const samples = Number(args.samples);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 5, 'samples must be 1–5');
const outputParent = resolve(args.evidence || tmpdir());
await mkdir(outputParent, {recursive:true});
const output = await mkdtemp(join(outputParent,'navigation-release-'));
const publicBytes = Buffer.from('K-Vault legacy public share / compatibility\n');
const bodyHash = buffer => createHash('sha256').update(buffer).digest('hex');
const expectStatus = (response, expected, what) => assert.equal(response.status(), expected, what);
const report = {baseline:base, candidate, localFunctions:'Wrangler Pages/workerd',
  bindings:'Disposable D1, KV and R2. No hosted service or external provider.',node:process.version,chromium:null,
  samples, checks:[], measurements:{}, fixtures:{}};

/** Export only tracked product code at this exact SHA. No cwd secrets, CI checkout mutations or cloud config. */
async function exportCode(dir, sha) {
  const site = join(dir, sha);
  await mkdir(site, {recursive:true});
  const tar = join(dir, sha + '.tar');
  execFileSync('git',['archive','--format=tar','--output=' + tar,sha,'--','*.html','assets','functions','_routes.json','_headers'],{cwd:root});
  execFileSync('tar',['-xf',tar,'-C',site]);
  return site;
}

/** Use the legacy public upload and share API as a second, unprotected consumer. */
async function publicLegacy(env, create) {
  const slug = 'nav-release-public';
  if (create) {
    const form = {
      storageMode:'r2',slug,
      file:{name:'navigation-legacy.txt',mimeType:'text/plain',buffer:publicBytes},
    };
    const receipt = await env.adminContext.request.post('/upload',{multipart:form});
    expectStatus(receipt,200,'legacy multipart upload');
    assert.match((await receipt.json())[0].src,/^\/file\//);
  }
  const redirect = await env.guestContext.request.get('/s/'+slug,{maxRedirects:0});
  expectStatus(redirect,302,'legacy public shortlink');
  const target = new URL(redirect.headers().location,env.origin);
  assert.equal(target.origin,env.origin);
  assert.equal(target.pathname,'/share.html');
  assert.equal(target.searchParams.get('s'),slug);
  const page = await env.guestContext.newPage();
  try {
    const info = page.waitForResponse(r=>new URL(r.url()).pathname === '/api/share-info');
    await page.goto(target.href);
    const response = await info;
    expectStatus(response,200,'public share info');
    const data = await response.json();
    assert.equal(data.fileName,'navigation-legacy.txt');
    await page.getByText(data.fileName,{exact:true}).first().waitFor();
    const file = new URL(data.fileUrl,env.origin);
    assert.equal(file.origin,env.origin);
    const download = await env.guestContext.request.get(file.href);
    expectStatus(download,200,'public bytes');
    assert.equal(bodyHash(await download.body()),bodyHash(publicBytes));
    // Drive the real share → quick-look → embedded preview; checking only CSP
    // headers would miss a viewer that rendered nothing.
    await page.getByRole('button',{name:'预览',exact:true}).click();
    await page.frameLocator('iframe.ql-frame').locator('#viewer')
      .getByText(publicBytes.toString().trim(),{exact:true}).first().waitFor();
  } finally {await page.close();}
}

/** Read a non-secret value instead of saving any session/config dump in the evidence. */
async function readRetention(env) {
  const response = await env.adminContext.request.get('/api/manage/settings');
  expectStatus(response,200,'settings independent read');
  const body = await response.json();
  return {hours:body.session.rememberHours, source:body.session.source};
}

async function writeRetention(env,value) {
  const result = await env.adminContext.request.post('/api/manage/settings',{data:{session:{rememberHours:value}}});
  expectStatus(result,200,'change synthetic session retention');
  assert.equal((await readRetention(env)).hours,value);
}

/** Confirm the independent document policies and fragment contract with same-origin real responses. */
async function independentDocuments(env) {
  const guest = env.guestContext, page = await guest.newPage();
  try {
    for (const path of ['/collect','/vault','/preview']) {
      const response = await guest.request.get(path);
      expectStatus(response,200,path);
      const headers = response.headers(), csp = headers['content-security-policy'] || '';
      assert.match(headers['content-type'],/text\/html/);
      if (path === '/preview') {
        assert.match(csp,/frame-src 'self' https:\/\/\*\.officeapps\.live\.com/);
        assert.match(csp,/frame-ancestors 'self'/);
      } else {
        assert.equal(headers['x-frame-options'],'DENY');
        assert.equal(headers['referrer-policy'],'no-referrer');
        assert.match(headers['cache-control'],/no-store/);
        assert.match(csp,/frame-ancestors 'none'/);
      }
    }
    const marker = 'bc'.repeat(32); // deliberately not a valid issued capability
    const seen = [];
    page.on('request',request => { seen.push({url:request.url(),referer:request.headers().referer || ''}); });
    const checked = page.waitForResponse(r => new URL(r.url()).pathname === '/api/collect');
    await page.goto(env.origin + '/collect#' + marker);
    const gate = await checked;
    assert.ok([401,403,404,410].includes(gate.status()), 'unissued collection capability denied');
    assert.ok((await gate.request().allHeaders()).authorization === 'Collect ' + marker,'capability reaches only the intended request header');
    assert.ok(seen.every(r => !r.url.includes(marker) && !r.referer.includes(marker)), 'collect fragment must stay out of request URLs and referrers');
    assert.ok(await page.locator('#pick').isDisabled());
    const asset = await guest.request.head('/upload');
    expectStatus(asset,200,'existing upload GET/HEAD entry');
    assert.match(asset.headers()['content-type'],/text\/html/);
    assert.equal((await asset.body()).length,0);
  } finally { await page.close(); }
  const legacy = await env.adminContext.newPage();
  try {
    await legacy.goto(env.origin+'/gallery.html',{waitUntil:'commit'});
    await legacy.waitForURL(url=>url.pathname==='/show');
    await legacy.goto(env.origin+'/paste.html?from=fixture#anchor',{waitUntil:'commit'});
    await legacy.waitForURL(url=>/^\/vault(?:\.html)?$/.test(url.pathname));
    const vault = new URL(legacy.url());
    assert.equal(vault.searchParams.get('from'),'fixture');
    assert.equal(vault.hash,'#anchor');
    await legacy.locator('#setup-master').waitFor();
    await legacy.goto(env.origin+'/index2.html',{waitUntil:'commit'});
    await legacy.locator('#omniInput').waitFor();
  } finally { await legacy.close(); }
}

/** Signed-out deep links, legacy aliases and keyboard/touch navigation; isolated page and session per profile. */
async function routes(env) {
  const page = await env.guestContext.newPage();
  try {
    const hits = [];
    page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/manage/')) hits.push(new URL(req.url()).pathname); });
    await page.goto(env.origin + '/admin/system#storage-settings',{waitUntil:'commit'});
    await page.locator('#username').waitFor();
    const next = new URL(page.url()).searchParams.get('redirect');
    assert.equal(next,'/admin/system#storage-settings','login return path must preserve existing settings bookmark');
    assert.equal(hits.length,0,'unconfirmed session must not request management data');
    // General login credentials and returned app readiness are exercised by the shared helper.
    await env.login(page,next);
    assert.equal(new URL(page.url()).hash,'#storage-settings');
    await page.locator('#storage-settings').waitFor();
  } finally { await page.close(); }
  const state = await env.adminContext.storageState();
  for (const [width,dark,touch] of [[1100,false,false],[360,true,true]]) {
    const context = await env.browser.newContext({baseURL:env.origin, storageState:state,
      viewport:{width,height:800},hasTouch:touch,colorScheme:dark?'dark':'light',reducedMotion:'reduce'});
    try {
      const tab = await context.newPage(); tab.setDefaultTimeout(10_000);
      for (const [path,visible] of [['/collect-admin.html?folder=release','shares'],['/admin/trash','trash'],
        ['/admin/transfers','transfers'],['/admin/storage','system'],['/admin/access','system']]) {
        await tab.goto(env.origin+path,{waitUntil:'commit'});
        await tab.locator('[data-section="' +visible + '"]').waitFor();
        if (path.startsWith('/collect-admin')) {
          const url = new URL(tab.url());
          assert.equal(url.searchParams.get('tab'),'collect');
          assert.equal(url.searchParams.get('folder'),'release');
        }
        const current = tab.locator('nav[data-workspace-dock] [aria-current="page"]:visible, nav[data-workspace-dock] [aria-current="true"]:visible').first();
        assert.match(await current.innerText(), visible==='system'?/设置/:/文件/);
      }
      await tab.goto(env.origin+'/admin/files');
      await tab.locator('[data-section="files"]').waitFor();
      await tab.evaluate(() => { window.__navigationReleaseDocument = 'same-document'; });
      const settings = tab.locator('nav[data-workspace-dock]').getByText('设置',{exact:true}).first();
      if (touch) await settings.tap();
      else {
        const control = tab.locator('nav[data-workspace-dock]').getByRole('link',{name:'设置',exact:true});
        await control.focus(); await tab.keyboard.press('Enter');
      }
      await tab.locator('[data-section="system"]').waitFor();
      assert.equal(new URL(tab.url()).pathname,'/admin/system');
      assert.equal(await tab.evaluate(() => window.__navigationReleaseDocument),'same-document');
      await tab.goBack();
      await tab.locator('[data-section="files"]').waitFor();
      await tab.goForward();
      await tab.locator('[data-section="system"]').waitFor();
    } finally { await context.close(); }
  }
}

/** Pair each data-size-matched UI sample with its independent older/newer data read. */
async function measure(env,item,label) {
  report.measurements[label] = [];
  for (let i=0; i<samples; i++) {
    const subdir = join(output,label+'-'+(i+1)); await mkdir(subdir);
    report.measurements[label].push(await measureBaseline(env,item,subdir));
  }
}

// Group only identical browser profiles and routes; user-visible file readiness is not TTFB or LCP.
function compare(measurements) {
  const group = (runs) => {
    const result = new Map();
    for (const row of runs.flat()) {
      const key = [row.viewport,row.theme,row.role,row.page].join('/');
      if (!result.has(key)) result.set(key,[]);
      result.get(key).push(row);
    }
    return result;
  };
  const old = group(measurements.baseline), next = group(measurements.candidate);
  const median = values => {
    const ordered = [...values].sort((a,b)=>a-b), i = ordered.length >>> 1;
    return ordered.length%2 ? ordered[i] : (ordered[i-1]+ordered[i])/2;
  };
  assert.deepEqual([...next.keys()].sort(),[...old.keys()].sort(),'matched profiles');
  const result = [];
  for (const [key,before] of old) {
    const after = next.get(key);
    assert.equal(before.length,samples);
    assert.equal(after.length,samples);
    const count = rows => median(rows.map(r=>r.requests));
    const api = rows => median(rows.map(r=>Object.values(r.apiRequests).reduce((n,v)=>n+v,0)));
    const observation = (rows,metric) => rows.every(r=>Number.isFinite(r[metric])) ? median(rows.map(r=>r[metric])) : null;
    result.push({profile:key,requestsBefore:count(before),requestsAfter:count(after),apiBefore:api(before),apiAfter:api(after),
      fileReadyMsBefore:observation(before,'fileReadyMs'),fileReadyMsAfter:observation(after,'fileReadyMs'),
      stepsBefore:observation(before,'stepsHomeToFolder'),stepsAfter:observation(after,'stepsHomeToFolder')});
  }
  return result;
}

const check = (text) => { report.checks.push(text); console.log('PASS:',text); };
try {
  await withNavigationFixture(root, async fixture => {
    const oldSite = await exportCode(fixture.dir,base);
    const newSite = base === candidate ? oldSite : await exportCode(fixture.dir,candidate);
    let historic, written, initialRetention, changedRetention;
    await fixture.withPages(async env => {
      report.chromium = env.browser.version();
      await env.activateD1();
      historic = await seedBaseline(env,'baseline');
      await publicLegacy(env,true);
      report.fixtures.legacy = {id:'baseline', bytes:historic.bytes, sha256:historic.sha256};
      report.fixtures.public = {id:'legacy-public', bytes:publicBytes.length, sha256:bodyHash(publicBytes)};
      initialRetention = await readRetention(env);
    },{source:oldSite});
    // Restart after the expensive fixture writes: both measured runtimes start
    // cold and perform the same successful preflight in the same order.
    await fixture.withPages(async env => {
      await verifyBaseline(env,historic);
      await publicLegacy(env,false);
      await measure(env,historic,'baseline');
      check('Baseline: real UI writes, old directory/file/short link, protected read and digest.');
    },{source:oldSite});
    await fixture.withPages(async env => {
      await verifyBaseline(env,historic);
      await publicLegacy(env,false);
      await measure(env,historic,'candidate'); // same data before any new writes
      await independentDocuments(env);
      await routes(env);
      check('Candidate: old public/protected links and bytes, dedicated document policies, deep links, keyboard/touch and history.');
      assert.deepEqual(await readRetention(env),initialRetention);
      changedRetention = initialRetention.hours === 36 ? 48 : 36;
      await writeRetention(env,changedRetention);
      written = await seedBaseline(env,'candidate');
      await verifyBaseline(env,written);
      report.fixtures.candidate = {id:'candidate', bytes:written.bytes, sha256:written.sha256};
      check('Candidate: new upload is visible in the independent folder and file reads.');
    },{source:newSite});
    await fixture.withPages(async env => {
      await verifyBaseline(env,historic);
      await publicLegacy(env,false);
      await verifyBaseline(env,written);
      assert.deepEqual(await readRetention(env),{hours:changedRetention,source:'kv'});
      if (initialRetention.source === 'env') {
        const reset = await env.adminContext.request.delete('/api/manage/settings?group=session');
        expectStatus(reset,200,'restore original fixture source');
      } else {
        await writeRetention(env,initialRetention.hours);
      }
      assert.deepEqual(await readRetention(env),initialRetention);
      check('Rollback: fresh login reads candidate settings; old frontend and Functions read both old and candidate data/short links on precisely the same bindings.');
    },{source:oldSite});
    // Reconcile an in-flight native R2 upload across actual old/new Functions in both
    // directions, reuse the confirmed part, read the SHA, and remove the synthetic file.
    const mixedScript = join(root,'scripts/verify/upload-pages-local.mjs');
    execFileSync(process.execPath,[mixedScript,'--root',newSite,'--previous-root',oldSite,'--wrangler',
      resolve(process.env.KVAULT_WRANGLER_CLI || join(root,'node_modules/wrangler/bin/wrangler.js'))],
      {cwd:root,stdio:'inherit',env:{PATH:process.env.PATH, HOME:fixture.dir, TMPDIR:fixture.dir,
        XDG_CONFIG_HOME:join(fixture.dir,'config'), WRANGLER_SEND_METRICS:'false', CLOUDFLARE_CF_FETCH_ENABLED:'false'}});
    check('In-flight: R2 local multipart resumes old→new and new→old without resending its first part; recovered bytes and cleanup match.');

  });
  check('Disposable processes stopped; temporary bindings and synthetic objects removed.');
  report.comparison = compare(report.measurements);
  console.table(report.comparison);
  await writeFile(join(output,'summary.json'),JSON.stringify(report,null,2)+'\n');
  console.log('Evidence:',output);
} catch (error) {
  // Keep partial measurements, but do not record passwords, session state or raw HTTP URLs.
  await writeFile(join(output,'incomplete.json'),JSON.stringify(report,null,2)+'\n');
  throw error;
}
