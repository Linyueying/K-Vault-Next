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
