import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay, setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';

test('upload console uses shared XHR and only finalizes after out-of-order R2 receipts', async () => {
  const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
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
    Vue:{reactive:x=>x,markRaw:x=>x,createApp(opts){methods=opts.methods;return {mount(){}}}},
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
  runInNewContext(await read('assets/js/upload-engine.js'),ctx);
  runInNewContext(await read('assets/js/index.js'),ctx);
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
  assert.deepEqual(checkpoints,[[0],[0,2],[0,2,1]]);
});

for (const scenario of ['resume', 'index without receipt', 'range fallback', 'wrong receipt', 'Telegram pacing']) {
  test('URL transfer shared planner: ' + scenario, async t => {
    const telegram = scenario === 'Telegram pacing';
    if (telegram) t.mock.timers.enable({apis:['Date','setTimeout']});
    const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
    const chunkSize = 5 * 1024 * 1024;
    const size = 2 * chunkSize + 7;
    const probe = { size, chunkSize, totalChunks: 3, storage: telegram ? 'telegram' : 'r2', finalUrl: 'https://source.example/file', validator: '"stable-etag"' };
    const task = { url: probe.finalUrl };
    const chunks = [], prepares = [];
    let aborts = 0, done = 0, methods, nextSendAt = 0;
    const ctx = {
      location: { search: '' }, document: { hidden: false }, URLSearchParams,
      Date, crypto, AbortController, DOMException, setTimeout, clearTimeout, performance:{now:()=>Date.now()},
      Vue: { reactive: value => value, markRaw: value => value, createApp(opts) { methods = opts.methods; return { mount() {} }; } },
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
    runInNewContext(await read('assets/js/upload-engine.js'), ctx);
    runInNewContext(await read('assets/js/index.js'), ctx);
    const app = Object.assign({}, methods, {
      baseURL: 'https://vault.example',
      computeUrlRangeFileId: async () => 'source-fixture',
      abortUrlChunkSession: async id => { assert.equal(id, 'range-fixture'); aborts++; },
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

async function uploadDirectoryFixture(href, authenticated, handlers = {}) {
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
    Vue: { reactive: value => value, createApp(value) { options = value; return { mount() {} }; } },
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
  ctx.window = ctx;
  runInNewContext(await readSource('assets/js/upload-engine.js'), ctx);
  runInNewContext(await readSource('assets/js/index.js'), ctx);
  const app = Object.assign(options.data(), options.methods, { showToast() {}, pulseNodeSettle() {} });
  await app.checkAuth();
  return { app, calls, options, preferences };
}

test('file queue preserves paused checkpoints and distinguishes restart from completion', async () => {
  const { app } = await uploadDirectoryFixture('/upload', true);
  const saved = new Map(), aborted = [], cleared = [];
  Object.assign(app, {
    writeResumeState(id, state) { saved.set(id, structuredClone(state)); },
    clearResumeState(id) { cleared.push(id); saved.delete(id); },
    abortServerUpload(id) { aborted.push(id); },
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

  app.retryUpload(item, true);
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
