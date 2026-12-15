// Exercise the real preview, share and Show entries with loopback-only synthetic files.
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

const previewTar = Buffer.concat([
  ...[['folder', '5'], ['report.PDF', '0'], ['archive.zip', '0'], ['opaque', '0']].map(([name, type]) => {
    const header = Buffer.alloc(512);
    header.write(name);
    header.write('00000000000', 124);
    header.write('        ', 148);
    header.write(type, 156);
    header.write('ustar', 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
    return header;
  }),
  Buffer.alloc(1024),
]);
const previewMail = [
  'Subject: Fixture', 'Content-Type: multipart/mixed; boundary=fixture', '',
  '--fixture', 'Content-Type: text/plain', '', 'Example message', '--fixture',
  'Content-Type: application/pdf', 'Content-Disposition: attachment; filename="opaque"', '',
  'Example attachment', '--fixture--', '',
].join('\r\n');
const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOMe3WFgYGBiYGBgYGBAQAZBAIgoDqoNQAAAABJRU5ErkJggg==', 'base64');
const shareFiles = ['report.PDF', 'archive.ZIP', 'opaque.bin', 'healthy.png', 'broken.png'].map(fileName => ({
  fileName, fileSize: 32, fileUrl: '/file/' + fileName, fileType: fileName.endsWith('.png') ? 'image' : 'document',
}));

async function serveFixtures() {
  const requests = [], pending = new EventEmitter();
  const server = createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/api/share-info') {
        const payload = searchParams.has('b')
          ? { bundle: true, folderName: 'Fixture folder.zip', folderShare: true, files: shareFiles }
          : shareFiles[0];
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
      }
      if (pathname === '/api/show') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          settings: { style: 'gallery' }, items: [{ id: 'broken', kind: 'image', title: 'Broken fixture', src: '/file/broken.png' }],
        }));
      }
      if (pathname === '/file/healthy.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(imageBytes);
      if (pathname === '/file/message.eml') {
        return res.writeHead(200, { 'Content-Type': 'message/rfc822',
          'Content-Length': Buffer.byteLength(previewMail) }).end(req.method === 'HEAD' ? undefined : previewMail);
      }
      if (pathname === '/file/archive.tar') {
        return res.writeHead(200, { 'Content-Type': 'application/x-tar',
          'Content-Length': previewTar.length }).end(req.method === 'HEAD' ? undefined : previewTar);
      }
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
      if (!['/preview.html', '/share.html', '/show.html'].includes(pathname) && !pathname.startsWith('/assets/')) return res.writeHead(404).end();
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

test('public file glyphs are distinct in share lists, previews and failed Show media', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const width of [1280, 390]) await t.test(String(width), async t => {
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width < 500 });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const verifyIcon = async (selector, family) => {
      const icon = page.locator(selector + ' .kv-file-icon--' + family).first();
      await icon.waitFor();
      const geometry = await icon.evaluate(el => ({
        mask: getComputedStyle(el).maskImage, width: el.getBoundingClientRect().width,
      }));
      assert.match(geometry.mask, /data:image\/svg/);
      assert.ok(geometry.width > 0);
      return geometry.mask;
    };

    await page.goto(origin + '/share.html?s=fixture');
    const pdf = await verifyIcon('.hero__thumb', 'pdf');
    await page.goto(origin + '/share.html?b=fixture');
    const folder = await verifyIcon('.hero__thumb', 'folder');
    const archive = await verifyIcon('.blist', 'archive');
    const generic = await verifyIcon('.blist', 'file');
    await verifyIcon('.blist', 'image'); // Both the thumbnail and original failed.
    assert.equal(new Set([pdf, folder, archive, generic]).size, 4);
    await page.waitForFunction(() => document.querySelector('.blist img[alt="healthy.png"]')?.naturalWidth > 0);
    await page.getByRole('button', { name: '网格视图' }).click();
    await verifyIcon('.bgrid', 'pdf');
    await verifyIcon('.bgrid', 'archive');
    await page.waitForFunction(() => document.querySelector('.bgrid img[alt="healthy.png"]')?.naturalWidth > 0);

    await page.goto(origin + '/preview.html?file=archive.tar');
    await verifyIcon('.ql-reader-meta', 'archive');
    await verifyIcon('.archive-list', 'folder');
    await verifyIcon('.archive-list', 'pdf');
    await verifyIcon('.archive-list', 'archive');
    await verifyIcon('.archive-list', 'file');

    await page.goto(origin + '/preview.html?file=message.eml');
    await verifyIcon('.email-attachment', 'pdf');

    await page.goto(origin + '/show.html');
    await verifyIcon('#cover-work .media-unavailable', 'image');
  });
});

test('Show keeps cover, filters, pagination and preview in sync across display styles', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const { server, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const item = (id, tag) => ({ id, tag, title: '作品' + id, kind: 'image', src: '/file/healthy.png?' + id });
  for (const [style, width] of [['journal', 1280], ['gallery', 390], ['filmstrip', 320]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname !== '/api/show') return route.continue();
      const more = url.searchParams.get('before') === '7';
      return route.fulfill({ json: {
        settings: { style: 'gallery', showShareButton: false, allowDownload: style === 'gallery' },
        items: more ? [item(3, 'all'), item(4, 'ALL')] : [item(1, '海'), item(2, '海'), item(3, 'all')],
        next: more ? null : 7,
      } });
    });
    await page.goto(origin + '/show.html?preview_style=' + style);
    const cover = page.locator('#cover-work [aria-haspopup="dialog"]');
    await cover.waitFor();
    await page.getByRole('button', { name: '下一件作品' }).click();
    assert.equal(await cover.getAttribute('aria-label'), '放大 作品2');
    await cover.press('ArrowLeft');
    assert.equal(await cover.getAttribute('aria-label'), '放大 作品1');
    assert.equal(await page.locator('html').getAttribute('data-show-style'), style);
    assert.equal(await page.locator('#share-page').isVisible(), false);
    await page.locator('#show-filter-bar button').filter({ hasText: 'all' }).click();
    await page.locator('#more-work').click();
    await page.locator('#more-work').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#show-stat-works').textContent(), '04');
    assert.equal(await page.locator('#journal-grid [aria-haspopup="dialog"]:visible').count(), 2);
    assert.equal(await page.locator('#show-filter-bar [aria-pressed=true]').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await cover.click();
    assert.equal(await page.locator('#lightbox-title').textContent(), '作品3');
    assert.equal(await page.locator('#lightbox-download').isVisible(), style === 'gallery');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#lightbox-title').textContent(), '作品4');
    await page.keyboard.press('Escape');
    await page.locator('#show-lightbox').waitFor({ state: 'hidden' });
    assert.equal(await cover.evaluate(el => el === document.activeElement), true);
    await page.locator('#show-filter-bar button').first().click();
    assert.equal(await page.locator('#journal-grid [aria-haspopup="dialog"]:visible').count(), 4);
    const first = page.locator('#journal-grid [aria-haspopup="dialog"]').first();
    await first.click();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#lightbox-title').textContent(), '作品2');
    await page.getByRole('button', { name: '关闭放大预览' }).click();
    assert.equal(await first.evaluate(el => el === document.activeElement), true);
  }
});
