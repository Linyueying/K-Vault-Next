import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .find(([, body]) => body.includes('const __kvApp = Vue.createApp'))?.[1];
assert.ok(script, 'must use the actual admin app methods');
let methods;
runInNewContext(script, {
  window: {},
  Vue: { createApp(options) { methods = options.methods; return { mount() {} }; } },
});

function setup() {
  const file = { name: 'paper.pdf', selected: false };
  const folder = { __isFolder: true, path: 'Books' };
  const other = { name: 'photo.jpg', selected: false };
  const source = {};
  const opened = [];
  const app = {
    ...methods,
    longPressActive: false,
    selectedFolders: [],
    currentEntries: [file, folder, other],
    normalizeFolderPath: path => path,
    clearSelection() {
      for (const entry of this.currentEntries) this.setEntrySelected(entry, false);
      this.selectionAnchor = null;
    },
    selectFolder: path => opened.push(['folder', path]),
    openPreview: (item, trigger) => opened.push(['preview', item.name, trigger]),
    focusFileEntry() {},
    $nextTick: fn => fn(),
  };
  const click = (item, extra) => app.onEntryClick(item, {
    pointerType: 'mouse', detail: 1, currentTarget: source, ...extra,
  });
  return { app, file, folder, other, source, opened, click };
}

test('plain desktop click opens files and folders in the shared list and grid handler', () => {
  const { app, file, folder, source, opened, click } = setup();
  assert.match(html, /@click="onEntryClick\(item, \$event\)"/);
  assert.doesNotMatch(html, /onEntryDoubleClick/);
  click(file);
  click(file, { detail: 2 });
  click(folder);
  click(folder, { detail: 2 });
  assert.deepEqual(opened, [['preview', file.name, source], ['folder', folder.path]]);
  assert.equal(file.selected, false);
  assert.deepEqual(app.selectedFolders, []);
});

test('Ctrl/Cmd toggle without opening, and Shift selects a range across folders', () => {
  const { app, file, folder, other, opened, click } = setup();
  click(file, { ctrlKey: true });
  click(other, { shiftKey: true });
  assert.equal(file.selected, true);
  assert.deepEqual(app.selectedFolders, ['Books']);
  assert.equal(other.selected, true);
  click(other, { metaKey: true });
  assert.equal(other.selected, false);
  assert.deepEqual(opened, []);
});

test('touch tap still opens; long-press release is swallowed and selection mode toggles', () => {
  const { app, file, folder, source, opened, click } = setup();
  click(file, { pointerType: 'touch' });
  app.longPressActive = true;
  app._pressFiredId = app.entryKey(file);
  app.setEntrySelected(file, true);
  click(file, { pointerType: 'touch' });
  assert.equal(file.selected, true);
  assert.equal(app._pressFiredId, null);
  click(folder, { pointerType: 'touch' });
  assert.deepEqual(app.selectedFolders, ['Books']);
  assert.deepEqual(opened, [['preview', file.name, source]]);
});

test('Space still selects and Enter opens, without relying on a mouse pointer', () => {
  const { app, file, folder, opened } = setup();
  app.onEntryKey(file, 0, { key: ' ', preventDefault() {} });
  assert.equal(file.selected, true);
  app.onEntryKey(folder, 1, { key: 'Enter', preventDefault() {} });
  assert.deepEqual(opened, [['folder', 'Books']]);
});
