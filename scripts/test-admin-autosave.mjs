import { readAdminAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const admin = readAdminAppSource(html);
let saveExperimental, settings;
runInNewContext(admin, {
  window: {}, Vue: { createApp(options) { settings = { ...options.methods }; return { mount() {} }; } },
  setTimeout, clearTimeout, KVault: { fetchJSON: (...args) => saveExperimental(...args) },
});
Object.assign(settings, { cfgSnapshots: {}, cfgSaveFailed: {} });

for (const key of ['branding', 'show']) {
  Object.defineProperty(settings, key + 'Dirty', {
    get: () => settings.settingsDraft(key) !== settings.cfgSnapshots[key],
  });
}
const server = {
  branding: { siteName: 'Initial', siteTitle: 'Vault' },
  show: { title: 'Initial show' },
};
settings.applySettingsView(server);
const requests = [];
settings.saveBrandingSettings = submitted => new Promise(resolve => {
  requests.push(() => {
    server.branding = JSON.parse(submitted);
    resolve(settings.applyAutoSaveResult('branding', submitted, server));
  });
});
let failShow = true;
settings.saveShowSettings = async submitted => {
  if (failShow) return false;
  server.show = JSON.parse(submitted);
  return settings.applyAutoSaveResult('show', submitted, server);
};

settings.brandingForm.siteName = 'First';
const inFlight = settings.flushAutoSave('branding');
assert.equal(requests.length, 1);
settings.brandingForm.siteName = 'Latest';
settings.showForm.title = 'Show draft';
await settings.flushAutoSave('branding');
assert.equal(requests.length, 1);
await settings.flushAutoSave('show');
assert.equal(settings.cfgSaveFailed.show, true);
requests.shift()();
await new Promise(setImmediate);
assert.equal(requests.length, 1);
assert.equal(settings.showForm.title, 'Show draft');
requests.shift()();
await inFlight;
assert.equal(server.branding.siteName, 'Latest');
assert.equal(settings.brandingForm.siteName, 'Latest');
assert.equal(settings.brandingDirty, false);
failShow = false;
await settings.flushAutoSave('show');
assert.equal(server.show.title, 'Show draft');
assert.equal(settings.cfgSaveFailed.show, false);
assert.equal(settings.showDirty, false);
console.log('Admin autosave preserves in-flight drafts, isolates groups, and retries failed writes.');

const messages = [];
settings.showToast = (message, type) => messages.push({ message, type });
const saves = [];
let finishSave;
saveExperimental = (url, init) => {
  saves.push({ url, method: init.method, body: JSON.parse(JSON.stringify(init.body)) });
  return new Promise(resolve => { finishSave = resolve; });
};
assert.match(html, /aria-labelledby="telegram-live-label" aria-describedby="telegram-live-help"/);
assert.equal(settings.telegramLiveEnabled, null, 'missing flag on old backend must not permit edits');
await settings.saveTelegramLive(true);
assert.equal(saves.length, 0);
settings.applySettingsView({ download: { telegramLiveEnabled: false } }, 'download');
const firstSave = settings.saveTelegramLive(true);
assert.equal(settings.telegramLiveSaving, true);
settings.applySettingsView({ download: { telegramLiveEnabled: false } }, 'download');
assert.equal(settings.telegramLiveEnabled, true, 'pending edit remains visible');
await settings.saveTelegramLive(false);
assert.deepEqual(saves, [{
  url: '/api/manage/settings', method: 'POST', body: { download: { telegramLiveEnabled: true } },
}]);
finishSave({ success: true, download: { telegramLiveEnabled: true } });
await firstSave;
assert.equal(messages.at(-1).type, 'success');
const failedSave = settings.saveTelegramLive(false);
finishSave({ success: true, download: { telegramLiveEnabled: 'false' } });
await failedSave;
assert.equal(settings.telegramLiveSaving, false);
assert.equal(settings.telegramLiveEnabled, true, 'unconfirmed change restores last known setting');
assert.equal(messages.at(-1).type, 'error');
const off = settings.saveTelegramLive(false);
finishSave({ success: true, download: { telegramLiveEnabled: false } });
await off;
assert.equal(settings.telegramLiveEnabled, false);
assert.equal(messages.at(-1).type, 'success');
console.log('Experimental download setting requires a supported server, serializes edits, and rolls back unconfirmed writes.');

// The same aggregate response may complete after another group has opened. It must
// never write the old group's forms, nor update the loading flag for a newer visit.
const seen = [];
let finishOld;
const host = {
  ...settings, _settingsLoadSeq: { settings: 0 }, _groupVisit: 1,
  _beginSettingsLoad() { return ++this._settingsLoadSeq.settings; },
  _endSettingsLoad() {}, applySettingsView(_, key) { seen.push(key); },
  applyAirdropView() { seen.push('airdrop'); }, applyThumbView() { seen.push('thumb'); }
};
const old = host.loadSettings(new Promise(done => { finishOld = done; }), 'security', 1);
host._groupVisit++;
const fresh = host.loadSettings(Promise.resolve({ok: true, data: server}), 'services', 2);
assert.equal(await fresh, true);
finishOld({ok: true, data: server});
assert.equal(await old, false);
assert.deepEqual(seen, ['webdav', 'mcp'], 'late permission read cannot clobber another group');
seen.length = 0;
host.airdropDirty = true;
await host.loadSettings(Promise.resolve({ok: true, data: server}), 'security', 2);
assert.deepEqual(seen, ['guest', 'session', 'hotlink'], 'a fresh read must preserve a pending policy edit');
seen.length = 0;
host.webdavSaving = true;
await host.loadSettings(Promise.resolve({ok:true,data:server}), 'services', 2);
assert.deepEqual(seen, ['mcp'], 're-entering services cannot replace the fields currently being saved manually');
console.log('Settings visits reject stale reads and hydrate only their own untouched forms.');
