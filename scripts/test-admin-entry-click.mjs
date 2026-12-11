import { readAdminAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const script = readAdminAppSource(html);
let methods, components;
runInNewContext(script, {
  window: {},
  Vue: { createApp(options) { ({ methods, components } = options); return { mount() {} }; } },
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

test('admin registers its recursive folder-node with its original action and drag payloads', () => {
  const component = components['folder-node'];
  assert.equal(component.name, 'folder-node');
  assert.deepEqual(Object.keys(component.props), ['node', 'depth', 'currentPath', 'expanded', 'dragTarget']);
  const node = { path: 'docs/nested' };
  const events = [];
  const vm = { node, hasChildren: true, $emit: (...args) => events.push(args) };
  const event = { stopPropagation() {}, preventDefault() {} };
  for (const action of ['Select', 'Toggle', 'Rename', 'Move', 'Delete', 'Share', 'DragOver', 'DragLeave', 'Drop']) {
    component.methods['on' + action].call(vm, event);
  }
  // A leaf must not emit toggle. All actions retain the path, node or DOM event as appropriate.
  component.methods.onToggle.call({ ...vm, hasChildren: false }, event);
  assert.deepEqual(events, [
    ['select', node.path], ['toggle', node.path], ['rename', node], ['move', node],
    ['delete', node], ['share', node], ['dragover-node', node.path], ['dragleave-node'],
    ['drop-node', node.path, event],
  ]);
});
