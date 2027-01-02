// Exercise the real preview, share and Show entries with loopback-only synthetic files.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import test from 'node:test';
import { gzipSync, inflateSync } from 'node:zlib';
import { getMimeType, isolateDownload } from '../functions/utils/file-delivery/responses.js';

const root = new URL('../', import.meta.url);
const initial = 128 * 1024, expanded = 512 * 1024;
const files = new Map(Object.entries({
  'notes.txt': '青色 <sample> & teal',
  'empty.txt': '',
  'empty-full.txt': '',
  'whitespace.txt': ' \n\t',
  'notes.md': '# 笔记\r\n\r\n> `code` & <sample>\n\n- 第一项\n- 第二项\n\n```\n<tag>\n```',
  'numbered.md': '5. 第一段续题\n6. 第二段续题\n\n1. 新清单第一项\n2. 新清单第二项\n\n- 普通无序项',
  'mixed-lists.md': '- 材料一\n- 材料二\n5. 步骤五\n6. 步骤六\n- 备注一\n- 备注二\n\n1. 新流程\n2. 新流程续\n- 结束',
  'data.jsonc': '{\n// fixture\n"note": "<sample>",\n}',
  'precision.json': '{"id":9223372036854775807,"history":[-9223372036854775807],"note":"编号","small":10}\n',
  'overflow.json': '{"magnitude":1e309}',
  'safe-numbers.jsonc': '{\n// fixture\n"ids":[9007199254740991,-9007199254740991],\n"decimal":0.125,\n"as_text":"9223372036854775807",\n}',
  'bad.json': '{ not JSON }',
  'data.csv': 'a,b,c\r\n"one, two","quoted ""value""","two\nlines"',
  'data.tsv': 'a\tb\n1\t2',
  'multiline.csv': '类型,备注\r\n样本,"上行\n下行"\r\n对照,同一行',
  'big.txt': 'a'.repeat(expanded + 3),
  'long.csv': 'x'.repeat(initial + 3),
  'wide.csv': Array(263).fill(Array(41).fill('ok').join(',')).join('\n'),
  'readings.csv': 'id,value\r\n1,"first\nline"\r\n' + Array.from({length:24999},(_,i)=>(i+2)+','+((i+2)%1000)+'\r\n').join('') + ',\r\n25001,20,note\r\n',
  'markers.lrc': '[00:01.00][00:03.00]开始检查\n[00:02.50]第二步说明 [00:06.00]\n[00:04.00]收尾提示\n',
  'study.srt': '1\n00:00:01,000 --> 00:00:03,000\n步骤说明\n继续检查\n\n2\n00:00:04,000 --> 00:00:05,000\n结束',
  'study.vtt': 'WEBVTT\n\n00:01.000 --> 00:03.000\n步骤说明\n继续检查\n\n00:04.000 --> 00:05.000\n结束',
  'markers-800.lrc': Array.from({length:798},(_,i)=>
    '['+String(Math.floor(i/60)).padStart(2,'0')+':'+String(i%60).padStart(2,'0')+'.00]记录 '+(i+1)
  ).concat('[13:18.00][13:19.00]最后一项').join('\n'),
  'markers-801.lrc': Array.from({length:799},(_,i)=>
    '['+String(Math.floor(i/60)).padStart(2,'0')+':'+String(i%60).padStart(2,'0')+'.00]记录 '+(i+1)
  ).concat('[13:19.00][13:20.00]最后一项').join('\n'),
  'safe.srt': '1\n00:00:01,000 --> 00:00:03,000\n<i>只读字幕</i>',
  'long.srt': '1\n00:00:01,000 --> 00:00:03,000\n' + 'x'.repeat(initial + 64) +
    '\n\n2\n00:00:04,000 --> 00:00:06,000\nSECOND_SYNTHETIC_CUE',
  'source.html': '<script>throw Error(1)</script><h1>只读源码</h1>',
  'pending.txt': 'unread',
  'private.txt': '测试预览',
}));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon', '.png': 'image/png' };

const precisionGzip = gzipSync(files.get('precision.json'));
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
const notesTar = Buffer.concat([
  ...Array.from({length:24},(_,i)=>{
    const name='note-'+String(i+1).padStart(2,'0')+'.txt';
    const body=Buffer.from('普通合成笔记 '+(i+1));
    const header=Buffer.alloc(512);
    header.write(name);header.write(body.length.toString(8).padStart(11,'0'),124);
    header.write('        ',148);header.write('0',156);header.write('ustar',257);
    const checksum=header.reduce((sum,byte)=>sum+byte,0);
    header.write(checksum.toString(8).padStart(6,'0')+'\0 ',148);
    return [header,body,Buffer.alloc(512-body.length)];
  }).flat(),
  Buffer.alloc(1024),
]);
const previewMail = [
  'Subject: Fixture', 'Content-Type: multipart/mixed; boundary=fixture', '',
  '--fixture', 'Content-Type: text/plain', '', 'Example message', '--fixture',
  'Content-Type: application/pdf', 'Content-Disposition: attachment; filename="opaque"', '',
  'Example attachment', '--fixture--', '',
].join('\r\n');
const layoutAttachments = [
  ['summary.pdf', 'application/pdf'],
  ['2026-12-28_Mathematics_Semester-Progress.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
];
const layoutMail = [
  'Subject: Monthly report', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=layout', '',
  '--layout', 'Content-Type: text/plain', '', 'Report attachments',
  ...layoutAttachments.flatMap(([name, type]) => [
    '--layout', 'Content-Type: ' + type, 'Content-Disposition: attachment; filename="' + name + '"',
    'Content-Transfer-Encoding: base64', '', 'c2FtcGxl',
  ]),
  '--layout--', '',
].join('\r\n');
const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOMe3WFgYGBiYGBgYGBAQAZBAIgoDqoNQAAAABJRU5ErkJggg==', 'base64');
const shareFiles = ['report.PDF', 'archive.ZIP', 'opaque.bin', 'healthy.png', 'broken.png'].map(fileName => ({
  fileName, fileSize: 32, fileUrl: '/file/' + fileName, fileType: fileName.endsWith('.png') ? 'image' : 'document',
}));

async function serveFixtures(ordinaryShareBytes) {
  const requests = [], pending = new EventEmitter();
  const server = createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/api/share-info') {
        if (ordinaryShareBytes && searchParams.get('s') === 'ordinary-menu') {
          return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            fileName: 'ordinary.bin', fileUrl: '/file/ordinary.bin', fileSize: ordinaryShareBytes.length,
            telegramChunked: false,
          }));
        }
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
      if (ordinaryShareBytes && pathname === '/file/ordinary.bin') {
        requests.push({ method: req.method });
        return res.writeHead(200, { 'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store', 'Content-Length': ordinaryShareBytes.length,
          'Content-Disposition': 'attachment; filename="ordinary.bin"', 'X-KVault-Storage': 'r2',
        }).end(req.method === 'HEAD' ? undefined : ordinaryShareBytes);
      }
      if (pathname === '/file/healthy.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(imageBytes);
      if (pathname === '/file/message.eml') {
        return res.writeHead(200, { 'Content-Type': 'message/rfc822',
          'Content-Length': Buffer.byteLength(previewMail) }).end(req.method === 'HEAD' ? undefined : previewMail);
      }
      if (pathname === '/file/layout.eml') {
        requests.push({ method: req.method, range: req.headers.range, preview: searchParams.get('preview') });
        return res.writeHead(200, { 'Content-Type': 'message/rfc822',
          'Content-Length': Buffer.byteLength(layoutMail) }).end(req.method === 'HEAD' ? undefined : layoutMail);
      }
      if (pathname === '/file/precision.json.gz') {
        requests.push({ method: req.method, range: req.headers.range, preview: searchParams.get('preview') });
        return res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': precisionGzip.length })
          .end(req.method === 'HEAD' ? undefined : precisionGzip);
      }
      if (pathname === '/file/archive.tar') {
        return res.writeHead(200, { 'Content-Type': 'application/x-tar',
          'Content-Length': previewTar.length }).end(req.method === 'HEAD' ? undefined : previewTar);
      }
      if (pathname === '/file/notes.tar') {
        requests.push({ method: req.method, range: req.headers.range, preview: searchParams.get('preview') });
        return res.writeHead(200, { 'Content-Type': 'application/x-tar', 'Content-Length': notesTar.length })
          .end(req.method === 'HEAD' ? undefined : notesTar);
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
        // Ordinary empty files may reject a Range or return an empty complete entity.
        if (id === 'empty.txt') return res.writeHead(416, { ...headers, 'Content-Range': 'bytes */0' }).end();
        if (id === 'empty-full.txt') return res.writeHead(200, headers).end();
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
test('ordinary empty text previews show a settled readable empty state', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request');
        return route.abort();
      });
      for (const name of ['empty.txt', 'empty-full.txt']) {
        requests.length = 0;
        await page.goto(origin + '/preview.html?file=' + name);
        await page.locator('#viewer .ql-text-bar, #viewer .status.info').waitFor({ timeout: 5000 });
        assert.equal(await page.getByText('没有可展示的文本', { exact: true }).count(), 1,
          'settled viewer: ' + await page.locator('#viewer').innerText());
        assert.equal(await page.locator('#viewer [role=status]').count(), 1);
        assert.equal(await page.locator('#viewer .spinner').count(), 0);
        assert.equal(await page.locator('#viewer .ql-text-bar').count(), 0);
        assert.equal(await page.locator('#viewer [role=alert]').count(), 0);
        assert.equal(await page.locator('#downloadBtn').isEnabled(), true);
        assert.deepEqual(requests.map(r => r.method), ['HEAD', 'GET']);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      }
      for (const name of ['whitespace.txt', 'notes.txt']) {
        await page.goto(origin + '/preview.html?file=' + name);
        assert.equal(await page.locator('pre.text-view').textContent(), files.get(name));
        assert.equal(await page.getByRole('button', { name: '自动换行' }).count(), 1);
        assert.equal(await page.getByText('没有可展示的文本', { exact: true }).count(), 0);
      }
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
});

test('Markdown preview preserves the starting number of ordinary ordered lists', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const width of [390, 1280]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request'); return route.abort();
      });
      requests.length = 0;
      await page.goto(origin + '/preview.html?file=numbered.md');
      const lists = page.locator('article.markdown-page ol');
      await lists.first().waitFor();
      assert.equal(await lists.count(), 2);
      assert.deepEqual(await lists.evaluateAll(els => els.map(el => ({ start: el.start,
        items: Array.from(el.children, li => li.textContent), marker: getComputedStyle(el.firstElementChild).listStyleType }))), [
        { start: 5, items: ['第一段续题', '第二段续题'], marker: 'decimal' },
        { start: 1, items: ['新清单第一项', '新清单第二项'], marker: 'decimal' },
      ]);
      assert.deepEqual(await page.locator('article.markdown-page ul li').allTextContents(), ['普通无序项']);
      assert.deepEqual(requests.map(r => [r.method,r.preview,r.range]),
        [['HEAD','1',undefined],['GET',null,'bytes=0-'+(initial-1)]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});

test('Markdown preview starts a new list when ordinary bullet type changes', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const width of [390, 1280]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request'); return route.abort();
      });
      requests.length = 0;
      await page.goto(origin + '/preview.html?file=mixed-lists.md');
      const lists = page.locator('article.markdown-page > :is(ul,ol)');
      await lists.first().waitFor();
      assert.deepEqual(await lists.evaluateAll(els => els.map(el => ({
        tag: el.tagName, start: el.tagName === 'OL' ? el.start : null,
        items: Array.from(el.children, li => li.textContent),
        marker: getComputedStyle(el.firstElementChild).listStyleType,
      }))), [
        { tag: 'UL', start: null, items: ['材料一', '材料二'], marker: 'disc' },
        { tag: 'OL', start: 5, items: ['步骤五', '步骤六'], marker: 'decimal' },
        { tag: 'UL', start: null, items: ['备注一', '备注二'], marker: 'disc' },
        { tag: 'OL', start: 1, items: ['新流程', '新流程续'], marker: 'decimal' },
        { tag: 'UL', start: null, items: ['结束'], marker: 'disc' },
      ]);
      assert.deepEqual(requests.map(r => [r.method, r.preview, r.range]),
        [['HEAD', '1', undefined], ['GET', null, 'bytes=0-' + (initial - 1)]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});

test('Markdown preview wraps long ordinary labels without losing independent fenced text scrolling', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const id='StudyFlowPersonalRevisionArchiveChapterSevenPracticeSet',name='ordinary-wrapping.md';
  const prose=[id,'普通短句。','课程资料标识 '+id,'普通行内标识 '+id+'。',id,'课堂资料 '+id,'复习索引 '+id];
  files.set(name,['# '+id,'',prose[1],'',prose[2],'','普通行内标识 `'+id+'`。','','- '+prose[5],'','> '+prose[6],'','```',id,'```'].join('\n'));
  t.after(()=>files.delete(name));
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for(const width of [320,390,1440]) await t.test(String(width),async()=>{
    const page=await browser.newPage({viewport:{width,height:800}}),errors=[];
    try {
      page.on('pageerror',error=>errors.push(error.message));
      await page.route('**/*',route=>{
        if(new URL(route.request().url()).origin===origin)return route.continue();
        errors.push('non-local request');return route.abort();
      });
      requests.length=0;
      await page.goto(origin+'/preview.html?file='+name);
      const article=page.locator('article.markdown-page');
      await article.locator('h1').waitFor();
      const facts=await article.evaluate(el=>{
        const page=el.getBoundingClientRect(),view=el.closest('.markdown-view'),range=document.createRange();
        const prose=[...el.querySelectorAll('h1,p,li,blockquote,.inline-code')].map(node=>{
          range.selectNodeContents(node);const rects=[...range.getClientRects()];
          return {text:node.textContent,full:rects.every(b=>b.left>=page.left-1&&b.right<=page.right+1),
            lines:new Set(rects.map(b=>Math.round(b.top))).size};
        });
        const pre=el.querySelector('pre'),max=pre.scrollWidth-pre.clientWidth;pre.scrollLeft=max;
        return {prose,readerFull:view.scrollWidth<=view.clientWidth+1,
          fence:{text:pre.textContent,wrap:getComputedStyle(pre).whiteSpace,scroll:max,position:pre.scrollLeft},
          documentFull:document.documentElement.scrollWidth<=innerWidth+1};
      });
      assert.deepEqual(facts.prose.map(r=>r.text),prose);
      assert.ok(facts.prose.every(r=>r.full)&&facts.readerFull&&facts.documentFull,JSON.stringify(facts));
      assert.equal(facts.prose[1].lines,1);
      if(width===1440)assert.equal(facts.prose[0].lines,1);
      assert.equal(facts.fence.text,id);assert.equal(facts.fence.wrap,'pre');
      if(width<960)assert.ok(facts.fence.scroll>0&&facts.fence.position>0);
      assert.deepEqual(requests.map(r=>[r.method,r.preview,r.range]),
        [['HEAD','1',undefined],['GET',null,'bytes=0-'+(initial-1)]]);
      assert.deepEqual(errors,[]);
    } finally { await page.close(); }
  });
});

test('JSON preview keeps the original text when numeric precision cannot be retained', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const openPage = async (width, callback) => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request'); return route.abort();
      });
      await callback(page);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  };
  for (const width of [390, 1280]) await t.test(String(width), () => openPage(width, async page => {
    requests.length = 0;
    await page.goto(origin + '/preview.html?file=safe-numbers.jsonc');
    assert.equal(await page.locator('.data-page h2').textContent(), 'JSON 结构预览');
    assert.equal(await page.locator('pre.data-code').textContent(), JSON.stringify({
      ids: [9007199254740991, -9007199254740991], decimal: 0.125, as_text: '9223372036854775807',
    }, null, 2));
    for (const name of ['precision.json', 'overflow.json']) {
      requests.length = 0;
      await page.goto(origin + '/preview.html?file=' + name);
      assert.equal(await page.locator('pre.data-code').textContent(), files.get(name));
      assert.equal(await page.locator('.data-page h2').textContent(), 'JSON 源码预览');
      assert.equal(await page.getByText('包含过大的数值，保留原文以免精度丢失', {exact:true}).count(), 1);
      assert.deepEqual(requests.map(r => [r.method,r.preview,r.range]),
        [['HEAD','1',undefined],['GET',null,'bytes=0-'+(initial-1)]]);
      assert.equal(await page.locator('#downloadBtn').isEnabled(), true);
    }
  }));
  await t.test('JSON inside GZIP', () => openPage(390, async page => {
    requests.length = 0;
    await page.goto(origin + '/preview.html?file=precision.json.gz');
    await page.locator('.archive-row button').click();
    assert.equal(await page.locator('.archive-entry-preview pre').textContent(), files.get('precision.json'));
    assert.deepEqual(requests.map(r => r.method), ['HEAD','GET']);
  }));
});

test('ordinary email attachment names and types stay inside the reading area', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const width of [320, 390, 1280]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request'); return route.abort();
      });
      requests.length = 0;
      await page.goto(origin + '/preview.html?file=layout.eml');
      const rows = page.locator('.email-attachment');
      await rows.first().waitFor();
      assert.deepEqual(await rows.evaluateAll(els => els.map(row =>
        Array.from(row.children, el => el.textContent))), layoutAttachments);
      assert.equal(await page.locator('.email-body').textContent(), 'Report attachments');
      const geometry = await rows.evaluateAll(els => {
        const view = document.querySelector('.email-view');
        const reading = view.getBoundingClientRect();
        const card = document.querySelector('.email-page').getBoundingClientRect();
        return {
          overflow: view.scrollWidth - view.clientWidth,
          rows: els.map(row => {
            const bounds = row.getBoundingClientRect();
            const textRects = [...row.children].map(el => {
              const range = document.createRange();
              range.selectNodeContents(el.lastChild);
              return [...range.getClientRects()];
            });
            return {
              inCard: bounds.left >= card.left - 1 && bounds.right <= card.right + 1,
              textFits: textRects.flat().every(r => r.left >= Math.max(bounds.left, reading.left) - 1 &&
                r.right <= Math.min(bounds.right, reading.right) + 1 && r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1),
              nameLines: textRects[0].length,
              typeLines: textRects[1].length,
              sameLine: Math.abs(textRects[0][0].top - textRects[1][0].top) < 3,
              rowWidth: Math.round(bounds.width),
            };
          }),
        };
      });
      assert.ok(geometry.overflow <= 1 && geometry.rows.every(row => row.inCard && row.textFits),
        'attachment contents and row must fit the reading area: ' + JSON.stringify(geometry));
      assert.equal(geometry.rows[0].sameLine, true, 'short attachment keeps its original layout');
      if (width === 1280) assert.equal(geometry.rows[1].sameLine, true, 'desktop keeps the ordinary two-column row');
      assert.deepEqual(requests.map(r => r.method), ['HEAD', 'GET']);
      assert.equal(await page.locator('#downloadBtn').isEnabled(), true);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});

test('ordinary LRC time markers show every leading timestamp without altering the original source', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const withPage = async (width, body) => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request'); return route.abort();
      });
      const open = async name => {
        requests.length = 0;
        await page.goto(origin + '/preview.html?file=' + name);
      };
      const readCues = async () => {
        const cues=page.locator('.ql-cues p');
        await cues.first().waitFor();
        return cues.evaluateAll(els => els.map(el => [
          el.firstElementChild.textContent, el.lastChild.textContent,
        ]));
      };
      const assertReadBudget = () => assert.deepEqual(requests.map(r => [r.method,r.preview,r.range]),
        [['HEAD','1',undefined],['GET',null,'bytes=0-'+(initial-1)]]);
      await body({page, open, readCues, assertReadBudget});
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  };
  for (const width of [390,1280]) await t.test(String(width), () => withPage(width, async ({page,open,readCues,assertReadBudget}) => {
    await open('markers.lrc');
    const expected=[
      ['00:01.00','开始检查'], ['00:03.00','开始检查'],
      ['00:02.50','第二步说明 [00:06.00]'], ['00:04.00','收尾提示'],
    ];
    assert.deepEqual(await readCues(), expected);
    await page.getByRole('button',{name:'查看源码'}).click();
    assert.equal(await page.locator('pre.text-view').textContent(),files.get('markers.lrc'));
    await page.getByRole('button',{name:'查看时间轴'}).click();
    assert.deepEqual(await readCues(),expected);
    assertReadBudget();
    // Existing non-LRC source line order and multi-line bodies remain unchanged.
    for (const [name,first,second] of [
      ['study.srt','00:00:01,000','00:00:04,000'], ['study.vtt','00:01.000','00:04.000'],
    ]) {
      await open(name);
      assert.deepEqual(await readCues(),[[first,'步骤说明\n继续检查'],[second,'结束']]);
      assertReadBudget();
    }
  }));
  await t.test('expanded markers retain the 800-cue boundary', () => withPage(390, async ({page,open,readCues,assertReadBudget}) => {
    await open('markers-800.lrc');
    const cues=await readCues();
    assert.equal(cues.length,800);
    assert.deepEqual(cues.slice(-2),[['13:18.00','最后一项'],['13:19.00','最后一项']]);
    assertReadBudget();
    await open('markers-801.lrc');
    assert.equal(await page.locator('pre.text-view').textContent(),files.get('markers-801.lrc'));
    assert.equal(await page.locator('.ql-cues').count(),0);
    assert.equal(await page.getByRole('button',{name:'查看时间轴'}).count(),0);
    assertReadBudget();
  }));
});

test('CSV preview visually preserves quoted cell line breaks', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const width of [390, 1280]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('non-local request'); return route.abort();
      });
      requests.length = 0;
      await page.goto(origin + '/preview.html?file=multiline.csv');
      const table = page.locator('table.table-preview');
      await table.waitFor();
      assert.deepEqual(await table.locator('tbody td').allTextContents(), ['样本','上行\n下行','对照','同一行']);
      const geometry = await table.evaluate(el => {
        const top = (cell,offset) => {
          const range = document.createRange();
          range.setStart(cell.firstChild,offset); range.setEnd(cell.firstChild,offset+1);
          return range.getBoundingClientRect().top;
        };
        const data = el.querySelectorAll('tbody td');
        return { break: top(data[1],3)-top(data[1],0), control: top(data[3],2)-top(data[3],0) };
      });
      assert.ok(geometry.break > 1, 'an explicit quoted line break must be visible, got delta '+geometry.break);
      assert.ok(Math.abs(geometry.control)<1, 'ordinary short cells must stay on one line');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert.deepEqual(requests.map(r => [r.method,r.preview,r.range]),
        [['HEAD','1',undefined],['GET',null,'bytes=0-'+(initial-1)]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});

test('ordinary large CSV keeps summary and visible rows across the existing preview budgets', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, requests, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  const errors = [];
  t.after(() => page.close());
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('non-local request'); return route.abort();
  });
  const bytes = Buffer.from(files.get('readings.csv'));
  assert.ok(bytes.length > initial && bytes.length < expanded);
  const prefixCount = (bytes.subarray(0,initial).toString().match(/\r\n?/g)||[]).length;
  requests.length = 0;
  await page.goto(origin + '/preview.html?file=readings.csv');
  const table = page.locator('table.table-preview');
  await table.waitFor();
  const summary = () => page.locator('.data-chip').evaluateAll(els=>Object.fromEntries(els.map(el=>[
    el.querySelector('strong').textContent,el.querySelector('span').textContent])));
  const firstColumns = await table.locator('thead th').allTextContents();
  assert.deepEqual(firstColumns,['id','value']);
  const before = await summary();
  assert.equal(before['已读取行数'],String(prefixCount));
  assert.equal(before['预览行'],'260');assert.equal(before['列数'],'2');
  const prefixRows = await table.locator('tbody tr').evaluateAll(els=>els.map(el=>Array.from(el.children,td=>td.textContent)));
  assert.equal(prefixRows.length,259);
  assert.deepEqual(prefixRows[0],['1','first\nline']);
  assert.deepEqual(prefixRows.at(-1),['259','259']);
  await page.getByRole('button',{name:'多看一些'}).click();
  await page.getByText('总行数',{exact:true}).waitFor();
  const after = await summary();
  assert.equal(after['总行数'],'25002');assert.equal(after['预览行'],'260');assert.equal(after['列数'],'3');
  assert.deepEqual(await table.locator('thead th').allTextContents(),['id','value','列 3']);
  assert.deepEqual(await table.locator('tbody tr').evaluateAll(els=>els.map(el=>Array.from(el.children,td=>td.textContent))),
    prefixRows.map(row=>[...row,'']));
  assert.deepEqual(requests.map(r=>[r.method,r.preview,r.range]),[
    ['HEAD','1',undefined],['GET',null,'bytes=0-'+(initial-1)],['GET',null,'bytes=0-'+(expanded-1)]]);
  assert.deepEqual(errors,[]);
});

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


    await t.test('previewing the first item of a long ordinary archive reveals the actual text', async () => {
      requests.length=0;
      await page.goto(origin+'/preview.html?file=notes.tar&title=notes.tar');
      const rows=page.locator('.archive-list .archive-row');
      await rows.nth(23).waitFor({state:'attached'});
      assert.equal(await rows.count(),24);
      const first=rows.first().getByRole('button',{name:'预览',exact:true});
      await first.waitFor();
      const viewport=()=>page.evaluate(()=>{
        const viewer=document.querySelector('#viewer').getBoundingClientRect();
        const archive=document.querySelector('.archive-view').getBoundingClientRect();
        const top=Math.max(0,viewer.top,archive.top),bottom=Math.min(innerHeight,viewer.bottom,archive.bottom);
        const header=document.querySelector('.archive-entry-preview header')?.getBoundingClientRect();
        const body=document.querySelector('.archive-entry-preview pre')?.getBoundingClientRect();
        return {top,bottom,headerTop:header?.top??null,headerBottom:header?.bottom??null,
          bodyTop:body?.top??null,bodyBottom:body?.bottom??null};
      });
      await first.click();
      const result=page.locator('.archive-entry-preview pre');
      await result.waitFor({state:'attached'});
      assert.equal(await result.textContent(),'普通合成笔记 1');
      assert.equal(await page.locator('.archive-entry-preview header').textContent(),'note-01.txt');
      await page.evaluate(()=>new Promise(requestAnimationFrame));
      const position=await viewport();
      assert.equal(await rows.count(),24,'revealing a result never removes the archive listing');
      assert.deepEqual(requests.map(r=>[r.method,r.range]),[['GET',undefined]],'entry preview adds no file read request');
      assert.deepEqual(errors,[]);
      console.log('ordinary archive preview viewport:',device,JSON.stringify(position));
      assert.ok(position.headerTop>=position.top-1 && position.headerBottom<=position.bottom+1 &&
        position.bodyTop>=position.top-1 && position.bodyBottom<=position.bottom+1,
        'the clicked ordinary archive entry must bring its short text result into the visible reader');
    });

    await t.test('a cold ordinary image keeps a visible loading status until decoded', async () => {
      const fixtureUrl = origin + '/file/healthy.png';
      let release;
      const held = new Promise(resolve => { release = resolve; });
      const methods = [];
      const holdImage = async route => {
        methods.push(route.request().method());
        if (route.request().method() === 'GET') await held;
        await route.continue();
      };
      await page.route(fixtureUrl, holdImage);
      try {
        await Promise.all([
          page.waitForRequest(req => req.url() === fixtureUrl && req.method() === 'GET'),
          page.goto(origin + '/preview.html?file=healthy.png&title=healthy.png', { waitUntil: 'domcontentloaded' }),
        ]);
        const image = page.locator('#viewer .preview-image');
        const zoom = page.locator('#viewer .ql-inline-zoom');
        const status = page.locator('#viewer').getByRole('status');
        await image.waitFor({ state: 'attached' });
        const statusCount = await status.count();
        const pending = {
          image: await image.evaluate(el => ({ width: el.naturalWidth, complete: el.complete })),
          zoomVisible: await zoom.isVisible(),
          thumbnails: await page.locator('#viewer .preview-image-placeholder').count(),
          statusCount,
          statusVisible: statusCount === 1 && await status.isVisible(),
          statusText: statusCount === 1 ? (await status.textContent()).trim() : null,
          spinnerVisible: statusCount === 1 && await status.locator('.spinner').isVisible(),
        };
        release();
        await zoom.waitFor({ state: 'visible' });
        assert.equal(await image.evaluate(el => el.naturalWidth), 2);
        assert.equal(await status.count(), 0);
        assert.equal(await page.locator('#viewer .ql-loading').count(), 0);
        assert.deepEqual(methods, ['GET']);
        assert.deepEqual(errors, []);
        console.log('ordinary image awaiting GET:', device, JSON.stringify(pending));
        assert.deepEqual(pending.image, { width: 0, complete: false });
        assert.equal(pending.zoomVisible, false);
        assert.equal(pending.thumbnails, 0);
        assert.deepEqual(
          [pending.statusCount, pending.statusVisible, pending.statusText, pending.spinnerVisible],
          [1, true, '正在加载图片…', true],
          'a confirmed pending ordinary image must not leave an empty stage',
        );
      } finally {
        release();
        await page.unroute(fixtureUrl, holdImage);
      }
    });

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

    await t.test('expanding an ordinary subtitle keeps the chosen source display', async () => {
      await open('long.srt');
      const raw=page.locator('pre.text-view'),timeline=page.locator('.ql-cues');
      const sourceButton=page.getByRole('button',{name:'查看源码',exact:true});
      const timelineButton=page.getByRole('button',{name:'查看时间轴',exact:true});
      await timeline.waitFor();
      await sourceButton.click();
      assert.equal(await raw.count(),1);
      assert.equal((await raw.textContent()).length,initial);
      assert.equal(await timelineButton.isVisible(),true);
      await page.getByRole('button',{name:'多看一些',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('#viewer').textContent.includes('SECOND_SYNTHETIC_CUE'));
      const after={source:await raw.count(),timeline:await timeline.count(),
        button:await page.locator('.ql-text-bar .ql-button').last().textContent()};
      // Confirm expansion and the existing mode control before judging retained presentation.
      if(!after.source)await sourceButton.click();
      assert.equal(await raw.textContent(),files.get('long.srt'));
      await timelineButton.click();
      assert.equal(await timeline.locator('p').count(),2);
      assert.ok((await timeline.locator('p').nth(1).textContent()).includes('SECOND_SYNTHETIC_CUE'));
      assert.deepEqual(requests.filter(r=>r.method==='GET').map(r=>r.range),['bytes=0-'+(initial-1),'bytes=0-'+(expanded-1)]);
      assert.deepEqual(errors,[]);
      console.log('ordinary subtitle retained source mode:',device,JSON.stringify(after));
      assert.deepEqual(after,{source:1,timeline:0,button:'查看时间轴'},'expanding the same subtitle must retain the user-selected source view');
    });

    await t.test('explicit expansion respects both range budgets and drops partial table rows', async () => {
      await open('big.txt');
      assert.equal((await text('pre.text-view')).length, initial);
      const wrap=page.getByRole('button',{name:'自动换行'});
      assert.equal(await wrap.getAttribute('aria-pressed'),'true');
      await wrap.click();
      assert.equal(await wrap.getAttribute('aria-pressed'),'false');
      assert.equal(await page.locator('pre.text-view').evaluate(el=>getComputedStyle(el).whiteSpace),'pre');
      await page.getByRole('button', { name: '多看一些' }).click();
      await page.getByRole('button', { name: '下载完整文件' }).waitFor();
      assert.equal((await text('pre.text-view')).length, expanded);
      assert.equal(await wrap.getAttribute('aria-pressed'),'false','expanding the same file must keep the chosen wrapping mode');
      assert.equal(await page.locator('pre.text-view').evaluate(el=>getComputedStyle(el).whiteSpace),'pre');
      await wrap.click();assert.equal(await wrap.getAttribute('aria-pressed'),'true');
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
      const summary=await page.locator('.data-chip').evaluateAll(els=>Object.fromEntries(els.map(el=>[
        el.querySelector('strong').textContent,el.querySelector('span').textContent,
      ])));
      console.log('ordinary wide CSV summary:',device,JSON.stringify(summary));
      assert.deepEqual([summary['总行数'],summary['预览行']],['263','260']);
      assert.equal(summary['列数'],'41','the metadata reports observed columns, not the capped render width');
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

// Synthetic 4 s fMP4, compressed for a browser regression without ffmpeg on CI.
// ffmpeg: color=teal:s=64x36:r=4 (libvpx-vp9) / anullsrc=r=48000:cl=mono
// (libopus, frame_duration 60), -movflags +frag_keyframe+empty_moov+default_base_moof.
const movie = inflateSync(Buffer.from('eJydUz9rFEEUf7uHTRA8yBVXXLGSK0I04Rb1TLoj11xCDCIqChZubna5JTO3w8zcEC1jSC0SsPEDaOc30MLPINilsLAUC9v1zewtmVvIgnnc7G9+8968v3MA0EnUK57K7B6ADwZx9Rm/GyL/zrJMAwBlekJgQRq/LHj2dyHeolWVD6BWfLzwQ4noEPcv1KGN2ajx/n9xzadrlTNG0gg3ASPVuooMn3yzsD4hVJQanZLYtXyKPBtFU0JjY+MFLJ0muGlpZp26KXRJoesQESdOitdnggbz/blUBxTxTCpJHJsTzXtblzZggCWNEEelRXsv0uN+uBFubYS9MKDpgeZH65qXLqCd5zZLPh5ad0vHvu9bzVKSxtSeNXkk+TyeWU2plHSiIpdjh7eQv65khjbjzOGrTMdHiIESFst6qjVFM6LMcJ6z2KKRm+4gcHgi4py6l26nVCrE7ieVmaAdEtnL1jl2JMGO3MeG3EH6EV+1GUKTJRO30W/x5dkhKXPuw2Zx3jT6Na9Is6USoioZP1NiNsXHew0K489FN2EN142rL2+ZYRHHO2+2ofHb78Nmt9PeBei9BFj+kv/dB1jJ8/z9T/zkj1YATmHw7gM8xH9MAPCYF3T/fIFWtA8Gddr6u7vBZdqvtdqrx8W2DFkizFhvKUTvYnQuzsX/49mZ4ZRF+QyH/wApvrb4', 'base64'));
const sound = inflateSync(Buffer.from('eJztVMFKw0AQnU0vgh4K9thDBQ+CWixq7bHQi6DQgwiKXtJuQkOzTdidhOrJ3xC8ix8gCF79Ey9+g4I6u0nbTYWC906yeTuTmd2Zl50AQNXHmzhQ0SGAAxppNEV80CD9XkRRCgChSAccClL6MMDMPRNW9JrX27BQHAp4QOkOaX6NQ7NnacHqxsb+vS9rCR64NKkJPl/X651+nr8ZZXfAQzl5o6JkZHuekc6P3REPPePzLoKRT1hWorDoJs/sVS4930pvLZFhLZ8/KuyFhFcKFbd8Trpxov6UxKA8SxXWeTdWRENraoFKDyVm0898UFqICmZCuupbeoX02yIX2qcfWfqWSL0xYQ2lwUla8+y7CUfN76XwDGrZsLkk/qUbx6EdtBOESie9+YSR3rTKXRNsFj91U7/ZqB/VG3v7ZIrpYBquhT+w+GIXdHgM16jtDrQy+2qbcMXJC0WfYzFjRgXpj2vOUodwnMUsB9H2Qn1JjeLiV+nnW19LXKKNumeEL3WvbiMhm/ZjAXNxnplpM2pdOfm3dH4B5m5QgA==', 'base64'));
test('Quick Look: image fitting, inert source and paired M4S playback', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const { server, origin } = await serveFixtures();
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [], tracks = [];
  const split = movie.indexOf('moof') - 4;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { errors.push('external request'); return route.abort(); }
    if (url.pathname === '/file/tall.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg width="2000" height="5000" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="teal"/></svg>' });
    if (url.pathname.endsWith('.m4s')) {
      tracks.push(url.pathname);
      const body = url.pathname === '/file/raw.m4s' ? movie.subarray(split) : url.pathname === '/file/movie.m4s' ? movie : sound;
      const start = Number(/^bytes=(\d+)-/.exec(route.request().headers().range)?.[1] || 0);
      const status = route.request().headers().range ? 206 : 200;
      const { headers } = isolateDownload(new Response(null, { status, headers: {
        'content-type': getMimeType(url.pathname), 'accept-ranges': 'bytes',
        'content-disposition': 'inline; filename="fixture.m4s"',
        'content-length': String(body.length - start),
        ...(status === 206 ? { 'content-range': 'bytes ' + start + '-' + (body.length - 1) + '/' + body.length } : {}),
      } }));
      return route.fulfill({ status, headers: Object.fromEntries(headers),
        body: route.request().method() === 'HEAD' ? undefined : body.subarray(start) });
    }
    return route.continue();
  });
  await page.goto(origin + '/share.html?b=fixture');
  await page.evaluate(() => window.KVaultQuickLook.open([
    { name: '很长的名称'.repeat(32) + '.svg', url: '/file/tall.svg', nativeImage: true },
    { name: 'source.html', url: '/file/source.html' },
    { name: 'movie.m4s', url: '/file/movie.m4s' },
    { name: 'sound.m4s', url: '/file/sound.m4s' },
    { name: 'denied.m4s', url: '/file/denied.m4s', mayPlay: () => false },
    { name: 'unsafe.mp3', url: 'https://example.invalid/file/unsafe.mp3' },
  ].map(item => ({ ...item, copyUrl: item.url, downloadUrl: item.url })), 0, null));
  await page.locator('.ql-zoom-tools').waitFor();
  const fits = async locator => {
    const box = await locator.evaluate(img => {
      const surface = img.closest('.ql-image-surface');
      const frame = surface.getBoundingClientRect(), rect = img.getBoundingClientRect();
      return {
        contained: getComputedStyle(img).objectFit === 'contain' && img.naturalHeight === 5000,
        delta: Math.max(...['x', 'y', 'width', 'height'].map(k => Math.abs(rect[k] - frame[k]))),
        visible: frame.width > 0 && frame.height > 0 && frame.x >= 0 && frame.y >= 0 &&
          frame.right <= innerWidth && frame.bottom <= innerHeight,
        overflow: !!document.querySelector('.ql-footer') && document.querySelector('.ql-footer').scrollWidth > innerWidth,
      };
    });
    assert.ok(box.contained && box.delta < 1 && box.visible && !box.overflow, JSON.stringify(box));
  };
  await fits(page.locator('.ql-image'));
  await page.getByRole('button', { name: '下一个文件' }).click();
  const frame = page.frameLocator('.ql-frame');
  assert.equal(await frame.locator('.text-view').textContent(), files.get('source.html'));
  assert.equal(await frame.locator('#viewer script').count(), 0);
  await frame.getByRole('button', { name: '自动换行' }).click();
  assert.equal(await frame.locator('pre').evaluate(el => getComputedStyle(el).whiteSpace), 'pre');
  await page.getByRole('button', { name: '下一个文件' }).click();
  const picker = frame.locator('.ql-tracks select');
  await picker.locator('option').nth(1).waitFor({ state: 'attached' });
  assert.deepEqual(await picker.locator('option').allTextContents(), ['不合并音轨', 'sound.m4s']);
  assert.ok(!tracks.includes('/file/sound.m4s'));
  await picker.selectOption({ label: 'sound.m4s' });
  const video = frame.locator('video.preview-video');
  await frame.getByRole('button', { name: '组合播放' }).click();
  await page.waitForFunction(() => {
    const doc = document.querySelector('.ql-frame').contentDocument;
    return doc.querySelector('video')?.currentTime > .15 && doc.querySelector('audio')?.currentTime > .15;
  });
  await frame.getByRole('button', { name: '重新同步' }).click();
  await frame.getByText('已组合', { exact: false }).waitFor();
  await video.evaluate(el => { el.pause(); el.currentTime = 2; el.playbackRate = 1.25; });
  await page.waitForFunction(() => {
    const audio = document.querySelector('.ql-frame').contentDocument.querySelector('audio');
    return audio.paused && Math.abs(audio.currentTime - 2) < .1 && audio.playbackRate === 1.25;
  });
  assert.ok(!tracks.includes('/file/denied.m4s'));
  await video.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await frame.locator('video, audio').count(), 0);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(origin + '/preview.html?file=tall.svg&title=tall.svg');
  await page.locator('.ql-inline-zoom').waitFor();
  await fits(page.locator('.preview-image'));
  await page.goto(origin + '/preview.html?file=safe.srt&title=safe.srt');
  assert.equal(await page.locator('.ql-cues p span').textContent(), '00:00:01,000');
  assert.equal(await page.locator('.ql-cues i').count(), 0);
  await page.getByRole('button', { name: '查看源码' }).click();
  assert.equal(await page.locator('.text-view').textContent(), files.get('safe.srt'));

  await page.goto(origin + '/preview.html?file=raw.m4s&title=raw.m4s');
  await page.getByRole('button', { name: '补充初始化段' }).waitFor();
  assert.ok(await page.locator('#downloadBtn').isVisible());
  const opened = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '补充初始化段' }).click();
  await (await opened).setFiles({ name: 'init.mp4', mimeType: 'video/mp4', buffer: movie.subarray(0, split) });
  await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 64);
  const released = await page.evaluate(async () => {
    const url = document.querySelector('video').src;
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    return url.startsWith('blob:') && await fetch(url).then(() => false, () => true);
  });
  assert.equal(released, true);
  assert.deepEqual(errors, []);
});

test('ordinary single-file share keeps the browser download and an in-page option in More', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const bytes = Buffer.alloc(8 * 1024 * 1024, 0x5a);
  bytes[bytes.length - 1] = 0x42;
  const { server, origin, requests } = await serveFixtures(bytes);
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const width of [1280, 390]) await t.test(String(width), async t => {
    const touch = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: touch });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + '/share.html?s=ordinary-menu');
    const actions = page.locator('.single-actions');
    const primary = actions.getByRole('button', { name: '下载文件', exact: true });
    await primary.waitFor();
    assert.deepEqual(await actions.getByRole('button').allTextContents().then(items => items.map(s => s.trim())),
      ['下载文件', '预览']);
    const checkDownload = async (activate, methods) => {
      const before = requests.length;
      const [download] = await Promise.all([page.waitForEvent('download'), activate()]);
      assert.equal(download.suggestedFilename(), 'ordinary.bin');
      assert.ok((await readFile(await download.path())).equals(bytes));
      assert.deepEqual(requests.slice(before).map(req => req.method), methods);
    };
    await checkDownload(() => touch ? primary.tap() : primary.press('Enter'), ['GET']);
    const more = page.getByRole('button', { name: '更多选项' });
    const option = page.getByRole('menuitem', { name: '在网页中下载' });
    if (touch) await more.tap();
    else {
      await more.press('Enter');
      await page.keyboard.press('Tab');
      assert.ok(await option.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Escape');
      assert.ok(await more.evaluate(el => el === document.activeElement));
      await more.press('Enter');
      await page.keyboard.press('Tab');
    }
    const bounds = await option.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    // Hold the local probe just long enough to observe the real page-owned controls.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/file/ordinary.bin*', async route => {
      if (route.request().method() === 'HEAD') await held;
      await route.continue();
    });
    await checkDownload(async () => {
      try {
        if (touch) await option.tap(); else await page.keyboard.press('Enter');
        await page.getByRole('button', { name: '暂停', exact: true }).waitFor();
        assert.ok(await page.getByRole('button', { name: '取消', exact: true }).isVisible());
        assert.equal(await more.getAttribute('aria-expanded'), 'false');
        assert.ok(await more.evaluate(el => el === document.activeElement && !el.disabled));
        assert.ok(await primary.isDisabled());
        await more.press('Enter');
        await page.getByRole('menuitem', { name: '复制链接' }).waitFor();
        assert.equal(await option.count(), 0, 'do not offer a second job while the first is active');
        await page.keyboard.press('Escape');
      } finally { release(); }
    }, ['HEAD', 'GET']);
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.ok(await more.evaluate(el => el === document.activeElement));

    await page.goto(origin + '/share.html?s=small');
    await primary.waitFor();
    await more.click();
    await page.getByRole('menuitem', { name: '复制链接' }).waitFor();
    assert.equal(await option.count(), 0, 'a small ordinary share must not gain a managed-download option');
  });
});


test('ordinary in-page share download shows offline waits and resumes the selected file', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const bytes = Buffer.alloc(8 * 1024 * 1024, 0x31);
  const { server, origin, requests } = await serveFixtures(bytes);
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
  t.after(() => page.close());
  page.setDefaultTimeout(7000);
  await page.addInitScript(() => {
    window.fixtureOnline = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => window.fixtureOnline });
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin + '/share.html?s=ordinary-menu');
  await page.getByRole('button', { name: '下载文件', exact: true }).waitFor();
  const connection = online => page.evaluate(value => {
    window.fixtureOnline = value;
    window.dispatchEvent(new Event(value ? 'online' : 'offline'));
  }, online);
  const start = async () => {
    await page.getByRole('button', { name: '更多选项' }).tap();
    await page.getByRole('menuitem', { name: '在网页中下载' }).tap();
  };
  const card = page.locator('.share-transfer-wrap'), detail = card.locator('.kv-transfer-card__detail');
  await connection(false);
  await start();
  await detail.waitFor();
  assert.match(await detail.innerText(), /等待网络恢复.*0%/);
  assert.deepEqual(requests, []);
  await card.getByRole('button', { name: '暂停', exact: true }).tap();
  assert.match(await detail.innerText(), /已暂停/);
  await card.getByRole('button', { name: '继续', exact: true }).tap();
  assert.match(await detail.innerText(), /等待网络恢复/);
  await card.getByRole('button', { name: '取消', exact: true }).tap();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(requests, []);
  await start();
  await detail.waitFor();
  assert.match(await detail.innerText(), /等待网络恢复/);

  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/file/ordinary.bin*', async route => {
    if (route.request().method() === 'HEAD') await held;
    await route.continue();
  });
  try {
    await connection(true);
    await page.getByText(/正在准备下载.*0%/).waitFor();
    const download = page.waitForEvent('download');
    release();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'ordinary.bin');
    assert.ok((await readFile(await file.path())).equals(bytes));
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(requests.map(req => req.method), ['HEAD', 'GET']);
  } finally { release(); }
});


test('share download controls respect the existing saving and cancellation contract', {
  skip: !enabled && 'Set KVAULT_PREVIEW_BROWSER=1 or KVAULT_PLAYWRIGHT_MODULE to run Chromium',
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const bytes = Buffer.alloc(8 * 1024 * 1024, 0x31);
  bytes[bytes.length - 1] = 0x42;
  const { server, origin, requests } = await serveFixtures(bytes);
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

  for (const mode of ['native-close-success', 'native-close-failure', 'cancellable-saving-progress']) await t.test(mode, async t => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    // Exercise the real picker path using a stale large listing and an 8 MiB
    // confirmed HEAD/GET to keep this fixture bounded. No actual user file is written.
    await page.route('**/api/share-info?*', route => route.fulfill({ json: {
      fileName: 'ordinary.bin', fileUrl: '/file/ordinary.bin', fileSize: 300 * 1024 * 1024,
      telegramChunked: false,
    } }));
    await page.addInitScript(size => {
      const bytes = new Uint8Array(size);
      const stats = window.fixtureWriter = { picked: 0, written: 0, truncated: null, closed: 0, aborted: 0 };
      window.fixtureBytesMatch = () => bytes.every((value, i) => value === (i === bytes.length - 1 ? 0x42 : 0x31));
      Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => {
        stats.picked++;
        return { async createWritable() { return {
          async write({ position, data }) {
            const part = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
            bytes.set(part, position); stats.written += part.byteLength;
          },
          async truncate(size) { stats.truncated = size; },
          close() {
            stats.closed++;
            return new Promise((resolve, reject) => { window.fixtureClose = fail => fail ? reject(Error('synthetic close failure')) : resolve(); });
          },
          async abort() { stats.aborted++; },
        }; } };
      } });
    }, bytes.length);
    const downloads = [];
    page.on('download', file => downloads.push(file));
    await page.goto(origin + '/share.html?s=ordinary-menu');
    await page.getByRole('button', { name: '下载文件', exact: true }).waitFor();

    if (mode === 'cancellable-saving-progress') {
      // UI-only contract fixture for the engine's existing OPFS saving
      // progress. The native-close modes above/below use the real downloader.
      await page.evaluate(size => {
        window.fixtureControls = { paused: 0, cancelled: 0 };
        window.KVault.scheduleDownload = input => {
          input.onPrepare(size);
          return new Promise(resolve => {
            input.onJob({
              pause() { window.fixtureControls.paused++; },
              resume() { window.fixtureControls.paused++; },
              cancel() { window.fixtureControls.cancelled++; input.onSettled(); resolve({ kind: 'cancelled' }); },
            });
            input.onProgress({ status: 'saving', loaded: size, total: size, percent: 99, canCancel: true });
          });
        };
      }, bytes.length);
    }

    const before = requests.length;
    await page.getByRole('button', { name: '更多选项' }).tap();
    await page.getByRole('menuitem', { name: '在网页中下载' }).tap();
    if (mode !== 'cancellable-saving-progress') await page.waitForFunction(() => typeof window.fixtureClose === 'function');
    const card = page.locator('.share-transfer-wrap'), detail = card.locator('.kv-transfer-card__detail');
    const pause = card.getByRole('button', { name: '暂停', exact: true });
    const cancel = card.getByRole('button', { name: '取消', exact: true });
    await detail.waitFor();
    assert.match(await detail.innerText(), /正在保存/);
    assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuenow'), '99');
    assert.equal(await pause.isDisabled(), true, 'saving cannot be paused');
    const cancellable = mode === 'cancellable-saving-progress';
    assert.equal(await cancel.isEnabled(), cancellable);
    // Programmatically dispatched old control events must also respect the guard.
    await pause.dispatchEvent('click');
    assert.equal(await pause.count(), 1);
    assert.match(await detail.innerText(), /正在保存/);
    if (cancellable) {
      await cancel.tap();
      await card.waitFor({ state: 'detached' });
      assert.deepEqual(await page.evaluate(() => window.fixtureControls), { paused: 0, cancelled: 1 });
      assert.deepEqual(requests.slice(before), []);
    } else {
      await cancel.dispatchEvent('click');
      assert.equal(await page.evaluate(() => window.fixtureWriter.aborted), 0);
      assert.deepEqual(await page.evaluate(() => window.fixtureWriter),
        { picked: 1, written: bytes.length, truncated: bytes.length, closed: 1, aborted: 0 });
      assert.equal(await page.evaluate(() => window.fixtureBytesMatch()), true);
      assert.deepEqual(requests.slice(before).map(req => req.method), ['HEAD', 'GET']);
      assert.equal(await card.count(), 1, 'keep the task active until the writer reports closure');
      assert.equal(await page.getByText('下载完成', { exact: true }).count(), 0, 'no completion notice before close');
      const failed = mode === 'native-close-failure';
      await page.evaluate(fail => window.fixtureClose(fail), failed);
      await card.waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => window.fixtureWriter.aborted), failed ? 1 : 0);
      await page.getByText(failed ? 'synthetic close failure' : '下载完成', { exact: true }).waitFor();
      assert.deepEqual(requests.slice(before).map(req => req.method), ['HEAD', 'GET']);
      assert.equal(downloads.length, 0, 'native writing does not start a second browser attachment');
    }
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

    const verifySingleStyles = async () => {
      const scope = page.locator('.single-actions');
      await scope.waitFor();
      const checked = await scope.evaluate(scope => {
        const buttons = [...scope.querySelectorAll('button.btn')];
        const conditional = '.share-card .single-actions .btn:not(.btn--primary):not(.btn--ghost)';
        const current = '.share-card .single-actions .share-action--secondary';
        const ruleList = [...document.querySelectorAll('style')].flatMap(el => [...el.sheet.cssRules]);
        const normal = ruleList.find(r => r.selectorText === current);
        const hover = ruleList.find(r => r.selectorText === current + ':hover:not(:disabled)');
        if (!normal || !hover) throw Error('missing share-specific single-file secondary styles');
        const membership = buttons.map(el => [el.matches(conditional), el.matches(current)]);
        const snapshot = () => buttons.map(el => {
          const s = getComputedStyle(el);
          return [s.backgroundColor,s.borderTopColor,s.color,s.opacity,s.cursor,s.borderRadius,s.width,s.height];
        });
        const bounds = scope.getBoundingClientRect();
        const fits = scope.scrollWidth <= scope.clientWidth + 1 && buttons.every(el => {
          const box=el.getBoundingClientRect();
          return box.width>0 && box.height>0 && box.left>=bounds.left-1 && box.right<=bounds.right+1;
        });
        const actual = snapshot();
        let previous;
        try {
          normal.selectorText = conditional; hover.selectorText = conditional + ':hover:not(:disabled)';
          previous = snapshot();
        } finally {
          normal.selectorText = current; hover.selectorText = current + ':hover:not(:disabled)';
        }
        return {membership,actual,previous,fits};
      });
      assert.ok(checked.membership.some(([secondary]) => secondary));
      assert.ok(checked.membership.some(([secondary]) => !secondary));
      assert.ok(checked.membership.every(([before,after]) => before === after));
      assert.deepEqual(checked.actual,checked.previous,'the current single-file scoped variant retains the intended secondary paint and geometry');
      assert.ok(checked.actual.filter((_,i)=>checked.membership[i][0]).every(style=>style[0]==='rgba(0, 0, 0, 0)'),
        'single-file secondary buttons retain the new transparent style');
      assert.ok(checked.fits,'the single-file action area must not overflow');
      await scope.getByRole('button',{name:'下载文件',exact:true}).waitFor();
      await scope.getByRole('button',{name:'预览',exact:true}).waitFor();
    };
    const verifyShareHead = async expected => {
      const head=page.locator('.share-head');
      await head.waitFor();
      const facts=await head.evaluate(el=>{
        const frame=el.getBoundingClientRect(), title=el.querySelector('.hero__name').getBoundingClientRect();
        const buttons=[...el.querySelectorAll('.share-head__acts > button.share-icon-btn')];
        const boxes=buttons.map(el=>el.getBoundingClientRect());
        return {labels:buttons.map(el=>el.getAttribute('aria-label')),
          fits:title.width>0 && boxes.every((b,i)=>b.width>=35 && b.height>=35 && b.left>=frame.left-1 && b.right<=frame.right+1 &&
            (i===0?title.right<=b.left+1:boxes[i-1].right<=b.left+1)),
          noOverflow:document.documentElement.scrollWidth<=innerWidth+1};
      });
      assert.deepEqual(facts.labels,expected);
      assert.ok(facts.fits&&facts.noOverflow,'the current one-line heading controls must fit without overlap');
    };

    await page.goto(origin + '/share.html?s=fixture');
    const pdf = await verifyIcon('.hero__thumb', 'pdf');
    await verifySingleStyles(); await verifyShareHead(['查看概览','更多选项']);
    await page.goto(origin + '/share.html?b=fixture');
    const folder = await verifyIcon('.hero__thumb', 'folder');
    await verifyShareHead(['查看概览','搜索文件','更多选项']);
    const archive = await verifyIcon('.blist', 'archive');
    const generic = await verifyIcon('.blist', 'file');
    await verifyIcon('.blist', 'image'); // Both the thumbnail and original failed.
    assert.equal(new Set([pdf, folder, archive, generic]).size, 4);
    await page.waitForFunction(() => document.querySelector('.blist img[alt="healthy.png"]')?.naturalWidth > 0);
    const more=page.locator('.share-head').getByRole('button',{name:'更多选项',exact:true});
    const menu=page.getByRole('menu',{name:'更多选项',exact:true});
    const views=menu.getByRole('group',{name:'视图切换',exact:true});
    await more.click(); await menu.waitFor();
    assert.equal(await more.getAttribute('aria-expanded'),'true');
    assert.equal(await views.getByRole('button',{name:'列表',exact:true}).getAttribute('aria-pressed'),'true');
    assert.equal(await views.getByRole('button',{name:'网格',exact:true}).getAttribute('aria-pressed'),'false');
    const menuBox=await menu.boundingBox();
    assert.ok(menuBox && menuBox.width>0 && menuBox.x>=-1 && menuBox.x+menuBox.width<=width+1);
    await views.getByRole('button',{name:'网格',exact:true}).click();
    await menu.waitFor({state:'hidden'});
    assert.equal(await more.getAttribute('aria-expanded'),'false');
    await verifyIcon('.bgrid', 'pdf');
    await verifyIcon('.bgrid', 'archive');
    await page.waitForFunction(() => document.querySelector('.bgrid img[alt="healthy.png"]')?.naturalWidth > 0);
    await more.click(); await menu.waitFor();
    assert.equal(await views.getByRole('button',{name:'网格',exact:true}).getAttribute('aria-pressed'),'true');
    assert.equal(await views.getByRole('button',{name:'列表',exact:true}).getAttribute('aria-pressed'),'false');
    await more.click(); await menu.waitFor({state:'hidden'});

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
  const item = (id, tag) => ({ id, tag, title: '作品' + id, kind: 'image', src: '/file/healthy.png?' + id,
    caption: [3, 4].includes(id) ? ('作品'+id+' 的长篇普通说明，包含场景与摄影记录。 ').repeat(80) : '' });
  const captionStates = [];
  const pageFocusStates=[];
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
    const more=page.locator('#more-work');
    await more.focus();await page.keyboard.press('Enter');
    await page.locator('#more-work').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#show-stat-works').textContent(), '04');
    assert.equal(await page.locator('#journal-grid [aria-haspopup="dialog"]:visible').count(), 2);
    assert.equal(await page.locator('#show-filter-bar [aria-pressed=true]').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const added=page.locator('#journal-grid').getByRole('button',{name:'放大 作品4',exact:true});
    await added.waitFor();
    const focused=await added.evaluate(el=>el===document.activeElement);
    const focusLabel=await page.evaluate(()=>document.activeElement===document.body?'BODY':
      document.activeElement?.getAttribute('aria-label')||document.activeElement?.textContent?.trim()||null);
    pageFocusStates.push(focused);
    console.log('ordinary Show pagination focus:',style,width,JSON.stringify({focused,focusLabel}));
    await cover.click();
    assert.equal(await page.locator('#lightbox-title').textContent(), '作品3');
    assert.equal(await page.locator('#lightbox-download').isVisible(), style === 'gallery');
    const description = page.locator('#show-lightbox .lightbox__text');
    const scrolled = await description.evaluate(el => {
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = max;
      return { max, top: el.scrollTop };
    });
    assert.ok(scrolled.max > 0 && scrolled.top > 0, 'the first long caption must actually be scrolled');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#lightbox-title').textContent(), '作品4');
    const switched = await description.evaluate(el => ({
      max: el.scrollHeight - el.clientHeight,
      top: el.scrollTop,
      first: el.querySelector('p').textContent.slice(0,3),
    }));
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
    console.log('Show caption switching:',style,width,JSON.stringify({scrolled,switched}));
    assert.ok(switched.max > 0 && switched.first === '作品4');
    captionStates.push(switched.top);
  }
  assert.deepEqual(captionStates,[0,0,0],'a new work starts its own caption at the top');
  assert.deepEqual(pageFocusStates,[true,true,true],'keyboard paging must focus the first newly visible work in the current tag');
});
