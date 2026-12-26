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

function withCooldownClock({onWaitTick}={}) {
  let now=1000;
  const fixture={window:{},Date:class extends Date { static now(){return now;} },
    setTimeout(callback,delay){ now+=delay; onWaitTick?.(now); queueMicrotask(callback); return 1; }};
  vm.runInNewContext(code,fixture);
  return {clock:()=>now,wire:fixture.window.KVaultAirdropWire};
}
const cooldown = (seconds=2) => ({status:429,ok:false,retryAfter:String(seconds),
  data:{code:'TG_RATE_LIMITED',retryable:true,retryAfter:seconds}});
const sent = {status:200,ok:true,retryAfter:null,data:{ok:true}};

test('only confirmed explicit Telegram cooldown retries the current file after Retry-After',async()=>{
  const {wire:api,clock}=withCooldownClock(); const requests=[],waits=[];
  for(const name of ['first','second','third']){
    let attempts=0;
    const result=await api.sendPendingFile(async()=>{
      requests.push([name,clock()]);
      return name==='second' && attempts++===0?cooldown(2):sent;
    },{telegram:true,active:()=>true,expiresAt:()=>20_000,onWaiting:seconds=>waits.push([name,seconds])});
    assert.equal(result,sent);
  }
  assert.deepEqual(requests,[['first',1000],['second',1000],['second',3000],['third',3000]]);
  assert.deepEqual(waits,[['second',2],['second',1],['second',0]]);
});

test('ambiguous receipts, non-Telegram requests, unrelated 429, and invalid or disagreeing retry headers never retry',async()=>{
  const {wire:api}=withCooldownClock();
  for(const [attempt,telegram] of [
    [{...cooldown(),retryAfter:null},true],
    [{...cooldown(),retryAfter:'1'},true],
    [{...cooldown(),retryAfter:'2.0'},true],
    [{...cooldown(),data:{code:'RATE_LIMITED',retryAfter:2,retryable:true}},true],
    [{...cooldown(),data:{code:'TG_RATE_LIMITED',retryAfter:2}},true],
    [{...cooldown(),data:{...cooldown().data,ok:true}},true],
    [{...cooldown(),status:503},true],
    [{status:200,ok:true,retryAfter:null,data:{}},true],
    [cooldown(),false],
  ]){
    let attempts=0;
    const result=await api.sendPendingFile(async()=>{attempts++;return attempt;},
      {telegram,active:()=>true,expiresAt:()=>20_000,onWaiting:()=>assert.fail('unexpected wait')});
    assert.equal(result,attempt);assert.equal(attempts,1);
  }
  let attempted=0;
  await assert.rejects(api.sendPendingFile(async()=>{attempted++;throw new TypeError('lost send response');},
    {telegram:true,active:()=>true,expiresAt:()=>20_000,onWaiting:()=>assert.fail('unexpected wait')}),/lost send response/);
  assert.equal(attempted,1);
});

test('cooldown retries are bounded by actual room expiry, max attempts, ownership and a shorter incoming expiry',async()=>{
  for(const expiry of [0,1000,3000]){
    const {wire:api}=withCooldownClock();let attempts=0;
    await assert.rejects(api.sendPendingFile(async()=>{attempts++;return cooldown(2);},
      {telegram:true,active:()=>true,expiresAt:()=>expiry,onWaiting:()=>assert.fail('no valid room wait')}),/房间剩余时间/);
    assert.equal(attempts,1);
  }
  {
    const {wire:api,clock}=withCooldownClock(), times=[];
    await assert.rejects(api.sendPendingFile(async()=>{times.push(clock());return cooldown(1);},
      {telegram:true,active:()=>true,expiresAt:()=>20_000,onWaiting:()=>{}}),/自动重试已停止/);
    assert.deepEqual(times,[1000,2000,3000]);
  }
  for(const shorter of [false,true]){
    let active=true,expires=20_000,attempts=0;
    const {wire:api}=withCooldownClock({onWaitTick(now){if(now>=1400){if(shorter)expires=1900;else active=false;}}});
    const result=api.sendPendingFile(async()=>{attempts++;return cooldown(2);},
      {telegram:true,active:()=>active,expiresAt:()=>expires,onWaiting:()=>{}});
    if(shorter)await assert.rejects(result,/房间剩余时间/);
    else assert.equal(await result,null);
    assert.equal(attempts,1);
  }
  {
    let active=true,attempts=0;const {wire:api}=withCooldownClock();
    assert.equal(await api.sendPendingFile(async()=>{attempts++;active=false;return cooldown(1);},
      {telegram:true,active:()=>active,expiresAt:()=>20_000,onWaiting:()=>assert.fail('stale response')}),null);
    assert.equal(attempts,1);
  }
});
