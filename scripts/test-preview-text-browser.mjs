// Exercise the real preview entry and its assets against loopback-only synthetic files.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const initial = 128 * 1024, expanded = 512 * 1024;
const files = new Map(Object.entries({
  'notes.txt': '青色 <sample> & teal',
  'notes.md': '# 笔记\r\n\r\n> `code` & <sample>\n\n- 第一项\n- 第二项\n\n```\n<tag>\n```',
  'data.jsonc': '{\n// fixture\n"note": "<sample>",\n}',
  'bad.json': '{ not JSON }',
  'data.csv': 'a,b,c\r\n"one, two","quoted ""value""","two\nlines"',
  'data.tsv': 'a\tb\n1\t2',
  'big.txt': 'a'.repeat(expanded + 3),
  'long.csv': 'x'.repeat(initial + 3),
  'wide.csv': Array(263).fill(Array(41).fill('ok').join(',')).join('\n'),
  'pending.txt': 'unread',
  'private.txt': '测试预览',
}));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon', '.png': 'image/png' };

async function serveFixtures() {
  const requests = [], pending = new EventEmitter();
  const server = createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/quick-look') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(
          '<iframe src="/preview.html?file=notes.txt&quickLook=1&embed=1"></iframe>');
        return;
      }
      if (pathname.startsWith('/file/')) {
        const id = pathname.slice('/file/'.length);
        const range = req.headers.range;
        requests.push({ method: req.method, range, preview: searchParams.get('preview') });
        const password = searchParams.get('password');
        if (id === 'expired.txt') return res.writeHead(410).end();
        if (id === 'private.txt' && password !== 'fixture-access') return res.writeHead(password ? 403 : 401).end();
        if (!files.has(id)) return res.writeHead(404).end();
        const bytes = Buffer.from(files.get(id));
        const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': bytes.length, 'Content-Disposition': 'inline; filename="' + id + '"' };
        if (req.method === 'HEAD') return res.writeHead(200, headers).end();
        const match = /^bytes=0-(\d+)$/.exec(range || '');
        if (!match) return res.writeHead(400).end();
        const length = Math.min(Number(match[1]) + 1, bytes.length);
        res.writeHead(206, { ...headers, 'Content-Range': `bytes 0-${length - 1}/${bytes.length}`, 'Content-Length': length });
        if (id === 'pending.txt') {
          res.once('close', () => pending.emit('closed'));
          res.flushHeaders();
          pending.emit('opened');
          return;
        }
        return res.end(bytes.subarray(0, length));
      }
      if (pathname !== '/preview.html' && !pathname.startsWith('/assets/')) return res.writeHead(404).end();
      const body = await readFile(new URL('.' + pathname, root));
      res.writeHead(200, { 'Content-Type': types[extname(pathname)] || 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, requests, pending, origin: 'http://127.0.0.1:' + server.address().port };
}

const enabled = process.env.KVAULT_PREVIEW_BROWSER || process.env.KVAULT_PLAYWRIGHT_MODULE;
test('standalone preview renders text using the real entry', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, pending, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

  for (const [device, options] of Object.entries({
    desktop: { viewport: { width: 1280, height: 800 } },
    mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  })) await t.test(device, async t => {
    const page = await browser.newPage(options);
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => {
      if (r.status() >= 400 && ['script', 'stylesheet'].includes(r.request().resourceType())) errors.push(r.url());
    });
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.push('non-local request');
      return route.abort();
    });
    const open = async id => {
      requests.length = 0;
      await page.goto(origin + '/preview.html?file=' + id);
    };
    const text = sel => page.locator(sel).textContent();

    await t.test('plain text and Markdown stay literal; retain headings, quotes, lists and code', async () => {
      await open('notes.txt');
      assert.equal(await text('pre.text-view'), files.get('notes.txt'));
      assert.equal(await page.locator('#viewer sample').count(), 0);
      assert.deepEqual(requests.map(r => [r.method, r.preview, r.range]),
        [['HEAD', '1', undefined], ['GET', null, 'bytes=0-' + (initial - 1)]]);
      await open('notes.md');
      assert.equal(await text('article.markdown-page h1'), '笔记');
      assert.equal(await text('blockquote code.inline-code'), 'code');
      assert.deepEqual(await page.locator('article li').allTextContents(), ['第一项', '第二项']);
      assert.equal(await text('article pre code'), '<tag>');
      assert.equal(await page.locator('article :is(sample,tag)').count(), 0);
    });

    await t.test('JSON formatting and fallback; quoted CSV and tab-separated TSV', async () => {
      await open('data.jsonc');
      assert.equal(await text('.data-page h2'), 'JSON 结构预览');
      assert.equal(await text('pre.data-code'), JSON.stringify({ note: '<sample>' }, null, 2));
      await open('bad.json');
      assert.equal(await text('.data-page h2'), 'JSON 源码预览');
      assert.equal(await text('pre.data-code'), files.get('bad.json'));
      await open('data.csv');
      await page.locator('table.table-preview').waitFor();
      assert.deepEqual(await page.locator('tbody td').allTextContents(), ['one, two', 'quoted "value"', 'two\nlines']);
      await open('data.tsv');
      await page.locator('table.table-preview').waitFor();
      assert.deepEqual(await page.locator('thead th').allTextContents(), ['a', 'b']);
      assert.deepEqual(await page.locator('tbody td').allTextContents(), ['1', '2']);
    });

    await t.test('explicit expansion respects both range budgets and drops partial table rows', async () => {
      await open('big.txt');
      assert.equal((await text('pre.text-view')).length, initial);
      await page.getByRole('button', { name: '多看一些' }).click();
      await page.getByRole('button', { name: '下载完整文件' }).waitFor();
      assert.equal((await text('pre.text-view')).length, expanded);
      assert.deepEqual(requests.filter(r => r.method === 'GET').map(r => r.range),
        ['bytes=0-' + (initial - 1), 'bytes=0-' + (expanded - 1)]);
      await open('long.csv');
      await page.getByText('暂无完整表格行').waitFor();
      assert.equal(await page.locator('table').count(), 0);
      await page.getByRole('button', { name: '多看一些' }).click();
      assert.equal((await text('thead th')).length, initial + 3);
      await open('wide.csv');
      await page.locator('table.table-preview').waitFor();
      assert.equal(await page.locator('table tr').count(), 260);
      assert.equal(await page.locator('thead th').count(), 40);
    });

    await t.test('focus on the password gate, retry, authorized download and expired state', async () => {
      await open('private.txt');
      const input = page.locator('.password-gate input');
      for (const value of ['fixture-wrong', 'fixture-access']) {
        await input.waitFor();
        assert.ok(await input.evaluate(el => document.activeElement === el));
        if (value === 'fixture-access') assert.equal(await text('.password-gate-desc'), '密码不正确，请重试。');
        await input.fill(value);
        await input.press('Enter');
        if (value === 'fixture-wrong') await page.getByText('密码不正确，请重试。').waitFor();
      }
      assert.equal(await text('pre.text-view'), files.get('private.txt'));
      assert.deepEqual(requests.map(r => r.method), ['HEAD', 'HEAD', 'HEAD', 'GET']);
      await page.evaluate(() => { window.KVault.scheduleDownload = value => { window.downloadFixture = value; }; });
      await page.locator('#downloadBtn').click();
      const result = await page.evaluate(() => window.downloadFixture);
      assert.equal(result.source, 'preview');
      assert.equal(result.url, origin + '/file/private.txt?password=fixture-access');
      assert.equal(result.guideUrl, origin + '/file/private.txt');
      await open('expired.txt');
      assert.match(await text('[role="alert"]'), /链接已失效/);
      assert.deepEqual(requests.map(r => r.method), ['HEAD']);
    });

    await t.test('pagehide cancels an in-flight read without restarting it', async () => {
      const opened = once(pending, 'opened', { signal: AbortSignal.timeout(5000) });
      await open('pending.txt');
      await opened;
      const closed = once(pending, 'closed', { signal: AbortSignal.timeout(5000) });
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      await closed;
      assert.deepEqual(requests.map(r => r.method), ['HEAD', 'GET']);
      assert.equal(await page.locator('#viewer > *').count(), 0);
    });

    await t.test('embedded quick look: Escape closes; pagehide clears; persisted pageshow renders again', async () => {
      await page.goto(origin + '/quick-look');
      const frame = page.frameLocator('iframe');
      await frame.locator('pre.text-view').waitFor();
      await page.evaluate(() => window.addEventListener('message', e => {
        if (e.origin === location.origin && e.data.type === 'kvault-quick-look') window.action = e.data.action;
      }));
      await frame.locator('pre.text-view').click();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.action === 'close');
      await frame.locator('body').evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await frame.locator('#viewer > *').count(), 0);
      await frame.locator('body').evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      assert.equal(await frame.locator('pre.text-view').textContent(), files.get('notes.txt'));
    });
    assert.deepEqual(errors, []);
  });
});
