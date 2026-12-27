// Local, disposable Workerd check. Uses actual Pages handlers, native
// FixedLengthStream and DigestStream. R2's bounded consumer is a controlled
// fixture; there is no network provider or production credential access.
// Run with an installed (dev) Wrangler or KVAULT_WRANGLER_CLI.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchema } from '../../functions/utils/schema.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cli = resolve(process.env.KVAULT_WRANGLER_CLI || join(root, 'node_modules/wrangler/bin/wrangler.js'));
const { Miniflare } = createRequire(cli)('miniflare');
const scratch = await mkdtemp(join(tmpdir(), 'kvault-r2-part-stream-'));
const MB = 1024 * 1024, partSize = 50 * MB, block = 64 * 1024;
function expected(size, fill) {
  const hash = createHash('sha256');
  const unit = Buffer.alloc(block, fill);
  for (let n = size; n > 0; n -= block) hash.update(unit.subarray(0, Math.min(block, n)));
  return hash.digest('hex');
}

const workerSource = `
import { onRequestPost as init } from './functions/api/chunked-upload/init.js';
import { onRequestPost as chunk } from './functions/api/chunked-upload/chunk.js';
const MB=1024*1024, width=50*MB, block=64*1024;
const check=(condition, message)=>{if(!condition)throw new Error(message)};
const auth=runtime=>({Authorization:'Basic '+btoa(runtime.BASIC_USER+':'+runtime.BASIC_PASS)});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const NativeDigest=crypto.DigestStream;
export default {async fetch(request, bindings) {
  const {expectedLarge, expectedSmall}=await request.json();
  check(typeof NativeDigest==='function' && typeof FixedLengthStream==='function','native stream types missing');
  const metrics={creates:0, attempts:0, puts:0, consumed:0, cancelled:0, peakAhead:0, peakBoth:0, maxFirstReadAhead:0};
  const streams=new Map(), mpTasks=new Map();
  let providerMode='';
  const bucket={
    async createMultipartUpload(key){const id='mp-'+(++metrics.creates);mpTasks.set(id,key);return {key,uploadId:id}},
    resumeMultipartUpload(key,id){
      check(mpTasks.get(id)===key,'must retain original multipart identity');
      return {async uploadPart(number,body){
        metrics.attempts++;
        if(providerMode==='reject') throw new Error('fixture: provider failed before reading');
        const stats=streams.get(number);
        const reader=body.getReader();
        let consumed=0;
        try {
          // Induce backpressure without accumulating input.
          await wait(15);
          if(stats)metrics.maxFirstReadAhead=Math.max(metrics.maxFirstReadAhead,stats.produced);
          for(;;){
            const {done,value}=await reader.read();
            if(done)break;
            consumed+=value.byteLength;metrics.consumed+=value.byteLength;
            if(stats)stats.consumed=consumed;
            if(stats && stats.track && value.some(byte=>byte!==stats.fill))throw new Error('provider bytes differ');
          }
          metrics.puts++;
          return {partNumber:number,etag:'etag-'+id+'-'+number+'-'+metrics.puts};
        } finally {reader.releaseLock();}
      },async abort(){throw new Error('multipart must not abort here')}};
    },
  };
  const env={...bindings,R2_BUCKET:bucket};
  const countParts=async id=>(await env.DB.prepare('SELECT COUNT(*) AS n FROM upload_parts WHERE upload_id=?').bind(id).first()).n;
  const savedSha=async(id,i)=>(await env.DB.prepare('SELECT sha256 FROM upload_parts WHERE upload_id=? AND chunk_index=?').bind(id,i).first())?.sha256;
  async function newTask(fileSize,chunkSize,fileId='legacy-client',runtime=env) {
    const response=await init({env:runtime, request:new Request('https://fixture.invalid/api/chunked-upload/init',{
      method:'POST',headers:{...auth(runtime),'Content-Type':'application/json'},body:JSON.stringify({fileSize,chunkSize,
        totalChunks:Math.ceil(fileSize/chunkSize),fileName:'fixture.bin',fileType:'application/octet-stream',
        uploadProtocol:2,storageMode:'r2',fileId,resume:false})
    })});
    const value=await response.json();check(response.ok,'init failed '+JSON.stringify(value));return value.uploadId;
  }
  function source(number,actual,fill,{track=false, signalController, reject=false}={}) {
    const stats={produced:0,consumed:0,track,fill};streams.set(number,stats);
    return new ReadableStream({
      pull(controller) {
        if(reject && stats.produced>0){controller.error(new Error('fixture: source broke'));return;}
        if(stats.produced===actual){controller.close();return;}
        const n=Math.min(block,actual-stats.produced);
        stats.produced+=n;
        if(track){
          metrics.peakAhead=Math.max(metrics.peakAhead,stats.produced-stats.consumed);
          const both=[...streams.values()].filter(s=>s.track).reduce((sum,s)=>sum+s.produced-s.consumed,0);
          metrics.peakBoth=Math.max(metrics.peakBoth,both);
        }
        controller.enqueue(new Uint8Array(n).fill(fill));
        if(signalController)signalController.abort();
      },
      cancel(){metrics.cancelled++},
    },{highWaterMark:0});
  }
  async function send(id,i,size,body,sha,signal,runtime=env){
    const response=await chunk({env:runtime, request:new Request('https://fixture.invalid/api/chunked-upload/chunk?uploadId='+id+'&chunkIndex='+i,{
      method:'POST',headers:{...auth(runtime),'Content-Type':'application/octet-stream','Content-Length':String(size),
        ...(sha?{'X-Chunk-SHA256':sha}:{})},body,signal
    })});
    return {status:response.status,headers:Object.fromEntries(response.headers),json:await response.json()};
  }

  // Two full-width legacy parts share a single isolate. Both sinks must
  // finish each chunk before reading again; no whole-part source queue.
  const big=await newTask(2*width,width);
  const started=Date.now();
  const both=await Promise.all([0,1].map(i=>send(big,i,width,source(i+1,width,65,{track:true}))));
  for(const [i,r] of both.entries()){
    check(r.status===200 && r.json.sha256===expectedLarge,'50 MiB native first write '+JSON.stringify(r));
    check(await savedSha(big,i)===expectedLarge,'actual digest not saved');
  }
  const dualMs=Date.now()-started;
  check(metrics.peakAhead<=2*block && metrics.peakBoth<=4*block,'unbounded relay '+JSON.stringify(metrics));
  check(metrics.consumed===2*width && metrics.puts===2,'provider byte count / writes');
  check(metrics.maxFirstReadAhead<=2*block,'source ran ahead of blocked provider');
  const replayStart=metrics.attempts;
  const bigReplay=await send(big,0,width,source(1,width,65));
  check(bigReplay.status===200 && bigReplay.json.reused===true,'full-width cold replay');
  check(metrics.attempts===replayStart,'cold replay wrote provider');

  // The original local part must survive an equal-length replacement,
  // a short/overflowing stream, and a pinned row with no trusted digest.
  const small=await newTask(3,5*MB);
  const initial=await send(small,0,3,source(1,3,65));
  check(initial.status===200 && initial.json.sha256===expectedSmall,'small first write');
  const replay=await send(small,0,3,source(1,3,65));
  check(replay.status===200 && replay.json.etag===initial.json.etag,'same bytes replay');
  const before=metrics.attempts;
  const wrong=await send(small,0,3,source(1,3,66));
  check(wrong.status===400 && wrong.json.code==='R2_PART_INVALID','equal-size wrong bytes');
  for (const length of [2,4]){
    const bad=await send(small,0,3,source(1,length,65));
    check(bad.status===400 && bad.json.code==='CHUNK_BYTES_MISMATCH','replay length mismatch '+JSON.stringify(bad));
  }
  check(metrics.attempts===before && await savedSha(small,0)===expectedSmall,'bad replay overwrote provider/receipt');
  await env.DB.prepare('UPDATE upload_parts SET sha256=NULL WHERE upload_id=? AND chunk_index=0').bind(small).run();
  const unknown=await send(small,0,3,source(1,3,65));
  check(unknown.status===409 && unknown.json.code==='UPLOAD_RESULT_UNKNOWN' && unknown.headers['cache-control']==='no-store',
    'unknown hash must fail closed');
  check(metrics.attempts===before,'unknown receipt caused provider PUT');

  // Sampled first-write still uses the existing client-supplied SHA
  // fast path; cold replay actually validates it against bytes.
  const sampled=await newTask(3,5*MB,'sha256-sample-v1-'+'f'.repeat(64));
  const missing=await newTask(3,5*MB);
  const absentBefore=metrics.attempts;
  Object.defineProperty(crypto,'DigestStream',{value:undefined,configurable:true});
  try {
    const unavailable=await send(missing,0,3,source(1,3,65));
    check(unavailable.status===503 && metrics.attempts===absentBefore,'missing native hash must not PUT or buffer');
    const firstSample=await send(sampled,0,3,source(1,3,65),expectedSmall);
    check(firstSample.status===200 && firstSample.json.sha256===expectedSmall,'sampled first write no longer hot path');
    const replayUnavailable=await send(sampled,0,3,source(1,3,65),expectedSmall);
    check(replayUnavailable.status===503 && metrics.attempts===absentBefore+1,'replay must hash bytes');
  } finally {delete crypto.DigestStream;}
  const beforeSampleReplay=metrics.attempts;
  const wrongSample=await send(sampled,0,3,source(1,3,66),expectedSmall);
  check(wrongSample.status===400 && wrongSample.json.code==='R2_PART_INVALID' && metrics.attempts===beforeSampleReplay,
    'sampled replay trusted client SHA instead of bytes');
  check((await send(sampled,0,3,source(1,3,65),expectedSmall)).status===200,'sampled same bytes replay');

  // New first-write integrity failures must not publish an ACK or D1
  // receipt, even if a provider write may already have been started.
  const failing=await newTask(3,5*MB);
  for(const length of [2,4]){
    const r=await send(failing,0,3,source(1,length,65));
    check(r.status===400 && r.json.code==='CHUNK_BYTES_MISMATCH' && await countParts(failing)===0,'first write length '+JSON.stringify(r));
  }
  const mismatchedFirst=await send(failing,0,3,source(1,3,66),expectedSmall);
  check(mismatchedFirst.status===400 && mismatchedFirst.json.code==='R2_PART_INVALID' && await countParts(failing)===0,'first legacy caller SHA mismatch ACK');
  const ac=new AbortController();
  const cancelled=await send(failing,0,3,source(1,3,65,{signalController:ac}),null,ac.signal);
  check(cancelled.status===503 && await countParts(failing)===0,'cancelled first write ACK: '+JSON.stringify(cancelled));
  const srcError=await send(failing,0,3,source(1,3,65,{reject:true}));
  check(srcError.status===503 && await countParts(failing)===0,'source failure ACK');
  providerMode='reject';
  const providerFailure=await send(failing,0,3,source(1,3,65));
  providerMode='';
  check(providerFailure.status===503 && await countParts(failing)===0,'provider failure ACK');
  // Inject a failure of the native digest sink, not a full-buffer fallback.
  Object.defineProperty(crypto,'DigestStream',{configurable:true,value:class {
    constructor(algorithm){
      const native=new NativeDigest(algorithm);
      const sink=native.getWriter();
      const broken=new WritableStream({async write(){
        const error=new Error('fixture: digest sink failure');
        await sink.abort(error);throw error;
      },abort:reason=>sink.abort(reason)});
      broken.digest=native.digest;
      return broken;
    }
  }});
  try {
    const digestFailure=await send(failing,0,3,source(1,3,65));
    check(digestFailure.status===503 && await countParts(failing)===0,'digest failure ACK');
  } finally {delete crypto.DigestStream;}
  check(await env.img_url.get('upload:'+failing),'failed write lost original task');
  const recovered=await send(failing,0,3,source(1,3,65));
  check(recovered.status===200 && recovered.json.sha256===expectedSmall && await countParts(failing)===1,'same-task recovery');
  check(await countParts(missing)===0,'missing hash attempt recorded a receipt');
  // Also pass the native fixed-length relay through the real R2 binding of
  // this disposable Workerd; the controlled consumer above measures lag.
  const nativeEnv={...bindings,BASIC_USER:'fixture-other'};
  const nativeId=await newTask(3,5*MB,'legacy-real-local-r2',nativeEnv);
  const realWrite=await send(nativeId,0,3,source(1,3,65),null,undefined,nativeEnv);
  check(realWrite.status===200 && realWrite.json.sha256===expectedSmall,'real local R2 binding first write '+JSON.stringify(realWrite));
  const realReplay=await send(nativeId,0,3,source(1,3,65),null,undefined,nativeEnv);
  check(realReplay.json.reused===true && realReplay.json.etag===realWrite.json.etag,'real local R2 replay');
  const realTask=await bindings.img_url.get('upload:'+nativeId,{type:'json'});
  await bindings.R2_BUCKET.resumeMultipartUpload(realTask.r2Multipart.key,realTask.r2Multipart.uploadId)
    .complete([{partNumber:1,etag:realWrite.json.etag}]);
  const actual=await bindings.R2_BUCKET.get(realTask.r2Multipart.key);
  check(actual.size===3 && new Uint8Array(await actual.arrayBuffer()).every(byte=>byte===65),'local R2 object differs');
  return Response.json({native:true, localR2Binding:true,dualMs,metrics,firstWriteBytes:2*width,largeReplayBytes:width});
}};
`;

let mf;
try {
  mf = new Miniflare({
    modules:true, modulesRules:[{type:'ESModule',include:['**/*.js','**/*.mjs']}],
    modulesRoot: root, scriptPath:join(root,'r2-pinned-verifier-worker.mjs'), script:workerSource,
    rootPath:scratch, host:'127.0.0.1', cf:false, compatibilityDate:'2026-05-03',
    compatibilityFlags:['enable_request_signal'], bindings:{BASIC_USER:'fixture',BASIC_PASS:'local-only'},
    kvNamespaces:['img_url'], d1Databases:['DB'], r2Buckets:['R2_BUCKET'], outboundService:()=>{throw new Error('Unexpected external fetch')},
  });
  assert.equal((await ensureSchema(await mf.getBindings())).ok,true);
  const r=await mf.dispatchFetch('http://localhost/verify',{method:'POST',
    body:JSON.stringify({expectedLarge:expected(partSize,65),expectedSmall:expected(3,65)})});
  const body=await r.text();
  assert.equal(r.status,200,body);
  const result=JSON.parse(body);
  assert.equal(result.native,true);
  assert.equal(result.localR2Binding,true);
  console.log(JSON.stringify(result));
} finally {
  await mf?.dispose();
  await rm(scratch,{recursive:true,force:true});
}
