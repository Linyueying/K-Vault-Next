import { readAdminOptions } from './test-utils.mjs';
import { readWorkspaceAssets, readWorkspaceTemplate } from './source-pages.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import vm from 'node:vm';

// Execute the shipped entrypoint methods and downloader with controlled DOM,
// network and file-system doubles. These are not physical Android device tests.
const source = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const coreSource = source('assets/js/app-core.js');
const downloadEngineSource = source('assets/js/download-engine.js');
const shareSource = source('share.html');
const homeSource = source('assets/js/index.js');
const directSource = source('assets/js/direct-download.js');
const BIG = 500 * 1024 * 1024;
const PASSWORD = 'test-only + & 密码';
const FILE = 'https://vault.test/file/telegram%3Asample.bin?b=test-bundle&password=' + encodeURIComponent(PASSWORD);
const ENTRIES = ['home', 'admin', 'share', 'direct'];
const tick = () => new Promise(setImmediate);

test('shared presentation uses distinct, safe file families', () => {
  const window = {};
  vm.runInNewContext(coreSource, { window });
  const cls = window.KVault.fileIconClass;
  assert.equal(cls('reports.zip', '', true), 'kv-file-icon kv-file-icon--folder');
  assert.equal(cls('reports.ZIP', 'application/octet-stream'), 'kv-file-icon kv-file-icon--archive');
  assert.equal(cls('说明.PDF'), 'kv-file-icon kv-file-icon--pdf');
  assert.equal(cls('无扩展名', 'application/pdf; charset=utf-8'), 'kv-file-icon kv-file-icon--pdf');
  assert.equal(cls('Android 客户端.APK', 'application/zip'), 'kv-file-icon kv-file-icon--apk');
  assert.equal(cls('安装包', ' Application/Vnd.Android.Package-Archive; charset=utf-8'), 'kv-file-icon kv-file-icon--apk');
  assert.equal(cls('安卓.apk', '', true), 'kv-file-icon kv-file-icon--folder');
  assert.equal(cls('安卓.apk.zip'), 'kv-file-icon kv-file-icon--archive');
  assert.equal(cls('unknown.__proto__'), 'kv-file-icon kv-file-icon--file');
  assert.equal(cls('"><img src=x>'), 'kv-file-icon kv-file-icon--file');
});

function section(text, first, last) {
  const start = text.indexOf(first), end = text.indexOf(last, start);
  assert.ok(start >= 0 && end > start, 'entrypoint section must exist: ' + first);
  return text.slice(start, end);
}

function makeWriter() {
  return {
    aborted: 0, closed: 0, writes: [],
    async write(value) { this.writes.push(value); },
    async truncate() {},
    async close() { this.closed++; },
    async abort() { this.aborted++; },
  };
}

function mount(entry, options = {}) {
  const size = options.size ?? BIG;
  const native = [], notices = [], prepared = [], jobs = [], missing = [], clipboard = [], inserted = [];
  const panel = { dataset: { fileSize: String(size) } };
  const elements = new Map();
  let document;
  const node = tag => ({
    tag, style: {}, dataset: {}, textContent: '', hidden: false, disabled: false,
    classList: { add() {} },
    replaceChildren(...children) { this.children = children; },
    attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    querySelector(selector) { return element('guide:' + selector); },
    addEventListener(_name, handler) { this.click = handler; },
    focus() { document.activeElement = this; },
    click() { native.push(this.href); },
    remove() {},
  });
  const element = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  document = {
    readyState: 'loading', addEventListener() {},
    body: { appendChild(child) { inserted.push(child); }, removeChild() {} },
    createElement: node,
    querySelector: () => panel,
    getElementById: element,
  };
  document.activeElement = document.body;
  element('file-name').textContent = 'sample.bin';
  const current = new URL(options.location || (entry === 'share' ? 'https://vault.test/share.html?s=sample' : FILE + '&dl=1&preview=1'));
  const window = {
    location: { href: current.href, origin: current.origin, search: current.search, assign: url => native.push(url) },
    addEventListener() {}, removeEventListener() {},
  };
  if (options.picker !== false) {
    window.showSaveFilePicker = options.picker || (async () => ({ createWritable: async () => makeWriter() }));
  }
  const navigator = {
    ...(options.canStage === false ? {} : { storage: { getDirectory() {} }, serviceWorker: {} }),
    userAgent: options.userAgent || '',
    clipboard: { async writeText(value) { clipboard.push(value); } },
  };
  const context = {
    window, document, navigator, URL, URLSearchParams, Blob, Response, ReadableStream, AbortController,
    setTimeout: options.guardTimer || ((callback, delay) => {
      const timer = setTimeout(callback, delay);
      if (delay === 60000 || delay === 1550) timer.unref();
      return timer;
    }), clearTimeout, setInterval, clearInterval,
    fetch: options.fetch || (() => assert.fail('unexpected network request')),
  };
  context.observePrepare = (run, args) => {
    prepared.push(args);
    return options.prepare ? options.prepare(...args) : run(...args);
  };
  context.observeEngine = (run, url, settings) => {
    jobs.push({ url, settings });
    if (options.download) return { cancel() {}, ...options.download(url, settings) };
    return run(url, { ...settings, autoSave: false, ...options.engine });
  };
  context.observeNotice = (...args) => notices.push(args);
  // Instrument only the download engine's boundaries via createScheduler, not
  // the scheduling function or each page's stub. Real web policy and HEAD/Range logic execute.
  const vmContext = vm.createContext(context);
  vm.runInContext(coreSource, vmContext);
  vm.runInContext(downloadEngineSource, vmContext);
  const kv = window.KVault;
  const engine = window.KVaultDownloadEngine;
  const basePrepare = engine.prepareResumableDownload;
  const baseDownload = engine.downloadResumable;
  const instrumented = engine.createScheduler({
    prepareResumableDownload: (...args) => context.observePrepare(basePrepare, args),
    downloadResumable: (url, opts) => context.observeEngine(baseDownload, url, opts),
    notify: context.observeNotice,
  });
  kv.showToast = context.observeNotice;
  kv.scheduleDownload = instrumented.scheduleDownload;
  context.KVault = kv;
  context.Vue = { markRaw: value => value };
  const methods = code => vm.runInNewContext('({' + code + '})', context);
  const file = { fileName: 'sample.bin', name: 'telegram:sample.bin', url: FILE, fileSize: size,
    telegramChunked: options.telegram !== false };
  let app, start;
  const ui = name => element('download-' + name);
  if (entry === 'home') {
    app = Object.assign(methods(section(homeSource, '      downloadRequest(', '      openPreview(')), {
      downloadProgress: { active: false },
      getCleanFileUrl: f => f.url, getDisplayName: f => f.fileName, showToast: kv.showToast,
      markHistoryAsMissing: url => missing.push(url),
      formatCountdownSec: value => String(value), formatSpeedWithEta: () => 'speed',
    });
    start = () => app.downloadFile(file);
  } else if (entry === 'admin') {
    app = Object.assign(readAdminOptions({ KVault: kv }).methods, {
      baseURL: 'https://vault.test', entryName: f => f.fileName, telegramDownload: null, showToast: kv.showToast,
    });
    start = () => app.downloadEntry(file);
  } else if (entry === 'share') {
    app = Object.assign(methods(
      section(shareSource, '      readShareTarget: function', '      // ---------- 拉取信息 ----------') +
      section(shareSource, '      fileStreamUrl: function', '      /**\n       * 缩略图地址') +
      section(shareSource, '      shareDownloadRequest: function', '      downloadAll: function') +
      section(shareSource, '      toast: function', '\n    }\n  });')
    ), {
      fastDl: { active: false, preparing: false, paused: false, controller: null },
      fastDlBatch: false,
      info: { ...file, fileUrl: FILE.split('&password=')[0], filePasswordRequired: true },
      passwordValue: PASSWORD,
    });
    const target = app.readShareTarget();
    app.shareId = target.value;
    app.isBundle = target.isBundle;
    start = () => options.legacyAccelerated
      ? kv.scheduleDownload({ ...app.shareDownloadRequest(app.info), accelerated: true })
      : app.downloadShareFile(app.info);
  } else {
    vm.runInNewContext(directSource, context);
    start = browser => ui(browser ? 'browser-save' : 'start').click();
  }
  return {
    app, kv, ui, native, notices, prepared, jobs, missing, panel, start, clipboard, inserted, navigator,
    run(script, variables) { return vm.runInNewContext(script, { ...context, ...variables }); },
    feedback() {
      return entry === 'direct'
        ? [ui('status').textContent, ui('detail').textContent, ui('feedback').hidden ? '' : ui('feedback-message').textContent].join(' ')
        : notices.at(-1)?.[0] || '';
    },
    browserAction() {
      return entry === 'direct'
        ? !ui('browser-save').hidden && !ui('browser-save').disabled ? () => start(true) : null
        : notices.at(-1)?.[2]?.action;
    },
    assertIdle() {
      if (entry === 'home') {
        assert.equal(app.downloadProgress.active, false);
      } else if (entry === 'admin') assert.equal(app.telegramDownload, null);
      else if (entry === 'share') {
        assert.equal(app.fastDl.preparing, false);
        assert.equal(app.fastDl.active, false);
        assert.equal(app.fastDl.paused, false);
        assert.equal(app.fastDl.controller, null);
      } else {
        assert.equal(ui('start').disabled, false);
        assert.equal(ui('cancel').hidden, true);
      }
    },
  };
}

function assertAuth(url, sourceName, native = false) {
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('password'), sourceName === 'admin' ? null : PASSWORD);
  assert.equal(parsed.searchParams.get('b'), sourceName === 'admin' ? null : 'test-bundle');
  assert.equal(parsed.searchParams.has('preview'), false);
  assert.equal(parsed.searchParams.get('downloadSource'), sourceName);
  if (native) assert.equal(parsed.searchParams.get('dl'), '1');
}

function telegramHead(size = 12) {
  return new Response(null, { headers: {
    'Content-Length': String(size), 'X-KVault-Storage': 'telegram-chunked',
    'X-KVault-Chunk-Size': '4', 'Accept-Ranges': 'bytes', ETag: '"test-v1"',
  } });
}

for (const entry of ENTRIES) {
  test(entry + ': save cancellation is visible and browser storage requires a separate action', async () => {
    let picked = 0;
    const h = mount(entry, {
      picker: async () => { picked++; throw new DOMException('picker closed', 'AbortError'); },
      download: () => ({ promise: Promise.resolve({ ok: true, size: BIG }) }),
    });
    const request = h.start();
    assert.equal(picked, 1, 'picker must open in the original click handler');
    await request;
    assert.match(h.feedback(), /未选择保存位置/);
    assert.equal(h.jobs.length, 0);
    assert.deepEqual(h.native, []);
    h.assertIdle();
    const retry = h.browserAction();
    assert.equal(typeof retry, 'function');
    await retry();
    assert.equal(picked, 1, 'explicit staging must skip the picker');
    assert.equal(h.prepared[1][4].useBrowserStorage, true);
    assert.equal(h.jobs.length, 1);
    assert.equal(h.jobs[0].settings.requireTelegramChunks, true);
    assertAuth(h.jobs[0].url, entry);
    h.assertIdle();
  });

  test(entry + ': unavailable staging does not offer a browser-save action after picker cancellation', async () => {
    const h = mount(entry, {
      canStage: false,
      picker: async () => { throw new DOMException('picker closed', 'AbortError'); },
    });
    await h.start();
    assert.match(h.feedback(), /未选择保存位置/);
    assert.ok(!h.browserAction());
    assert.equal(h.jobs.length, 0);
    h.assertIdle();
  });

  for (const construction of [false, true]) {
    test(entry + ': ' + (construction ? 'synchronous construction' : 'running transfer') + ' AbortError is interruption, not picker cancellation', async () => {
      const writable = makeWriter();
      const error = new DOMException('transfer interrupted', 'AbortError');
      const h = mount(entry, {
        prepare: async url => ({ url, writable }),
        download: () => {
          if (construction) throw error;
          // Model the engine's documented ownership after returning a job.
          return { promise: Promise.reject(error).finally(() => writable.abort()) };
        },
      });
      await h.start();
      assert.match(h.feedback(), /下载已中断，请重试/);
      assert.doesNotMatch(h.feedback(), /未选择保存位置|已取消下载|下载已取消/);
      assert.equal(writable.aborted, 1);
      assert.deepEqual(h.native, []);
      if (entry !== 'direct') assert.equal(h.notices.at(-1)[2], undefined);
      h.assertIdle();
    });
  }

  test(entry + ': explicit cancellation is distinct from interruption and clears busy state', async () => {
    const h = mount(entry, { download: () => ({ promise: Promise.reject(new Error('__CANCELLED__')) }) });
    await h.start();
    assert.match(h.feedback(), /已取消下载|下载已取消/);
    assert.doesNotMatch(h.feedback(), /中断|未选择保存位置/);
    assert.deepEqual(h.native, []);
    h.assertIdle();
  });

  test(entry + ': successful HEAD detects storage migration and native URL retains credentials and source', async () => {
    let head = 0;
    const h = mount(entry, {
      size: 12,
      fetch: async (_url, request) => {
        assert.equal(request.method, 'HEAD');
        head++;
        return new Response(null, { headers: { 'Content-Length': '12', 'X-KVault-Storage': 'r2' } });
      },
    });
    await h.start();
    assert.equal(head, 1);
    assert.equal(h.native.length, 1);
    assertAuth(h.native[0], entry, true);
    h.assertIdle();
  });

  for (const result of [
    { fallbackNative: true, reason: 'exceeds-blob-budget', storageHint: 'telegram-chunked' },
    { fallbackNative: true, reason: 'storage-moved', storageHint: 'telegram-chunked' },
    { fallbackNative: true, reason: 'exceeds-blob-budget', storageHint: 'r2' },
    { fallbackNative: true, reason: 'unknown', storageHint: 'r2' },
  ]) {
    test(entry + ': refuses unsafe native fallback ' + result.reason + '/' + result.storageHint, async () => {
      const h = mount(entry, { size: 12, download: () => ({ promise: Promise.resolve(result) }) });
      await h.start();
      assert.deepEqual(h.native, []);
      assert.match(h.feedback(), /无法保存|无法.*浏览器|需要更换浏览器/);
      h.assertIdle();
    });
  }

  test(entry + ': real scheduler retains authentication and uses finite ranges within one Telegram chunk', async () => {
    const requests = [];
    const h = mount(entry, {
      size: 12,
      fetch: async (url, request) => {
        assertAuth(url, entry);
        assert.equal(request.credentials, 'include');
        requests.push(request);
        if (request.method === 'HEAD') return telegramHead();
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.Range);
        assert.ok(range, 'Telegram GET must have both Range bounds');
        const [, start, end] = range.map(Number);
        assert.equal(Math.floor(start / 4), Math.floor(end / 4));
        assert.equal(request.headers['If-Range'], '"test-v1"');
        return new Response(Uint8Array.from({ length: end - start + 1 }, (_, i) => start + i), {
          status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/12`, ETag: '"test-v1"' },
        });
      },
    });
    await h.start();
    assert.equal(requests.filter(request => request.method === 'HEAD').length, 1);
    assert.equal(requests.filter(request => request.method !== 'HEAD').length, 3);
    assert.deepEqual(requests.map(req => new Headers(req.headers).get('X-KVault-Download-Start')), ['1', null, null, null]);
    assert.deepEqual(h.native, []);
    h.assertIdle();
  });

  test(entry + ': real engine releases writer exactly once after authentication failure', async () => {
    const writable = makeWriter();
    const h = mount(entry, {
      prepare: async url => ({ url, writable }),
      fetch: async (_url, request) => {
        assert.equal(request.method, 'HEAD');
        return new Response(null, { status: 403 });
      },
    });
    await h.start();
    assert.match(h.feedback(), /403/);
    assert.equal(writable.aborted, 1);
    assert.equal(writable.closed, 0);
    assert.deepEqual(h.native, []);
    h.assertIdle();
  });
}

const WECHAT_ANDROID = 'Mozilla/5.0 (Linux; Android 14) MicroMessenger/8.0';

function assertSafeShareGuide(h, id) {
  const expected = new URL('https://vault.test/share.html');
  expected.searchParams.set('s', id);
  assert.deepEqual(h.clipboard, [expected.href], 'the real guard must only copy the credential-free share page');
  const guide = h.inserted.find(node => node.className === 'kv-inapp');
  assert.ok(guide);
  assert.equal(guide.getAttribute('data-open'), expected.href);
  assert.equal(guide.querySelector("[data-role='url']").textContent, expected.href);
  const frame = h.inserted.find(node => node.tag === 'iframe');
  assert.ok(frame);
  const intent = frame.getAttribute('src');
  assert.match(intent, /^intent:\/\/vault\.test\/share\.html\?s=/);
  assert.equal(decodeURIComponent(/;S.browser_fallback_url=([^;]+)/.exec(intent)[1]), expected.href);
  assert.doesNotMatch(intent, /password|dl=1|private-marker|\/file\//);
  assert.deepEqual(h.native, []);
}

for (const [params, id] of [
  ['s=decoded+share&slug=ignored&id=ignored', 'decoded share'],
  ['slug=Mixed%2DCase', 'Mixed-Case'],
  ['id=legacy%3Aname%2Fother', 'legacy:name/other'],
]) {
  test('share real in-app guard reopens a credential-free page from ' + params, async () => {
    const h = mount('share', {
      location: 'https://vault.test/share.html?' + params + '&password=fixture&dl=1#private-marker',
      realGuard: true, userAgent: WECHAT_ANDROID, guardTimer: () => {},
    });
    await h.start();
    assertSafeShareGuide(h, id);
    assert.equal(h.prepared.length, 0, 'external guidance is synchronous, before preparing a download');
    assert.equal(h.jobs.length, 0);
    h.assertIdle();
  });
}

test('share native fallback also hands the real guard a credential-free page', async () => {
  const h = mount('share', {
    size: 12, realGuard: true, guardTimer: () => {},
    location: 'https://vault.test/share.html?slug=fallback&password=fixture#private-marker',
    download: url => {
      assertAuth(url, 'share');
      h.navigator.userAgent = WECHAT_ANDROID; // Exercise the second guard independently.
      return { promise: Promise.resolve({ fallbackNative: true, reason: 'storage-moved', storageHint: 'r2' }) };
    },
  });
  await h.start();
  assertSafeShareGuide(h, 'fallback');
  assert.equal(h.jobs.length, 1);
  h.assertIdle();
});

test('share click binding and MouseEvent cannot accidentally opt into browser storage', async () => {
  assert.equal((shareSource.match(/@click="downloadShareFile\(info\)"/g) || []).length, 1);
  assert.doesNotMatch(shareSource, /startFastDownload|canFastDownload|多路断点加速下载/);
  assert.match(shareSource, /@click="downloadShareFile\(info\)"/);
  let picked = 0;
  const h = mount('share', {
    picker: async () => { picked++; throw new DOMException('picker closed', 'AbortError'); },
  });
  await h.start({ type: 'click' });
  assert.equal(picked, 1);
  assert.equal(h.prepared[0][4].useBrowserStorage, false);
  assert.equal(h.jobs.length, 0);
  assert.equal(typeof h.browserAction(), 'function', 'real share toast wrapper must forward action options');
});

test('the single share action hands an ordinary large file directly to the browser in the original gesture', async () => {
  const h = mount('share', { telegram: false });
  const task = h.start();
  assert.equal(h.native.length, 1);
  const target = new URL(h.native[0]);
  assert.equal(target.searchParams.get('dl'), '1');
  assert.equal(target.searchParams.get('password'), PASSWORD);
  assert.equal(target.searchParams.get('b'), 'test-bundle');
  assert.equal((await task).kind, 'handed-off');
  assert.deepEqual(h.prepared, []);
  assert.deepEqual(h.jobs, []);
  h.assertIdle();
});

test('legacy accelerated API with a share request remains an ordinary single-response request', async () => {
  const requests = [];
  const h = mount('share', {
    size: 12, telegram: false, legacyAccelerated: true,
    fetch: async (_url, request) => {
      requests.push(request);
      return request.method === 'HEAD'
        ? new Response(null, { headers: { 'Content-Length': '12', 'X-KVault-Storage': 'r2' } })
        : new Response(new Uint8Array(12));
    },
  });
  await h.start();
  assert.equal(h.jobs[0].settings.requireTelegramChunks, false);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers.Range, undefined);
  assert.deepEqual(h.native, []);
  assert.match(h.feedback(), /下载完成/);
});

for (const reason of ['exceeds-blob-budget', 'stream-unavailable']) {
  test('share ordinary storage permits ' + reason + ' native fallback with authentication', async () => {
    const h = mount('share', {
      size: 12, telegram: false, legacyAccelerated: true,
      download: () => ({ promise: Promise.resolve({ fallbackNative: true, reason, storageHint: 'r2' }) }),
    });
    await h.start();
    assert.equal(h.native.length, 1);
    assertAuth(h.native[0], 'share', true);
    h.assertIdle();
  });
}

test('share stays busy until cancellation settles, preventing stale cleanup from replacing a new task', async () => {
  let reject, cancelled = 0;
  const h = mount('share', {
    size: 12,
    download: () => ({
      promise: new Promise((_resolve, fail) => { reject = fail; }),
      cancel() { cancelled++; },
    }),
  });
  const first = h.start();
  await tick();
  h.app.cancelFastDownload();
  assert.equal(cancelled, 1);
  assert.equal(h.app.fastDl.active, true);
  await h.start();
  assert.equal(h.prepared.length, 1);
  assert.equal(h.jobs.length, 1);
  reject(new Error('__CANCELLED__'));
  await first;
  assert.equal(h.notices.filter(([text]) => /已取消下载/.test(text)).length, 1);
  h.assertIdle();
});

test('share Telegram without writable or staging only probes HEAD and does not start native download', async () => {
  const requests = [];
  const h = mount('share', {
    size: 12, picker: false, canStage: false, engine: { maxBlobBytes: 4 },
    fetch: async (_url, request) => { requests.push(request); return telegramHead(); },
  });
  await h.start();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'HEAD');
  assert.match(h.feedback(), /无法暂存/);
  assert.deepEqual(h.native, []);
  h.assertIdle();
});

test('home continues marking 404/410 files missing instead of falling back', async () => {
  for (const status of [404, 410]) {
    const h = mount('home', { size: 12, fetch: async () => new Response(null, { status }) });
    await h.start();
    assert.deepEqual(h.missing, [FILE]);
    assert.match(h.feedback(), new RegExp(String(status)));
    assert.deepEqual(h.native, []);
    h.assertIdle();
  }
});


test('standalone preview button routes its protected URL through HEAD and three finite ranges', async () => {
  const requests = [];
  const entry = 'assets/js/preview-page.js';
  assert.ok(source('preview.html').includes(`<script src="/${entry}"></script>`));
  const preview = source(entry);
  assert.match(preview, /els\.downloadBtn\.addEventListener\("click", downloadFile\)/);
  const h = mount('home', { size: 12, fetch: async (input, options) => {
    assertAuth(input, 'preview');
    requests.push(options);
    if (options.method === 'HEAD') return telegramHead();
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range).map(Number);
    return new Response(new Uint8Array(end - start + 1), {
      status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/12`, ETag: '"test-v1"' },
    });
  } });
  const executeClick = h.run(section(preview, '      function downloadFile()', '    })();') + '\ndownloadFile', {
    state: { authUrl: FILE, fileUrl: FILE.split('&password=')[0], fileName: 'sample.bin', fileSize: 12 },
  });
  assert.equal((await executeClick()).kind, 'saved');
  assert.equal(requests.length, 4);
  assert.deepEqual(h.native, []);
});

test('preview reuses an authorized description only as a routing hint for the current file', async () => {
  const preview = source('assets/js/preview-page.js');
  const h = mount('home');
  const state = { fileUrl: FILE, authUrl: FILE, fileName: 'sample.bin' };
  const run = h.run(section(preview, '      async function hydrateFileInfo()', '      function previewAccessError()') +
    section(preview, '      function downloadFile()', '    })();') + '\n({hydrateFileInfo, downloadFile})', {
    state, getLocalFileId: () => 'sample.bin', previewRequests: new AbortController(), handleAccessResponse: () => false,
    parseContentDisposition: () => '', fetch: () => new Response(null, { headers: { 'X-KVault-Download-Mode': 'native' } }),
  });
  await run.hydrateFileInfo();
  assert.equal((await run.downloadFile()).kind, 'handed-off');
  assert.deepEqual(h.jobs, []);
  assert.equal(new URL(h.native[0]).searchParams.get('password'), PASSWORD);
});

test('actual Show button keeps the permission gate and closes with the normal lifecycle', async () => {
  const show = source('assets/js/show.js');
  const handler = section(show, "  downloadBtn?.addEventListener('click'", '  function openViewer');
  const calls = []; let click;
  const downloadBtn = { hidden: false, addEventListener(_event, cb) { click = cb; } };
  const settings = { allowDownload: false };
  const fixture = {
    downloadBtn, settings, viewing: { index: 0, items: [{ src: '/file/ordinary?id=demo', fileName: 'demo', downloadMode: 'native' }] },
    window: { KVault: { scheduleDownload(value) { calls.push(['schedule', value]); } } },
    closeViewer() { calls.push(['close']); }, closing: false,
  };
  vm.runInNewContext(handler, fixture);
  click();
  assert.equal(calls.length, 0);
  settings.allowDownload = true;
  click();
  assert.deepEqual(calls.map(a => a[0]), ['close', 'schedule']);
  assert.equal(calls[1][1].source, 'show');
  assert.equal(calls[1][1].file.downloadMode, 'native');
});

for (const page of ['index2.html']) {
  test(page + ': real delivery callback uses scheduler before GET and posts the receipt only after handoff', async () => {
    const calls = [];
    const h = mount('home', { fetch: async (path, options) => {
      calls.push([options.method || 'GET', path, options.headers]);
      if (options.method === 'POST') {
        assert.equal(h.native.length, 1, 'the authenticated delivery POST follows shared browser handoff');
        return Response.json({ ok: true });
      }
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'X-KVault-Download-Receipt': 'fixture-receipt' } });
    } });
    const html = source(page);
    const homeAssets = page === 'index.html' ? await readWorkspaceAssets(page) : null;
    const homeAsset = homeAssets?.viewClassicScripts.find(path => path.split('?')[0] === '/assets/js/home-workbench.js');
    if (homeAssets) assert.ok(homeAsset, 'the index entry must load the workbench script');
    const actualSource = homeAsset ? source(homeAsset.split('?')[0].slice(1)) : html;
    const body = section(actualSource, '    async function downloadAirdropFiles(files)', '\n    }\n');
    const fileStatus = page === 'index.html'
      ? section(actualSource, '    function setFileStatusText(', '    function absUrl(') : '';
    if (page === 'index2.html') assert.match(html, /<script src="\/assets\/js\/airdrop-wire\.js"><\/script>/);
    const wire = source('assets/js/airdrop-wire.js') + '\n';
    const receive = h.run(wire + fileStatus + body + '\n    }\ndownloadAirdropFiles', {
      airdropRecv: { code: '123456', token: 'synthetic-secret' },
      $: () => ({ textContent: '', value: '', replaceChildren() {} }),
      document: { createElement: () => ({setAttribute(){}}), createTextNode: text => text },
      toast() {}, stopAirdropRecv() {},
      errorMessage: (data, fallback) => data.error || fallback,
    });
    await receive([{ idx: 0, name: 'local.bin' }]);
    assert.equal(h.native.length, 1);
    assert.deepEqual(calls.map(c => c[0]), ['GET', 'POST', 'POST']);
    assert.match(calls[0][1], /^\/api\/airdrop\/download\?/);
    assert.equal(calls[1][2]['X-KVault-Download-Receipt'], 'fixture-receipt');
    assert.equal(calls[2][1], '/api/airdrop/complete');
  });
}

test('the native workbench mounts a single shared Airdrop receiver and confirms receipt after handoff', async () => {
  const html=source('index.html');
  const order=['/assets/js/airdrop-wire.js','/assets/js/airdrop.js','/assets/js/native-workspace/app.mjs'].map(s=>html.indexOf(s));
  assert.ok(order[0]>=0&&order[1]>order[0]&&order[2]>order[1], 'wire then component then entry');
  assert.match(source('assets/js/native-workspace/app.mjs'), /app\.component\('airdrop-panel',(?:win|window)\.AirdropPanel\)/);
  assert.equal((html.match(/<workspace-airdrop-panel\b/g)||[]).length,1,'only the workbench root owns the panel');
  assert.doesNotMatch(source('assets/js/native-workspace/home.mjs'), /<airdrop-panel\b/);
  assert.match(source('assets/js/native-workspace/airdrop.mjs'), /<airdrop-panel\b[^>]*\bpreserve-session\b/);
  const events=[];
  const fetched=async (url,init={})=>{
    const route=new URL(url,'https://vault.test').pathname,method=init.method||'GET';
    events.push(method+' '+route);
    if(method==='GET') return new Response(new Uint8Array([1,2,3]),{
      headers:{'X-KVault-Download-Receipt':'sent-by-server','Content-Length':'3'},
    });
    if(route==='/api/airdrop/download'){
      assert.ok(events.includes('browser handed off'));
      assert.equal(new Headers(init.headers).get('X-KVault-Download-Receipt'),'sent-by-server');
    }
    return Response.json({ok:true});
  };
  const win={KVault:{scheduleDownload:async args=>{
    const file=await args.loadBlob();
    assert.equal(file.blob.size,3);
    events.push('browser handed off');
    return {kind:'handed-off',method:'blob',size:file.blob.size};
  }}};
  const ctx={window:win,fetch:fetched,Headers,Response,Blob,URL,URLSearchParams,AbortController,Uint8Array,setTimeout,clearTimeout};
  vm.runInNewContext(source('assets/js/airdrop-wire.js')+'\n'+source('assets/js/airdrop.js'),ctx);
  const receiver={leaving:false,phase:'linked',session:{files:[{size:3,name:'fixture.bin'}]},
    riskAccepted:true,code:'123456',token:'fixture-receipt-owner',api:path=>path,
    stopPolling(){},onFinished(){events.push('finished');},failWith(message){assert.fail(message);}};
  await win.AirdropPanel.methods.beginDownload.call(receiver);
  assert.equal(receiver.phase,'done');
  assert.deepEqual(events,['GET /api/airdrop/download','browser handed off',
    'POST /api/airdrop/download','POST /api/airdrop/complete','finished']);
});

test('review and browser actions do not reintroduce executable download bypasses', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const pages = readdirSync(root).filter(name => name.endsWith('.html'));
  const javascript = readdirSync(join(root, 'assets/js'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.m?js$/.test(entry.name) && entry.name !== 'download-engine.js')
    .map(entry => relative(root, join(entry.parentPath, entry.name)));
  const parts = [...pages, ...javascript].map(path => [path, source(path)]);
  const workspaceViews = ['index.html', 'upload.html', 'admin.html'];
  for (const path of workspaceViews) parts.push([path + ' workspace template', await readWorkspaceTemplate(path)]);
  for (const [path, code] of parts) {
    assert.doesNotMatch(code, /<a\b[^>]*\s(?::?download)(?:[\s=>])|\.download\s*=(?!=)|setAttribute\(\s*['"]download['"]|\b(?:downloadResumable|prepareResumableDownload)\s*\(/,
      path + ' must delegate file delivery to the shared web entry');
  }
  const requiredPages = ['index2.html', 'share.html', 'preview.html', 'show.html', 'vault.html'];
  for (const path of workspaceViews) {
    const { classicScripts } = await readWorkspaceAssets(path);
    const names = classicScripts.map(src => src.split('?')[0]);
    const corePos = names.indexOf('/assets/js/app-core.js');
    const enginePos = names.indexOf('/assets/js/download-engine.js');
    assert.ok(corePos >= 0 && enginePos > corePos, path + ' must load download-engine.js after app-core.js');
  }
  // Check what the browser receives instead of assuming the template lives in the route source.
  const { telegramDownloadPage } = await import('../functions/file/[[path]].js');
  const generated = await telegramDownloadPage('sample.bin', 42).text();
  for (const [pagePath, html] of [...requiredPages.map(path => [path, source(path)]), ['/file (Telegram page)', generated]]) {
    const corePos = html.indexOf('/assets/js/app-core.js');
    const enginePos = html.indexOf('/assets/js/download-engine.js');
    assert.ok(corePos >= 0 && enginePos > corePos, pagePath + ' must load download-engine.js after app-core.js');
  }
});
