// Opt-in, same-browser comparison of the phase 1 promo extraction.
// The two public endpoints use synthetic fixtures; no deployed site is contacted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const ref = process.argv[2] || '81c13e73047f4956866bbad51101186b1d09fd42';
const samples = Number(process.env.KVAULT_PROMO_SAMPLES || 9);
assert.ok(Number.isInteger(samples) && samples >= 3 && samples <= 30);
const oldHtml = execFileSync('git', ['show', ref + ':promo.html'], { cwd: root, encoding: 'utf8' });
const read = rel => readFile(join(root, rel), 'utf8');
const [newHtml, css, js, headers] = await Promise.all([
  read('promo.html'), read('assets/css/promo.css'), read('assets/js/promo.js'), read('_headers'),
]);
let restored = newHtml;
for (const [tag, kind, text] of [
  ['<link rel="stylesheet" href="./assets/css/promo.css" />', 'style', css],
  ['<script src="./assets/js/promo.js"></script>', 'script', js],
]) {
  assert.equal(restored.split(tag).length, 2, tag);
  restored = restored.replace(tag, () => '<' + kind + '>\n' + text + '    </' + kind + '>');
}
assert.equal(restored, oldHtml, 'only the two inline blocks were replaced, retaining their exact text');
assert.doesNotMatch(css, /url\s*\(|@import/i, 'no document-relative CSS references moved');
assert.doesNotMatch(js, /\bcurrentScript\b|\bimport\s*\(/, 'no script-relative references moved');
const csp = headers.match(/^  Content-Security-Policy: (.+)$/m)?.[1];
assert.ok(csp, 'serve production default CSP');
const mime = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.ico':'image/x-icon',
  '.mjs':'text/javascript', '.png':'image/png', '.svg':'image/svg+xml', '.webp':'image/webp', '.woff2':'font/woff2' };
const name = '合成站点 · 宣传页对照';
const photos = [
  { kind:'image', title:'合成封面一', src:'/file/good' },
  { kind:'image', title:'不可加载封面', src:'/file/missing' },
  { kind:'image', title:'合成封面二', src:'/file/also-good' }
];
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  let status = 200, type = 'text/html', body = '';
  if (pathname === '/promo.html') {
    body = searchParams.get('before') === '1' ? oldHtml : newHtml;
  } else if (pathname === '/show') {
    body = '<!doctype html><p>Show fixture</p>';
  } else if (pathname === '/api/show') {
    type = 'application/json';
    body = JSON.stringify(searchParams.has('before') ? { items:photos.slice(2) } : { items:photos.slice(0, 2), next:10 });
  } else if (pathname === '/api/site-branding') {
    type = 'application/json';
    body = JSON.stringify({ siteName:name });
  } else {
    const path = pathname === '/file/good' || pathname === '/file/also-good'
      ? join(root, 'assets/img/home/clouds.webp') : resolve(root, '.' + pathname);
    type = mime[extname(path)] || '';
    if (type && path.startsWith(join(root,'assets') + sep)) {
      try { body = await readFile(path); } catch { status = 404; }
    } else { status = 404; }
  }
  res.writeHead(status, {
    'content-type': type || 'text/plain', 'cache-control':'no-cache',
    'content-security-policy': csp, 'x-content-type-options':'nosniff',
  }).end(body);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
let browser;

function median(items) {
  const sorted = items.toSorted((a,b) => a-b);
  const mid = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2 ? sorted[mid] : (sorted[mid - 1]+sorted[mid])/2).toFixed(1));
}
function reportMetrics(items) {
  return Object.fromEntries(Object.keys(items[0]).map(k => [k, {
    median:median(items.map(v=>v[k])), min:Math.min(...items.map(v=>v[k])), max:Math.max(...items.map(v=>v[k])),
  }]));
}

async function open(before, width, theme, behavior = false) {
  const context = await browser.newContext({ viewport:{width,height:820}, colorScheme:theme, reducedMotion:'reduce' });
  const unexpected = [], requests = [], external = [];
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', {cacheDisabled:true});
  context.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== origin) external.push(url.origin);
    else requests.push(url.pathname + url.search);
  });
  await page.addInitScript(theme => localStorage.setItem("theme", theme), theme);
  page.on('pageerror', error => unexpected.push(String(error)));
  page.on('requestfailed', req => unexpected.push(req.url() + ': ' + req.failure()?.errorText));
  page.on('response', res => {
    if (res.status() >= 400 && new URL(res.url()).pathname !== '/file/missing') {
      unexpected.push(res.url() + ': ' + res.status());
    }
  });
  await page.addInitScript(() => {
    new PerformanceObserver(list => {
      window.promoLcp = list.getEntries().at(-1).startTime;
    }).observe({type:'largest-contentful-paint', buffered:true});
  });
  try {
    await page.goto(origin + '/promo.html' + (before ? '?before=1' : ''), {waitUntil:'load'});
    await page.waitForFunction(brand => {
      const photos = [...document.querySelectorAll('.hero-photo')];
      return window.promoLcp > 0 && document.querySelector('[data-brand-name]').textContent === brand &&
        photos[0].querySelector('img[alt="合成封面一"]')?.complete &&
        photos[2].querySelector('img[alt="合成封面二"]')?.complete;
    }, name);
    await page.evaluate(() => document.fonts.ready);
    const metrics = await page.evaluate(() => {
      const [nav] = performance.getEntriesByType('navigation');
      const paints = performance.getEntriesByType('paint');
      const all = [nav,...performance.getEntriesByType('resource')];
      return {
        fcpMs:Math.round(paints.find(p=>p.name==='first-contentful-paint').startTime),
        lcpMs:Math.round(window.promoLcp),
        domReadyMs:Math.round(nav.domContentLoadedEventEnd),
        documentAndExtractedBytes:all.filter(entry=>/\/promo\.(?:html|css|js)(?:\?|$)/.test(entry.name))
          .reduce((sum,entry)=>sum+entry.decodedBodySize,0),
        requests:all.length,
      };
    });
    assert.deepEqual(unexpected, []);
    assert.deepEqual(external, []);
    if (!behavior) return metrics;

    assert.deepEqual(requests.filter(p=>p.startsWith('/api/')).sort(), [
      '/api/show','/api/show?before=10','/api/site-branding',
    ]);
    const snapshot = await page.evaluate(() => ({
      title:document.title,
      theme:document.documentElement.dataset.theme,
      canvas:[document.documentElement.scrollWidth,document.documentElement.clientWidth],
      headings:[...document.querySelectorAll('main h1, main h2')].map(el=>el.textContent.trim()),
      links:[...document.querySelectorAll('main a, footer a')].map(el=>el.getAttribute('href')),
      scene:[...document.querySelectorAll('.hero-photo')].map(el=>[el.dataset.slot,el.getAttribute('aria-label'),el.querySelector('.hero-photo__caption span').textContent]),
      cascade:[...document.styleSheets].flatMap(sheet=>[...sheet.cssRules].map(rule=>rule.cssText)),
    }));
    assert.equal(snapshot.theme, theme);
    assert.ok(snapshot.canvas[0] <= snapshot.canvas[1] + 1);
    assert.match(snapshot.scene[0][2], /合成封面一/);
    assert.match(snapshot.scene[1][2], /雪山全景/);
    assert.match(snapshot.scene[2][2], /合成封面二/);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const png = await page.screenshot({animations:'disabled'});
    if (process.env.KVAULT_PROMO_SCREENSHOTS) {
      const dir = resolve(process.env.KVAULT_PROMO_SCREENSHOTS);
      await mkdir(dir,{recursive:true});
      await writeFile(join(dir,`${before?'before':'after'}-${width}-${theme}.png`),png);
    }
    const state = () => page.evaluate(() => document.querySelector('.hero-photo[data-slot="center"]').dataset.photoId);
    assert.equal(await state(),'0');
    await page.locator('[data-focus-photo="2"]').click();
    assert.equal(await state(),'2');
    await page.locator('#heroWordPill').press('Enter');
    assert.equal(await page.locator('#heroWordPill').getAttribute('data-tone'),'safe');
    await page.locator('.storage-chip[data-provider="s3"]').press('Enter');
    assert.equal(await page.locator('.storage-chip[data-provider="s3"]').getAttribute('aria-pressed'),'true');
    await page.waitForFunction(() => document.querySelector('#storageDockDetail').textContent.includes('MinIO'));
    const hub = page.locator('.hub-node').nth(1);
    const hubRoute = await hub.getAttribute('data-hub-route');
    await hub.press('Enter');
    assert.equal(await hub.getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#hubRouteTitle').textContent(),hubRoute);
    const nav = page.locator('[data-kv-nav-toggle]');
    if (await nav.isVisible()) {
      await nav.click();
      assert.equal(await nav.getAttribute('aria-expanded'),'true');
      await nav.press('Escape');
      assert.equal(await nav.getAttribute('aria-expanded'),'false');
    }
    await page.locator('[data-theme-toggle]').press('Enter');
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme==='light' ? 'dark' : 'light');
    await page.locator('.hero-photo[data-slot="center"]').press('Enter');
    await page.waitForURL('**/show');
    assert.deepEqual(unexpected, []);
    return { snapshot, screenshotSha256:createHash('sha256').update(png).digest('hex') };
  } finally {
    await context.close();
  }
}

async function filePreview() {
  const page=await browser.newPage({viewport:{width:360,height:820},reducedMotion:'reduce'});
  try {
    const requests=[], errors=[];
    page.on('request',req=>requests.push(req.url()));
    page.on('pageerror',e=>errors.push(String(e)));
    await page.goto(pathToFileURL(join(root,'promo.html')).href);
    await page.locator('[data-focus-photo="2"]').click();
    assert.equal(await page.locator('.hero-photo[data-slot="center"]').getAttribute('data-photo-id'),'2');
    assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).getPropertyValue('--home-bg').trim()),'#F6F9FC');
    assert.ok(requests.some(s=>s.endsWith('/assets/css/promo.css')));
    assert.ok(requests.some(s=>s.endsWith('/assets/js/promo.js')));
    assert.ok(!requests.some(s=>s.includes('/api/')));
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

try {
  browser = await chromium.launch({executablePath:process.env.CHROME_PATH, args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  await filePreview();
  const matrix = [];
  for (const width of [1100, 360]) {
    for (const theme of ['light','dark']) {
      const before = await open(true,width,theme,true);
      const after = await open(false,width,theme,true);
      assert.deepEqual(after.snapshot,before.snapshot,`${width}px ${theme}: same styles and public state`);
      matrix.push({width,theme,screenshotBytesEqual:before.screenshotSha256===after.screenshotSha256});
    }
  }
  const timing = [];
  for (const width of [1100, 360]) {
    const before = [], after = [];
    await open(true,width,'light');
    await open(false,width,'light');
    for (let i=0; i<samples; i++) {
      if (i % 2) {
        after.push(await open(false,width,'light'));
        before.push(await open(true,width,'light'));
      } else {
        before.push(await open(true,width,'light'));
        after.push(await open(false,width,'light'));
      }
    }
    timing.push({width, before:reportMetrics(before), after:reportMetrics(after)});
  }
  console.log(JSON.stringify({
    baseline:ref, browser:browser.version(), node:process.version, samples, matrix, timing, directFilePreviewPassed:true,
    environment:'local loopback, fresh Chromium contexts/cache disabled, reduced motion, synthetic public Show and branding',
  }, null, 2));
} finally {
  await browser?.close();
  await new Promise((done,reject)=>server.close(err=>err?reject(err):done()));
}
