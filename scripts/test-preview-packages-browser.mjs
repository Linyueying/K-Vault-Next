// Real preview.html with synthetic files only. Neither the tests nor the file parsers need a third-party service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { gzipSync } from 'node:zlib';

// A synthetic 64×64 solid teal square, exported with Pillow + pillow-heif,
// and a tiny EPUB containing an inert HTML chapter, generated with Python zipfile.
const samples = new Map([
  ['photo.heic', Buffer.from('AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAVZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABegABAAAAAAAAABwAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA1mlwcnAAAAC3aXBjbwAAAHhodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQArQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqSSmubgIaDAgAAAMAyAAAAwAIQGIAAQAHRAHBcrAiQAAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAXaXBtYQAAAAAAAAABAAEEgQIDBAAAACRtZGF0AAAAGCgBrxOA5qhw0//llFf2mav/V0qtJ5v3wA==', 'base64')],
  ['scan.tiff', Buffer.from('SUkqADAAAAB4nO3CQREAAAwCoCamNoQxV2MPOLJGVVVVVVVVVVVVVVX9/QAK/qE8CgAAAQMAAQAAAEAAAAABAQMAAQAAAEAAAAACAQMAAwAAAK4AAAADAQMAAQAAAAgAAAAGAQMAAQAAAAIAAAARAQQAAQAAAAgAAAAVAQMAAQAAAAMAAAAWAQMAAQAAAEAAAAAXAQQAAQAAACgAAAAcAQMAAQAAAAEAAAAAAAAACAAIAAgA', 'base64')],
  ['book.epub', Buffer.from('UEsDBBQAAAAIAPomj136YZq1OwAAAFIAAAAWAAAATUVUQS1JTkYvY29udGFpbmVyLnhtbLNJzs8rSczMSy2ysynKzy9Jy8xJLUYwFdJKc3J0CxJLMmyV/AOC9ZPy87P18gvSlPTtbPSR1OsjjAEAUEsDBBQAAAAIAPomj10UQtSZcgAAAN8AAAAMAAAAT1BTL2Jvb2sub3BmlY8xDoMwDEWvEnmtaNTOCXcx4IBVklrgAW5PlBLB2tX+79nfCfYfHKl1ERMHWrV1rBQNDx46MNNCwcP7uU0aZzCRBsZGdyEPKDJzj8rfZMv6seWIvfFY+ddfvL1eWYUT/YxZlKVFh/XKbdYV8szb2uoAUEsDBBQAAAAIAPomj13zCMT/kAAAAMMAAAALAAAAT1BTLzEueGh0bWx1zrENwjAQheFVLFfQ5Hp0cccgwTliCzu27k5B6RiFngzAQEhZAymhpX7S/z0MmpPDQF3vMMXxZphSa0XnRBKI1JrAdG1tUK1yAmDKRamJ49Sl2IMXseAQ9sCl9LPD6tZl+bwf6+uJUB2K51jVaeByN2fmwgfbeY0T2SPCb8WYByPs/0pKok0dh43bIdjOfwFQSwMEFAAAAAgA+iaPXSdx62ImAAAAKgAAAAsAAABPUFMvMi54aHRtbLPJKMnNsbNJyk+ptLMpsHu+Zs2TXT3PVy+w0S+ws9GHCOuD1QAAUEsBAhQDFAAAAAgA+iaPXfphmrU7AAAAUgAAABYAAAAAAAAAAAAAAIABAAAAAE1FVEEtSU5GL2NvbnRhaW5lci54bWxQSwECFAMUAAAACAD6Jo9dFELUmXIAAADfAAAADAAAAAAAAAAAAAAAgAFvAAAAT1BTL2Jvb2sub3BmUEsBAhQDFAAAAAgA+iaPXfMIxP+QAAAAwwAAAAsAAAAAAAAAAAAAAIABCwEAAE9QUy8xLnhodG1sUEsBAhQDFAAAAAgA+iaPXSdx62ImAAAAKgAAAAsAAAAAAAAAAAAAAIABxAEAAE9QUy8yLnhodG1sUEsFBgAAAAAEAAQA8AAAABMCAAAAAA==', 'base64')],
  ['demo.cbz', Buffer.from('UEsDBBQAAAAIAPomj12k7uQdEQAAABUAAAAJAAAAZmlsZS5odG1ssylOLsosKLErSS0usdGHcgBQSwECFAMUAAAACAD6Jo9dpO7kHREAAAAVAAAACQAAAAAAAAAAAAAAgAEAAAAAZmlsZS5odG1sUEsFBgAAAAABAAEANwAAADgAAAAAAA==', 'base64')],
  ['message.txt.gz', gzipSync('gzip 文本')],
  // RAR4/5: libarchive v3.8.11 test_read_format_rar{,5_stored}.rar.uu (BSD, see preview-archive/LICENSES).
  // Store-only 7z and bzip2 tar: synthetic notes.txt generated with libarchive.
  ['test.rar', Buffer.from('UmFyIRoHAM+QcwAADQAAAAAAAACEUnQgkDIAFAAAABQAAAADQqLIvrd22j4UMAgApIEAAHRlc3QudHh0gAi3dto+t3baPnRlc3QgdGV4dCBkb2N1bWVudA0KnS90IJAyAAgAAAAIAAAAA3tEybbRTNg+FDAIAP+hAAB0ZXN0bGlua8AI0UzYPlBf2j50ZXN0LnR4dM3gdCCQOgAUAAAAFAAAAANCosi+Y3faPhQwEACkgQAAdGVzdGRpclx0ZXN0LnR4dMDMY3faPmN32j50ZXN0IHRleHQgZG9jdW1lbnQNCqHIdOCQMQAAAAAAAAAAAAMAAAAAY3faPhQwBwDtQQAAdGVzdGRpcsDMY3faPmR32j7m53TgkDYAAAAAAAAAAAADAAAAAJ2r1T4UMAwA7UEAAHRlc3RlbXB0eWRpcoDMnavVPsVd2j7EPXsAQAcA', 'base64')],
  ['test5.rar', Buffer.from('UmFyIRoHAQAzkrXlCgEFBgAFAQGAgAA4MAZjLAIDC50ABJ0ApIMCtEOglYAAAQ5oZWxsb3dvcmxkLnR4dAoDE34Oq1tW6Q4aaGVsbG8gbGliYXJjaGl2ZSB0ZXN0IHN1aXRlIQodd1ZRAwUEAA==', 'base64')],
  ['test.7z', Buffer.from('N3q8ryccAANIx60fBAAAAAAAAAA+AAAAAAAAAEyfcgN0ZXN0AQQGAAEJBAAHCwEAAQEADAQACAoBDH5/2AAABQERFQBuAG8AdABlAHMALgB0AHgAdAAAABUGAQAggKSBAAA=', 'base64')],
  ['test.tar.bz2', Buffer.from('QlpoOTFBWSZTWf+ebekAADbbkNGAQAFnBACAYgGeQAQAAAggAFRGkCYQ2gNAxEeqAAaA7Jx8RQgpE0tUCSRILGSExh3V6QC0AVsYcjmVYZy/RpeCoPOMltUJeLylAOi7kinChIf8829I', 'base64')],
  ['Dockerfile', Buffer.from('FROM scratch\n# <b>literal</b>')],
]);
const type = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon', '.png': 'image/png' };
const enabled = process.env.KVAULT_PREVIEW_BROWSER || process.env.KVAULT_PLAYWRIGHT_MODULE;
test('local photo, EPUB and archive previews', { skip: !enabled && 'Needs Chromium' }, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const requests = [], errors = [];
  const fontSample = await readFile(new URL('../assets/vendor/fontawesome/webfonts/fa-regular-400.woff2', import.meta.url));
  const fontLimit = 16 * 1024 * 1024;
  const oversizedFont = fontLimit + 1024 * 1024;
  const fontRequests = [];
  const fonts = new Map([
    ['font-valid.woff2', { body: fontSample }],
    ['font-complete.woff2', { body: fontSample, range: `bytes 0-${fontSample.length - 1}/${fontSample.length}` }],
    ['font-partial.woff2', { body: fontSample, range: `bytes 0-${fontSample.length - 1}/${fontSample.length + 1}` }],
    ['font-encoded.woff2', { body: gzipSync(fontSample), encoded: true }],
    ['font-known-large.woff2', { large: true }],
    ['font-unknown-large.woff2', { large: true, unknown: true }],
  ]);
  const deployed = await readFile(new URL('../_headers', import.meta.url), 'utf8');
  const cspByPath = new Map(['/preview.html', '/assets/js/preview-photo-worker.js',
    '/assets/js/preview-directory-worker.js'].map(path => [path,
    deployed.split('\n' + path + '\n')[1]?.split('\n\n')[0].match(/^  Content-Security-Policy: (.+)$/m)?.[1]]));
  const server = createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      requests.push(pathname);
      if (pathname.startsWith('/file/')) {
        const name = pathname.slice(6);
        const font = fonts.get(name);
        if (font) {
          fontRequests.push([name, req.method]);
          const headers = { 'content-type': 'font/woff2' };
          if (!font.unknown) headers['content-length'] = font.large ? oversizedFont : font.body.length;
          if (font.encoded) headers['content-encoding'] = 'gzip';
          if (req.method === 'HEAD') return res.writeHead(200, headers).end();
          if (font.range) headers['content-range'] = font.range;
          res.writeHead(font.range ? 206 : 200, headers);
          if (!font.large) return res.end(font.body);
          // Deliberately oversized synthetic stream, at a pace that allows
          // the bounded reader to cancel before the entire payload is sent.
          const chunk = Buffer.alloc(64 * 1024);
          for (let sent = 0; sent < oversizedFont && !res.destroyed; sent += chunk.length) {
            res.write(chunk);
            await new Promise(resolve => setTimeout(resolve, 2));
          }
          if (!res.destroyed) res.end();
          return;
        }
        const file = samples.get(name);
        if (!file) return res.writeHead(404).end();
        return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': file.length })
          .end(req.method === 'HEAD' ? undefined : file);
      }
      if (pathname !== '/preview.html' && !pathname.startsWith('/assets/')) return res.writeHead(404).end();
      const content = await readFile(new URL('..' + pathname, import.meta.url));
      const headers = { 'content-type': type[extname(pathname)] || 'application/octet-stream' };
      const csp = cspByPath.get(pathname);
      if (csp) headers['content-security-policy'] = csp;
      res.writeHead(200, headers).end(content);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 780 }, isMobile: true });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('external request');
    return route.abort();
  });
  const open = name => page.goto(origin + '/preview.html?file=' + name + '&engineCdn=/never-load.js');
  await t.test('extensionless code stays literal; no image or archive codec on this path', async () => {
    await open('Dockerfile');
    assert.match(await page.locator('pre.text-view').textContent(), /<b>literal<\/b>/);
    assert.equal(requests.some(path => path.includes('preview-image') || path.includes('preview-photo')), false);
  });
  await t.test('HEIC and deflated TIFF produce actual pixels with the existing zoom controls', async () => {
    for (const id of ['photo.heic', 'scan.tiff']) {
      await open(id);
      await page.locator('.ql-zoom-tools:visible, [role=alert]').waitFor();
      assert.equal(await page.locator('[role=alert]').count(), 0, await page.locator('#viewer').textContent());
      const [w, h, r, g, b] = await page.locator('.preview-image').evaluate(img => {
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        return [img.naturalWidth, img.naturalHeight, ...ctx.getImageData(0, 0, 1, 1).data];
      });
      assert.ok(w === 64 && h === 64 && r < 40 && g > 150 && b > 120, id);
    }
  });
  await t.test('EPUB follows spine order, keeps only text and never loads external content', async () => {
    await open('book.epub');
    const content = page.locator('.ebook-navigation + p');
    assert.match(await content.textContent(), /第一章/);
    assert.equal(await page.locator('#viewer :is(img,iframe,script,link)').count(), 0);
    await page.getByRole('button', { name: '下一章' }).click();
    await page.getByText('第二章').waitFor();
    assert.equal(await page.getByRole('button', { name: '下一章' }).isDisabled(), true);
    const back=page.getByRole('button',{name:'上一章',exact:true});
    const next=page.getByRole('button',{name:'下一章',exact:true});
    const select=page.getByRole('combobox',{name:'选择章节',exact:true});
    const focusName=()=>page.evaluate(()=>{
      const el=document.activeElement;return el===document.body?'BODY':el?.getAttribute('aria-label')||el?.textContent?.trim()||el?.tagName;
    });
    await back.focus();await page.keyboard.press('Enter');
    await page.getByText('第一章').waitFor();
    assert.equal(await back.isDisabled(),true);assert.equal(await next.isDisabled(),false);
    const firstFocus=await focusName(),firstKept=await select.evaluate(el=>el===document.activeElement);
    await next.focus();await page.keyboard.press('Enter');
    await page.getByText('第二章').waitFor();
    assert.equal(await next.isDisabled(),true);assert.equal(await back.isDisabled(),false);
    const lastFocus=await focusName(),lastKept=await select.evaluate(el=>el===document.activeElement);
    console.log('ordinary EPUB keyboard chapter focus:',JSON.stringify({firstFocus,lastFocus,firstKept,lastKept}));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual([firstKept,lastKept],[true,true],'keyboard paging must keep an operable chapter control focused at both boundaries');
  });
  await t.test('CBZ and GZIP entries stay inert and actual uncompressed sizes are bounded', async () => {
    for (const [id, text] of [['demo.cbz', '<script>test</script>'], ['message.txt.gz', 'gzip 文本']]) {
      await open(id);
      await page.locator('.archive-row button').click();
      assert.equal(await page.locator('.archive-entry-preview pre').textContent(), text);
    }
    const broken = Buffer.from(samples.get('demo.cbz'));
    broken.writeUInt32LE(1, broken.indexOf('PK\x01\x02') + 24);
    samples.set('bad.zip', broken);
    await open('bad.zip');
    await page.locator('.archive-row button').click();
    assert.match(await page.locator('.archive-entry-preview pre').textContent(), /上限/);
  });
  await t.test('RAR4/5, uncompressed 7z header and bzip2 tar list names without extracting entries', async () => {
    for (const [id, name] of [['test.rar', 'test.txt'], ['test5.rar', 'helloworld.txt'], ['test.7z', 'notes.txt'], ['test.tar.bz2', 'notes.txt']]) {
      await open(id);
      await page.locator('.archive-name, .status.info, .status.error').first().waitFor();
      assert.ok((await page.locator('.archive-name').allTextContents()).includes(name), id + ' ' + await page.locator('#viewer').textContent());
      assert.equal(await page.locator('.archive-row :is(a,button)').count(), 0);
    }
  });
  // Inspect font body reads, not process RSS or in-flight network bytes.
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    window.fontRead = { bytes: 0, cancelled: 0, blobs: 0 };
    window.fetch = async (...args) => {
      const result = await originalFetch(...args);
      if (!new URL(result.url).pathname.startsWith('/file/font-') || args[1]?.method === 'HEAD') return result;
      const stream = result.body;
      const originalReader = stream.getReader.bind(stream);
      stream.getReader = (...readerArgs) => {
        const reader = originalReader(...readerArgs);
        const read = reader.read.bind(reader), cancel = reader.cancel.bind(reader);
        reader.read = async () => {
          const item = await read();
          window.fontRead.bytes += item.value?.byteLength || 0;
          return item;
        };
        reader.cancel = (...cancelArgs) => {
          window.fontRead.cancelled++;
          return cancel(...cancelArgs);
        };
        return reader;
      };
      const blob = result.blob.bind(result);
      result.blob = async () => {
        window.fontRead.blobs++;
        const value = await blob();
        window.fontRead.bytes += value.size;
        return value;
      };
      return result;
    };
  });
  await t.test('small valid, complete 206 and compression-decoded fonts still load', async () => {
    for (const id of ['font-valid.woff2', 'font-complete.woff2', 'font-encoded.woff2']) {
      await open(id);
      await page.locator('.font-sample').waitFor();
      assert.match(await page.locator('#viewer').textContent(), /已加载/);
      assert.equal((await page.evaluate(() => window.fontRead)).bytes, fontSample.length);
      assert.ok(await page.evaluate(() => [...document.fonts].some(face => face.family.startsWith('KVaultPreviewFont') && face.status === 'loaded')));
    }
  });
  await t.test('partial 206 never renders even if the prefix itself happens to be a valid font', async () => {
    await open('font-partial.woff2');
    await page.locator('.status.info, .status.error, .font-sample').first().waitFor();
    assert.match(await page.locator('#viewer').textContent(), /16 MiB.*下载/);
    assert.equal(await page.locator('.font-sample').count(), 0);
  });
  await t.test('known oversized font requires no body GET', async () => {
    await open('font-known-large.woff2');
    await page.locator('.status.info, .status.error').first().waitFor();
    assert.deepEqual(fontRequests.filter(([name]) => name === 'font-known-large.woff2').map(([, method]) => method), ['HEAD']);
    assert.match(await page.locator('#viewer').textContent(), /16 MiB.*下载/);
  });
  await t.test('unknown oversized font stops during the stream instead of constructing a full blob', async () => {
    await open('font-unknown-large.woff2');
    await page.locator('.status.info, .status.error').first().waitFor();
    const reading = await page.evaluate(() => window.fontRead);
    assert.ok(reading.bytes > fontLimit && reading.bytes < oversizedFont, JSON.stringify(reading));
    assert.equal(reading.cancelled, 1);
    assert.equal(reading.blobs, 0);
    assert.match(await page.locator('#viewer').textContent(), /16 MiB.*下载/);
    assert.equal(await page.locator('.font-sample').count(), 0);
    assert.deepEqual(fontRequests.filter(([name]) => name === 'font-unknown-large.woff2').map(([, method]) => method), ['HEAD', 'GET']);
  });
  assert.equal(requests.includes('/never-load.js'), false);
  assert.deepEqual(errors, []);
});
