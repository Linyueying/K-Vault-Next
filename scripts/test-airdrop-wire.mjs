import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const code = await readFile(new URL('assets/js/airdrop-wire.js', root), 'utf8');
const context = { window: {} };
vm.runInNewContext(code, context);
const wire = context.window.KVaultAirdropWire;

test('home and upload workbench have equivalent room query encoding', () => {
  for (const room of ['123456', 'a b/中文?=', '']) {
    for (const token of ['ok_+-', 'x&action=keep', '']) {
      const query = '?code=' + encodeURIComponent(room) + '&token=' + encodeURIComponent(token);
      assert.equal(wire.status(room, token), '/api/airdrop/status' + query);
      assert.equal(wire.upload(room, token, 'foo & /', true), '/api/airdrop/upload' + query + '&node=foo%20%26%20%2F&final=1');
      assert.equal(wire.upload(room, token, 'r2', false), '/api/airdrop/upload' + query + '&node=r2&final=0');
      assert.equal(wire.download(room, token, 0), '/api/airdrop/download' + query + '&idx=0');
      assert.equal(wire.download(room, token, 5), '/api/airdrop/download' + query + '&idx=5');
    }
  }
});
test('loading the wire file has no network or timer dependency', () => {
  vm.runInNewContext(code, context);
  assert.equal(context.window.KVaultAirdropWire, wire);
  assert.ok(Object.isFrozen(wire));
});

function withNetwork(fetch) {
  const fixture = {
    window: {}, fetch, AbortController,
    setTimeout(callback, delay) { return delay === 800 ? setTimeout(callback, 0) : 1; },
    clearTimeout(timer) { clearTimeout(timer); },
  };
  vm.runInNewContext(code, fixture);
  return fixture.window.KVaultAirdropWire;
}

test('download proof is required, while a ranged read may keep its existing proof', () => {
  assert.throws(() => wire.requireReceipt(new Response('File')), /未收到下载回执/);
  assert.equal(wire.requireReceipt(new Response('Partial'), 'earlier'), 'earlier');
  const response = new Response(null, { headers: { 'X-KVault-Download-Receipt': 'fresh' } });
  assert.equal(wire.requireReceipt(response, 'earlier'), 'fresh');
});

test('HTTP ok is not sufficient for server-confirmed completion or ACK', async () => {
  let seen = 0;
  const api = withNetwork(async () => { seen++; return Response.json({}); });
  await assert.rejects(api.complete('/api/airdrop/complete', '123456', 'receipt-owner', () => true), /未确认接收完成/);
  assert.equal(seen, 1, 'malformed terminal response does not trigger retries');
  assert.throws(() => api.acknowledge('/api/airdrop/download', '', () => true), /未收到下载回执/);
  assert.equal(seen, 1, 'no ACK call without proof');
});

test('only the receiver-owned ACK/complete retry transient responses with unchanged payload', async () => {
  const calls = [];
  const api = withNetwork(async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) throw new TypeError('lost response');
    if (calls.length === 2) return Response.json({ error: 'busy' }, { status: 503 });
    return Response.json({ ok: true, already: true });
  });
  const url = '/api/airdrop/download?idx=1';
  assert.equal(await api.acknowledge(url, 'real-proof', () => true), true);
  assert.equal(calls.length, 3);
  for (const { url: asked, init } of calls) {
    assert.equal(asked, url);
    assert.equal(init.headers['X-KVault-Download-Receipt'], 'real-proof');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.method, 'POST');
    assert.ok(init.signal);
  }
  assert.equal(await api.complete('/api/airdrop/complete', '123456', 'owner', () => true), true);
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { code: '123456', token: 'owner' });
});

test('cancellation/stale ownership never accepts an old response or retries it', async () => {
  let active = true, seen = 0;
  const api = withNetwork(async () => {
    active = false; seen++;
    return Response.json({ ok: true });
  });
  assert.equal(await api.complete('/api/airdrop/complete', '123456', 'owner', () => active), false);
  assert.equal(seen, 1);
});

test('backend node descriptors keep display/limit separate from the transport key', () => {
  const advertised = [{key:'r2',label:'Fixture R2',maxBytes:128}, 'telegram', {key:'invalid',label:'ignore'},
    {key:'r2',label:'duplicate'}, null];
  const values = wire.nodes(advertised);
  assert.deepEqual(JSON.parse(JSON.stringify(values)), [
    {key:'r2',label:'Fixture R2',maxBytes:128},
    {key:'telegram',label:'Telegram',maxBytes:0},
  ]);
  assert.equal(new URL(wire.upload('123456','fixture',values[0].key,true),'https://fixture.invalid').searchParams.get('node'),'r2');
});
