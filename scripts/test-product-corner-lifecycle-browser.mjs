// Optional local, no deployment, tokens or remote page needed. Install the
// Playwright browser first; KVAULT_CORNER_BROWSER=webkit selects WebKit.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';

const name = process.env.KVAULT_CORNER_BROWSER || 'chromium';
if (!['chromium','webkit','firefox'].includes(name)) throw new Error('Unsupported browser');
const playwright = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
const root = new URL('../', import.meta.url);
const files = new Map(await Promise.all([
  ['assets/css/design-system.css','text/css'],
  ['assets/js/product-corner-path.js','text/javascript'],
  ['assets/js/corner-geometry.mjs','text/javascript'],
].map(async ([path,type]) => ['/'+path, [type, await readFile(new URL(path,root))]])));
const html = `<!doctype html><html data-product-corners><meta charset="utf-8">
<link rel="stylesheet" href="/assets/css/design-system.css">
<style>
#list{height:256px;overflow:auto}
[data-smoothed-surface]{box-sizing:border-box;height:52px;border:1px solid #3983ad;border-radius:12px;
--kv-corner-fill:#e2edfa;background:var(--kv-corner-fill);transition:corner-shape 45ms linear}
</style><div id="list"></div><script type="module" src="/assets/js/product-corner-path.js"></script></html>`;
const server = http.createServer((req,res) => {
  const f=req.url==='/' ? ['text/html',html] : files.get(req.url);
  if (!f) return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':f[0]}).end(f[1]);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try {
  const exe = name==='chromium' && (process.env.KVAULT_CHROMIUM || process.env.CHROME_PATH);
  browser = await playwright[name].launch(exe ? {executablePath:exe,args:['--no-sandbox','--disable-dev-shm-usage']} : {});
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
  const origin='http://127.0.0.1:'+server.address().port;
  await page.route('**/*',route => route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
  await page.goto(origin);
  await page.evaluate(()=>{
    const list=document.querySelector('#list'), nodes=document.createDocumentFragment();
    for(let i=0;i<1000;i++) {
      const e=document.createElement('div');
      e.setAttribute('data-smoothed-surface','');
      nodes.append(e);
    }
    list.append(nodes);
  });
  const where='[data-kv-corner-renderer]';
  const row=page.locator('#list > div').first();
  const waitPainted = yes => page.waitForFunction(([yes,sel]) =>
    document.querySelector('#list > div').matches(sel)===yes,[yes,where]);
  await waitPainted(true);
  const n=await page.locator('#list > '+where).count();
  assert.ok(n>0 && n<32, 'draw only nearby rows');
  const renderer=await row.getAttribute('data-kv-corner-renderer');
  await page.locator('#list').evaluate(el=>{ el.scrollTop=25000; });
  await waitPainted(false);
  await page.locator('#list').evaluate(el=>{ el.scrollTop=0; });
  await waitPainted(true);
  await row.evaluate(e=>e.setAttribute('data-corner-profile','round'));
  await waitPainted(false);
  // Ensure the old round profile has settled. On removing it the next frame
  // initially sees the old interpolated CSS value, and must not stay there.
  await row.evaluate(async e=>{getComputedStyle(e).getPropertyValue('corner-shape');await Promise.allSettled(e.getAnimations().map(a=>a.finished));});
  await row.evaluate(e=>e.removeAttribute('data-corner-profile'));
  await waitPainted(true);
  assert.equal(await row.getAttribute('data-kv-corner-renderer'),renderer);
  const held=await row.elementHandle();
  await held.evaluate(e=>e.remove());
  await page.waitForFunction(e=>!e.hasAttribute('data-kv-corner-renderer'),held);
  assert.equal(await held.evaluate(e=>e.style.getPropertyValue('--kv-corner-image')),'');
  assert.equal(await held.evaluate(e=>e.style.getPropertyValue('border-shape')),'');
  console.log(name+': '+renderer+'; '+n+'/1000 visible paints; scroll, profile restoration, detach passed.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(r=>server.close(r));
}
