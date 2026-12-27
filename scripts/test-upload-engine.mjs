import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const UploadEngine = require('../assets/js/upload-engine.js');

const MB = 1024 * 1024;

test('computeUploadedBytes counts the partial tail chunk exactly once and clamps at fileSize', () => {
  const chunkSize = 18 * MB;
  const fileSize = 40 * MB; // 18 + 18 + 4
  assert.equal(UploadEngine.computeUploadedBytes(new Set([0, 1]), chunkSize, fileSize), 36 * MB);
  assert.equal(UploadEngine.computeUploadedBytes(new Set([0, 1, 2]), chunkSize, fileSize), fileSize);
  // 越界 / 非法下标不计入
  assert.equal(UploadEngine.computeUploadedBytes(new Set([0, 9, -1, 1.5]), chunkSize, fileSize), 18 * MB);
  assert.equal(UploadEngine.computeUploadedBytes(null, chunkSize, fileSize), 0);
  assert.equal(UploadEngine.computeUploadedBytes(new Set([0]), 0, fileSize), 0);
});

test('computeProgressPercent never reports 100 before the server confirms completion', () => {
  assert.equal(UploadEngine.computeProgressPercent(0, 1000), 0);
  assert.equal(UploadEngine.computeProgressPercent(500, 1000), 50);
  assert.equal(UploadEngine.computeProgressPercent(1000, 1000), 99);
  assert.equal(UploadEngine.computeProgressPercent(9999, 1000), 99);
  assert.equal(UploadEngine.computeProgressPercent(-5, 1000), 0);
  assert.equal(UploadEngine.computeProgressPercent(NaN, 1000), 0);
  assert.equal(UploadEngine.computeProgressPercent(10, 0), 0);
});

test('createRequestSemaphore(1) serializes Telegram sends and keeps FIFO order', async () => {
  const withSlot = UploadEngine.createRequestSemaphore(1);
  const events = [];
  let active = 0;
  let peak = 0;

  const job = (id, ms) => withSlot(new AbortController().signal, async () => {
    active += 1;
    peak = Math.max(peak, active);
    events.push(`start-${id}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    events.push(`end-${id}`);
    active -= 1;
  });

  await Promise.all([job(1, 20), job(2, 1), job(3, 1)]);

  assert.equal(peak, 1, '同一时刻只允许一个 Telegram 分片在飞');
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});

test('createRequestSemaphore(limit) admits exactly `limit` concurrent callers', async () => {
  const withSlot = UploadEngine.createRequestSemaphore(2);
  let active = 0;
  let peak = 0;
  const release = [];
  const hold = () => new Promise((resolve) => release.push(resolve));

  const job = () => withSlot(new AbortController().signal, async () => {
    active += 1;
    peak = Math.max(peak, active);
    await hold();
    active -= 1;
  });

  const first = job();
  const second = job();
  const third = job();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(peak, 2, '前两个立即拿到名额');
  assert.equal(release.length, 2);

  release[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(release.length, 3, '第一个释放后第三个才被唤醒');

  release[1]();
  release[2]();
  await Promise.all([first, second, third]);
  assert.equal(peak, 2);
});

test('a queued caller aborted while waiting rejects and does not leak the slot', async () => {
  const withSlot = UploadEngine.createRequestSemaphore(1);
  const controller = new AbortController();
  let releaseFirst;
  const firstDone = withSlot(new AbortController().signal, () => new Promise((resolve) => {
    releaseFirst = resolve;
  }));

  const queued = withSlot(controller.signal, async () => 'never-runs');
  controller.abort(new Error('cancelled'));

  await assert.rejects(queued, /cancelled/);

  releaseFirst();
  await firstDone;

  // 名额必须仍然可用：取消不应把并发闸门卡死
  const after = await withSlot(new AbortController().signal, async () => 'ok');
  assert.equal(after, 'ok');
});

test('an already-aborted signal never consumes a slot', async () => {
  const withSlot = UploadEngine.createRequestSemaphore(1);
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));

  await assert.rejects(withSlot(controller.signal, async () => 'never-runs'), /pre-aborted/);

  let ran = false;
  await withSlot(new AbortController().signal, async () => { ran = true; });
  assert.equal(ran, true, '预取消不得占用名额');
});

test('Telegram permits stay exclusive and queued parts cannot be overtaken by direct bodies', async () => {
  const { withTelegramSlot } = UploadEngine.createFileUploader();
  const signal = new AbortController().signal, events = [];
  const direct = {direct:true, overlap:true};
  const reply = Promise.withResolvers(), part = Promise.withResolvers();
  const first = withTelegramSlot(signal, sent => {
    events.push('body');
    sent();
    return reply.promise;
  }, direct);
  const chunk = withTelegramSlot(signal, () => { events.push('prepare'); return part.promise; });
  const last = withTelegramSlot(signal, async () => events.push('next'), direct);
  await Promise.resolve();
  assert.deepEqual(events, ['body']);
  reply.resolve();
  await first;
  assert.deepEqual(events, ['body','prepare']);
  part.resolve();
  await Promise.all([chunk,last]);
  assert.deepEqual(events, ['body','prepare','next']);
});

test('Telegram limits outstanding bytes, avoids probing slow bodies and backs off after a failed send', async () => {
  let now=1000;
  const {withTelegramSlot,telegramDirectLimit}=UploadEngine.createFileUploader({dateNow:()=>now});
  const signal=new AbortController().signal;
  const direct={direct:true,overlap:true,streamBytes:MB};
  const sample=(bodyMs,replyMs)=>withTelegramSlot(signal,async sent=>{
    now+=bodyMs;sent();now+=replyMs;
    return [{src:'/file/confirmed',size:MB}];
  },direct);
  for(let i=0;i<4;i++)await sample(5000,1000);
  assert.equal(telegramDirectLimit(),2);
  for(let i=0;i<4;i++)await sample(50,3000);
  assert.ok(telegramDirectLimit()>2);
  const pending=[],started=[];
  const requests=[20,20,1].map((n,i)=>withTelegramSlot(signal,sent=>{
    started.push(i);
    const response=Promise.withResolvers();
    pending.push(response);
    sent();
    return response.promise;
  },{...direct,streamBytes:n*MB}));
  assert.deepEqual(started,[0,1]);
  pending[0].resolve([{src:'/file/one'}]);
  await requests[0];
  assert.deepEqual(started,[0,1,2]);
  pending[1].reject(new Error('connection lost'));
  await assert.rejects(requests[1],/connection lost/);
  assert.equal(telegramDirectLimit(),2);
  pending[2].resolve([{src:'/file/three'}]);
  await requests[2];
  for(let i=0;i<2;i++)await sample(50,3000);
  assert.equal(telegramDirectLimit(),2,'penalty survives late successes');
});

test('Telegram respects the longest outstanding FloodWait and resumes serially', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const { withTelegramSlot } = UploadEngine.createFileUploader();
  const signal = new AbortController().signal, events = [], direct = {direct:true, overlap:true};
  const limit = ms => withTelegramSlot(signal, async sent => {
    sent();
    throw Object.assign(new Error('limited'), {status:429, retryAfterMs:ms});
  }, direct);
  await Promise.all([assert.rejects(limit(2000),/limited/),assert.rejects(limit(1000),/limited/)]);
  const reply = Promise.withResolvers();
  const first = withTelegramSlot(signal, sent => { events.push('first'); sent(); return reply.promise; }, direct);
  const second = withTelegramSlot(signal, async () => events.push('second'), direct);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(events, []);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(events, ['first']);
  reply.resolve();
  await Promise.all([first,second]);
  assert.deepEqual(events, ['first','second']);
});

test('exact geometry, confirmed and provisional bytes, and no fake completion at the file tail', async () => {
  assert.throws(() => UploadEngine.createPlan({size:11,partSize:4,totalParts:2}), /分片配置/);
  assert.equal(UploadEngine.scaleProgress(130,140,112),104);
  assert.equal(UploadEngine.scaleProgress(180,140,112),112);
  const giga=1024*1024*1024;
  const edge=UploadEngine.createPlan({size:2*giga,partSize:16*1024*1024,totalParts:128});
  assert.equal(edge.range(127).end,2*giga);
  const plan=UploadEngine.createPlan({size:11,partSize:4,totalParts:3,confirmed:[0,0,-1,3,1.5]});
  const active=new Map(),sent=[],acked=[],samples=[];
  const finished=UploadEngine.runParts(plan,{
    concurrency:2,
    send: (part,lane) => new Promise(resolve=>{
      sent.push(part.index);active.set(part.index,{lane,resolve});
    }),
    onProgress: view=>samples.push(view),
    onConfirmed: (part,receipt,view)=>acked.push([part.index,receipt,view.confirmedBytes]),
  });
  assert.deepEqual(sent,[1,2]);
  assert.equal(samples[0].confirmedBytes,4);
  active.get(1).lane.report(999);
  active.get(2).lane.report(2);
  assert.equal(samples.at(-1).displayBytes,10);
  assert.equal(samples.at(-1).confirmedBytes,4);
  active.get(1).lane.reset();
  assert.equal(samples.at(-1).displayBytes,6);
  active.get(2).lane.report(3);
  active.get(2).resolve('tail');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(acked,[[2,'tail',7]]);
  assert.equal(UploadEngine.computeProgressPercent(11,11),99);
  active.get(1).resolve('middle');
  assert.deepEqual(await finished,{confirmedBytes:11,displayBytes:11,confirmedParts:3,totalParts:3,totalBytes:11,complete:true});
  assert.deepEqual(acked,[[2,'tail',7],[1,'middle',11]]);
});

test('fatal work stops scheduling while still checkpointing completed siblings', async () => {
  const plan=UploadEngine.createPlan({size:12,partSize:3,totalParts:4});
  const waits=[],ack=[];
  const result=UploadEngine.runParts(plan,{
    concurrency:2,
    send:part=>new Promise((resolve,reject)=>waits.push({index:part.index,resolve,reject})),
    onConfirmed:part=>ack.push(part.index),
  });
  const observed=assert.rejects(result,/network/);
  waits[0].reject(new Error('network'));
  await new Promise(resolve=>setImmediate(resolve));
  waits[1].resolve('confirmed despite sibling failure');
  await observed;
  assert.deepEqual(waits.map(x=>x.index),[0,1]);
  assert.deepEqual(ack,[1]);
  assert.deepEqual([...plan.done],[1]);
});

test('graceful range fallback never gets counted as a receipt', async () => {
  const plan=UploadEngine.createPlan({size:6,partSize:3,totalParts:2});
  const outcome=await UploadEngine.runParts(plan,{concurrency:1,send:()=>UploadEngine.SKIP_PART});
  assert.equal(outcome.complete,false);
  assert.equal(outcome.confirmedBytes,0);
});

test('retry policy keeps offline probes out of the online budget and refuses unknown provider writes', async () => {
  const attempts=[];
  const received=await UploadEngine.retry(attempt=>{
    attempts.push(attempt);
    if(attempts.length<5)throw new Error('retry');
    return 'ACK';
  }, {maxAttempts:2,onFailure:()=>attempts.length<=3?'again':'retry'});
  assert.equal(received,'ACK');
  assert.deepEqual(attempts,[1,1,1,1,2]);
  let writes=0;
  await assert.rejects(UploadEngine.retry(()=>{writes++;throw Object.assign(new Error('不明回执'),{status:409});},
    {maxAttempts:5,onFailure:error=>error.status===409?undefined:'retry'}),/不明回执/);
  assert.equal(writes,1);
});

class FakeXhr {
  upload={}; headers={}; sent=false; aborts=0;
  open(method,url){this.method=method;this.url=url;}
  setRequestHeader(key,value){this.headers[key]=value;}
  getResponseHeader(){return this.after;}
  send(body){this.sent=true;this.body=body;}
  abort(){this.aborts++;this.onabort();}
}
test('shared XHR retains provider headers and progress, separating sent bytes from a server response', async () => {
  const body=new FormData();body.append('data','value');
  const events=[];
  const result=UploadEngine.xhrJson('/upload',{
    body,XMLHttpRequest:FakeXhr,withCredentials:true,timeoutMs:264,
    headers:{'X-Upload-Permit':'fixture','X-Chunk-SHA256':'digest','Content-Type':undefined},
    onProgress:(bytes,total)=>events.push([bytes,total]),onSent:()=>events.push('wire-sent'),
  });
  const xhr=result._xhr;
  assert.deepEqual(xhr.headers,{'X-Upload-Permit':'fixture','X-Chunk-SHA256':'digest'});
  assert.equal(xhr.timeout,264);assert.equal(xhr.withCredentials,true);
  assert.equal(xhr.sent,true);assert.equal(xhr.body,body);
  xhr.upload.onprogress({loaded:75,total:100,lengthComputable:true});
  xhr.upload.onload({loaded:100,total:100,lengthComputable:true});
  assert.deepEqual(events,[[75,100],'wire-sent',[100,100]]);
  xhr.status=503;xhr.responseText='{"error":"retry"}';xhr.after='3';xhr.onload();
  assert.deepEqual(await result,{status:503,ok:false,data:{error:'retry'},text:'{"error":"retry"}',retryAfter:'3'});
});

test('shared XHR distinguishes abort, timeout and network and ignores late progress', async () => {
  let calls=0;
  const ctrl=new AbortController();
  const opts={XMLHttpRequest:FakeXhr,onProgress:()=>{calls++;}};
  const requested=UploadEngine.xhrJson('/part',{...opts,signal:ctrl.signal});
  const abortObserved=assert.rejects(requested,/__ABORTED__/);
  ctrl.abort();
  await abortObserved;
  requested._xhr.upload.onprogress({loaded:1,total:1,lengthComputable:true});
  assert.equal(calls,0);
  assert.equal(requested._xhr.aborts,1);
  const timed=UploadEngine.xhrJson('/part',opts);timed._xhr.ontimeout();
  await assert.rejects(timed,err=>err.isTimeout===true && !err.networkError);
  const failed=UploadEngine.xhrJson('/part',opts);failed._xhr.onerror();
  await assert.rejects(failed,err=>err.networkError===true && !err.isTimeout);
  await assert.rejects(UploadEngine.xhrJson('/part',{...opts,signal:ctrl.signal}),/__ABORTED__/);
});

test('fetch deadline includes the response body and retains adapter credentials and no-referrer policy', async () => {
  let scope;
  await assert.rejects(UploadEngine.fetchJson('/api/collect',{
    timeoutMs:10,request:{credentials:'omit',referrerPolicy:'no-referrer',headers:{Authorization:'Collect fixture'}},
    async fetcher(url,request){
      assert.equal(url,'/api/collect');
      scope=request.signal;
      assert.equal(request.credentials,'omit');assert.equal(request.referrerPolicy,'no-referrer');
      assert.deepEqual(request.headers,{Authorization:'Collect fixture'});
      return {ok:true,json:()=>new Promise((_,reject)=>scope.addEventListener('abort',()=>reject(scope.reason),{once:true}))};
    },
  }),err=>err.isTimeout===true);
  assert.equal(scope.aborted,true);
  await assert.rejects(UploadEngine.readJson(new Response('{invalid JSON}')),err=>err.retryable===true);
});
test('remote stream parser retains split UTF-8/JSON, CRLF and final result without a newline', async () => {
  const source=new TextEncoder().encode('{"type":"phase","fileName":"报告.pdf"}\r\n{"type":"progress","receivedBytes":7}\n{"type":"result","status":201,"data":[{"src":"/file/report"}]}');
  let offset=0;
  const bytes=new ReadableStream({
    pull(controller){
      if(offset===source.length)return controller.close();
      controller.enqueue(source.subarray(offset,offset+1));offset++;
    },
  });
  const progress=[];
  const result=await UploadEngine.readTransferEvents(new Response(bytes),{onEvent:event=>progress.push(event)});
  assert.deepEqual(progress,[{type:'phase',fileName:'报告.pdf'},{type:'progress',receivedBytes:7}]);
  assert.deepEqual(result,{type:'result',status:201,data:[{src:'/file/report'}]});
  assert.equal(bytes.locked,false);
});

test('remote stream parser promptly cancels after final receipt or invalid data',async () => {
  let aborted=0;
  const bytes=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"type":"result","status":200}\n'));},cancel(){aborted++;}});
  assert.equal((await UploadEngine.readTransferEvents(new Response(bytes))).status,200);
  assert.equal(aborted,1);
  assert.equal(bytes.locked,false);
  await assert.rejects(UploadEngine.readTransferEvents(new Response('{"type":"heartbeat"}\n')),/无法确认/);
  await assert.rejects(UploadEngine.readTransferEvents(new Response('not-json\n')),/异常中断/);
});

test('task scheduler stops on a synchronous dispatch failure and can be pumped again', async () => {
  const task = {};
  const select = active => active.has(task) ? null : task;
  let first = true;
  let calls = 0;
  let finished = false;
  const pump = UploadEngine.createTaskScheduler(active => finished ? null : select(active), () => {
    calls++;
    if (first) {
      first = false;
      throw new Error('dispatch failed');
    }
    finished = true;
  });
  await assert.rejects(pump(), /dispatch failed/);
  assert.equal(calls, 1);
  await pump();
  assert.equal(calls, 2);
});

test('R2 direct uses the negotiated raw body only; credentials and uncertain writes never leak or replay', async () => {
  const uploader = UploadEngine.createFileUploader();
  const file = new File(['abc'], '路径.txt', { type: 'text/plain' });
  async function send(streamDirect, shareOptions, failure) {
    const writes = [];
    const start = uploader.directUpload({
      mode: 'r2', item: { size: file.size, file }, folderPath: '资料', limit: { streamDirect }, shareOptions,
      endpoint: () => '/upload', withSlot: (_, fn) => fn(), isActive: () => true, assertActive: () => {},
      sendXhr: async (_url, body, _progress, _timeout, _contentType, _sha, _ticket, headers) => {
        writes.push({ body, headers });
        if (writes.length === 1 && failure) throw Object.assign(new Error(failure.code), failure);
        return [{ src: '/file/r2:ok' }];
      },
    });
    return { writes, start };
  }
  const raw = await send(true, { expires_in: 30, password: undefined });
  await raw.start;
  assert.equal(raw.writes[0].body, file);
  assert.deepEqual(JSON.parse(decodeURIComponent(raw.writes[0].headers['X-R2-File'])).fields, { expires_in: 30, folderPath: '资料' });
  for (const [enabled, options] of [[false, null], [true, { password: 'secret' }], [true, { custom: 'future' }]]) {
    const legacy = await send(enabled, options);
    await legacy.start;
    assert.ok(legacy.writes[0].body instanceof FormData);
    assert.equal(legacy.writes[0].headers, undefined);
  }
  const fallback = await send(true, null, { code: 'USE_MULTIPART', status: 415 });
  await fallback.start;
  assert.equal(fallback.writes.length, 2);
  assert.ok(fallback.writes[1].body instanceof FormData);
  for (const failure of [{ code: 'UPLOAD_RESULT_UNKNOWN', status: 409 }, { code: 'lost', status: 0, bodySent: true, networkError: true },
    { status: 0, networkError: true }, { status: 0, isTimeout: true }, { status: 502 }]) {
    const unknown = await send(true, null, failure);
    await assert.rejects(unknown.start, { code: 'UPLOAD_RESULT_UNKNOWN' });
    assert.equal(unknown.writes.length, 1);
  }
});

test('a control deadline interrupts even an uncooperative reader; external abort remains a cancellation', async () => {
  const neverReads = async () => ({ok: true, json: () => new Promise(() => {})});
  await assert.rejects(UploadEngine.fetchJson('/init', {fetcher: neverReads, timeoutMs: 5}), {isTimeout: true});
  const controller = new AbortController();
  const wait = UploadEngine.fetchJson('/complete', {fetcher: neverReads, timeoutMs: 10_000, request: {signal: controller.signal}});
  const reason = new DOMException('User canceled', 'AbortError');
  controller.abort(reason);
  await assert.rejects(wait, error => error === reason && !error.isTimeout);
  assert.ok(UploadEngine.controlTimeoutMs('resume') > UploadEngine.controlTimeoutMs('init'));
  assert.ok(UploadEngine.controlTimeoutMs('complete', 'kv') > UploadEngine.controlTimeoutMs('complete', 'r2'));
  assert.equal(UploadEngine.isTransientUploadError({status: 503, code: 'TG_RESULT_UNKNOWN', retryable: true}), false);
});
