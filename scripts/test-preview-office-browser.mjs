// Locally generated office documents; no Office account, CDN or real file identifiers.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import test from 'node:test';
import XLSX from '../assets/vendor/office/sheetjs/xlsx.full.min.js';

const root = new URL('../', import.meta.url);
const sample = 'KV 预览';
function pack(parts) {
  const zip = XLSX.CFB.utils.cfb_new();
  for (const [name, xml] of Object.entries(parts)) XLSX.CFB.utils.cfb_add(zip, name, Buffer.from(xml));
  return XLSX.CFB.write(zip, { fileType: 'zip', type: 'buffer', compression: true });
}

function fixtures() {
  const files = new Map();
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook,
    XLSX.utils.aoa_to_sheet([[sample, '<script>void 0</script>', { t: 'n', v: 3, f: '1+2' }]]), '账单');
  for (const bookType of ['xls', 'xlsx', 'xlsb', 'ods']) {
    files.set('demo.' + bookType, XLSX.write(workbook, { bookType, type: 'buffer' }));
  }
  files.set('demo.rtf', Buffer.from('{\\rtf1\\ansi KV \\u39044?\\u35272?}'));
  files.set('demo.docx', pack({
    'word/document.xml': '<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>' + sample + '</w:t></w:r></w:p></w:body></w:document>',
  }));
  files.set('demo.odt', pack({
    'content.xml': '<o:document-content xmlns:o="urn:office"><o:body><o:text><o:p>' + sample + '</o:p></o:text></o:body></o:document-content>',
  }));
  const p = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  files.set('demo.pptx', pack({
    'ppt/media/image1.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOMe3WFgYGBiYGBgYGBAQAZBAIgoDqoNQAAAABJRU5ErkJggg==', 'base64'),
    'ppt/presentation.xml': `<p:presentation xmlns:p="${p}" xmlns:r="${r}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${r}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${r}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9000000" cy="3000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:hlinkClick r:id="rId2"/></a:rPr><a:t>${sample}</a:t></a:r></a:p></p:txBody></p:sp>
      <p:pic><p:nvPicPr><p:cNvPr id="3" name="Bitmap"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId3"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="4000000"/><a:ext cx="1000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>
      </p:pic></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${r}/hyperlink" Target="https://example.invalid/private" TargetMode="External"/>
      <Relationship Id="rId3" Type="${r}/image" Target="../media/image1.png"/></Relationships>`,
  }));
  return files;
}

test('local Office preview: real entry, bounded readers, inert slides and tables', {
  skip: !process.env.KVAULT_PREVIEW_BROWSER && !process.env.KVAULT_PLAYWRIGHT_MODULE && 'Enable Chromium preview tests',
}, async t => {
  const files = fixtures();
  const workerPath = '/assets/js/preview-office-worker.js';
  const headers = await readFile(new URL('_headers', root), 'utf8');
  const csp = headers.split('\n' + workerPath + '\n')[1]?.split('\n\n')[0].match(/^  Content-Security-Policy: (.*)$/m)?.[1];
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /script-src 'self';/);
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/file/')) {
      if (pathname === '/file/private.docx' && !searchParams.has('password')) return res.writeHead(401).end();
      if (pathname === '/file/large.docx') return res.writeHead(200, { 'Content-Length': 40 * 1024 ** 2 }).end();
      const bytes = files.get(pathname.slice(6));
      if (!bytes) return res.writeHead(404).end();
      return res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
    }
    if (pathname !== '/preview.html' && !pathname.startsWith('/assets/')) return res.writeHead(404).end();
    const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
    try {
      if (pathname === workerPath) res.setHeader('Content-Security-Policy', csp);
      const data = await readFile(new URL('.' + pathname, root));
      res.writeHead(200, { 'Content-Type': mime[extname(pathname)] || 'application/octet-stream' }).end(data);
    } catch { res.writeHead(404).end(); }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 760 } });
  page.setDefaultTimeout(5000);
  const errors = [], engines = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { errors.push(url.origin); return route.abort(); }
    if (url.pathname.startsWith('/assets/vendor/office/')) engines.push(url.pathname);
    return route.continue();
  });
  const open = id => page.goto(origin + '/preview.html?title=' + id + '&file=' + id + '&engineCdn=https://example.invalid/test.js');
  await open('private.docx');
  await page.locator('input[type=password]').waitFor();
  await open('large.docx');
  await page.getByText(/32 MiB/).first().waitFor();
  assert.deepEqual(engines, []);
  for (const id of files.keys()) await t.test(id, async () => {
    await open(id);
    await page.locator('.doc-page').waitFor();
    if (id.endsWith('.pptx')) {
      const image = page.locator('.slide-section img');
      await image.evaluate(img => img.decode());
      assert.match(await image.getAttribute('alt'), /KV 预览/);
      const rendered = decodeURIComponent(await image.getAttribute('src'));
      assert.match(rendered, /<image [^>]*href="data:image\/png;base64,/);
      assert(rendered.includes(sample));
      assert(!rendered.includes('example.invalid'));
    } else {
      assert((await page.locator('.doc-page').textContent()).includes(sample));
      if (/\.(xls[xb]?|ods)$/.test(id)) {
        const cells = await page.locator('.doc-page td').allTextContents();
        assert.equal(await page.locator('.sheet-section h2').textContent(), '账单');
        assert.deepEqual(cells.slice(0, 3), [sample, '<script>void 0</script>', '3']);
      }
    }
    assert.equal(await page.locator('.doc-page script,.doc-page a,.doc-page iframe,.doc-page svg').count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
  assert.deepEqual(errors, []);
});
