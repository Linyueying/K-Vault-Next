import { readUploadAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay, setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';

test('upload console uses shared XHR and only finalizes after out-of-order R2 receipts', async () => {
  const partSize=5*1024*1024;
  const size=partSize*2+7;
  const sent=new Map();
  const checkpoints=[];
  let methods,finalized=0,initializations=0;
  const connection=new EventTarget();
  const ctx=Object.assign(connection,{
    location:{search:''},document:{hidden:false},navigator:{onLine:true},Date,URL,URLSearchParams,crypto,performance,AbortController,FormData,TypeError,Error,Blob,
    setInterval,clearInterval,setTimeout,clearTimeout,requestAnimationFrame:fn=>fn(),
    KVault:{errorMessage:(_, fallback)=>fallback},
    Vue:{reactive:x=>x,markRaw:x=>x},
    fetch:async(url,options)=>{
      const action=url.split('/').at(-1);
      const body=JSON.parse(options.body);
      assert.equal(body.uploadId,'known-r2');
      if(action==='init'){
        initializations++;
        return Response.json({uploadId:'known-r2',chunkSize:partSize,totalChunks:3,uploadedChunks:[0],parts:[{partNumber:1,etag:'fixture1'}]});
      }
      assert.equal(action,'complete');
      assert.deepEqual(body.parts.map(p=>[p.partNumber,p.etag]),[[1,'fixture1'],[2,'fixture2'],[3,'fixture3']]);
      finalized++;
      return Response.json({src:'/file/uploaded'});
    },
    XMLHttpRequest:class{
      upload={}; headers=new Headers();
      open(method,url){
        assert.equal(method,'POST');this.path=new URL(url);assert.equal(this.path.pathname,'/api/chunked-upload/chunk');
        this.index=+this.path.searchParams.get('chunkIndex');
      }
      setRequestHeader(k,v){this.headers.set(k,v);}
      getResponseHeader(){return null;}
      send(body){
        assert.equal(this.headers.get('content-type'),'application/octet-stream');
        assert.equal(this.withCredentials,true);
        assert.ok([1,2].includes(this.index));
        assert.equal(body.size,this.index===1?partSize:7);
        assert.ok(!sent.has(this.index));
        sent.set(this.index,this);
        this.upload.onprogress({lengthComputable:true,loaded:body.size,total:body.size});
      }
      ack(){
        this.status=200;this.responseText=JSON.stringify({success:true,partNumber:this.index+1,etag:'fixture'+(this.index+1)});
        this.onload();
      }
      abort(){this.onabort?.();}
    },
  });
  ctx.window=ctx;
  runInNewContext(readUploadAppSource({ engine: true }),ctx);
  methods = ctx.KVaultUploadConsole.methods;
  const app=Object.assign({},methods,{
    baseURL:'https://vault.example',folderPath:'',uploadingFiles:[],uploadedFiles:[],uploadConfig:{},uploadEpoch:0,
    concurrencyForPool:()=>1,getUploadLimit:()=>({supportsChunkUpload:true,directThreshold:partSize}),
    resolveChunkSizeForMode:()=>partSize,buildShareOptions:()=>null,applyShareResult(){},addToHistory(){},submitThumbnail(){},
    writeResumeState(){checkpoints.push(Array.from(item.chunkDone));},clearResumeState(){},scheduleQueueCleanup(){},
  });
  const file=new File([new Uint8Array(size)],'fixture.bin');
  const item=app.createUploadTask(file,'r2');
  Object.assign(item,{fileId:'legacy-file-id',uploadId:'known-r2',chunkSize:partSize});
  app.uploadingFiles.push(item);
  const task=app.drainUploadScheduler();
  for(let i=0;i<100&&sent.size<2;i++) await delay(5);
  assert.deepEqual([...sent.keys()],[1,2]);
  await delay(150);
  assert.deepEqual(Array.from(item.chunkDone),[0]);
  assert.equal(item.uploadedBytes,size);
  assert.equal(item.progress,99);
  assert.equal(finalized,0);
  sent.get(2).ack();
  await delay(20);
  assert.deepEqual(Array.from(item.chunkDone),[0,2]);
  assert.equal(finalized,0);
  sent.get(1).ack();
  await task;
  assert.equal(item.status,'success');
  assert.equal(item.progress,100);
  assert.equal(item.uploadedBytes,size);
  assert.equal(item.activeXhrs.size,0);
  assert.equal(initializations,1);
  assert.equal(finalized,1);
  assert.deepEqual(checkpoints,[[0],[0,2],[0,2,1],[0,2,1]], 'last checkpoint is persisted before calling complete');
});

for (const scenario of ['resume', 'index without receipt', 'range fallback', 'wrong receipt', 'Telegram pacing']) {
  test('URL transfer shared planner: ' + scenario, async t => {
    const telegram = scenario === 'Telegram pacing';
    if (telegram) t.mock.timers.enable({apis:['Date','setTimeout']});
    const chunkSize = 5 * 1024 * 1024;
    const size = 2 * chunkSize + 7;
    const probe = { size, chunkSize, totalChunks: 3, storage: telegram ? 'telegram' : 'r2', finalUrl: 'https://source.example/file', validator: '"stable-etag"' };
    const task = { url: probe.finalUrl };
    const chunks = [], prepares = [];
    let aborts = 0, done = 0, methods, nextSendAt = 0;
    const ctx = {
      location: { search: '' }, document: { hidden: false }, URLSearchParams,
      Date, crypto, AbortController, DOMException, setTimeout, clearTimeout, performance:{now:()=>Date.now()},
      Vue: { reactive: value => value, markRaw: value => value },
      async fetch(url, options) {
        const action = url.split('/').at(-1);
        const body = JSON.parse(options.body);
        if (action === 'init') {
          assert.equal(body.rangeSource.validator, probe.validator);
          return Response.json({ uploadId: 'range-fixture', chunkSize, totalChunks: 3,
            ...(scenario === 'index without receipt' ? { uploadedChunks: [0] } : {}),
            ...(scenario === 'resume' ? { uploadedChunks: [0], parts: [{ partNumber: 1, etag: 'part-1' }] } : {}),
          });
        }
        if (action === 'prepare') {
          assert.equal(telegram,true);
          prepares.push(body.chunkIndex);
          if (body.chunkIndex === 1 && Date.now() < nextSendAt) {
            return Response.json({state:'wait', retryAfterMs:nextSendAt - Date.now(), reason:'channel'});
          }
          return Response.json({state:'send', ticket:'fixture-' + body.chunkIndex, validForMs:15_000});
        }
        if (action === 'url-chunk') {
          if (telegram) assert.equal(options.headers['X-Upload-Permit'],'fixture-' + body.chunkIndex);
          chunks.push(body.chunkIndex);
          if (scenario === 'range fallback') return Response.json({ code: 'RANGE_NOT_SUPPORTED' }, { status: 422 });
          if (scenario === 'wrong receipt') return Response.json({ success: true, etag: 'wrong', partNumber: 999 });
          assert.equal(body.validator, probe.validator);
          if (telegram && body.chunkIndex === 0) {
            nextSendAt = Date.now() + 1200;
            t.mock.timers.tick(800); // receipt transit consumes part of the server's old hint
          }
          return Response.json({ success: true, partNumber: body.chunkIndex + 1,
            etag: 'part-' + (body.chunkIndex + 1), size: body.chunkIndex === 2 ? 7 : chunkSize,
            ...(telegram && body.chunkIndex === 0 ? {nextPrepareWaitMs:1200} : {}),
          });
        }
        assert.equal(action, 'complete');
        assert.deepEqual(body.parts.map(part => part.partNumber), [1, 2, 3]);
        assert.equal(task.uploadedBytes, size);
        return Response.json({ src: '/file/range-fixture' });
      },
    };
    ctx.window = ctx;
    runInNewContext(readUploadAppSource({ engine: true }), ctx);
    methods = ctx.KVaultUploadConsole.methods;
    const app = Object.assign({}, methods, {
      baseURL: 'https://vault.example',
      computeUrlRangeFileId: async () => 'source-fixture',
      abortUrlChunkSession: async id => { assert.equal(id, 'range-fixture'); aborts++; return 'canceled'; },
      applyUrlTaskSuccess: () => { done++; },
    });
    const run = app.runRangeChunkedUrlTask(task, probe, new AbortController());
    if (telegram) {
      await flush();
      assert.deepEqual(prepares,[0,1]);
      assert.deepEqual(chunks,[0]);
      t.mock.timers.tick(399);
      await flush();
      assert.deepEqual(prepares,[0,1]);
      assert.deepEqual(chunks,[0]);
      t.mock.timers.tick(1);
      assert.equal((await run).done,true);
      assert.deepEqual(prepares,[0,1,1,2]);
      assert.deepEqual(chunks,[0,1,2]);
      assert.equal(done,1);
    } else if (scenario === 'wrong receipt') {
      await assert.rejects(run, /云端回执与分片不匹配/);
      assert.equal(task.uploadedBytes, 0);
      assert.equal(done, 0);
    } else {
      const result = await run;
      if (scenario === 'range fallback') {
        assert.equal(result.fallbackSingle, true);
        assert.equal(aborts, 1);
        assert.equal(done, 0);
      } else {
        assert.equal(result.done, true);
        assert.deepEqual(chunks.sort(), scenario === 'index without receipt' ? [0, 1, 2] : [1, 2]);
        assert.equal(aborts, 0);
        assert.equal(done, 1);
      }
    }
  });
}

const readSource = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

// Keep previously issued folder links/bookmarks working even though the
// admin Files button now uploads in place.
function legacyFolderUploadLink(folderPath) {
  return '/upload?' + new URLSearchParams({ folder: folderPath });
}

async function uploadDirectoryFixture(href, authenticated, handlers = {}, center = null, workspace = null) {
  let options;
  const calls = [];
  const location = new URL(href, 'https://vault.example');
  const preferences = new Map([
    ['storageMode', 'r2'],
    ['uploadFolderPath:telegram', 'old-telegram'],
    ['uploadFolderPath:r2', 'old-r2'],
  ]);
  const ctx = {
    location, document: { location }, URL, URLSearchParams, performance, AbortController, TextDecoder, setTimeout, clearTimeout,
    localStorage: { getItem: key => preferences.get(key) ?? null, setItem: (key, value) => preferences.set(key, value) },
    Vue: { reactive: value => value },
    KVaultTransferRecords: { idPattern: /^retry-fixture$/, read: () => ({ folderPath: 'retry-original' }) },
    async fetch(path, init) {
      calls.push(path);
      if (Object.hasOwn(handlers, path)) return handlers[path](init);
      if (path === '/api/auth/check?upload=1') {
        return Response.json({ authenticated, authRequired: true, guestUpload: { enabled: true } });
      }
      assert.equal(path, '/api/status');
      return Response.json({ r2: { connected: true }, guestUpload: { enabled: true } });
    },
  };
  if (workspace) {
    ctx.KVaultWorkspace = workspace;
    ctx.Event = Event;
    ctx.dispatchEvent = () => true;
  }
  if (center) {
    // Real Vue dependency tracking and microtask batching, without a browser or network.
    const vendor = {};
    runInNewContext(await readSource('assets/vendor/vue.runtime.global.prod.js'), vendor);
    Object.assign(ctx.Vue, { reactive: vendor.Vue.reactive, watch: vendor.Vue.watch });
    ctx.KVaultTransferCenter = center;
    ctx.KVaultTransferRecords = center.legacy;
  }
  ctx.window = ctx;
  runInNewContext(readUploadAppSource({ engine: true }), ctx);
  options = ctx.KVaultUploadConsole;
  const app = ctx.Vue.reactive(Object.assign(options.data(), options.methods, { showToast() {}, pulseNodeSettle() {} }));
  await app.checkAuth();
  return { app, calls, options, preferences };
}

test('upload dialogs retain independent queues, FIFO results, and selection-aware Markdown links', async () => {
  const { app, options } = await uploadDirectoryFixture('/upload', true);
  assert.notEqual(app.dlgQueue, options.data().dlgQueue);
  Object.assign(app, { $nextTick: fn => fn(), $refs: {} });
  const first = app.promptDialog('rename'), second = app.confirmDanger('delete');
  assert.equal(app.dlg.mode, 'prompt');
  app.dlg.value = ' draft '; app.dlgConfirm();
  assert.equal(await first, 'draft'); assert.equal(app.dlg.tone, 'danger');
  app.dlgDismiss(); assert.equal(await second, false); assert.equal(app.dlg.visible, false);
  Object.assign(app, { linkFormat: 'markdown', getDisplayName: f => f.name, getCleanFileUrl: f => f.url,
    uploadedFiles: [{ name: 'draft [1]', url: '/file/(a)', selected: true }, { name: 'other', url: '/file/b' }] });
  assert.equal(app.getBatchLinks(), String.raw`![draft \[1\]](/file/%28a%29)`);
});

test('file queue preserves paused checkpoints and distinguishes restart from completion', async () => {
  const { app } = await uploadDirectoryFixture('/upload', true);
  const saved = new Map(), aborted = [], cleared = [];
  Object.assign(app, {
    writeResumeState(id, state) { saved.set(id, structuredClone(state)); },
    clearResumeState(id) { cleared.push(id); saved.delete(id); },
    abortServerUpload(id) { aborted.push(id); return 'canceled'; },
    restartUploadNow() {}, requestUploadScheduling() {}, addToHistory() {}, submitThumbnail() {},
  });
  const item = app.createUploadTask({ name: 'parts.bin', size: 13 }, 'telegram');
  const hint = { uploadId: 'original', chunkIndex: 1, attemptId: 'attempt', allowSending: true };
  Object.assign(item, { fileId: 'fingerprint', uploadId: 'original', chunkSize: 5, _abortedTelegramAttempt: hint });
  saved.set(item.fileId, 'from in-flight send');
  app.pauseUpload(item);
  assert.equal(saved.get(item.fileId), 'from in-flight send', 'a pause without receipts must not overwrite a mid-send checkpoint');

  app.retryUpload(item);
  item.chunkDone = [0];
  item.parts = [{ partNumber: 1, etag: 'part-1' }];
  app.pauseUpload(item);
  const checkpoint = { uploadId: 'original', chunkSize: 5, size: 13, fileName: 'parts.bin', mode: 'telegram' };
  assert.deepEqual(saved.get(item.fileId), { ...checkpoint, abortedAttempt: hint });
  app.retryUpload(item);
  assert.equal(item.uploadId, 'original');
  assert.deepEqual(item.chunkDone, [0]);
  assert.deepEqual(item.parts, [{ partNumber: 1, etag: 'part-1' }]);
  item._abortedTelegramAttempt = { ...hint, uploadId: 'stale' };
  app.pauseUpload(item);
  assert.deepEqual(saved.get(item.fileId), checkpoint, 'an attempt from a different session must not be resumed');

  await app.retryUpload(item, true);
  assert.deepEqual(aborted, ['original']);
  assert.deepEqual(cleared, ['fingerprint']);
  assert.equal(item.uploadId, null);
  assert.equal(item.chunkSize, 5, 'restart retains the previous chunk size');
  assert.deepEqual(Array.from(item.chunkDone), []);
  assert.equal(item.parts, null);
  assert.ok(!('_abortedTelegramAttempt' in item));

  Object.assign(item, { uploadId: 'new', chunkDone: [0, 1, 2] });
  assert.throws(() => app.acceptFileUpload(item, {}, 'telegram', 'chunked'), /未返回文件地址/);
  assert.equal(item.uploadId, 'new', 'a missing completion receipt does not discard the session');
  assert.deepEqual(cleared, ['fingerprint']);
  app.acceptFileUpload(item, { src: '/file/accepted' }, 'telegram', 'chunked');
  assert.deepEqual(structuredClone(item.virtualChunk), { chunkSize: 5, totalChunks: 3 });
  assert.equal(item.uploadId, null);
  assert.equal(item.chunkSize, 0, 'completion clears the size only after the page has retained its display value');
  assert.deepEqual(Array.from(item.chunkDone), []);
  assert.equal(item.uploadedBytes, 13);
  assert.deepEqual(cleared, ['fingerprint', 'fingerprint']);
  assert.deepEqual(aborted, ['original'], 'an accepted session is never aborted');
});

for (const folderPath of ['', '项目A/课件 #2 + & 50%?/资料']) {
  test('legacy upload folder link selects its directory, including ' + (folderPath || 'explicit root'), async () => {
    const href = legacyFolderUploadLink(folderPath);
    const url = new URL(href, 'https://vault.example');
    assert.equal(url.pathname, '/upload');
    assert.deepEqual([...url.searchParams], [['folder', folderPath]]);
    assert.equal(url.hash, '');
    const { app, calls, preferences } = await uploadDirectoryFixture(href, true);
    assert.deepEqual(calls, ['/api/auth/check?upload=1', '/api/status']);
    assert.equal(app.storageMode, 'r2');
    assert.equal(app.folderPath, folderPath);
    assert.equal(app.createUploadTask({ name: 'file.txt', size: 1 }, 'r2').folderPath, folderPath);
    app.setStorageMode('telegram');
    assert.equal(app.folderPath, folderPath);
    assert.equal(preferences.get('uploadFolderPath:r2'), 'old-r2');
    assert.equal(preferences.get('uploadFolderPath:telegram'), 'old-telegram');
    app.selectUploadFolder('manual');
    app.setStorageMode('r2');
    assert.equal(app.folderPath, 'old-r2');
    app.setStorageMode('telegram');
    assert.equal(app.folderPath, 'manual');
  });
}

test('a directory link with expired auth preserves its same-site login return and never falls back to guest upload', async () => {
  const folder = '测试 & 资料/#';
  const href = legacyFolderUploadLink(folder);
  const { app, options, calls } = await uploadDirectoryFixture(href, false);
  assert.deepEqual(calls, ['/api/auth/check?upload=1']);
  assert.equal(app.guestBlocked, true);
  assert.equal(app.guardUploadAllowed(), false);
  assert.equal(app.authChecking, false);
  const login = new URL(options.computed.loginUrl.call(app), 'https://vault.example');
  const source = await readSource('login.html');
  let returned;
  const logic = source.slice(source.indexOf('    function safeRedirectPath'), source.indexOf('    function togglePassword'));
  runInNewContext(logic + '\nredirectToTarget();', { URL, URLSearchParams, window: {
    location: { origin: login.origin, search: login.search, replace: url => { returned = url; } },
  } });
  assert.equal(returned, href);
  assert.equal(new URL(returned, login.origin).searchParams.get('folder'), folder);
});

test('normal and retry uploads preserve their original folder behavior; malformed hints are ignored', async () => {
  for (const suffix of ['', '?folder=one&folder=two', '?folder=wrong%2F..%2Froot', '?folder=unsafe%00name']) {
    const { app } = await uploadDirectoryFixture('/upload' + suffix, true);
    assert.equal(app.folderPath, 'old-r2');
    assert.equal(app.useUploadFolderHint, false);
  }
  const { app: retry } = await uploadDirectoryFixture('/upload?folder=ignored&retry=retry-fixture', true);
  assert.equal(retry.transferRetryRecord.folderPath, 'retry-original');
  assert.equal(retry.useUploadFolderHint, false);
  const { app: guest } = await uploadDirectoryFixture('/upload', false);
  assert.equal(guest.guestBlocked, false);
});

test('an immediately resumed URL task waits for the aborted request to release its slot', async () => {
  const { app } = await uploadDirectoryFixture('/upload', true);
  const task = { id: 'queued-url', url: 'https://source.example/file', requestedStorage: 'r2',
    rangeChunked: true, probeMeta: { storage: 'r2', rangeChunked: true }, phase: 'queued' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const controllers = [];
  Object.assign(app, {
    urlTasks: [task], urlMaxConcurrency: 1, ensureUrlTicker() {}, stopUrlTicker() {},
    async runRangeChunkedUrlTask(row, probe, controller) {
      controllers.push(controller);
      if (controllers.length === 1) await gate;
      controller.signal.throwIfAborted();
      row.phase = 'done';
      return { done: true };
    },
  });
  const drain = app.pumpUrlQueue();
  assert.equal(controllers.length, 1);
  app.pauseUrlTask(task);
  app.resumeUrlTask(task);
  assert.equal(controllers[0].signal.aborted, true);
  assert.equal(task.phase, 'queued');
  assert.equal(controllers.length, 1);
  release();
  await drain;
  assert.equal(controllers.length, 2);
  assert.equal(task.phase, 'done');
  assert.equal(app._urlAborts.size, 0);
});

test('bulk file actions leave an ambiguous provider write for individual review', async () => {
  const { app } = await uploadDirectoryFixture('/upload', true);
  app.restartUploadNow = () => {};
  app.requestUploadScheduling = () => {};
  const item = app.createUploadTask({ name: 'ambiguous.bin', size: 20 }, 'telegram');
  app.uploadingFiles.push(item);
  app.handleUploadError(item, Object.assign(new Error('check storage'), { code: 'UPLOAD_RESULT_UNKNOWN' }), item.runToken);
  await app.pauseAllUploads();
  await app.retryAllFailed();
  assert.equal(item.status, 'error');
  assert.equal(item.statusText, '上传结果待确认');
  assert.equal(item.outcomeUnknown, true);
  assert.equal(app.pickNextUploadTask(new Set()), undefined);
});

test('a URL transfer stream with no final receipt cannot be bulk replayed', async () => {
  const { app, calls } = await uploadDirectoryFixture('/upload', true, {
    'https://vault.example/api/upload-from-url': () => new Response('{"type":"phase","phase":"saving"}\n',
      { headers: { 'Content-Type': 'application/x-ndjson' } }),
  });
  const task = { id: 'unconfirmed-url', url: 'https://source.example/check', requestedStorage: 'webdav',
    phase: 'queued' };
  Object.assign(app, { urlTasks: [task], urlMaxConcurrency: 1, ensureUrlTicker() {}, stopUrlTicker() {} });
  await app.pumpUrlQueue();
  assert.equal(task.phase, 'failed');
  assert.equal(task.outcomeUnknown, true, JSON.stringify({ message: task.message, calls }));
  app.retryAllFailedUrlTasks();
  assert.equal(task.phase, 'failed');
  assert.equal(task.retryable, false);
  assert.equal(calls.filter(url => url === 'https://vault.example/api/upload-from-url').length, 1);
});

test('URL hint uses the reported limit and does not invent Range eligibility', async () => {
  const { app, options } = await uploadDirectoryFixture('/upload', true);
  app.storageLabel = mode => mode;
  app.formatSize = bytes => bytes + ' B';
  const hint = () => options.computed.urlTransferLimitHint.call(app);
  app.storageMode = 'telegram';
  assert.match(hint(), /以源站预检为准/);
  app.uploadLimits = { telegram: { urlMaxBytes: 180 * 1024 * 1024, supportsRangeUpload: false } };
  assert.match(hint(), /188743680 B/);
  assert.doesNotMatch(hint(), /Range/);
  app.uploadLimits.telegram = { urlMaxBytes: 2147483648, supportsRangeUpload: true };
  assert.match(hint(), /2147483648 B.*Range/);
  app.guestUploadConfig = { maxFileSize: 1024 };
  assert.match(hint(), /访客限 1024 B/);
  assert.doesNotMatch(hint(), /Range/);
});

test('a cancellation pending finalization preserves file, original ID and complete manifest', async () => {
  const { app } = await uploadDirectoryFixture('/upload', true);
  const saved = new Map(), cleared = [];
  const pending = {uploadId: 'original', parts: [{partNumber: 1, etag: 'write-receipt'}]};
  const item = app.createUploadTask({name: 'parts.bin', size: 13}, 'r2');
  Object.assign(item, {fileId: 'fingerprint', uploadId: 'original', chunkSize: 5, pendingComplete: pending});
  app.uploadingFiles = [item];
  Object.assign(app, {
    readResumeState(id) { return saved.get(id); },
    writeResumeState(id, state) { saved.set(id, structuredClone(state)); },
    clearResumeState(id) { cleared.push(id); },
    abortServerUpload: async () => 'unknown', restartUploadNow() {}, requestUploadScheduling() {},
  });
  await app.cancelUpload(item);
  assert.equal(app.uploadingFiles[0], item);
  assert.equal(item.outcomeUnknown, true);
  assert.equal(item.uploadId, 'original');
  assert.deepEqual(saved.get('fingerprint').pendingComplete, pending);
  await app.retryUpload(item, true);
  assert.equal(item.uploadId, 'original', 'restart button reconciles original instead of uploading again');
  assert.deepEqual(cleared, []);
});

test('URL completing task rechecks original init with resumeOnly and never refetches any part', async () => {
  const uploadId = 'old-id', url = 'https://origin.example/file', fileId = 'stable-url-id';
  const parts = [{partNumber: 1, etag: 'stored-etag', size: 9}];
  const probe = {size: 9, chunkSize: 9, totalChunks: 1, storage:'r2', finalUrl:url};
  const calls = []; let methods;
  const ctx = {
    location:{search:''}, document:{hidden:false}, URLSearchParams, Date, crypto, AbortController, DOMException, setTimeout, clearTimeout, performance,
    Vue:{reactive:v=>v,markRaw:v=>v},
    async fetch(path, opts) {
      const action = path.split('/').at(-1), body = JSON.parse(opts.body);
      calls.push(action); assert.equal(body.uploadId, uploadId);
      if (action === 'init') {
        assert.equal(body.resumeOnly, true);
        return Response.json({uploadId, chunkSize:9,totalChunks:1,parts:[]});
      }
      assert.equal(action, 'complete');
      assert.deepEqual(body.parts, parts);
      return Response.json({src:'/file/result'});
    },
  };
  ctx.window = ctx;
  runInNewContext(readUploadAppSource({ engine: true }),ctx);
  methods = ctx.KVaultUploadConsole.methods;
  const app=Object.assign({}, methods, {baseURL:'https://vault.example',computeUrlRangeFileId:async()=>fileId, applyUrlTaskSuccess(){}});
  const task={url,uploadId,pendingUrlComplete:{uploadId,fileId,chunkSize:9,parts}};
  await app.runRangeChunkedUrlTask(task,probe,new AbortController());
  assert.deepEqual(calls,['init','complete']);
});

test('init resumeOnly never allocates a new R2 multipart session for a missing, invalid or foreign original', async () => {
  const {onRequestPost} = await import('../functions/api/chunked-upload/init.js');
  const {r2CompletionKey} = await import('../functions/utils/chunk-state.js');
  const values = new Map(), receipts = new Map();
  const kv = {
    async get(k, opts) { const v=values.get(k); return opts?.type==='json' && v ? JSON.parse(v) : v ?? null; },
    async put(k,v) { values.set(k,v); }, async delete(k) { values.delete(k); },
    async getWithMetadata() { return {value:null,metadata:null}; }, async list() { return {keys:[]}; },
  };
  let created=0;
  const env={BASIC_USER:'owner-one',BASIC_PASS:'fixture',img_url:kv,
    R2_BUCKET:{async createMultipartUpload(){created++;return {uploadId:'provider-id'};},
      async get(key){return receipts.has(key) ? {json:async()=>receipts.get(key)} : null;}}};
  const base={uploadProtocol:2,fileName:'fixture.bin',fileSize:10,totalChunks:1,chunkSize:5*1024*1024,storageMode:'r2',fileId:'resume-only-fixture'};
  const post=(data, auth=env) => onRequestPost({env:auth,request:new Request('https://vault.test/api/chunked-upload/init',{
    method:'POST',headers:{Authorization:'Basic '+btoa(auth.BASIC_USER+':fixture')},body:JSON.stringify({...base,...data}),
  })});
  const fresh=await post({});
  assert.equal(fresh.status,200);
  const {uploadId}=await fresh.json();
  for(const [body, bindings] of [
    [{resumeOnly:true},env], [{resumeOnly:true,uploadId:'z'},env],
    [{resumeOnly:true,uploadId:'a'.repeat(32)},env],
    [{resumeOnly:true,resume:false,uploadId},env],
    [{resumeOnly:true,uploadId},{...env,BASIC_USER:'different-owner'}],
  ]) {
    const r=await post(body,bindings);
    assert.equal(r.status,409);
    assert.equal((await r.json()).code,'UPLOAD_RESULT_UNKNOWN');
  }
  // Unavailable is not the same as an authoritative miss. Never allocate a
  // replacement or treat a read outage as a completed/cancelled session.
  for (const get of [undefined, async () => { throw new Error('receipt read unavailable'); }]) {
    const res = await post({resumeOnly:true,uploadId}, {...env,R2_BUCKET:{...env.R2_BUCKET,get}});
    assert.equal(res.status,503);
    assert.equal((await res.json()).code,'R2_COMPLETE_RETRY');
    assert.equal(created,1);
  }
  const recorded = JSON.parse(values.get('upload:'+uploadId));
  values.set('share_slug:owned-alias', 'r2:original-key');
  const done={phase:'done',ownerId:recorded.ownerId,fileId:base.fileId,
    storageMode:'r2',folderPath:'',requestedFileName:base.fileName,expiresAt:Date.now()+100000,
    body:{src:'/file/r2:original-key',fileName:'renamed.bin',fileSize:base.fileSize}};
  receipts.set(r2CompletionKey(uploadId),done);
  values.set('upload-done:'+uploadId,JSON.stringify(done));
  const original = await post({resumeOnly:true, uploadId, recoverCompleted:true, shareOptions:{slug:'owned-alias'}});
  assert.equal(original.status,200);
  assert.equal((await original.json()).result.fileName,'renamed.bin');
  const unrelated = await post({resume:false, shareOptions:{slug:'owned-alias'}});
  assert.equal(unrelated.status,409,'fresh creation still enforces the alias');
  assert.equal((await unrelated.json()).code,'SLUG_CONFLICT');
  assert.equal(created,1);
});

test('stopping an already dispatched single URL write is not permission for individual or bulk replay', async () => {
  const {app}=await uploadDirectoryFixture('/upload',true);
  const task={id:'mirror', phase:'saving', singleDispatched:true};
  const controller=new AbortController();
  let requeues=0;
  Object.assign(app,{urlTasks:[task],_urlAborts:new Map([[task.id,controller]]),guardUploadAllowed:()=>true,
    requeueUrlTask(){requeues++;},pumpUrlQueue(){},stopUrlTicker(){},ensureUrlTicker(){}});
  await app.cancelUrlTask(task);
  assert.equal(controller.signal.aborted, true);
  assert.equal(task.outcomeUnknown, true);
  assert.equal(task.retryable,false);
  app.retryAllFailedUrlTasks();
  app.retryUrlTask(task);
  app.clearFinishedUrlTasks();
  assert.deepEqual([requeues,app.urlTasks.length],[0,1]);
});

function workbenchCenter() {
  const modes = [], attempts = [], legacy = new Map();
  return { modes, attempts, legacy: {
    read: id => legacy.get(id), save: row => { legacy.set(row.id,row); return true; },
    idPattern: /^[a-z0-9-]{12,64}$/, withLock: (_id, run) => run(true),
  }, setHistoryEnabled(value) { modes.push(value); }, begin(options) {
    assert.equal(modes.at(-1), true, 'no guest jobs or unverified history');
    const id = options.id || 'url-transfer-' + attempts.length;
    const state = { ...options, id }, events = [{...state}];
    attempts.push({state, events});
    const patch = change => { Object.assign(state,change); events.push({...state}); };
    return {id, update:patch, finish:patch};
  } };
}

test('authenticated workbench file admission, progress, pause and receipt share the legacy ID', async () => {
  const center = workbenchCenter();
  const { app } = await uploadDirectoryFixture('/upload',true,{},center);
  assert.deepEqual(center.modes, [false,true]);
  assert.equal(app.downloadRequest({name:'a',url:'https://fixture.invalid/file/a'}).trackTransfer,true);
  Object.assign(app, {
    guardUploadAllowed:()=>true, resolveStorageForFile:()=> 'r2', effectiveUploadLimit:()=>1000,
    requestUploadScheduling(){}, restartUploadNow(){}, scheduleQueueCleanup(){}, scanDeferredThumbs(){},
  });
  await app.processFiles([{name:'工作台.txt',size:50,lastModified:6}]);
  const [file] = app.uploadingFiles;
  const [{state}] = center.attempts;
  assert.equal(state.id,file.transferId);
  assert.equal(state.status,'queued');
  app.pauseUpload(file);
  await flush();
  assert.equal(state.status,'paused');
  app.resumeUpload(file);
  await flush();
  assert.equal(state.status,'queued');
  let ack;
  app.uploadOne = async (item,token) => {
    const context = app.buildFileUploadContext(item,token,()=>{});
    context.onCheckpoint(20);
    await new Promise(resolve => { ack = resolve; });
    context.onEnteringComplete(50, '正在确认','');
    await flush();
    assert.equal(state.status,'running');
    assert.ok(state.progress < 100);
  };
  const sending = app.runFileTask(file);
  await flush();
  assert.equal(state.status,'running');
  assert.equal(state.bytes,20);
  assert.equal(state.progress,40);
  ack();
  await sending;
  await flush();
  assert.equal(state.status,'done');
  assert.equal(state.progress,100);
  assert.equal(center.legacy.read(file.transferId).status,'success');
  assert.equal(center.attempts.length,1);
});

test('workbench records an uncertain file result without allowing blind legacy replay', async () => {
  const center = workbenchCenter();
  const { app } = await uploadDirectoryFixture('/upload',true,{},center);
  Object.assign(app, {
    guardUploadAllowed:()=>true, resolveStorageForFile:()=> 'r2', effectiveUploadLimit:()=>1000,
    requestUploadScheduling(){}, scanDeferredThumbs(){},
    uploadOne(){ throw Object.assign(new Error('private provider error SECRET'),{code:'UPLOAD_RESULT_UNKNOWN'}); },
  });
  const original = {name:'回执.txt',size:20,lastModified:11};
  await app.processFiles([original]);
  const [file] = app.uploadingFiles;
  await app.runFileTask(file);
  await flush();
  const [{state}] = center.attempts;
  assert.equal(state.status,'unknown');
  assert.doesNotMatch(JSON.stringify(state),/SECRET/);
  assert.equal(center.legacy.read(file.transferId).outcomeUnknown,true);
  app.uploadingFiles = [];
  app.transferRetryId = file.transferId;
  await app.selectTransferRetryFile({target:{files:[original], value:'x'}});
  assert.equal(app.uploadingFiles.length,0);
});

test('workbench URL stream reports bytes and proven completion without sharing signed URLs or private file keys', async () => {
  const center = workbenchCenter();
  const { app } = await uploadDirectoryFixture('/upload',true,{},center);
  Object.assign(app, {ensureUrlTicker(){},pumpUrlQueue(){},buildShareOptions:()=>({password:'SECRET'}),addToHistory(){},applyShareResult(){}});
  app.enqueueUrlItems([{url:'https://private.invalid/object/secret-key?signature=SECRET',referer:'https://ref.invalid/SECRET'}]);
  const task = app.urlTasks[0];
  const [{state,events}] = center.attempts;
  assert.equal(state.status,'queued');
  assert.equal(state.name,'URL 转存');
  const event = {type:'progress', phase:'transferring', fileName:'https://private.invalid/blob?token=SECRET',
    receivedBytes:5, totalBytes:20 };
  await app.readUrlTransfer(new Response(JSON.stringify(event)+'\n'+JSON.stringify({type:'result',status:200,data:[]})+'\n',
    {headers:{'Content-Type':'application/x-ndjson'}}),task);
  await flush();
  assert.equal(state.status,'running');
  assert.equal(state.bytes,5);
  assert.equal(state.progress,25);
  app.applyUrlTaskSuccess(task,{src:'/file/secret-key',size:20},'r2');
  await flush();
  assert.equal(state.status,'done');
  assert.doesNotMatch(JSON.stringify(events),/private\.invalid|secret-key|SECRET|signed/i);
});

test('removing a URL row settles its original transfer-center record before detaching its watcher', async () => {
  const center = workbenchCenter();
  const { app } = await uploadDirectoryFixture('/upload', true, {}, center);
  Object.assign(app, {ensureUrlTicker(){}, pumpUrlQueue(){}, buildShareOptions:()=>null});
  for (const dispatched of [false, true]) {
    app.enqueueUrlItems([{url:'https://source.invalid/file.txt'}]);
    const task = app.urlTasks[0], {state, events} = center.attempts.at(-1);
    task.singleDispatched = dispatched;
    await app.removeUrlTask(task);
    assert.equal(state.id, task.transferId);
    assert.equal(state.status, dispatched ? 'unknown' : 'cancelled');
    assert.equal(app.urlTasks.length, 0);
    assert.equal(app.urlTransfer, null);
    const count = events.length;
    task.phase = 'done'; // a late update must not overwrite the terminal record
    await flush();
    assert.equal(events.length, count);
  }
});

test('guest uploads and guest URL tasks never get published to the admin center', async () => {
  const center = workbenchCenter();
  const { app } = await uploadDirectoryFixture('/upload',false,{},center);
  assert.equal(center.modes.includes(true),false);
  Object.assign(app,{guardUploadAllowed:()=>true,resolveStorageForFile:()=> 'r2',effectiveUploadLimit:()=>1000,
    requestUploadScheduling(){},scanDeferredThumbs(){},ensureUrlTicker(){},pumpUrlQueue(){},buildShareOptions:()=>null});
  await app.processFiles([{name:'guest-private.txt',size:5}]);
  app.enqueueUrlItems([{url:'https://private.invalid/guest'}]);
  assert.equal(app.uploadingFiles.length,1);
  assert.equal(app.urlTasks.length,1);
  assert.equal(center.attempts.length,0);
  assert.equal(app.downloadRequest({name:'a',url:'https://fixture.invalid/file/a'}).trackTransfer,false);
});

test('a persistent upload route keeps admitted file and retry policy separate for every owner', async () => {
  const center = workbenchCenter(), gate = Promise.withResolvers();
  const ctx = {returnHref: () => '/admin/files?q=latest', activeView:()=>'upload'};
  const {app, options} = await uploadDirectoryFixture('/upload?from=files&folder=one', true, {}, center, ctx);
  Object.assign(app,{requestUploadScheduling(){},fetchUploadFolders(){}});
  const original = new File(['abc'], 'normal.txt', {lastModified:42});
  await app.processFiles([original]);
  const first = app.uploadingFiles[0], retryId = 'private-retry-record';
  center.legacy.save({id:retryId, status:'failed',name:'retry.bin',size:4,lastModified:100,mode:'r2',folderPath:'two',uploadId:'original-session',fileId:'sha256-sample-v1-known'});
  const shift = href => options.watch.routeHref.call(app,href,'/upload');
  shift('/upload?retry='+retryId);
  await app._uploadAuthRun;
  assert.equal(app.transferRetryId,retryId);
  assert.equal(app.transferRetryRecord.folderPath,'two');
  assert.equal(app.uploadingFiles.length,1);
  assert.equal(first.folderPath,'one');
  assert.equal(options.computed.retryQueue.call(app).length,0,'unrelated running files do not block selecting a failed transfer');
  assert.equal(app.buildFileUploadContext(first,0,()=>{}).disableResumeLookup,false);
  assert.ok(!center.modes.includes(false),'rechecking upload identity in the workspace does not discard admin task ownership');
  const file = new File(['abcd'],'retry.bin',{lastModified:100});
  app.computeFileId = () => gate.promise;
  const obsolete = app.selectTransferRetryFile({target:{files:[file],value:'x'}});
  shift('/upload?folder=three');
  await app._uploadAuthRun;
  gate.resolve('sha256-sample-v1-known');
  await obsolete;
  assert.equal(app.uploadingFiles.length,1,'a digest arriving after its retry route changed never submits');
  assert.equal(app.createUploadTask(file,'r2').folderPath,'three');
  shift('/upload?retry='+retryId);
  await app._uploadAuthRun;
  await app.selectTransferRetryFile({target:{files:[file],value:'x'}});
  const retried = options.computed.retryQueue.call(app)[0];
  assert.equal(retried.folderPath,'two');
  assert.equal(retried.uploadId,'original-session');
  shift('/upload?folder=four');
  await app._uploadAuthRun;
  assert.equal(app.buildFileUploadContext(retried,0,()=>{}).disableResumeLookup,true);
  assert.equal(first.folderPath,'one');
});

test('a stale identity response or an expired workspace owner never grants a guest access to cached task history', async () => {
  const center=workbenchCenter(), first=Promise.withResolvers();
  let sequence=0, role=true;
  const {app,options} = await uploadDirectoryFixture('/upload?folder=before',true,{
    '/api/auth/check?upload=1':()=>{
      if (++sequence === 2) return first.promise;
      return Response.json({authenticated:role,authRequired:true,guestUpload:{enabled:true}});
    },
  },center,{activeView:()=>'upload'});
  Object.assign(app,{requestUploadScheduling(){},fetchUploadFolders(){}});
  const change = href => options.watch.routeHref.call(app,href,'/upload');
  change('/upload?folder=pending');
  assert.equal(app.authChecking,true);
  change('/upload?folder=latest');
  first.resolve(Response.json({authenticated:false,authRequired:true,guestUpload:{enabled:true}}));
  await app._uploadAuthRun;
  assert.equal(app.folderPath,'latest');
  assert.equal(app.isAuthenticated,true);
  assert.equal(app.workspaceSessionExpired,false);
  role=false;
  change('/upload?retry=private-retry-record');
  await app._uploadAuthRun;
  assert.equal(app.workspaceSessionExpired,true);
  assert.equal(app.transferRetryRecord,null);
  assert.equal(app.pickNextUploadTask(new Set()),null);
  assert.equal(app.guardUploadAllowed(),false);
  assert.equal(app.historyScope,'');
  assert.deepEqual(Array.from(app.uploadFolders),[]);
});

test('an unrelated view error after a confirmed file or URL receipt cannot turn publication into a retry', async () => {
  let notifications=0;
  const {app}=await uploadDirectoryFixture('/upload',true,{},workbenchCenter(),{
    filePublished(){ ++notifications; throw Error('file list no longer mounted'); },
  });
  Object.assign(app,{addToHistory(){},applyShareResult(){},submitThumbnail(){}});
  const file=new File(['abc'],'one.txt');
  const item=app.createUploadTask(file,'r2');
  app.acceptFileUpload(item,{src:'/file/one'},'r2','direct');
  const task={id:'url-one',phase:'saving',totalBytes:4};
  app.applyUrlTaskSuccess(task,{src:'/file/two',fileName:'two.txt'},'r2');
  assert.equal(task.phase,'done');
  assert.equal(app.uploadedFiles.length,2);
  assert.equal(notifications,2);
});
