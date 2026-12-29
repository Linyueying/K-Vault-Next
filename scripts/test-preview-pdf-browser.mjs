// Synthetic, local-only PDF with distant xref and an inert OpenAction.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import test from 'node:test';

function fixture() {
  const page = n => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 450] /Contents ' + n +
    ' 0 R /Resources << /Font << /F1 5 0 R >> >> >>';
  const stream = text => {
    const data = 'BT /F1 18 Tf 25 360 Td (' + text + ') Tj ET\n';
    return '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream';
  };
  let pdf = '%PDF-1.7\n';
  const offsets = ['0000000000 65535 f '];
  for (const value of [
    '<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (globalThis.pdfRan=true) >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>', page(6), page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', stream('First'), stream('Second <b>'),
  ]) {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n ');
    pdf += (offsets.length - 1) + ' 0 obj\n' + value + '\nendobj\n';
  }
  pdf += ('%' + ' '.repeat(1022) + '\n').repeat(1536);
  return Buffer.from(pdf + 'xref\n0 8\n' + offsets.join('\n') +
    '\ntrailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n');
}

const enabled = process.env.KVAULT_PREVIEW_BROWSER || process.env.KVAULT_PLAYWRIGHT_MODULE;
test('PDF: lazy private range reads, page controls, safe fallback', { skip: !enabled }, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const pdf = fixture(), requests = [], errors = [];
  const csp = (await readFile(new URL('../_headers', import.meta.url), 'utf8'))
    .split('\n/preview.html\n')[1].match(/Content-Security-Policy: (.*)/)[1];
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/file/')) {
      if (pathname === '/file/gated.pdf') return res.writeHead(401).end();
      if (pathname === '/file/ignored.pdf') return res.writeHead(200, { 'Content-Length': 9 * 1024 * 1024 }).end();
      if (pathname === '/file/whole.pdf') return res.writeHead(200, { 'Content-Length': pdf.length }).end(pdf);
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      if (!m) return res.writeHead(400).end();
      const first = Number(m[1]), last = Math.min(pdf.length - 1, Number(m[2]));
      requests.push({ first, last, tag: req.headers['if-range'] });
      return res.writeHead(206, {
        'Cache-Control': 'no-store', 'Content-Type': 'application/pdf',
        'Content-Range': 'bytes ' + first + '-' + last + '/' + pdf.length,
        ETag: first && pathname === '/file/changed.pdf' ? '"v2"' : '"v1"',
      }).end(pdf.subarray(first, last + 1));
    }
    if (pathname !== '/preview.html' && !pathname.startsWith('/assets/')) return res.writeHead(404).end();
    try {
      const data = await readFile(new URL('..' + pathname, import.meta.url));
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
        '.css': 'text/css', '.woff2': 'font/woff2' }[extname(pathname)] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Content-Security-Policy': csp }).end(data);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 320, height: 660 } });
  page.setDefaultTimeout(7500);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (new URL(r.url()).origin !== origin) errors.push('external request'); });
  const open = id => page.goto(origin + '/preview.html?file=' + id + '&title=test.pdf&embed=1');
  await open('gated.pdf');
  await page.locator('.password-gate').waitFor();
  await open('sample.pdf');
  const canvas = page.locator('.ql-pdf__page');
  await canvas.waitFor();
  assert.equal(requests[0].last, 256 * 1024 - 1);
  assert.ok(requests.length > 1 && requests.slice(1).every(r => r.tag === '"v1"'));
  assert.ok(requests.reduce((n, r) => n + r.last - r.first + 1, 0) < pdf.length);
  assert.ok(await canvas.evaluate(el => el.getContext('2d').getImageData(0, 0, el.width, el.height)
    .data.some(byte => byte < 128)), 'text rendered to canvas');
  const btn = name => page.getByRole('button', { name, exact: true });
  const fit = page.locator('.ql-pdf__bar button[title="适合宽度"]');
  const fitState = async () => ({ visible: await fit.textContent(),
    accessible: await fit.getAttribute('aria-label') });
  const initialZoom = await fitState();
  const before = (await canvas.boundingBox()).width;
  await btn('放大').click();
  await canvas.waitFor();
  assert.ok((await canvas.boundingBox()).width > before);
  const enlargedZoom = await fitState();
  await btn('下一页').click();
  await page.getByRole('img', { name: 'PDF 第 2 页' }).waitFor();
  const nextPageZoom = await fitState();
  await btn('本页文字').click();
  await page.getByRole('searchbox').fill('second');
  assert.equal(await page.locator('.ql-pdf__text mark').textContent(), 'Second');
  assert.equal(await page.locator('.ql-pdf__text b, #viewer iframe').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.pdfRan), undefined);
  await btn('本页文字').click();
  await canvas.waitFor();
  const restoredZoom = await fitState();
  await fit.click(); await canvas.waitFor();
  const resetZoom = await fitState();
  console.log('ordinary PDF zoom label:',JSON.stringify({initialZoom,enlargedZoom,nextPageZoom,restoredZoom,resetZoom}));
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    assert.ok(await page.locator('.ql-pdf__bar').evaluate(el =>
      el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth));
  }
  await open('whole.pdf');
  await canvas.waitFor();
  for (const id of ['changed.pdf', 'ignored.pdf']) {
    await open(id);
    await btn('打开原文件').waitFor();
    assert.equal(await canvas.count(), 0);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual([initialZoom,enlargedZoom,nextPageZoom,restoredZoom,resetZoom],
    ['100%','125%','125%','125%','100%'].map(visible=>({visible,accessible:'适合宽度，当前缩放 '+visible})),
    'the PDF zoom control name must include the displayed current zoom');
});
