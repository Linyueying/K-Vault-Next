// Required by the PR's Chromium job. Only loopback traffic is permitted. The
// page and Pages handlers are real; KV, D1 and the R2 binding are test doubles.
// The first attempt writes part 0 and leaves its other XHRs awaiting a reply.
import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { onRequestGet as authCheck } from '../functions/api/auth/check.js';
import { onRequest as listFiles } from '../functions/api/manage/list.js';
import { onRequestPost as init } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as chunk } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as complete } from '../functions/api/chunked-upload/complete.js';
import { installFixedLengthStream, makeMigratedEnv, ROOT } from './test-utils.mjs';

const MiB = 1024 * 1024;
const hash = buf => createHash('sha256').update(buf).digest('hex');
const browserTest = { skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 90_000 };
const types = {'.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css',
  '.svg':'image/svg+xml', '.woff2':'font/woff2'};
const routes = { '/api/auth/check': authCheck, '/api/manage/list': listFiles, '/api/chunked-upload/init': init,
  '/api/chunked-upload/chunk': chunk, '/api/chunked-upload/complete': complete,
  '/api/manage/upload/init': init, '/api/manage/upload/chunk': chunk, '/api/manage/upload/complete': complete };

function memoryKv() {
  const data = new Map();
  return {
    async get(k, opts) {
      const value = data.get(k)?.value ?? null;
      return value && (opts === 'json' || opts?.type === 'json') ? JSON.parse(value) : value;
    },
    async getWithMetadata(k) { return data.get(k) || {value:null, metadata:null}; },
    async put(k, value, opts) { data.set(k, {value, metadata:opts?.metadata ?? null}); },
    async delete(k) { data.delete(k); },
    async list({prefix = ''} = {}) {
      return {keys:[...data.keys()].filter(k => k.startsWith(prefix)).map(name => ({name})), list_complete:true};
    },
  };
}

async function workbench(t, mobile, names, folders = []) {
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,
    args:['--no-sandbox','--disable-dev-shm-usage']});
  const directory = await mkdtemp(join(tmpdir(),'kvault-upload-browser-'));
  const db = makeMigratedEnv(), files = new Map(), sessions = new Map(), objects = new Map();
  const calls = new Map(), errors = [], background = [];
  let server;
  t.after(async () => {
    try {
      await browser.close();
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      await Promise.all(background);
    } finally {
      db._db.close();
      await rm(directory, {recursive:true,force:true});
    }
  });

  for (const [index, name] of names.entries()) {
    // Persist a real file: Chrome must see the same lastModified after reload.
    const bytes = Buffer.alloc(20 * MiB + 37, index + 3);
    for (let i = 0; i < bytes.length; i += MiB) bytes[i] = i / MiB;
    await writeFile(join(directory, name), bytes);
    files.set(name, {name, bytes, inits:[], writes:[], held:Promise.withResolvers(), completed:0, chunks:[]});
  }

  installFixedLengthStream();
  const env = {...db, BASIC_USER:'fixture', BASIC_PASS:'fixture', img_url:memoryKv(), R2_BUCKET:{
    async createMultipartUpload(key, options) {
      const file = files.get(decodeURIComponent(options.customMetadata.fileName));
      const uploadId = options.customMetadata.uploadId;
      sessions.set(uploadId, {file, key, parts:new Map()});
      return {uploadId};
    },
    resumeMultipartUpload(key, id) {
      const {file, parts} = sessions.get(id);
      return {
        async uploadPart(partNumber, body) {
          const bytes = Buffer.from(await new Response(body).arrayBuffer());
          const etag = hash(bytes);
          parts.set(partNumber, {etag, size:bytes.length});
          file.writes.push(partNumber);
          return {partNumber, etag};
        },
        async complete(manifest) {
          let offset = 0;
          for (const [index, {partNumber, etag}] of manifest.entries()) {
            const part = parts.get(partNumber);
            assert.equal(partNumber, index + 1);
            assert.equal(part.etag, etag);
            assert.equal(etag, hash(file.bytes.subarray(offset, offset + part.size)));
            offset += part.size;
          }
          assert.equal(offset, file.bytes.length);
          file.completed++;
          const obj = {key, size:offset, etag:'fixture-final'};
          objects.set(key, obj);
          return obj;
        },
      };
    },
    async head(key) { return objects.get(key) ?? null; },
    async get(key) { return objects.get(key) ?? null; },
    async put(key, body) { objects.set(key, {key, json:async () => JSON.parse(body)}); },
    async list({prefix}) { return {objects:[...objects.values()].filter(obj => obj.key.startsWith(prefix)), truncated:false}; },
  }};

  let origin;
  async function serve(req, res) {
    const u = new URL(req.url, origin);
    const handler = Object.hasOwn(routes, u.pathname) && routes[u.pathname];
    if (handler) {
      let body;
      if (handler === chunk) {
        const id = u.searchParams.get('uploadId'), index = Number(u.searchParams.get('chunkIndex'));
        const file = sessions.get(id).file;
        file.chunks.push({generation:file.inits.length, index});
        if (file.inits.length === 1 && index !== 0) {
          req.resume(); // Transmitted bytes are not an acknowledgement.
          file.held.resolve();
          return; // the UI must cancel this XHR to make progress
        }
        body = Readable.toWeb(req);
      } else if (req.method === 'POST') {
        body = await new Response(Readable.toWeb(req)).text();
        if (handler === init) {
          const input = JSON.parse(body), file = files.get(input.fileName);
          file.inits.push(input);
        }
      }
      const request = new Request(u, {method:req.method, headers:req.headers, body, duplex:'half'});
      const response = await handler({request, env, waitUntil:p => background.push(Promise.resolve(p))});
      const payload = Buffer.from(await response.arrayBuffer());
      if (!response.ok) errors.push(u.pathname + ' ' + response.status + ' ' + payload.toString());
      calls.set(handler,(calls.get(handler) || 0) + 1);
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(payload);
    } else if (req.method === 'GET' && (u.pathname === '/upload.html' || u.pathname === '/admin/files' || u.pathname.startsWith('/assets/'))) {
      const path = workspaceFixtureFile(u.pathname);
      const body = historicDocumentBytes(path) ?? await readFile(join(ROOT, path)).catch(() => null);
      res.writeHead(body ? 200 : 404, {'Content-Type':types[extname(path)] || 'application/octet-stream'}).end(body);
    } else if (req.method === 'POST' && u.pathname === '/api/upload-metrics') {
      req.resume(); res.writeHead(204).end();
    } else {
      if (req.method !== 'GET') errors.push('Unexpected ' + req.method + ' ' + u.pathname);
      res.writeHead(['/api/manage/folders','/api/status'].includes(u.pathname) ? 200 : 404, {'Content-Type':'application/json'})
        .end(JSON.stringify({folders: u.pathname === '/api/manage/folders' ? folders : []}));
    }
  }
  server = createServer((req,res) => serve(req,res).catch(error => {
    errors.push(String(error.stack || error));
    if (!res.headersSent) res.writeHead(500);
    res.end('fixture error');
  }));
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  const ctx = await browser.newContext({viewport:mobile ? {width:390,height:844} : {width:1280,height:840},
    isMobile:mobile, hasTouch:mobile, reducedMotion:'reduce',
    extraHTTPHeaders:{Authorization:'Basic ' + Buffer.from('fixture:fixture').toString('base64')}});
  // Don't send even fixture credentials off the loopback origin.
  await ctx.route(url => url.origin !== origin, route => route.abort());
  await ctx.addInitScript(() => {
    localStorage.setItem('storageMode','r2');
    localStorage.setItem('kvChunkLaunchSeen:v1','1');
  });
  async function open() {
    const page = await ctx.newPage();
    page.setDefaultTimeout(12_000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin + '/upload.html');
    await page.locator('.upload-zone .upload-destination').waitFor();
    return page;
  }
  async function choose(page,file) {
    const button = page.getByRole('button',{name:'选择文件',exact:true});
    const chooser = page.waitForEvent('filechooser');
    await button.click();
    await (await chooser).setFiles(join(directory,file.name));
  }
  async function start(page,file) {
    const receipt = page.waitForResponse(r => r.url().includes('/chunk?') &&
      new URL(r.url()).searchParams.get('chunkIndex') === '0' && r.ok());
    await choose(page,file);
    await Promise.all([receipt, file.held.promise]);
  }
  return {files:[...files.values()], open, choose, start, errors, sessions, calls};
}

const action = (page,label) => page.locator('.task').getByRole('button',{name:label,exact:true});
const result = (page,file) => page.locator('.row__title[title="' + file.name + '"]').waitFor();
const checkpoints = page => page.evaluate(() => Object.keys(localStorage).filter(key =>
  key.startsWith('chunkResume:')).map(key => JSON.parse(localStorage.getItem(key)).uploadId).sort());

function assertResumed(file, sessions) {
  const id = [...sessions].find(([,s]) => s.file === file)?.[0];
  assert.ok(id);
  assert.deepEqual(file.inits.map(r => r.uploadId ?? null), [null,id]);
  assert.equal(file.inits[0].fileId, file.inits[1].fileId);
  const indexes = Array.from({length:file.inits[0].totalChunks}, (_,i) => i);
  assert.ok(indexes.length > 1);
  assert.deepEqual(file.chunks.filter(e => e.generation === 2).map(e => e.index).sort((a,b) => a-b), indexes.slice(1));
  assert.deepEqual([...file.writes].sort((a,b) => a-b), indexes.map(i => i+1), 'confirmed bytes must not be uploaded twice');
  assert.equal(file.completed, 1);
}

test('upload browser: pause an in-flight file and immediately resume the same session', browserTest, async t => {
  const {files:[file], open, start, sessions, errors, calls} = await workbench(t,false,['pause.bin']);
  const page = await open();
  await start(page,file);
  await action(page,'暂停').click();
  assert.equal(file.completed,0);
  await action(page,'继续上传').click();
  await result(page,file);
  assertResumed(file,sessions);
  assert.deepEqual(await checkpoints(page),[]);
  assert.equal(calls.get(complete),1);
  await page.evaluate(() => {
    localStorage.setItem('adminFolderPath','old');
    localStorage.setItem('filter','favorites');
  });
  const [admin] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('link',{name:'在文件管理中查看',exact:true}).click(),
  ]);
  await admin.waitForFunction(() => document.activeElement?.dataset.entryKey?.startsWith('file:r2:') &&
    document.activeElement.textContent.includes('pause.bin'));
  assert.equal(new URL(admin.url()).pathname,'/admin/files');
  assert.equal(await admin.locator('[data-file-entry][aria-selected="true"]').count(),0);
  assert.equal(await page.evaluate(() => localStorage.getItem('filter')),'favorites');
  assert.match(page.url(), /upload\.html$/);
  await admin.close();
  assert.deepEqual(errors,[]);
});

test('upload browser: mobile refresh/reselect while another tab owns a different in-flight file', browserTest, async t => {
  const {files:[a,b], open, choose, start, sessions, calls, errors} = await workbench(t,true,['reselect.bin','other.bin']);
  const one = await open(), two = await open();
  await Promise.all([start(one,a), start(two,b)]);
  assert.equal(sessions.size,2);
  // A genuine mobile viewport: both actions must fit without horizontal panning.
  for (const page of [one,two]) {
    await action(page,'暂停').scrollIntoViewIfNeeded();
    const {x,width} = await action(page,'暂停').boundingBox();
    assert.ok(x >= 0 && x + width <= 390);
  }
  await action(one,'暂停').tap();
  await action(one,'继续上传').waitFor();
  await one.reload();
  await one.locator('.upload-zone .upload-destination').waitFor();
  assert.equal(await one.locator('.task').count(),0, 'reload cannot upload without a newly selected File');
  assert.deepEqual(await checkpoints(one),[...sessions.keys()].sort());
  assert.equal(a.inits.length,1);
  await choose(one,a);
  await result(one,a);
  assertResumed(a,sessions);
  assert.equal(b.completed,0);
  assert.equal(b.inits.length,1);
  const bId = [...sessions].find(([,s]) => s.file === b)[0];
  assert.deepEqual(await checkpoints(two),[bId], 'one tab may clear only its own checkpoint');
  await action(two,'暂停').tap();
  await action(two,'继续上传').tap();
  await result(two,b);
  assertResumed(b,sessions);
  assert.deepEqual(await checkpoints(one),[]);
  assert.equal(calls.get(complete),2);
  await one.close();
  const [admin] = await Promise.all([
    two.waitForEvent('popup'),
    two.getByRole('link',{name:'在文件管理中查看',exact:true}).tap(),
  ]);
  await admin.waitForFunction(() => document.activeElement?.dataset.entryKey?.startsWith('file:r2:') &&
    document.activeElement.textContent.includes('other.bin'));
  await admin.close();
  assert.deepEqual(errors,[]);
});

test('upload browser: batch results open their common destination without interrupting the workbench', browserTest, async t => {
  const {files, open, start, errors, sessions, calls} = await workbench(t,true,['batch-a.bin','batch-b.bin']);
  const page = await open();
  for (const file of files) {
    await start(page,file);
    const task = page.locator('.task').filter({
      has: page.locator('.task__name[title="' + file.name + '"]'),
    });
    const uploadId = [...sessions].find(([, session]) => session.file === file)?.[0];
    assert.ok(uploadId, 'the upload must have its own server session');
    assert.deepEqual(file.writes,[1], 'only the first part has a provider receipt');
    assert.equal(file.completed,0);
    await task.getByRole('button',{name:'暂停',exact:true}).tap();
    // The button event must actually pause this file, not just complete the
    // touch gesture. The original task/checkpoint must still be recoverable.
    await task.locator('.task__status[title="已暂停"]').waitFor();
    assert.deepEqual(await checkpoints(page),[uploadId]);
    assert.equal(file.inits.length,1);
    assert.equal(file.completed,0);
    const resume = task.getByRole('button',{name:'继续上传',exact:true});
    await resume.waitFor();
    await resume.tap();
    await result(page,file);
    assertResumed(file,sessions);
    assert.deepEqual(await checkpoints(page),[]);
    // This is a sequential batch fixture: the result row appears before the
    // success task's delayed removal. Observe that real removal before the
    // next file, otherwise the queue may reflow under its mobile pause tap.
    // The completed result must survive, as the destination check below
    // verifies. This fixture does not model overlapping cleanup and input.
    await task.waitFor({state:'detached'});
  }
  assert.equal(calls.get(complete),files.length);
  const link = page.getByRole('link',{name:'打开目标文件夹',exact:true});
  assert.match(await link.getAttribute('href'), /\?folder=$/);
  const [admin] = await Promise.all([page.waitForEvent('popup'), link.tap()]);
  await admin.locator('[data-file-entry]').filter({hasText:'batch-a.bin'}).waitFor();
  await admin.locator('[data-file-entry]').filter({hasText:'batch-b.bin'}).waitFor();
  assert.match(page.url(), /upload\.html$/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
  await admin.close();
  assert.deepEqual(errors,[]);
});

test('upload browser: a second tab finishes the same file and the paused tab replays that publication', browserTest, async t => {
  const {files:[file], open, choose, start, sessions, calls, errors} = await workbench(t,false,['shared.bin']);
  const one = await open(), two = await open();
  await start(one,file);
  await action(one,'暂停').click();
  await action(one,'继续上传').waitFor();
  await choose(two,file);
  await result(two,file);
  assertResumed(file,sessions);
  const published = page => page.locator('.row[data-ql-key]').getAttribute('data-ql-key');
  const expected = await published(two);
  assert.match(expected,/\/file\/r2:/);
  const before = file.chunks.length;
  await action(one,'继续上传').click();
  await result(one,file);
  assert.equal(file.inits.length,3);
  assert.equal(file.inits[2].uploadId, file.inits[1].uploadId);
  assert.equal(file.inits[2].recoverCompleted,true);
  assert.equal(file.chunks.length,before,'published file must not start new XHRs');
  assert.equal(sessions.size,1);
  assert.equal(file.completed,1);
  assert.equal(calls.get(complete),1);
  assert.equal(await published(one),expected);
  assert.deepEqual(errors,[]);
});

for (const mobile of [false, true]) {
  test('upload folder tree: recursive events reach workbench on ' + (mobile ? 'narrow' : 'desktop'),
    browserTest, async t => {
      const path = 'team/files/notes';
      const {open, errors} = await workbench(t, mobile, [], [{path, fileCount:3}]);
      const page = await open();
      const press = target => mobile ? target.tap() : target.click();
      const row = name => page.locator('.tree-panel .tree-row').filter({has:page.getByText(name,{exact:true})});
      const destination = page.locator('.upload-destination__folder strong');
      await press(page.locator('[data-dock-slot="1"]'));
      await press(page.getByRole('button',{name:'上传目录',exact:true}));
      await row('team').waitFor();
      assert.equal(await row('files').count(), 0);
      await press(row('team').locator('.tree-row__arrow'));
      await press(row('files').locator('.tree-row__arrow'));
      const leaf = row('notes');
      await leaf.waitFor();
      assert.equal(await leaf.locator('.tree-row__count').innerText(), '3 文件');
      assert.equal(await destination.textContent(), '根目录', 'expanding never selects a folder');

      if (!mobile) await leaf.hover();
      await press(leaf.getByTitle('重命名'));
      const rename = page.getByRole('alertdialog',{name:'重命名目录'});
      assert.equal(await rename.locator('input').inputValue(), path);
      await press(rename.getByRole('button',{name:'取消'}));
      await press(leaf.getByTitle('删除'));
      const remove = page.getByRole('alertdialog',{name:'删除目录'});
      assert.ok((await remove.innerText()).includes(path));
      await press(remove.getByRole('button',{name:'保留'}));
      await press(leaf.getByTitle('分享此目录'));
      const share = page.locator('.modal--dialog').filter({has:page.getByText('同时包含子目录中的文件',{exact:true})});
      assert.ok((await share.locator('.summary').innerText()).includes(path));
      await press(share.getByTitle('关闭'));
      assert.equal(await destination.textContent(), '根目录', 'action clicks do not bubble to select');

      await press(leaf.locator('.tree-row__name'));
      assert.equal(await destination.textContent(), path);
      assert.equal(await page.locator('.breadcrumb__item--current').textContent(), 'notes');
      assert.equal(await page.evaluate(() => localStorage.getItem('uploadFolderPath')), path);
      await press(row('files').locator('.tree-row__arrow'));
      await leaf.waitFor({state:'detached'});
      assert.equal(await destination.textContent(), path, 'collapsing preserves the selection');
      assert.deepEqual(errors, []);
    });
}

test('upload, Airdrop and collect render distinct file formats at desktop and phone widths', browserTest, async t => {
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,
    args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(() => browser.close());
  const origin = 'http://127.0.0.1:49397';
  const samples = [
    {name:'说明.PDF', mimeType:'application/octet-stream', family:'pdf'},
    {name:'备份.TAR.GZ', mimeType:'', family:'archive'},
    {name:'安卓客户端.APK', mimeType:'application/octet-stream', family:'apk'},
    {name:'下载文件', mimeType:'application/octet-stream', family:'file'},
  ];
  const inputs = samples.map(({name,mimeType}) => ({name,mimeType,buffer:Buffer.from('icon fixture')}));
  for (const width of [390, 1100]) {
    const page = await browser.newPage({viewport:{width,height:844}, hasTouch:width<400, reducedMotion:'reduce'});
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const receipt = Promise.withResolvers();
    let uploads = 0;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      if (path === '/api/auth/check') return route.fulfill({json:{
        authenticated:true, authRequired:true,
        airdrop:{enabled:true,nodes:[{key:'r2',label:'R2',maxBytes:MiB}]},
        uploadBootstrap:{version:1,status:200,storage:{
          telegram:{configured:false}, r2:{configured:true},
          uploadLimits:{r2:{maxBytes:192*MiB,directThreshold:20*MiB,supportsChunkUpload:true}},
        }},
      }});
      if (path === '/api/manage/folders') return route.fulfill({json:{folders:[]}});
      if (path === '/api/manage/list') return route.fulfill({json:{keys:samples.map(({name,mimeType},i) =>
        ({name:'r2:cloud-'+i, metadata:{fileName:name,fileType:mimeType,fileSize:32}}))}});
      if (path === '/api/airdrop/create') return route.fulfill({json:{ok:true,code:'123456',senderToken:'synthetic',
        expiresAt:Date.now()+120000}});
      if (path === '/api/airdrop/status') return route.fulfill({json:{ok:true,session:{status:'linked'}}});
      if (path === '/api/status') return route.fulfill({json:{r2:{configured:true}}});
      if (path === '/api/collect') return route.fulfill({json:{title:'示例文件收集',
        maxFileBytes:MiB, expiresAt:2000000000000}});
      if (path === '/upload' && route.request().method() === 'POST') {
        const index = uploads++;
        await receipt.promise;
        return route.fulfill({json:[{src:'/file/r2:types-' + index}]});
      }
      if (path === '/api/upload-metrics') return route.fulfill({status:204});
      if (path === '/upload.html' || path === '/collect.html' || path.startsWith('/assets/')) {
        const logical=workspaceFixtureFile(path);
        const body=historicDocumentBytes(logical) ?? await readFile(join(ROOT,logical)).catch(() => null);
        return route.fulfill({status:body ? 200 : 404, body:body ?? '',
          contentType:types[extname(path)] || 'application/octet-stream'});
      }
      return route.fulfill({status:404, json:{}});
    });
    async function assertIcons(rows) {
      for (const {name,family} of samples) {
        const icon = rows.filter({hasText:name}).locator('.kv-file-icon--' + family);
        await icon.waitFor();
        const glyph = await icon.evaluate(element => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return {mask:style.maskImage, width:rect.width};
        });
        assert.notEqual(glyph.mask,'none',name + ' has a painted icon');
        assert.ok(glyph.width > 0,name + ' has non-empty icon bounds');
      }
    }
    try {
      await page.addInitScript(() => {
        localStorage.setItem('storageMode','r2');
        localStorage.setItem('kvChunkLaunchSeen:v1','1');
      });
      await page.goto(origin+'/upload.html');
      await page.locator('.upload-zone .upload-destination').waitFor();
      const choose = page.getByRole('button',{name:'选择文件',exact:true});
      const [picker] = await Promise.all([page.waitForEvent('filechooser'),choose.click()]);
      await picker.setFiles(inputs);
      await assertIcons(page.locator('.task'));
      receipt.resolve();
      await assertIcons(page.locator('.list--card .row'));
      assert.equal(uploads,samples.length);
      await page.getByRole('button',{name:'隔空投送',exact:true}).click();
      await page.getByRole('button',{name:/发送.*创建连接/}).click();
      await page.getByRole('button',{name:'从云端选取',exact:true}).click();
      const cloudRows = page.locator('.ad-cloudwin__row');
      await assertIcons(cloudRows);
      for (const {name} of samples) await cloudRows.filter({hasText:name}).click();
      await page.getByRole('button',{name:'完成',exact:true}).click();
      await assertIcons(page.locator('.ad-files__list .ad-file'));
      await page.goto(origin+'/collect.html#'+'1'.repeat(64));
      const [collectPicker] = await Promise.all([page.waitForEvent('filechooser'),page.locator('#pick').click()]);
      await collectPicker.setFiles(inputs);
      await assertIcons(page.locator('#queue li'));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),true);
      assert.deepEqual(errors,[]);
    } finally {
      receipt.resolve();
      await page.close();
    }
  }
});
