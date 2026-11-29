import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const start = html.indexOf('    applySettingsView(data, group) {');
const end = html.indexOf('    selectShowStyle(style)', start);
const settings = runInNewContext('({' + html.slice(start, end) + '})', { setTimeout, clearTimeout });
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
