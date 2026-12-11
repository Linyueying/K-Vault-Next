import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../assets/js/transfer-center.js', import.meta.url), 'utf8');
const prefix = 'kvault:transfer-center:v1:';

// Each document gets its own registry/timers. Only Web Storage's mutation events
// cross documents. No transport, real credentials, external network or real clocks.
function browser() {
  const values = new Map(), tabs = new Set(), timers = new Map();
  let now = 1800000000000, seq = 0;
  const next = () => ++seq;
  function open(blockStorage = false) {
    const events = new Map();
    const tab = { reads: 0, writes: 0, fire(kind, data) { for (const fn of events.get(kind) || []) fn(data); } };
    function mutate(key, value) {
      const old = values.get(key) ?? null;
      if (value === null) values.delete(key); else values.set(key, value);
      if (old !== value) for (const peer of tabs) if (peer !== tab) peer.fire('storage', { key, oldValue: old, newValue: value });
    }
    const storage = { get length() { return values.size; }, key: i => [...values.keys()][i], getItem: k => values.get(k) ?? null,
      setItem(k, v) { tab.writes++; mutate(k, v); }, removeItem(k) { mutate(k, null); } };
    const window = { crypto: { randomUUID: () => `00000000-0000-4000-a000-${String(next()).padStart(12, '0')}` },
      get localStorage() { tab.reads++; if (blockStorage) throw new Error('storage disabled'); return storage; },
      addEventListener(k, fn) { if (!events.has(k)) events.set(k, new Set()); events.get(k).add(fn); },
      removeEventListener(k, fn) { events.get(k)?.delete(fn); } };
    runInNewContext(source, { window, Date: { now: () => now }, setTimeout(fn, ms) {
      const id = next(); timers.set(id, { tab, fn, at: now + ms }); return id;
    }, clearTimeout: id => timers.delete(id) });
    tab.center = window.KVaultTransferCenter;
    // Simulate a killed process: no pagehide event arrives and no owner callbacks run.
    tab.crash = () => { for (const [id, t] of timers) if (t.tab === tab) timers.delete(id); tabs.delete(tab); };
    tabs.add(tab);
    return tab;
  }
  function advance(ms) {
    const end = now + ms;
    while (timers.size) {
      const [id, t] = [...timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (t.at > end) break;
      now = t.at; timers.delete(id); t.fn();
    }
    now = end;
  }
  return { open, advance, values, get now() { return now; } };
}

test('only a live owner prompts when leaving; read-only snapshots and terminal outcomes never do', () => {
  const b = browser(), owner = b.open(), viewer = b.open();
  owner.center.setHistoryEnabled(true); viewer.center.setHistoryEnabled(true);
  assert.equal(owner.center.hasLocalActive(), false);
  const task = owner.center.begin({kind:'upload',name:'owned.bin'});
  assert.equal(owner.center.hasLocalActive(), true);
  assert.equal(viewer.center.list().some(row => row.name === 'owned.bin' && !row.local), true);
  assert.equal(viewer.center.hasLocalActive(), false);
  task.update({status:'paused'}); assert.equal(owner.center.hasLocalActive(), true);
  task.finish({status:'unknown'}); assert.equal(owner.center.hasLocalActive(), false);
});

test('in-memory tasks have detached snapshots, bounded progress and only begin/end lifecycle notices', () => {
  const b = browser(), tab = b.open(), c = tab.center, events = [];
  const unsubscribe = c.subscribe((rows, e) => events.push([e.type, e.local, e.row?.status, rows.length]));
  c.subscribe(() => { throw new Error('a broken observer is not a transport failure'); });
  const h = c.begin({ kind: 'download', name: 'report.pdf', detail: '准备接收' });
  assert.equal(c.list()[0].total, null); assert.equal(c.list()[0].progress, null);
  for (let bytes = 0; bytes <= 50; bytes++) h.update({ bytes, total: 100 });
  assert.equal(c.list()[0].progress, 50); assert.equal(events.length, 2);
  b.advance(100); assert.equal(events.at(-1)[0], 'update');
  const detached = c.list()[0]; detached.name = 'changed';
  assert.equal(c.list()[0].name, 'report.pdf');
  h.finish({ status: 'handed-off', detail: '请在浏览器下载列表中查看' });
  h.finish({ status: 'done' }); h.update({ bytes: 100, status: 'running' });
  assert.equal(c.list()[0].status, 'handed-off'); assert.equal(c.list()[0].progress, 50);
  assert.deepEqual(events.map(e => e[0]), ['init', 'begin', 'update', 'finish']);
  unsubscribe(); c.begin({ kind: 'move', name: '第二项' });
  assert.equal(events.length, 4); assert.equal(tab.reads, 0); assert.equal(b.values.size, 0);
});

test('actions require explicit local controls, run in the click turn and do not invent outcomes', async () => {
  const { center: c } = browser().open();
  let release, cancels = 0, pauses = 0, resumes = 0, retries = 0;
  const h = c.begin({ kind: 'upload', status: 'queued', name: 'one.txt', onRetry: () => retries++, onCancel: () => {
    cancels++; return new Promise(resolve => { release = resolve; });
  }, onPause: () => { pauses++; h.update({ status: 'paused' }); }, onResume: () => { resumes++; h.update({ status: 'running' }); } });
  assert.equal(c.list()[0].canPause, false); h.update({ status: 'running' });
  assert.equal(await c.pause(h.id), true); assert.equal(pauses, 1); assert.equal(c.list()[0].canResume, true);
  assert.equal(await c.resume(h.id), true); assert.equal(resumes, 1);
  const pending = c.cancel(h.id);
  assert.equal(cancels, 1); assert.equal(c.list()[0].canCancel, false);
  assert.equal(await c.cancel(h.id), false); assert.equal(cancels, 1);
  release(); await pending;
  assert.equal(c.list()[0].status, 'running', 'the producer, not a click, confirms cancellation');
  h.finish({ status: 'failed', onRetry: null }); assert.equal(await c.retry(h.id), false);
  h.update({ onRetry: () => { retries++; } }); assert.equal(await c.retry(h.id), true); assert.equal(retries, 1);
  h.update({ onRetry: null }); assert.equal(await c.retry(h.id), false);
  assert.equal(await c.cancel(h.id), false);
  const uncertain = c.begin({ kind: 'download', name: 'two' }); uncertain.finish({ status: 'unknown', onRetry: () => retries++ });
  assert.equal(await c.retry(uncertain.id), false, 'unknown is not a failed upload safe to repeat');
});

test('same legacy ID can be retried without duplicates or stale handle writes; clearing never cancels or touches old receipts', () => {
  const b = browser(), c = b.open().center;
  const id = '00000000-0000-4000-a000-000000001234', legacyKey = 'kvault:transfer:' + id;
  b.values.set(legacyKey, 'untouched'); c.setHistoryEnabled(true);
  const a = c.begin({ id, kind: 'upload', name: 'first' }); a.finish({ status: 'failed' });
  const retry = c.begin({ id, kind: 'upload', name: 'second' }); assert.equal(retry.id, id);
  a.update({ onRetry: () => {} }); a.finish({ status: 'done' });
  assert.equal(c.list().length, 1); assert.equal(c.list()[0].name, 'second'); assert.equal(c.list()[0].canRetry, false);
  const other = c.begin({ id, kind: 'move', name: 'separate queued task', status: 'queued' });
  assert.notEqual(other.id, id, 'concurrent live owners cannot replace each other');
  retry.finish({ status: 'done' }); c.clearFinished();
  assert.equal(c.list().length, 1); assert.equal(c.list()[0].id, other.id);
  assert.equal(b.values.get(legacyKey), 'untouched'); assert.equal(b.values.has(prefix + id), false);
});

test('authorized peers see a fixed allowlist of summaries; guests and legacy/opaque data never cross into it', async () => {
  const b = browser(), source = b.open(), peer = b.open(), guest = b.open();
  const localOnly = source.center.begin({ kind: 'move', name: 'private-before-auth' });
  source.center.setHistoryEnabled(true); peer.center.setHistoryEnabled(true);
  localOnly.finish({ status: 'done' }); assert.equal(b.values.size, 0, 'auth does not backfill pre-auth tasks');
  const h = source.center.begin({ kind: 'download', name: 'private/subfolder/报告.txt', detail: '仅在源页面可见', onCancel() {},
    url: 'https://unit.invalid/?signature=fixture', sharePassword: 'fixture-secret', headers: { authorization: 'fixture' } });
  h.update({ total: 200, bytes: 100 }); b.advance(1100);
  const r = peer.center.list()[0]; assert.equal(r.name, '报告.txt'); assert.equal(r.progress, 50);
  assert.equal(r.detail, ''); assert.equal(r.local, false); assert.equal(r.canCancel, false);
  assert.equal(await peer.center.cancel(h.id), false); assert.equal(guest.reads, 0); assert.equal(guest.center.list().length, 0);
  const raw = b.values.get(prefix + h.id);
  assert.doesNotMatch(raw, /private|subfolder|仅在源页面可见|fixture|onCancel|url|authorization/i);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['attempt','bytes','createdAt','id','kind','name','progress','seenAt','stale','status','total','updatedAt'].sort());
  const link = source.center.begin({ kind: 'upload', name: 'https://unit.invalid/private/object?Signature=fixture' });
  assert.equal(peer.center.list().find(x => x.id === link.id).name, '上传任务');
  peer.center.setHistoryEnabled(false); assert.equal(peer.center.list().length, 0);
  h.finish({ status: 'done' }); assert.equal(peer.center.list().length, 0);
  source.center.setHistoryEnabled(false); assert.equal(source.center.list().length, 0);
  h.update({ status: 'running' }); assert.equal(source.center.list().length, 0);
});

test('only an explicit folder move flag affects the persisted display icon', () => {
  const b = browser(), source = b.open(), peer = b.open();
  source.center.setHistoryEnabled(true); peer.center.setHistoryEnabled(true);
  const folder = source.center.begin({ kind: 'move', name: 'private/目录.zip', isFolder: true });
  const plain = source.center.begin({ kind: 'move', name: 'README' });
  const file = source.center.begin({ kind: 'download', name: '资料.zip', isFolder: true });
  const wrongType = source.center.begin({ kind: 'move', name: '不是目录.zip', isFolder: 'true' });
  for (const center of [source.center, peer.center]) {
    const read = id => center.list().find(row => row.id === id);
    assert.equal(read(folder.id).name, '目录.zip');
    assert.equal(read(folder.id).isFolder, true);
    for (const task of [plain, file, wrongType]) assert.equal(read(task.id).isFolder, undefined);
  }
  assert.doesNotMatch(b.values.get(prefix + folder.id), /private/);
  folder.finish({ status: 'done', isFolder: false });
  assert.equal(peer.center.list().find(row => row.id === folder.id).isFolder, true);
  const reloaded = b.open(); reloaded.center.setHistoryEnabled(true);
  assert.equal(reloaded.center.list().find(row => row.id === folder.id).isFolder, true);
});

test('quiet live owners keep paused rows current; clean exit, BFCache and crashed sources never claim completion', async () => {
  const b = browser(), source = b.open(), peer = b.open();
  source.center.setHistoryEnabled(true); peer.center.setHistoryEnabled(true);
  const changes = []; peer.center.subscribe((rows, e) => changes.push([e.type, rows[0]?.status]));
  const h = source.center.begin({ kind: 'download', name: 'fixture', onCancel() {}, status: 'paused' });
  b.advance(180000); assert.equal(peer.center.list()[0].status, 'paused');
  const updated = peer.center.list()[0].updatedAt;
  source.fire('pagehide', { persisted: true }); assert.equal(peer.center.list()[0].status, 'unknown'); assert.equal(peer.center.list()[0].stale, true);
  assert.equal(peer.center.list()[0].updatedAt, updated, 'heartbeats are not byte progress');
  source.fire('pageshow', { persisted: true }); assert.equal(peer.center.list()[0].status, 'paused');
  b.advance(1000); source.crash(); b.advance(120000);
  assert.equal(peer.center.list()[0].status, 'unknown'); assert.equal(peer.center.list()[0].stale, true);
  assert.ok(changes.some(([type, status]) => type === 'sync' && status === 'unknown'));
  assert.equal(await peer.center.retry(h.id), false); assert.ok(!changes.some(([type]) => type === 'finish'));
});

test('a retry from a different authorized tab replaces the settled source row and revokes its old action', async () => {
  const b = browser(), a = b.open().center, c = b.open().center;
  a.setHistoryEnabled(true); c.setHistoryEnabled(true);
  let invoked = 0;
  const first = a.begin({ kind: 'upload', name: 'sample' }); first.finish({ status: 'failed', onRetry: () => { invoked++; } });
  const retry = c.begin({ id: first.id, kind: 'upload', name: 'sample' });
  assert.equal(retry.id, first.id); assert.equal(a.list()[0].status, 'running'); assert.equal(a.list()[0].local, false);
  assert.equal(await a.retry(first.id), false); assert.equal(invoked, 0);
  retry.finish({ status: 'done' }); first.update({ onRetry: () => { invoked++; } });
  assert.equal(a.list()[0].status, 'done'); assert.equal(a.list().length, 1);
});

test('invalid, expired or oversized persisted summaries are pruned; storage denial never blocks local work', () => {
  const b = browser(), blocked = b.open(true);
  blocked.center.setHistoryEnabled(true);
  const m = blocked.center.begin({ kind: 'move', name: 'vault/photos', progress: 500 });
  assert.equal(blocked.center.list()[0].progress, 100); m.update({ total: -1, bytes: Infinity });
  assert.equal(blocked.center.list()[0].progress, null); m.finish({ status: 'cancelled' });
  assert.equal(blocked.center.list()[0].status, 'cancelled');
  const owner = b.open(); owner.center.setHistoryEnabled(true);
  const h = owner.center.begin({ kind: 'move', name: 'folder' }); h.finish({ status: 'done' });
  const valid = JSON.parse(b.values.get(prefix + h.id));
  b.values.set(prefix + 'bad-input', '{'); b.values.set(prefix + 'oversized', 'x'.repeat(5000));
  const extra = 'aaaaaaaa-bbbb-4ccc-aaaa-aaaaaaaaaaaa';
  b.values.set(prefix + extra, JSON.stringify({ ...valid, id: extra, seenAt: 1, updatedAt: 1, createdAt: 1 }));
  b.values.set('other-key', 'keep');
  const peer = b.open(); peer.center.setHistoryEnabled(true);
  assert.equal(peer.center.list().length, 1); assert.equal(b.values.size, 2); assert.equal(b.values.get('other-key'), 'keep');
});

test('long histories remain bounded without losing this document’s active controls', () => {
  const b = browser(), c = b.open().center; c.setHistoryEnabled(true);
  const live = c.begin({ kind: 'upload', name: 'still running', onCancel() {} });
  for (let i = 0; i < 240; i++) c.begin({ kind: 'download', name: `${i}.txt` }).finish({ status: 'done' });
  const fresh = b.open().center; fresh.setHistoryEnabled(true);
  assert.ok(b.values.size <= 200); assert.ok(fresh.list().length <= 200);
  assert.equal(fresh.list().find(r => r.id === live.id).status, 'running');
  assert.equal(c.list().find(r => r.id === live.id).canCancel, true);
  assert.ok(c.list().some(r => r.name === '239.txt'));
});
