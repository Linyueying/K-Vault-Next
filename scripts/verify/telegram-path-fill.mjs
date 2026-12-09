// Cold ordinary-file downloads through the actual Pages handler, with local HTTP
// in both directions and a counted in-memory KV. Run this same driver against
// BASE and HEAD: node scripts/verify/telegram-path-fill.mjs <checkout> [--browser]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findChrome, loadPlaywright } from './_playwright.mjs';

const root = resolve(process.argv.slice(2).find(a => a !== '--browser') || '.');
const { onRequest, clearTgFilePathMemoryCache } = await import(pathToFileURL(resolve(root, 'functions/file/[[path]].js')));
const bytes = Buffer.from('loopback Telegram ordinary download\n'.repeat(256));
const digest = data => createHash('sha256').update(data).digest('hex');
const reference = digest(bytes);
let state, origin, browser;
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, origin);
    if (url.pathname === '/botfixture/getFile') {
      state.bot++;
      return response.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({ok:true, result:{file_path:'docs/sample.txt'}}));
    }
    if (url.pathname === '/file/botfixture/docs/sample.txt') {
      state.bodies++;
      return response.writeHead(200, {'Content-Length':bytes.length}).end(bytes);
    }
    if (url.pathname !== '/file/sample.txt') return response.writeHead(404).end();
    const result = await onRequest({
      request:new Request(url, {method:request.method, headers:request.headers}), env:state.env,
      params:{path:'sample.txt'}, waitUntil:promise => state.background.push(promise),
    });
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(Buffer.from(await result.arrayBuffer()));
  } catch (e) { response.writeHead(500).end(String(e)); }
});

function burst(n) {
  clearTgFilePathMemoryCache();
  const file = {fileName:'sample.txt', fileSize:bytes.length, storageType:'telegram', telegramFileId:'ordinary-burst'};
  let release;
  const allRead = new Promise(r => { release = r; });
  const s = { bot:0, bodies:0, reads:0, writes:[], background:[] };
  const kv = {
    async getWithMetadata() { return {value:'', metadata:file}; },
    async get(key) {
      if (key === 'tgpath:ordinary-burst') {
        if (++s.reads === n) release();
        await allRead; // every simulated visitor observes the same cold path
      }
      return null;
    },
    async put(key, value, opts) {
      if (key.startsWith('tgpath:')) s.writes.push([key, value, opts?.expirationTtl]);
    },
  };
  s.env = { img_url:kv, CUSTOM_BOT_API_URL:origin, TG_BOT_TOKEN:'fixture' };
  return s;
}

async function measure(n, trial, browserContext) {
  state = burst(n);
  const pages = [];
  try {
    await Promise.all(Array.from({length:n}, async (_, i) => {
      const url = origin+'/file/sample.txt?trial='+trial+'&reader='+i;
      if (browserContext) {
        const page = await browserContext.newPage(); pages.push(page);
        const response = await page.goto(url);
        assert.equal(response.status(),200); assert.equal(digest(await response.body()),reference);
        assert.equal(await page.locator('pre').textContent(), bytes.toString());
      } else {
        const response = await fetch(url,{signal:AbortSignal.timeout(5000)});
        assert.equal(response.status,200); assert.equal(digest(Buffer.from(await response.arrayBuffer())),reference);
      }
    }));
    await Promise.all(state.background);
    assert.deepEqual([state.reads,state.bot,state.bodies],[n,1,n]);
    assert.ok(state.writes.length >= 1 && state.writes.length <= n);
    for (const write of state.writes) assert.deepEqual(write, ['tgpath:ordinary-burst','docs/sample.txt',7*24*3600]);
    return state.writes.length;
  } finally { await Promise.all(pages.map(p=>p.close())); }
}

try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  origin = 'http://127.0.0.1:'+server.address().port;
  console.log('payload bytes:',bytes.length,'sha256:',reference);
  for (const n of [1,4,8]) {
    const writes = [];
    for (let i=0;i<12;i++) writes.push(await measure(n,i));
    console.log('concurrency:',n,'trials:',writes.length,'Bot getFile: 1; body GET:',n,'KV path puts:',writes.join(','));
  }
  if (process.argv.includes('--browser')) {
    const {chromium} = await loadPlaywright();
    browser = await chromium.launch({executablePath:findChrome() || undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
    for (const width of [1280,390]) {
      const ctx = await browser.newContext({viewport:{width,height:850},isMobile:width<500,hasTouch:width<500});
      await ctx.route('**/*',route=> new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
      try { console.log('Chromium',width,'four ordinary file navigations + SHA-256 OK; path puts:',await measure(4,'browser',ctx)); }
      finally { await ctx.close(); }
    }
  }
} finally { await browser?.close(); server.closeAllConnections(); await new Promise(r=>server.close(r)); }
