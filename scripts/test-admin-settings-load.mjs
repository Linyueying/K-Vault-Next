import { readAdminAppSource } from './test-utils.mjs';
import { readWorkspaceTemplate } from './source-pages.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = await readWorkspaceTemplate('admin.html');
const designCss = readFileSync(new URL('../assets/css/design-system.css', import.meta.url), 'utf8');
const script = readAdminAppSource();

function createHarness({ reducedMotion = false, passkeyList } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, delay = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), fn });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliest = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
          earliestId = id;
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliestId);
      now = earliest.at;
      earliest.fn();
    }
    now = target;
  };

  let appOptions;
  let fetchHandler = async () => ({ ok: true, json: async () => ({}) });
  const requests = [];

  runInNewContext(script, {
    window: {
      matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') ? reducedMotion : false }),
      KVaultPasskey: { supported: () => false },
    },
    KVaultPasskey: { supported: () => false, list: passkeyList },
    location: { pathname: '/admin/files', origin: 'http://localhost', search: '' },
    navigator: {},
    Vue: { createApp(options) { appOptions = options; return { mount() {} }; } },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    fetch: (url, init) => {
      requests.push(url);
      return fetchHandler(url, init);
    },
    KVault: { errorMessage: (d, fallback) => d?.error || fallback },
  });

  const data = appOptions.data();
  const app = {
    ...data,
    ...appOptions.methods,
    showToast() {},
    closeAccessSheet() {},
    clearCollectSecret() {},
  };

  return {
    app,
    advance,
    requests,
    pendingTimers: () => timers.size,
    setFetch: (fn) => { fetchHandler = fn; },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

const SAMPLE_SETTINGS = {
  guest: { enabled: true, maxFileSize: 10 * 1024 * 1024, dailyLimit: 20, source: 'kv' },
  thumb: { enabled: true, maxEdge: 400, quality: 0.72, backend: 'kv', available: ['kv'] },
  airdrop: { enabled: true, guestAllowed: false, guestReceiveAllowed: true, maxFileSize: 100 * 1024 * 1024, dailyLimit: 50, ttlMinutes: 5, statsRetention: 500 },
  hotlink: { enabled: false, allowedOrigins: [] },
};

test('slow first load delays status hint by 80ms and animates newly appearing content once', async () => {
  const { app, advance, requests, setFetch } = createHarness();
  app.activeSection = 'system';
  const req = deferred();
  setFetch(() => req.promise);

  const loading = app.loadSettings();
  assert.equal(requests.length, 1);
  assert.equal(app.settingsLoading, true);
  assert.equal(app.settingsLoadState.settings.loaded, false);
  assert.equal(app.settingsLoadState.settings.hintVisible, false);

  advance(79);
  assert.equal(app.settingsLoadState.settings.hintVisible, false, 'hint stays hidden before 80ms');

  advance(1);
  assert.equal(app.settingsLoadState.settings.hintVisible, true, 'hint appears at 80ms');

  req.resolve({ ok: true, json: async () => SAMPLE_SETTINGS });
  await loading;

  assert.equal(app.settingsLoading, false);
  assert.equal(app.settingsLoadState.settings.loaded, true);
  assert.equal(app.settingsLoadState.settings.hintVisible, false);
  assert.equal(app.settingsLoadState.settings.entering, true, 'newly appearing content plays restrained entry');

  advance(280);
  assert.equal(app.settingsLoadState.settings.entering, false, 'entry class clears after animation');
});

test('fast load under 80ms never flashes status hint or entry animation', async () => {
  const { app, advance, setFetch } = createHarness();
  app.activeSection = 'system';
  const req = deferred();
  setFetch(() => req.promise);

  const loading = app.loadSettings();
  advance(35);
  assert.equal(app.settingsLoadState.settings.hintVisible, false);

  req.resolve({ ok: true, json: async () => SAMPLE_SETTINGS });
  await loading;

  assert.equal(app.settingsLoadState.settings.loaded, true);
  assert.equal(app.settingsLoadState.settings.hintVisible, false);
  assert.equal(app.settingsLoadState.settings.entering, false);

  advance(200);
  assert.equal(app.settingsLoadState.settings.hintVisible, false, 'cancelled hint timer never fires');
  assert.equal(app.settingsLoadState.settings.entering, false);
});

test('re-entering or refreshing after first load keeps content in place with no hint or replay', async () => {
  const { app, advance, requests, setFetch } = createHarness();
  app.activeSection = 'system';
  const first = deferred();
  setFetch(() => first.promise);

  const p1 = app.loadSettings();
  advance(120);
  first.resolve({ ok: true, json: async () => SAMPLE_SETTINGS });
  await p1;
  advance(300);
  assert.equal(app.settingsLoadState.settings.loaded, true);
  assert.equal(app.settingsLoadState.settings.entering, false);

  const second = deferred();
  setFetch(() => second.promise);
  const p2 = app.loadSettings();
  assert.equal(requests.length, 2, 'does not add extra requests beyond existing loader call');
  assert.equal(app.settingsLoading, true);
  advance(250);
  assert.equal(app.settingsLoadState.settings.loaded, true, 'existing content stays mounted (no unmount/layout jump)');
  assert.equal(app.settingsLoadState.settings.hintVisible, false, 'status hint does not reappear on refresh');

  second.resolve({ ok: true, json: async () => SAMPLE_SETTINGS });
  await p2;
  assert.equal(app.settingsLoadState.settings.entering, false, 'entry animation does not replay on re-entry');
});

test('prefers-reduced-motion keeps slow-load status text but skips entry animation', async () => {
  const { app, advance, setFetch } = createHarness({ reducedMotion: true });
  app.activeSection = 'system';
  const req = deferred();
  setFetch(() => req.promise);

  const loading = app.loadSettings();
  advance(100);
  assert.equal(app.settingsLoadState.settings.hintVisible, true, 'status feedback still works in reduced motion');

  req.resolve({ ok: true, json: async () => SAMPLE_SETTINGS });
  await loading;
  assert.equal(app.settingsLoadState.settings.loaded, true);
  assert.equal(app.settingsLoadState.settings.entering, false, 'reduced motion skips entering animation class');
});

test('switching away during slow load avoids replaying entering class when returning', async () => {
  const { app, advance, setFetch } = createHarness();
  app.activeSection = 'system';
  const req = deferred();
  setFetch(() => req.promise);

  const loading = app.loadSettings();
  advance(100);
  assert.equal(app.settingsLoadState.settings.hintVisible, true);

  app.activeSection = 'files';
  app._clearSettingsEntering();

  req.resolve({ ok: true, json: async () => SAMPLE_SETTINGS });
  await loading;
  assert.equal(app.settingsLoadState.settings.loaded, true);
  assert.equal(app.settingsLoadState.settings.entering, false);
});

test('CSS reuses shared motion tokens, defines reduced-motion fallback, and stays neutral', () => {
  assert.match(designCss, /@keyframes settingsLoadIn\s*\{[\s\S]*translate3d\(0,\s*4px,\s*0\)/);
  assert.match(designCss, /\.settings-loading__text\s*\{[\s\S]*animation:\s*settingsLoadIn var\(--dur-fast\) var\(--ease-fluid\) backwards/);
  assert.match(designCss, /\.is-settings-entering\s*\{[\s\S]*animation:\s*settingsLoadIn var\(--dur-base\) var\(--ease-fluid\) backwards/);
  assert.match(designCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.settings-loading__text,\s*\.is-settings-entering\s*\{\s*animation:\s*none\s*!important;\s*\}/);
  assert.match(script, /const SETTINGS_HINT_DELAY_MS = TRASH_PENDING_DELAY_MS;/);
  assert.match(script, /const SETTINGS_ENTER_ANIM_MS = DELETE_ANIM_MS;/);
  assert.match(html, /class="settings-loading" role="status" aria-live="polite"/);
});


test('overlapping Passkey reads cannot erase the latest authorized view or clear its busy state early', async () => {
  const [first, second, third] = [deferred(), deferred(), deferred()];
  const pending = [first, second, third];
  const { app } = createHarness({passkeyList: () => pending.shift().promise});
  const older = app.loadPasskeys(), newer = app.loadPasskeys();
  first.resolve({credentials:[{label:'old'}],rpID:'old'});
  await older;
  assert.equal(app.passkeyBusy,true);
  second.resolve({credentials:[{label:'latest'}],rpID:'latest'});
  await newer;
  assert.equal(app.passkeys[0].label,'latest');
  assert.equal(app.passkeyBusy,false);
  const thirdRead = app.loadPasskeys();
  third.resolve({});
  await thirdRead;
  assert.ok(app.passkeyError);
  assert.equal(app.passkeys[0].label,'latest');
});

test('a late WebDAV folder refresh cannot overwrite the current view or a newer error', async () => {
  const { app, setFetch } = createHarness();
  const first = deferred(), second = deferred();
  const pending = [first,second];
  setFetch(() => pending.shift().promise);
  const older = app.loadWebdavMountRoot(), newer = app.loadWebdavMountRoot();
  second.resolve({ok:true,json:async()=>({status:'ready',rootPath:'latest',folders:[]})});
  await newer;
  first.resolve({ok:false,json:async()=>({error:'outdated read'})});
  await older;
  assert.equal(app.webdavMount.rootPath,'latest');
  assert.equal(app.webdavMountError,'');
  assert.equal(app.webdavMountLoading,false);
});
