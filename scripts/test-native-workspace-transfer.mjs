import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
globalThis.window=globalThis;
const {installWorkspaceTransfers,droppedFiles,TransferPanel,TransferView,taskCard}=await import('../assets/js/native-workspace/transfer.mjs');
const {uploadRole,publicUploadNodes,receiptURL}=await import('../assets/js/native-workspace/transfer-state.mjs');
const origin='https://workspace.test',nodes=[{id:'r2',label:'R2',maxBytes:64*1024**2,directThreshold:1024**2,supportsChunkUpload:true}];
const auth=(role='admin',epoch=1)=>({epoch,status:role,session:role==='admin'?{
  role:'admin',mode:'workspace',auth:{authenticated:true,authRequired:true}}:
  ['open','guest'].includes(role)?{role:role==='open'?'public':'guest',mode:role==='open'?'open':'guest-upload',canPublicUpload:true,
    auth:{authRequired:role==='guest',authenticated:role==='open',uploadBootstrap:{version:1,status:200,storage:{
      guestUpload:{enabled:true,maxFileSize:1280},...(role==='open'?{telegram:{configured:true}}:{}),
      uploadLimits:{telegram:{maxBytes:4*1024**2,directThreshold:1280,supportsChunkUpload:false}},
    }}}}:null});
async function wait(test,label='predicate') {
  for(let i=0;i<200;i++){if(test())return;await delay(2);}
  assert.fail('Timed out: '+label);
}
function rig({role='admin',handle,write,existing={},options=nodes,wrapClient}={}) {
  const calls=[],xhrs=[],receipts=[],prefs=new Map(Object.entries(existing)),reads=[],events=[];
  const storage={get length(){return prefs.size;},key:i=>[...prefs.keys()][i],getItem:k=>(reads.push(k),prefs.get(k)??null),setItem:(k,v)=>prefs.set(k,v),removeItem:k=>prefs.delete(k)};
  const ws={auth:auth(role),route:{section:'home',path:''},verifiedFetch:(u,i)=>net(u,i,true),
    navigate(){},onUploadReceipt:r=>receipts.push(r),verify(){ws.auth=auth('pending',ws.auth.epoch+1);tx.syncSession();}};
  async function net(u,init,guarded) {
    const path=new URL(u,origin).pathname,body=init.body?JSON.parse(init.body):{};
    calls.push({path,guarded,body,init});
    if(path==='/api/manage/upload/options')return Response.json({options});
    return handle?handle(path,body,init):Response.json({error:'fixture'}, {status:400});
  }
  globalThis.location={origin};
  globalThis.localStorage=storage;
  globalThis.XMLHttpRequest=class {
    upload={};headers=new Headers();
    open(method,u){this.url=new URL(u,origin);this.method=method;}
    setRequestHeader(k,v){this.headers.set(k,v);}
    getResponseHeader(){return null;}
    send(body){this.body=body;xhrs.push(this);write?.(this);}
    abort(){this.onabort?.();}
    reply(data,status=200){this.status=status;this.responseText=JSON.stringify(data);this.onload?.();}
  };
  const win={location:{origin},document:{},localStorage:storage,KVaultUploadEngine:globalThis.KVaultUploadEngine,
    KVaultUploadUrlTransfer:globalThis.KVaultUploadUrlTransfer,dispatchEvent:e=>events.push(e),fetch:(u,i)=>net(u,i,false)};
  const engine=win.KVaultUploadEngine;
  const tx=installWorkspaceTransfers(ws,{win,reactive:x=>x,...(wrapClient&&{engine:{
    ...engine, createAdminFilesUploader:binding=>wrapClient(engine.createAdminFilesUploader(binding))}})});
  return {tx,ws,calls,xhrs,prefs,reads,receipts,events,win};
}

test('no side effects on import/install; all pre-auth surfaces fail closed including private history',async()=>{
  for(const role of ['pending','anonymous','error']){
    const f=rig({role,existing:{uploadHistory:'[{"url":"/file/private"}]'}});
    assert.equal(f.tx.open('history'),false);
    assert.equal(await f.tx.drop([new File(['s'],'x')],'private'),false);
    assert.equal(await f.tx.addLinks('https://cdn.test/f',''),false);
    assert.deepEqual(f.calls,[]);assert.deepEqual(f.reads,[]);assert.deepEqual(f.tx.state.tasks,[]);
  }
  const fake=auth('admin');fake.session.auth.authRequired=false;assert.equal(uploadRole(fake),null);
  const guest=auth('guest');guest.session.mode='guest-airdrop';assert.equal(uploadRole(guest),null);
  assert.throws(()=>receiptURL('/not-a-receipt',origin));
  assert.throws(()=>receiptURL('/file/..',origin));assert.throws(()=>receiptURL('https://other.test/file/z',origin));
});

test('Home/picker/files share one queue, original path and actual server receipt; never reload on a tab switch',async()=>{
  const f=rig();let picked=0;
  assert.strictEqual(installWorkspaceTransfers(f.ws),f.tx);f.tx.bindPicker(()=>picked++);
  assert.equal(f.ws.uploadTo('原目录'),true);assert.equal(picked,1);
  f.ws.route={section:'files',path:'别处'};
  const file=new File(['abcd'],'任意名.txt');
  await f.tx.picked([file]);await wait(()=>f.xhrs.length===1);
  const req=f.xhrs[0],row=f.tx.state.tasks[0];
  assert.equal(req.url.pathname,'/api/manage/upload/direct');assert.equal(req.body.get('folderPath'),'原目录');
  req.upload.onload({lengthComputable:true,loaded:4,total:4});assert.notEqual(row.status,'done');
  assert.deepEqual(f.receipts,[]);
  f.ws.route={section:'settings',path:''};f.tx.close();f.tx.open('queue','');
  assert.deepEqual(f.calls.map(c=>[c.path,c.guarded]),[['/api/manage/upload/options',true]]);
  req.reply([{src:'/file/r2:目录/#?%',fileName:'server.txt',size:4}]);await f.tx.idle();
  assert.equal(row.status,'done');assert.equal(row.url,origin+'/file/'+encodeURIComponent('r2:目录/#?%'));
  assert.equal(f.receipts.length,1);assert.equal(f.receipts[0].folderPath,'原目录');assert.equal(f.receipts[0].name,'server.txt');assert.equal(f.receipts[0].deliveryKey,'r2:目录/#?%');assert.equal(f.receipts[0].nameKnown,true);assert.equal(f.events[0].detail,undefined);
  assert.equal(f.xhrs.length,1);f.tx.open('history','');assert.equal(f.tx.state.history[0].url,row.url);
  assert.equal(f.prefs.get('uploadHistory').includes('FormData'),false);
});

test('consuming an expired picker or a late receipt cannot replace a private upload with a public write',async()=>{
  const f=rig();f.tx.choose('admin-folder');f.ws.auth=auth('guest',2);f.tx.syncSession();
  assert.equal(await f.tx.picked([new File(['file'],'x')]),false);
  assert.deepEqual(f.xhrs,[]);assert.equal(f.tx.open('queue','private'),false);
  f.ws.auth=auth('admin',3);f.tx.syncSession();await f.tx.drop([new File(['z'],'x')],'a');await wait(()=>f.xhrs.length===1);
  f.ws.auth=auth('guest',4);f.tx.syncSession();
  f.xhrs[0].reply([{src:'/file/private'}]);await f.tx.idle();
  assert.deepEqual(f.receipts,[]);assert.deepEqual(f.tx.state.tasks,[]);assert.equal(f.prefs.has('kvault:guest-upload-history:v1'),false);
});

test('valid public admission uses root, known public limits, isolated history, no management read/write',async()=>{
  for(const role of ['guest','open']){
    const f=rig({role,existing:{uploadHistory:JSON.stringify([{name:'private',url:'/file/old'}])}});
    f.tx.open('history','');await f.tx.drop([new File(['s'],'guest')],'');await wait(()=>f.xhrs.length===1);
    assert.equal(f.xhrs[0].url.pathname,'/upload');assert.equal(f.xhrs[0].body.get('storageMode'),'telegram');
    assert.equal(f.xhrs[0].body.get('folderPath'),'');
    f.xhrs[0].reply([{src:'/file/guest'}]);await f.tx.idle();
    assert.equal(f.calls.length,0);assert.equal(f.reads.includes('uploadHistory'),false);
    assert.equal(JSON.parse(f.prefs.get('kvault:guest-upload-history:v1'))[0].name,'guest');
    await f.tx.drop([new File([new Uint8Array(1281)],'too big')],'');
    assert.equal(f.tx.state.tasks.at(-1).status,'failed');assert.equal(f.xhrs.length,1);
    assert.equal(await f.tx.drop([new File(['private'],'x')],'private/path'),false);
  }
  const guest=auth('guest');guest.session.auth.uploadBootstrap.storage.r2={configured:true};
  assert.deepEqual(publicUploadNodes(guest.session,'guest'),[]);
});

test('lost direct reply, malformed success and cancelling an in-flight direct request cannot replay',async()=>{
  for(const what of ['network','empty','cancel','bad-src','wrong-size']){
    const f=rig();await f.tx.drop([new File(['x'],'x')],'');
    await wait(()=>f.xhrs.length===1);const [req]=f.xhrs,[row]=f.tx.state.tasks;
    if(what==='network')req.onerror();if(what==='empty')req.reply([]);
    if(what==='wrong-size')req.reply([{src:'/file/x',size:45}]);
    if(what==='cancel')await f.tx.cancel(row);if(what==='bad-src')req.reply([{src:'/file/..'}]);
    await f.tx.idle();
    assert.equal(row.status,'unknown',what);assert.equal(f.tx.retry(row),false);
    await f.tx.idle();assert.equal(f.xhrs.length,1);assert.deepEqual(f.receipts,[]);assert.equal(f.prefs.has('uploadHistory'),false);
  }
});

test('queued cancellation stops automatic dispatch; explicit retry still uses its original destination',async()=>{
  const f=rig();
  await f.tx.drop(['1','2','3'].map(name=>new File(['x'],name)),'here');
  await wait(()=>f.xhrs.length===2);
  const third=f.tx.state.tasks[2];assert.equal(third.status,'queued');await f.tx.cancel(third);
  f.xhrs[0].reply([{src:'/file/a'}]);f.xhrs[1].reply([{src:'/file/b'}]);await f.tx.idle();
  assert.equal(f.xhrs.length,2);assert.equal(third.status,'cancelled');
  f.ws.route={section:'files',path:'somewhere-else'};assert.equal(f.tx.retry(third),true);
  await wait(()=>f.xhrs.length===3);assert.equal(f.xhrs[2].body.get('folderPath'),'here');f.xhrs[2].reply([{src:'/file/c'}]);await f.tx.idle();
  assert.equal(f.receipts.length,3);
});

test('only admins get two shared slots for files and URLs regardless of legacy preferences',async()=>{
  for(const [role,existing,slots] of [['admin',{},2],['admin',{parallelUpload:'0'},2],['admin',{parallelUpload:'1'},2],
    ['guest',{parallelUpload:'1'},1],['open',{parallelUpload:'1'},1]]){
    const gate=Promise.withResolvers();
    const f=rig({role,existing,async handle(path,body){
      if(body.action==='probe')return Response.json({ok:true,rangeChunked:false});
      await gate.promise;
      return new Response(JSON.stringify({type:'result',status:200,data:[{src:'/file/from-url',size:1}]})+'\n',
        {headers:{'Content-Type':'application/x-ndjson'}});
    }});
    await f.tx.drop([new File(['a'],'a')],'');
    await wait(()=>f.xhrs.length===1);
    await f.tx.addLinks('https://cdn.test/b','');
    await f.tx.drop([new File(['c'],'c')],'');
    const state=()=>f.tx.state.tasks.map(r=>r.status);
    assert.deepEqual(state(),['running',slots===2?'running':'queued','queued']);
    f.xhrs[0].reply([{src:'/file/a',size:1}]);
    await wait(()=>state()[0]==='done' && state()[1]==='running' && f.xhrs.length===slots);
    assert.deepEqual(state(),['done','running',slots===2?'running':'queued']);
    gate.resolve();
    await wait(()=>f.xhrs.length===2);
    f.xhrs[1].reply([{src:'/file/c',size:1}]);
    await f.tx.idle();
    assert.deepEqual(state(),['done','done','done']);
    assert.equal(f.reads.includes('parallelUpload'),false);
  }
});

const telegramNode={id:'telegram',label:'Telegram',maxBytes:2*1024**3,directThreshold:20*1024**2,
  supportsChunkUpload:true,streamDirect:true};

// Drive the real queue and XHR callbacks with a virtual link. Advancing to the
// next event also lets us check for stalls without wall-clock timing assertions.
test('Telegram sustained batches hide slow replies with bounded, single-body dispatch',async t=>{
  const start=1_800_000_000_000, size=256*1024, count=32;
  t.mock.timers.enable({apis:['Date'],now:start});
  const pending=[];
  let bodies=0,active=0,peak=0;
  const f=rig({options:[telegramNode],write(xhr){
    ++bodies;
    peak=Math.max(peak,++active);
    pending.push({at:Date.now()+100,run(){
      --bodies;
      xhr.upload.onload({lengthComputable:true,loaded:size,total:size});
    }},{at:Date.now()+3100,run(){
      --active;
      xhr.reply([{src:'/file/'+xhr.body.name,size}]);
    }});
  }});
  await f.tx.drop(Array.from({length:count},(_,i)=>new File([new Uint8Array(size)],'photo-'+i)),'album');
  let firstRowReads=0;
  f.tx.state.tasks=new Proxy(f.tx.state.tasks,{get(rows,key){
    if(key==='0')firstRowReads++;
    return rows[key];
  }});
  for(let i=0;i<2*count;i++){
    await new Promise(setImmediate);
    assert.ok(bodies<=1,'only one browser request body may be sending');
    const next=pending.sort((a,b)=>a.at-b.at).shift();
    assert.ok(next,'batch stalled');
    t.mock.timers.tick(next.at-Date.now());
    next.run();
  }
  await f.tx.idle();
  t.diagnostic('32 × 256 KiB, 100 ms body + 3000 ms reply: '+(Date.now()-start)+' ms, peak '+peak);
  assert.equal(f.xhrs.length,count);
  assert.equal(new Set(f.receipts.map(r=>r.name)).size,count);
  assert.ok(f.tx.state.tasks.every(row=>row.status==='done'));
  assert.ok(peak>2 && peak<=6);
  assert.ok(firstRowReads<10,'scheduling should move past completed rows, reads: '+firstRowReads);
});

test('Telegram retries only a proven admin direct refusal after cooldown and cancellation wins',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1_800_000_000_000});
  for(const cancel of [false,true]){
    const f=rig({options:[telegramNode]});
    const records=retryRecord(f,{id:'unrelated-1234'});
    const file=new File(['text'],'file.txt');
    await f.tx.drop([file],'docs');
    await new Promise(setImmediate);
    const [first]=f.xhrs,[row]=f.tx.state.tasks;
    first.upload.onload({lengthComputable:true,loaded:4,total:4});
    first.getResponseHeader=()=> '2';
    first.reply({code:'TG_RATE_LIMITED',retryable:true,retryAfter:2,directRejected:true},429);
    await new Promise(setImmediate);
    assert.equal(row.status,'running');
    assert.equal(row.bytes,0);
    assert.match(row.detail,/频道/);
    assert.equal(records.map.get(row.id).outcomeUnknown,true,'the in-flight record stays fenced');
    if(cancel)assert.equal(await f.tx.cancel(row),true);
    t.mock.timers.tick(1999);
    await new Promise(setImmediate);
    assert.equal(f.xhrs.length,1);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    if(!cancel){
      assert.equal(f.xhrs[1].body,file);
      f.xhrs[1].reply([{src:'/file/saved',size:4}]);
    }
    await f.tx.idle();
    assert.equal(f.xhrs.length,cancel?1:2);
    assert.equal(row.status,cancel?'cancelled':'done');
    assert.equal(f.receipts.length,cancel?0:1);
    assert.equal(records.access.filter(k=>k==='lock').length,1);
    assert.equal(records.map.get(row.id).outcomeUnknown,false);
  }
});

test('Telegram stops on conflicting retry evidence and bounds consecutive FloodWait retries',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1_800_000_000_000});
  const refused={code:'TG_RATE_LIMITED',retryable:true,retryAfter:4,directRejected:true};
  for(const [body,header,attempts] of [[refused,'5',1],[{...refused,result:{src:'/file/conflict'}},'4',1],
    [{...refused,retryAfter:301},'301',1],[refused,'4',3]]){
    const f=rig({options:[telegramNode]});
    await f.tx.drop([new File(['x'],'refused.txt')],'docs');
    for(let i=0;i<attempts;i++){
      await new Promise(setImmediate);
      const xhr=f.xhrs[i];
      xhr.getResponseHeader=()=>header;
      xhr.reply(body,429);
      await new Promise(setImmediate);
      t.mock.timers.tick(4000);
    }
    await new Promise(setImmediate);
    assert.equal(f.xhrs.length,attempts);
    assert.equal(f.tx.state.tasks[0].status,'failed');
    assert.deepEqual(f.receipts,[]);
    await f.tx.idle();
  }
});

test('Telegram direct files overlap only the reply, keep independent receipts and never replay a lost response',async t=>{
  const digest=t.mock.method(crypto.subtle,'digest');
  const f=rig({options:[telegramNode]});
  await f.tx.drop(['a','b','c'].map(name=>new File(['x'],name)),'photos');
  await wait(()=>f.xhrs.length===1);
  const [first]=f.xhrs;
  assert.equal(digest.mock.callCount(),0,'direct files need no checkpoint namespace');
  assert.equal(first.body.name,'a');
  const sent={lengthComputable:true,loaded:1,total:1};
  first.upload.onprogress(sent);
  await Promise.resolve();
  assert.equal(f.xhrs.length,1,'progress alone must not admit the next body');
  first.upload.onload(sent);
  await wait(()=>f.xhrs.length===2,'second file before the first receipt');
  const second=f.xhrs[1];
  second.upload.onload(sent);
  assert.equal(f.xhrs.length,2);
  assert.equal(f.tx.state.tasks[2].status,'queued');
  assert.deepEqual(f.receipts,[]);
  second.reply([{src:'/file/second'}]);
  await wait(()=>f.xhrs.length===3);
  first.onerror();
  f.xhrs[2].reply([{src:'/file/last'}]);
  await f.tx.idle();
  assert.equal(f.xhrs.length,3);
  assert.deepEqual(f.receipts.map(r=>[r.name,r.folderPath]),[[second.body.name,'photos'],['c','photos']]);
  const unknown=f.tx.state.tasks.find(t=>t.name===first.body.name);
  assert.equal(unknown.status,'unknown');
  assert.equal(f.tx.retry(unknown),false);
});

test('Telegram FloodWait holds unsent direct files and lets the user cancel during the wait',async()=>{
  const f=rig({options:[telegramNode]});
  await f.tx.drop(['a','b'].map(name=>new File(['x'],name)),'');
  await wait(()=>f.xhrs.length===1);
  f.xhrs[0].reply({code:'TG_RATE_LIMITED',retryAfter:30,retryable:true},429);
  await wait(()=>f.tx.state.tasks.some(t=>t.status==='failed'));
  const waiting=f.tx.state.tasks.find(t=>t.status==='running');
  await wait(()=>waiting.detail.includes('频道') || f.xhrs.length>1);
  assert.equal(f.xhrs.length,1);
  assert.equal(await f.tx.cancel(waiting),true);
  await f.tx.idle();
  assert.equal(waiting.status,'cancelled');
  assert.equal(f.xhrs.length,1);
});

test('Telegram starts the next multipart file after the last part receipt while complete is pending',async()=>{
  const M=1024**2,gate=Promise.withResolvers(),inits=[];
  const f=rig({options:[{...telegramNode,directThreshold:M}],async handle(path,body){
    if(path.endsWith('/init')){
      inits.push(body.fileName);
      return Response.json({uploadId:inits.length.toString().repeat(32),storageMode:'telegram',resumed:false,
        chunkSize:body.chunkSize,totalChunks:1,firstPermit:{chunkIndex:0,ticket:'first-'+inits.length,validForMs:15000}});
    }
    assert.ok(path.endsWith('/complete'));
    if(body.uploadId.startsWith('1'))await gate.promise;
    return Response.json({src:'/file/'+body.uploadId});
  }});
  await f.tx.drop(['a','b'].map(name=>new File([new Uint8Array(M+1)],name)),'');
  await wait(()=>f.xhrs.length===1);
  assert.equal(f.tx.state.tasks[1].status,'queued');
  assert.deepEqual(inits,['a']);
  const confirm=(xhr,n)=>{
    assert.equal(xhr.headers.get('X-Upload-Permit'),'first-'+n);
    xhr.reply({success:true,partNumber:1,etag:'part',sha256:xhr.headers.get('X-Chunk-SHA256')});
  };
  confirm(f.xhrs[0],1);
  await wait(()=>f.xhrs.length===2);
  assert.deepEqual(inits,['a','b']);
  assert.deepEqual(f.receipts,[]);
  confirm(f.xhrs[1],2);
  gate.resolve();
  await f.tx.idle();
  assert.equal(f.receipts.length,2);
  assert.ok(!f.calls.some(c=>c.path.endsWith('/prepare')));
});

test('Telegram workspace overlaps one local part with the previous receipt and waits for all three',async()=>{
  const M=1024**2;
  const f=rig({options:[{ ...telegramNode, directThreshold:M }],handle(path,body){
    if(path.endsWith('/init'))return Response.json({uploadId:'a'.repeat(32),storageMode:'telegram',resumed:false,
      telegramPipeline:true,chunkSize:M,totalChunks:3});
    if(path.endsWith('/prepare'))return Response.json({state:'send',ticket:'first',validForMs:15000});
    assert.ok(path.endsWith('/complete'));
    assert.deepEqual(body.parts.map(p=>p.partNumber),[1,2,3]);
    return Response.json({src:'/file/local'});
  }});
  await f.tx.drop([new File([new Uint8Array(3*M)],'parts.bin')],'');
  const sent=i=>f.xhrs[i].upload.onload({lengthComputable:true,loaded:M,total:M});
  const confirm=i=>f.xhrs[i].reply({success:true,partNumber:i+1,etag:'part-'+i,
    chunkIndex:i,size:M,sha256:f.xhrs[i].headers.get('X-Chunk-SHA256')});
  await wait(()=>f.xhrs.length===1);
  sent(0);
  await wait(()=>f.xhrs.length===2);
  sent(1);
  assert.equal(f.xhrs[1].headers.get('X-Telegram-Pipeline'),'1');
  assert.equal(f.xhrs[1].headers.has('X-Upload-Permit'),false);
  confirm(0);
  await wait(()=>f.xhrs.length===3);
  sent(2);
  confirm(2);
  await delay(0);
  assert.equal(f.calls.some(c=>c.path.endsWith('/complete')),false);
  assert.deepEqual(f.receipts,[]);
  confirm(1);
  await f.tx.idle();
  assert.equal(f.calls.filter(c=>c.path.endsWith('/prepare')).length,1);
  assert.equal(f.receipts.length,1);
});

test('actual range upload reuses server part receipts, completion, and authorized requests only',async()=>{
  const M=1024**2,size=8*M+3,id='a'.repeat(32), indexes=[];
  const f=rig({handle(path,body){
    if(path.endsWith('/init')){assert.equal(body.folderPath,'here');return Response.json({uploadId:id,chunkSize:8*M,totalChunks:2,storageMode:'r2'});}
    assert.ok(path.endsWith('/complete'));assert.deepEqual(body.parts,[{partNumber:1,etag:'e1'},{partNumber:2,etag:'e2'}]);
    return Response.json({src:'/file/real-r2',size});
  },write(xhr){const n=1+Number(xhr.url.searchParams.get('chunkIndex'));indexes.push(n);
    xhr.reply({success:true,partNumber:n,etag:'e'+n,sha256:xhr.headers.get('X-Chunk-SHA256')});}});
  await f.tx.drop([new File([new Uint8Array(size)],'big.bin')],'here');await f.tx.idle();
  assert.deepEqual(indexes.sort(),[1,2]);assert.equal(f.receipts.length,1);assert.equal(f.tx.state.tasks[0].status,'done');
  assert.deepEqual(f.calls.map(x=>x.path),['/api/manage/upload/options','/api/manage/upload/init','/api/manage/upload/complete']);
  assert.equal(f.calls.every(x=>x.guarded),true);assert.equal([...f.prefs.keys()].some(x=>x.startsWith('adminChunkResume:')),false);
});

test('file cards show the current upload rate and stop estimating while waiting for a receipt',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const f=rig(),size=64*1024;
  await f.tx.drop([new File([new Uint8Array(size)],'file.bin')],'');
  await wait(()=>f.xhrs.length===1);
  const request=f.xhrs[0],card=()=>taskCard(f.tx.state.tasks[0]);
  now+=1000;
  request.upload.onprogress({lengthComputable:true,loaded:20000,total:80000});
  assert.equal(card().amount,'已发送 16.0 KiB / 64.0 KiB');
  assert.equal(card().percent,25);
  assert.equal(card().rate,'16.0 KiB/s');
  assert.equal(card().eta,'剩余约 3 秒');
  request.upload.onload({lengthComputable:true,loaded:80000,total:80000});
  assert.equal(card().percent,99);
  assert.equal(card().rate,'');assert.equal(card().eta,'');
  request.reply([{src:'/file/ok',size}]);await f.tx.idle();
  assert.equal(card().percent,100);
});

test('resumed upload sums parallel sends without counting the restored part as new traffic',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const M=1024**2,chunkSize=5*M,size=3*chunkSize;
  const file=new File([new Uint8Array(size)],'resume.bin');
  const hash=await globalThis.KVaultUploadEngine.hashFileBlob(file.slice(0,chunkSize));
  const f=rig({handle(path){
    if(path.endsWith('/init'))return Response.json({uploadId:'a'.repeat(32),chunkSize,totalChunks:3,storageMode:'r2',
      uploadedChunks:[0],parts:[{partNumber:1,etag:'first'}],partChecksums:[hash]});
    return Response.json({src:'/file/resumed',size});
  }});
  await f.tx.drop([file],'');await wait(()=>f.xhrs.length===2);
  const row=f.tx.state.tasks[0];
  assert.equal(row.bytes,chunkSize);assert.equal(taskCard(row).rate,'');
  f.xhrs[0].upload.onprogress({lengthComputable:true,loaded:M,total:chunkSize});
  now+=1000;
  f.xhrs[1].upload.onprogress({lengthComputable:true,loaded:M,total:chunkSize});
  assert.equal(taskCard(row).amount,'已发送 7.0 MiB / 15.0 MiB');
  assert.equal(taskCard(row).rate,'2.0 MiB/s');
  assert.equal(taskCard(row).eta,'剩余约 4 秒');
  for(const xhr of f.xhrs){
    const partNumber=1+Number(xhr.url.searchParams.get('chunkIndex'));
    xhr.reply({success:true,partNumber,etag:'e'+partNumber,sha256:xhr.headers.get('X-Chunk-SHA256')});
  }
  await f.tx.idle();assert.equal(row.status,'done');
});

test('native multipart pause preserves original session; ambiguous cancel is not retryable',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  for(const outcome of ['pause','cancel-unknown','cancel-confirmed']){
    const id='8'.repeat(32),size=1*1024**2+1;
    const f=rig({handle(path,body){
      if(path.endsWith('/init'))return Response.json({uploadId:id,chunkSize:5*1024**2,totalChunks:1,storageMode:'r2'});
      if(path.endsWith('/abort'))return Response.json(outcome==='cancel-confirmed'?{ok:true}:{ok:true,alreadyCompleted:true});
      if(path.endsWith('/complete'))return Response.json({src:'/file/resumed',size});assert.fail(path);
    }});
    await f.tx.drop([new File([new Uint8Array(size)],'part.bin')],'dest');await wait(()=>f.xhrs.length===1);
    const row=f.tx.state.tasks[0];
    if(outcome==='pause'){
      now+=1000;
      f.xhrs[0].upload.onprogress({lengthComputable:true,loaded:512*1024,total:size});
      assert.equal(taskCard(row).rate,'512.0 KiB/s');
      assert.equal(taskCard(row).eta,'剩余约 2 秒');
      assert.equal(f.tx.pause(row),true);await f.tx.idle();assert.equal(row.status,'paused');
      assert.equal(taskCard(row).rate,'');assert.equal(taskCard(row).eta,'');
      const saved=new Map(f.prefs);
      assert.deepEqual(f.tx.clearableIds(),[]);assert.equal(f.tx.clearCompleted([row.id],1),0);assert.deepEqual(f.prefs,saved);
      assert.equal(f.calls.some(c=>c.path.endsWith('/abort')),false);assert.equal(f.tx.retry(row),true);
      await wait(()=>f.xhrs.length===2);const inits=f.calls.filter(c=>c.path.endsWith('/init'));assert.equal(inits[1].body.uploadId,id);
      assert.equal(taskCard(row).rate,'');
      f.xhrs[1].reply({success:true,partNumber:1,etag:'e',sha256:f.xhrs[1].headers.get('X-Chunk-SHA256')});await f.tx.idle();assert.equal(row.status,'done');
    }else{
      const cleared=await f.tx.cancel(row);await f.tx.idle();assert.equal(cleared,outcome==='cancel-confirmed');
      assert.equal(row.status,outcome==='cancel-confirmed'?'cancelled':'unknown');
      assert.equal(f.calls.at(-1).body.uploadId,id);assert.equal(f.xhrs.length,1);
      if(outcome!=='cancel-confirmed')assert.equal(f.tx.retry(row),false);
    }
  }
});

test('same-page resume pins the paused multipart, even when its persisted checkpoint is gone or replaced',async t=>{
  const partSize=5*1024**2, size=partSize+17, original='a'.repeat(32), other='b'.repeat(32);
  for(const scenario of ['evicted','replaced','original-expired','cancel-retry'])await t.test(scenario,async()=>{
    let first=true, hash;
    const sent=[],inits=[];
    const f=rig({handle(path,body){
      if(path.endsWith('/init')){
        inits.push(body);
        if(first)return Response.json({uploadId:original,chunkSize:partSize,totalChunks:2,storageMode:'r2'});
        if(scenario==='original-expired'&&body.resumeOnly)return Response.json({code:'UPLOAD_EXPIRED'},{status:404});
        const same=body.uploadId===original;
        return Response.json({uploadId:same?original:other,chunkSize:partSize,totalChunks:2,storageMode:'r2',
          uploadedChunks:same?[0]:[],parts:same?[{partNumber:1,etag:'p0'}]:[],partChecksums:same?{0:hash}:{}});
      }
      if(scenario==='cancel-retry'&&path.endsWith('/abort'))return Response.json({ok:true});
      assert.ok(path.endsWith('/complete'));
      return Response.json({src:'/file/resumed',size});
    },write(xhr){
      const index=Number(xhr.url.searchParams.get('chunkIndex'));
      sent.push([xhr.url.searchParams.get('uploadId'),index]);
      if(first&&index===1)return; // Pause while the second part is in flight.
      const sha256=xhr.headers.get('X-Chunk-SHA256');
      if(first)hash=sha256;
      xhr.reply({success:true,partNumber:index+1,etag:'p'+index,sha256});
    }});
    await f.tx.drop([new File([new Uint8Array(size)],'resume.bin')],'original-folder');
    await wait(()=>hash&&sent.some(([,i])=>i===1));
    const row=f.tx.state.tasks[0];assert.ok(f.tx.pause(row));await f.tx.idle();
    const key=[...f.prefs.keys()].find(k=>k.startsWith('adminChunkResume:'));
    assert.ok(key);
    if(scenario==='replaced'){
      const foreign=JSON.parse(f.prefs.get(key));foreign.uploadId=other;
      f.prefs.set(key,JSON.stringify(foreign));
    }else f.prefs.delete(key);
    if(scenario==='cancel-retry'){
      assert.equal(await f.tx.cancel(row),true);assert.equal(row.status,'cancelled');
    }
    first=false;
    assert.equal(f.tx.retry(row),true);await f.tx.idle();
    const expected=scenario==='cancel-retry'?[undefined,undefined]:[original,true];
    assert.deepEqual(inits.map(b=>[b.uploadId,b.resumeOnly]),[[undefined,undefined],expected],scenario);
    assert.equal(inits[1].folderPath,'original-folder');
    if(scenario==='original-expired'){
      assert.equal(row.status,'unknown');assert.equal(f.tx.retry(row),false);
      assert.equal(f.receipts.length,0);assert.equal(sent.length,2);
    }else{
      assert.equal(row.status,'done');assert.equal(f.receipts.length,1);
      const expectedTail=scenario==='cancel-retry'?[[other,0],[other,1]]:[[original,1]];
      assert.deepEqual(sent.slice(0,2).sort((a,b)=>a[1]-b[1]),[[original,0],[original,1]]);
      assert.deepEqual(sent.slice(2).sort((a,b)=>a[1]-b[1]),expectedTail);
      if(scenario==='replaced')assert.equal(JSON.parse(f.prefs.get(key)).uploadId,other);
    }
  });
});

test('ambiguous cancellation and unsuccessful inspection retain the live slot; a verified receipt releases it',async()=>{
  const id='c'.repeat(32), bytes=Buffer.alloc(1024**2+11,9),file=new File([bytes],'pending.bin');
  const hash=b=>createHash('sha256').update(b).digest('hex'),digest=hash(hash(bytes));
  const active={uploadId:id,chunkSize:5*1024**2,totalChunks:1,storageMode:'r2'};
  let confirmed=false,slot,adapter;
  const f=rig({wrapClient(client){adapter=client;return {...client,upload(file,opts){
    if(opts.resumeSlot)slot=opts.resumeSlot;
    return client.upload(file,opts);
  }};},handle(path,body){
    if(path.endsWith('/abort'))return Response.json({ok:true,alreadyCompleted:true});
    assert.ok(path.endsWith('/init'));
    if(!body.resumeOnly)return Response.json(active);
    assert.equal(body.uploadId,id);
    return Response.json(confirmed?{completed:true,result:{src:'/file/confirmed',size:file.size},
      completionSha256:digest,chunkSize:active.chunkSize}:active);
  },write(xhr){if(xhr.url.pathname.endsWith('/direct'))xhr.reply([{src:'/file/next'}]);}});
  await f.tx.drop([file],'');await wait(()=>f.xhrs.length===1);
  const row=f.tx.state.tasks[0];
  assert.equal(await f.tx.cancel(row),false);await f.tx.idle();
  assert.equal(row.status,'unknown');assert.equal(f.tx.retry(row),false);
  // A different File in this same opaque slot is inadmissible while the old
  // outcome is unresolved. A different queue row would have its own slot.
  const next=()=>adapter.upload(new File(['x'],'next.bin'),{folderPath:'',storage:'r2',resumeSlot:slot});
  await assert.rejects(next(),{code:'UPLOAD_RESULT_UNKNOWN'});
  assert.equal(await f.tx.inspect(row),false);await assert.rejects(next(),{code:'UPLOAD_RESULT_UNKNOWN'});
  assert.equal(f.xhrs.length,1);
  confirmed=true;assert.equal(await f.tx.inspect(row),true);assert.equal(row.status,'done');
  assert.equal(f.receipts.length,1);assert.equal(f.xhrs.length,1);
  assert.equal((await next()).url,origin+'/file/next');assert.equal(f.xhrs.length,2);
});

test('a new login epoch cannot resume another owner’s in-memory queue session',async()=>{
  const file=new File([new Uint8Array(1024**2+1)],'accounts.bin'), ids=['d'.repeat(32),'e'.repeat(32)],inits=[];
  const f=rig({handle(path,body){
    if(path.endsWith('/init')){
      inits.push(body);return Response.json({uploadId:ids[inits.length-1],chunkSize:5*1024**2,totalChunks:1,storageMode:'r2'});
    }
    assert.ok(path.endsWith('/complete'));assert.equal(body.uploadId,ids[1]);return Response.json({src:'/file/new-owner'});
  }});
  await f.tx.drop([file],'');await wait(()=>f.xhrs.length===1);
  const old=f.tx.state.tasks[0];assert.equal(f.tx.pause(old),true);await f.tx.idle();
  const key=[...f.prefs.keys()].find(k=>k.startsWith('adminChunkResume:'));assert.ok(key);f.prefs.delete(key);
  f.ws.auth=auth('admin',2);f.tx.syncSession();
  assert.equal(f.tx.state.tasks.length,0);assert.equal(f.tx.retry(old),false);
  await f.tx.drop([file],'');await wait(()=>f.xhrs.length===2);
  const xhr=f.xhrs[1];assert.equal(xhr.url.searchParams.get('uploadId'),ids[1]);
  xhr.reply({success:true,partNumber:1,etag:'new',sha256:xhr.headers.get('X-Chunk-SHA256')});await f.tx.idle();
  assert.deepEqual(inits.map(b=>b.uploadId),[undefined,undefined]);assert.equal(f.receipts.length,1);
});

test('URL private probes and data stay with authenticated endpoint; only NDJSON result counts',async()=>{
  for(const which of ['good','truncated','gateway','malicious-receipt','public']){
    const f=rig({role:which==='public'?'guest':'admin', handle(path,b){
      if(b.action==='probe')return Response.json({ok:true,rangeChunked:false});
      if(which==='gateway')return Response.json({error:'upstream unavailable'},{status:502});
      const rows=[{type:'progress',phase:'transferring',receivedBytes:5,totalBytes:5}];
      if(which!=='truncated')rows.push({type:'result',status:200,data:[{src:which==='malicious-receipt'?'https://x.test/bad':'/file/saved',size:5,fileName:'saved.bin'}]});
      return new Response(rows.map(x=>JSON.stringify(x)).join('\n'),{headers:{'Content-Type':'application/x-ndjson'}});
    }});
    const link='https://cdn.test/secret?bearer=private';
    assert.equal(await f.tx.addLinks(link,which==='public'?'':'folder'),true);await f.tx.idle();
    const row=f.tx.state.tasks[0];const good=which==='good'||which==='public';
    assert.equal(row.status,good?'done':'unknown',which);assert.equal(f.receipts.length,which==='good'?1:0);
    assert.equal(f.calls.filter(c=>!c.body.action && !c.path.endsWith('options')).length,1);
    assert.equal(f.calls.every(c=>which==='public'?!c.guarded && c.path==='/api/upload-from-url':c.guarded),true);
    assert.equal(f.tx.retry(row),false);
    assert.ok([...f.prefs.values()].every(v=>!v.includes('bearer')&&!v.includes('cdn.test')));
  }
});

test('URL cards follow streamed names, read/write progress and the final receipt',async()=>{
  let send;
  const f=rig({handle(path,b){
    if(b.action==='probe')return Response.json({ok:true,fileName:'预检.mp4',size:4096});
    return new Response(new ReadableStream({start(controller){
      send=event=>event?controller.enqueue(new TextEncoder().encode(JSON.stringify(event)+'\n')):controller.close();
    }}),{headers:{'Content-Type':'application/x-ndjson'}});
  }});
  await f.tx.addLinks('https://cdn.test/%E5%8E%9F.mp4?token=private','');
  await wait(()=>!!send);
  const row=f.tx.state.tasks[0],card=()=>taskCard(row);
  assert.equal(card().name,'预检.mp4');
  assert.equal(card().status,'连接中');
  send({type:'phase',phase:'transferring',fileName:'实际.mp4',totalBytes:null,receivedBytes:1024});
  await wait(()=>row.driver.receivedBytes===1024);
  assert.equal(card().name,'实际.mp4');assert.equal(card().percent,null);
  assert.match(card().amount,/已读取 1.0 KiB/);
  send({type:'progress',phase:'transferring',storage:'telegram',chunkIndex:1,totalChunks:4,
    receivedBytes:2048,uploadedBytes:1024,totalBytes:4096});
  await wait(()=>row.driver.uploadedBytes===1024);
  assert.equal(card().status,'上传中');assert.equal(card().percent,50);
  assert.match(card().detail,/已上传 1.0 KiB.*1\/4/);
  send({type:'phase',phase:'saving',receivedBytes:4096});
  await wait(()=>row.driver.phase==='saving');
  assert.equal(card().status,'写入中');assert.equal(card().percent,99);
  send({type:'phase',phase:'finalizing'});
  await wait(()=>row.driver.phase==='finalizing');
  assert.equal(card().status,'确认中');assert.equal(card().percent,99);
  send({type:'result',status:200,data:[{src:'/file/ok',fileName:'回执.mp4',size:4096}]});send();
  await f.tx.idle();
  assert.equal(card().name,'回执.mp4');assert.equal(card().percent,100);
});

test('URL card names keep signed sources out of labels and prefer a custom name',()=>{
  const driver={fileName:'https://cdn.test/secret?key=private',fallbackName:'原文件.mp4'};
  const row={kind:'url',name:'URL 转存',status:'queued',driver};
  assert.equal(taskCard(row).name,'原文件.mp4');
  driver.fallbackName='remote_file';
  assert.equal(taskCard(row).name,'URL 转存');
  driver.customFileName='指定.mp4';
  assert.equal(taskCard(row).name,'指定.mp4');
});

test('URL range transfer reuses old probe/init/chunk/complete method; no new API',async()=>{
  const f=rig({handle(path,b){
    if(b.action==='probe')return Response.json({ok:true,rangeChunked:true,storage:'r2',fileName:'range.bin',size:6,
      chunkSize:3,totalChunks:2,validator:'etag-a',finalUrl:'https://cdn.test/file',acceptRanges:true});
    if(path.endsWith('/init')){assert.equal(b.folderPath,'d');assert.equal(b.uploadProtocol,2);return Response.json({uploadId:'7'.repeat(32),chunkSize:3,totalChunks:2,storageMode:'r2',parts:[{partNumber:1,etag:'e1',size:3}]});}
    if(path.endsWith('/url-chunk')){assert.equal(b.chunkIndex,1);return Response.json({success:true,partNumber:2,etag:'e2',size:3});}
    if(path.endsWith('/complete')){assert.deepEqual(b.parts.map(p=>p.etag),['e1','e2']);return Response.json({src:'/file/range',fileName:'range.bin',size:6});}
    assert.fail(path);
  }});
  await f.tx.addLinks('https://cdn.test/file','d');await f.tx.idle();
  const row=f.tx.state.tasks[0];assert.equal(row.status,'done',row.detail);
  assert.deepEqual(f.calls.map(c=>c.path),['/api/manage/upload/options','/api/manage/upload/url','/api/manage/upload/init','/api/chunked-upload/url-chunk','/api/manage/upload/complete']);
  assert.equal(f.calls.every(c=>c.guarded),true);assert.equal(f.receipts[0].size,6);
});

test('drop readers skip OS metadata; transfer component contains no nested app or primary nav',async()=>{
  const x=new File(['x'],'x'),junk=new File(['x'],'Thumbs.db');
  const entry=f=>({isFile:true,file:cb=>cb(f)});let i=0;
  const dir={name:'Photos',isDirectory:true,createReader:()=>({readEntries:cb=>cb(i++?[]:[entry(x),entry(junk)])})};
  const r=await droppedFiles({items:[{kind:'file',webkitGetAsEntry:()=>dir}],files:[]},()=>true);
  assert.deepEqual(r.files,[x]);assert.equal(r.folders.get(x),'Photos');assert.equal(r.truncated,false);
  assert.doesNotMatch(TransferPanel.template,/<iframe|<nav|createApp|workspace\/.*template/i);
});


test('directory drop sends each file to its own path and only creates empty leaves',async()=>{
  const f=rig({handle:(path,body)=>{assert.equal(path,'/api/manage/folders');return Response.json({success:true,path:body.path});}});
  const plain=new File(['a'],'plain.txt'),nested=new File(['a'],'nested.txt');
  const dirs=new Map([[nested,'Photos/2026']]);
  await f.tx.drop([plain,nested],'here',{folders:dirs,empty:['Photos/Empty','Photos/Empty']});
  await wait(()=>f.xhrs.length===2);
  assert.equal(f.xhrs[0].body.get('folderPath'),'here');
  f.xhrs[0].reply([{src:'/file/plain',fileName:'plain.txt'}]);
  assert.equal(f.xhrs[1].body.get('folderPath'),'here/Photos/2026');
  f.xhrs[1].reply([{src:'/file/nested',fileName:'nested.txt'}]);
  await f.tx.idle();
  assert.deepEqual(f.calls.filter(c=>c.path==='/api/manage/folders').map(c=>c.body),[{path:'here/Photos/Empty'}]);
  assert.equal(f.receipts[1].folderPath,'here/Photos/2026');
});

test('directory drop rejects guest paths and malformed names without uploading to root',async()=>{
  for(const role of ['admin','guest','open']){
    const f=rig({role});const a=new File(['a'],'plain.txt');
    assert.equal(await f.tx.drop([a],'',{folders:new Map([[a,role==='admin'?'Directory/../Oops':'Directory']]),empty:[]}),false);
    assert.equal(f.xhrs.length,0);assert.equal(f.calls.length,0);
  }
});

test('protected or expiring receipt/history never substitutes a raw direct link',async()=>{
  for(const sharePath of ['/s/r2%3Aabc%2Fq.txt','https://bad.test/leak','/s/../escape','']){
    const f=rig();
    await f.tx.drop([new File(['z'],'x')],'a');await wait(()=>f.xhrs.length===1);
    f.xhrs[0].reply([{src:'/file/opaque',sharePath,sharePasswordProtected:true}]);await f.tx.idle();
    const expected=sharePath.startsWith('/s/r2%3A') ? sharePath : '';
    const row=f.tx.state.tasks[0];assert.equal(row.status,'done');assert.equal(row.link,expected);
    f.tx.open('history','');assert.equal(f.tx.state.history[0].link,expected);
    assert.equal(f.receipts[0].key,'opaque');assert.equal(f.receipts[0].nameKnown,true);
  }
});

test('shared original metadata stays private and signed URL names are never copied to local storage',async()=>{
  const f=rig({handle(path,b){
    if(b.action==='probe')return Response.json({ok:true});
    return Response.json([{src:'/file/result',fileName:'https://outside.test/x?token=source-secret'}]);
  }});
  await f.tx.addLinks('https://outside.test/x?token=source-secret','');await f.tx.idle();
  assert.equal(f.receipts[0].name,'URL 转存');assert.equal(f.receipts[0].nameKnown,false);
  assert.doesNotMatch(f.prefs.get('uploadHistory'),/source-secret|outside\.test/);
});

test('URL cooldown limits user-initiated retries, and ambiguous public eligibility cannot start transfers',async()=>{
  const f=rig({role:'guest',handle(){
    return Response.json({error:'限流',code:'TG_RATE_LIMITED',retryAfter:60},{status:429,headers:{'Retry-After':'60'}});
  }});
  await f.tx.addLinks('https://cdn.test/f','');await f.tx.idle();
  const row=f.tx.state.tasks[0];assert.equal(row.status,'failed');assert.ok(row.cooldownUntil>Date.now()+50000);
  assert.deepEqual(f.tx.clearableIds(),[]);assert.deepEqual(f.tx.urlBatch('clear'),[]);
  assert.equal(await f.tx.applyUrlBatch('clear',[row.id],1),false);
  assert.equal(f.tx.retry(row),false);assert.equal(f.calls.length,1);
  f.ws.auth.session.auth.uploadBootstrap.storage.guestUpload.enabled=false;f.tx.syncSession();
  assert.equal(f.tx.open('queue'),false);assert.equal(f.tx.state.tasks.length,0);
});

test('unverified or cross-directory views may inspect the panel but cannot drop files to an implicit root',async()=>{
  const f=rig();f.ws.route={section:'files',path:'',category:'image',q:'',scope:'all'};
  assert.equal(f.tx.open('history'),true);assert.equal(f.tx.state.path,null);
  assert.equal(await f.tx.drop([new File(['x'],'x')]),false);assert.equal(f.xhrs.length,0);
  f.ws.route={section:'files',path:'a',category:'',q:'',scope:'folder'};
  assert.equal(await f.tx.drop([new File(['x'],'x')]),false);assert.equal(f.xhrs.length,0);
  f.ws.canUploadHere=()=>true;assert.equal(await f.tx.drop([new File(['x'],'x')]),true);
  await wait(()=>f.xhrs.length===1);assert.equal(f.xhrs[0].body.get('folderPath'),'a');f.xhrs[0].reply([{src:'/file/x'}]);await f.tx.idle();
});

test('the shipped Vue compiler compiles the native panel without a legacy template or another application',()=>{
  const decoder={textContent:'',_html:'',get innerHTML(){return this._html;},set innerHTML(v){this._html=v;this.textContent=v;},
    get children(){return [{getAttribute:()=>/foo="([\s\S]*?)"/.exec(this._html)?.[1]||''}];}};
  const sandbox={console,document:{createElement:()=>decoder}};sandbox.window=sandbox;sandbox.globalThis=sandbox;
  vm.runInNewContext(fs.readFileSync(new URL('../assets/vendor/vue.global.prod.min.js',import.meta.url),'utf8'),sandbox);
  for(const component of [TransferPanel,TransferView,TransferView.components.TransferHistory,
    TransferPanel.components.TransferContent,TransferView.components.TransferContent]){
    const issues=[],render=sandbox.Vue.compile(component.template,{onError:e=>issues.push(e),onWarn:e=>issues.push(e)});
    assert.deepEqual(issues,[]);assert.equal(typeof render,'function');
  }
  assert.doesNotMatch(TransferView.template,/<dialog|<iframe|<nav|createApp|workspace\/.*template/i);
  assert.equal(TransferView.template.match(/type="file"/g).length,1);
});


test('explicit preflight is scoped/read-only and a matching validated probe is reused, never shown after reauth',async()=>{
  let delayed;
  const f=rig({handle(path,b){
    if(b.action==='probe' && b.url.endsWith('delayed'))return new Promise(r=>{delayed=r;});
    if(b.action==='probe')return Response.json({ok:true,rangeChunked:false,size:24});
    return Response.json([{src:'/file/ok',size:24}]);
  }});
  f.tx.open('url','');f.tx.state.urlText='https://cdn.test/one';assert.equal(await f.tx.probe(),true);
  assert.match(f.tx.state.probeLabel,/单请求/);
  assert.equal(f.receipts.length,0);assert.equal(f.tx.state.tasks.length,0);
  await f.tx.addLinks('https://cdn.test/one','');await f.tx.idle();
  assert.equal(f.calls.filter(c=>c.body.action==='probe').length,1);
  assert.equal(f.receipts.length,1);
  f.tx.state.urlText='https://cdn.test/delayed';const pending=f.tx.probe();await wait(()=>!!delayed);
  f.ws.auth=auth('guest',2);f.tx.syncSession();delayed(Response.json({ok:true,rangeChunked:false,size:10,finalUrl:'https://secret.test'}));
  assert.equal(await pending,false);assert.equal(f.tx.state.probeLabel,'');assert.equal(f.tx.state.urlText,'');
});

test('preflight size refusal does not dispatch or change a matching source into a new upload',async()=>{
  const f=rig({handle(path,b){assert.equal(b.action,'probe');return Response.json({ok:true,exceedsLimit:true});}});
  f.tx.state.urlText='https://cdn.test/oversize';assert.equal(await f.tx.probe(),true);
  assert.equal(await f.tx.addLinks('https://cdn.test/oversize',''),false);
  assert.equal(f.tx.state.tasks.length,0);assert.equal(f.calls.filter(c=>c.body.url).length,1);
});

const registrySource=fs.readFileSync(new URL('../assets/js/transfer-center.js',import.meta.url),'utf8');
function attachCenter(f,storage=f.win.localStorage){
  const w={crypto:globalThis.crypto,localStorage:storage,addEventListener(){},removeEventListener(){}};
  vm.runInNewContext(registrySource,{window:w,setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),clearTimeout});
  f.win.KVaultTransferCenter=w.KVaultTransferCenter;return w.KVaultTransferCenter;
}
test('queue confirmation is scoped to the current user, surface and original verified receipt snapshot',async()=>{
  const f=rig({handle:(_path,b)=>b.action==='probe'?Response.json({ok:true,rangeChunked:false}):Response.json([{src:'/file/link',size:4}])});
  await f.tx.drop([new File(['a'],'item')],'folder');await wait(()=>f.xhrs.length===1);
  f.xhrs[0].reply([{src:'/file/one',sharePasswordProtected:true,sharePath:'/s/secret'}]);await f.tx.idle();
  const ids=f.tx.clearableIds();assert.equal(ids.length,1);
  await f.tx.addLinks('https://source.test/link','folder');await f.tx.idle();
  assert.equal(f.tx.clearableIds().length,2);
  const saved=new Map(f.prefs),before=f.calls.length,received=[...f.receipts];
  assert.equal(f.tx.clearCompleted(ids,99),0);
  f.ws.auth.checking=true;assert.equal(f.tx.clearCompleted(ids,1),0);f.ws.auth.checking=false;
  f.ws.auth=auth('guest',1);assert.equal(f.tx.clearCompleted(ids,1),0);f.ws.auth=auth();
  f.tx.close();assert.equal(f.tx.clearCompleted(ids,1),0);
  f.tx.open('history','');assert.equal(f.tx.clearCompleted(ids,1),0);assert.equal(f.tx.state.history.length,2);
  f.tx.open('queue','');f.tx.bindSection(true);assert.equal(f.tx.clearCompleted(ids,1),0);
  f.ws.route={section:'transfers',transferTab:'queue'};
  f.tx.state.message='preserve';assert.equal(f.tx.clearCompleted([...ids,...ids,'bogus'],1),1);
  assert.equal(f.tx.state.message,'preserve');assert.equal(f.tx.clearCompleted(ids,1),0);
  assert.deepEqual(f.tx.state.tasks.map(r=>r.kind),['url']);
  assert.equal(f.tx.clearCompleted(f.tx.clearableIds(),1),1);assert.equal(f.tx.state.tasks.length,0);
  assert.deepEqual(f.prefs,saved);assert.deepEqual(f.receipts,received);assert.equal(f.tx.state.history.length,2);
  assert.equal(f.calls.length,before);assert.equal(f.xhrs.length,1);
  f.tx.dispose();
});

test('clearing a mixed queue leaves pending, unknown, paused and retryable cancellations untouched',async()=>{
  const f=rig();
  await f.tx.drop(['done','unknown','running','paused','cancelled','running2','queued'].map(name=>new File(['x'],name)),'');
  await wait(()=>f.xhrs.length===2);
  const [ok,uncertain,running,paused,cancelled,running2,queued]=f.tx.state.tasks;
  assert.equal(f.tx.pause(paused),true);assert.equal(await f.tx.cancel(cancelled),true);
  f.xhrs[0].reply([{src:'/file/one'}]);f.xhrs[1].onerror();await wait(()=>f.xhrs.length===4);
  const ids=f.tx.clearableIds(),saved=new Map(f.prefs);
  assert.equal(ids.length,1);assert.equal(f.tx.clearCompleted([...ids,...f.tx.state.tasks.map(r=>r.id)],1),1);
  assert.deepEqual(f.tx.state.tasks,[uncertain,running,paused,cancelled,running2,queued]);
  assert.deepEqual(f.tx.state.tasks.map(r=>r.status),['unknown','running','paused','cancelled','running','queued']);
  assert.equal(cancelled.retryable,true);assert.equal(ok.status,'done');assert.deepEqual(f.prefs,saved);
  assert.equal(f.xhrs.length,4);f.xhrs[2].reply([{src:'/file/two'}]);f.xhrs[3].reply([{src:'/file/three'}]);
  await wait(()=>f.xhrs.length===5);f.xhrs[4].reply([{src:'/file/four'}]);await f.tx.idle();
  assert.equal(f.tx.clearCompleted(ids,1),0);assert.equal(f.tx.clearableIds().length,3);
  f.tx.dispose();
});

test('other transfer receipts are dismissed per session and attempt, never deleted or mistaken for a browser save',()=>{
  const a=rig(),source=attachCenter(a);a.tx.open('queue','');
  const finished=source.begin({kind:'download'});finished.finish({status:'done'});
  for(const status of ['cancelled','handed-off','unknown','failed'])source.begin({kind:'download'}).finish({status});
  source.begin({kind:'move',status:'paused'});
  const b=rig(),center=attachCenter(b,a.win.localStorage);b.tx.open('queue','');
  center.begin({kind:'airdrop'}).finish({status:'done'});
  const snapshot=b.tx.clearableIds(), saved=new Map(a.prefs),previous=center.list();
  assert.equal(snapshot.length,4);assert.equal(b.tx.clearCompleted(snapshot,1),4);
  assert.deepEqual(b.tx.state.observed.map(r=>r.status).sort(),['failed','paused','unknown']);
  assert.deepEqual(a.prefs,saved);assert.deepEqual(center.list(),previous);
  assert.equal(a.tx.state.observed.length,6);
  const again=center.begin({id:finished.id,kind:'download'});
  assert.equal(again.id,finished.id);assert.equal(b.tx.state.observed.find(r=>r.id===again.id).status,'running');
  again.finish({status:'done'});assert.equal(b.tx.clearCompleted(snapshot,1),0);
  assert.equal(b.tx.state.observed.length,4);assert.equal(b.tx.clearableIds().length,1);
  const stale=b.tx.clearableIds();b.ws.auth=auth('guest',2);b.tx.syncSession();
  assert.equal(b.tx.state.observed.length,0);assert.deepEqual(b.tx.clearableIds(),[]);
  b.ws.auth=auth('admin',3);b.tx.syncSession();b.tx.open('queue','');
  assert.equal(b.tx.clearCompleted(stale,3),0);assert.equal(b.tx.clearableIds().length,4);
  a.tx.dispose();b.tx.dispose();
});

test('confirmation rereads actual producer controls even before its debounced retry update',async()=>{
  const f=rig(),center=attachCenter(f);f.tx.open('queue','');
  const h=center.begin({kind:'download'});h.finish({status:'cancelled'});
  const ids=f.tx.clearableIds();assert.equal(ids.length,1);
  let retries=0;
  h.update({onRetry:()=>{retries++;}});
  assert.equal(f.tx.clearCompleted(ids,1),0);assert.equal(retries,0);
  assert.equal(f.tx.state.observed[0].canRetry,true);
  assert.equal(await f.tx.observedAction(f.tx.state.observed[0],'retry'),true);
  assert.equal(retries,1);f.tx.dispose();
});

test('other tabs observe the existing registry but cannot cancel, rehydrate credentials, or duplicate writes',async()=>{
  const a=rig(), center=attachCenter(a);
  await a.tx.drop([new File(['x'],'innocent.txt')],'private-dest');await wait(()=>a.xhrs.length===1);
  const b=rig(), other=attachCenter(b,a.win.localStorage);
  b.tx.open('history','');await wait(()=>b.tx.state.observed.length>0);
  const remote=b.tx.state.observed[0];assert.equal(remote.local,false);assert.equal(remote.name,'innocent.txt');
  assert.equal(await b.tx.observedAction(remote,'cancel'),false);
  assert.equal(other.list()[0].canCancel,false);
  const raw=[...a.prefs.entries()].filter(([k])=>k.startsWith('kvault:transfer-center:')).map(([,v])=>v).join('');
  assert.doesNotMatch(raw,/private-dest|fileName|password|\/(?:file|api)\//);
  let cancelled=0;center.begin({kind:'download',name:'an export',onCancel:()=>{cancelled++;return true;}});
  const dl=a.tx.state.observed.find(r=>r.kind==='download');assert.equal(dl.local,true);
  assert.equal(await a.tx.observedAction(dl,'cancel'),true);assert.equal(cancelled,1);
  a.xhrs[0].reply([{src:'/file/key'}]);await a.tx.idle();assert.equal(center.list().find(r=>r.kind==='upload').status,'done');
  assert.equal(b.xhrs.length,0);
  b.ws.auth=auth('guest',2);b.tx.syncSession();assert.equal(b.tx.state.observed.length,0);assert.equal(other.list().length,0);
  a.tx.dispose();b.tx.dispose();
});

test('a guest cannot start shared-history observation or submit registry controls',async()=>{
  const f=rig({role:'guest'});let n=0;
  f.win.KVaultTransferCenter={setHistoryEnabled:()=>{n++;},list:()=>{n++;return[];},begin:()=>{n++;}};
  f.tx.open('history','');await f.tx.drop([new File(['v'],'v')],'');await wait(()=>f.xhrs.length===1);
  f.xhrs[0].reply([{src:'/file/guest'}]);await f.tx.idle();assert.equal(n,0);
  assert.equal(await f.tx.observedAction({id:'not-mine'},'resume'),false);
});

test('advanced history preserves up to 500 scoped receipts and removes only the confirmed local snapshot',async()=>{
  const legacy=Array.from({length:500},(_,i)=>({id:'old'+i,name:'item'+i,url:'/file/old'+i,time:i+1}));
  const f=rig({existing:{uploadHistory:JSON.stringify(legacy)}});f.tx.open('history','');assert.equal(f.tx.state.history.length,500);
  await f.tx.drop([new File(['a'],'native.txt')],'');await wait(()=>f.xhrs.length===1);f.xhrs[0].reply([{src:'/file/native'}]);await f.tx.idle();
  f.tx.open('history','');const keep=f.tx.state.history.find(r=>r.id==='old498'), remove=f.tx.state.history.find(r=>r.id==='old497');
  assert.ok(keep);assert.equal(f.tx.state.history.length,500);
  const fromOtherTab={...legacy[497],time:100000};const storage=JSON.parse(f.prefs.get('uploadHistory'));storage.push(fromOtherTab);f.prefs.set('uploadHistory',JSON.stringify(storage));
  assert.equal(f.tx.removeLocalHistory([remove.identity],999),false);assert.equal(f.tx.removeLocalHistory([remove.identity],1),true);
  const stored=JSON.parse(f.prefs.get('uploadHistory'));assert.ok(stored.some(r=>r.id===fromOtherTab.id&&r.time===100000));assert.ok(stored.some(r=>r.id===keep.id));
  assert.ok(!f.calls.some(c=>c.path.includes('delete')||c.path.includes('trash')));
  const {receiptLinkText}=await import('../assets/js/native-workspace/transfer-history.mjs');const kv={fileIconFamily:()=>'image'};
  assert.equal(receiptLinkText({name:'private',link:'',url:'/file/secret'},'markdown',origin,kv),'');
  assert.match(receiptLinkText({name:'<private>',link:'/s/p',url:'/file/secret'},'html',origin,kv),/^<a href="https:\/\/workspace.test\/s\/p">&lt;private&gt;<\/a>$/);
  assert.equal(receiptLinkText({link:'https://elsewhere.test/file/x'},'url',origin,kv),'');
});

function retryRecord(f,r,atLock){
  const map=new Map([[r.id,{...r}]]),access=[];
  f.win.navigator={locks:{request(){}}};
  f.win.KVaultTransferRecords={list:()=>[...map.values()],read:id=>(access.push('read'),map.get(id)),save:v=>(access.push('save'),map.set(v.id,{...v}),true),
    withLock:async(id,run)=>{access.push('lock');await atLock?.(map);return run(true);}};
  return {map,access};
}
test('recovery lists failed or unknown uploads only; success receipts remain in browser history',()=>{
  const meta={mode:'r2',name:'file',size:3,status:'failed',lastModified:1,folderPath:''};
  const success='old-success-ui-123', failed='old-failure-ui-123',unknown='old-unknown-ui-123';
  const f=rig({existing:{uploadHistory:JSON.stringify([{id:success,name:'saved.txt',url:'/file/saved',uploadTime:1}])}});
  const {map}=retryRecord(f,{...meta,id:success,status:'success'});map.set(failed,{...meta,id:failed});map.set(unknown,{...meta,id:unknown,outcomeUnknown:true});
  f.tx.open('queue','');f.tx.refreshRecords();
  assert.deepEqual(f.tx.state.records.map(r=>[r.id,r.canRecover]),[[failed,true],[unknown,false]]);
  f.tx.open('history','');assert.deepEqual(f.tx.state.history.map(r=>r.id),[success]);
  assert.equal(map.size,3);assert.equal(f.xhrs.length,0);
});

test('old upload folder/retry bookmarks never degrade to new root writes or leak legacy receipts to guests',async()=>{
  const id='old-retry-file-123',r={id,name:'a.txt',size:3,lastModified:12,folderPath:'original',mode:'r2',status:'failed',updatedAt:1};
  for(const role of ['guest','open','pending']){
    const f=rig({role}), records=retryRecord(f,r);assert.equal(await f.tx.openEntry(new URLSearchParams({retry:id})),false);
    assert.deepEqual(records.access,[]);assert.deepEqual(f.calls,[]);assert.equal(f.xhrs.length,0);
  }
  for(const params of ['folder=bad%2F..','folder=real&folder=else','retry=bad&folder=','retry='+id+'&retry='+id]){
    const f=rig();assert.equal(await f.tx.openEntry(new URLSearchParams(params)),false);
    assert.equal(await f.tx.drop([new File(['a'],'x')],''),false);assert.equal(f.calls.length,0);assert.equal(f.xhrs.length,0);
  }
  const f=rig({handle:()=>Response.json({folders:[]})});assert.equal(await f.tx.openEntry(new URLSearchParams({folder:'gone'})),false);
  assert.equal(f.tx.destination(),null);assert.equal(f.tx.choose(''),false);assert.equal(f.xhrs.length,0);
  const g=rig({handle:()=>Response.json({folders:[{path:'real'}]})});assert.equal(await g.tx.openEntry(new URLSearchParams({folder:'real',tab:'url'})),true);
  assert.equal(g.tx.destination(),'real');assert.equal(g.tx.state.tab,'url');assert.equal(g.tx.choose('other'),false);
});

test('legacy file retry needs explicit original options, exact file/target, held lock and durable dispatch fence',async()=>{
  const id='old-retry-file-123',r={id,name:'a.txt',size:3,lastModified:12,folderPath:'original',mode:'r2',status:'failed',updatedAt:1};
  for(const race of ['none','already-success','outcome-unknown']){
    const f=rig({handle:path=>{assert.equal(path,'/api/manage/folders');return Response.json({folders:[{path:'original'}]});}});
    const records=retryRecord(f,r,race==='none'?null:map=>map.set(id,{...r,...(race==='already-success'?{status:'success'}:{outcomeUnknown:true})}));
    assert.equal(await f.tx.openEntry(new URLSearchParams({retry:id,folder:'do-not-use'})),true);assert.deepEqual(f.xhrs,[]);
    const choose=file=>{assert.equal(f.tx.beginOriginalPick(),true);return f.tx.pickedOriginal(file);};
    const file=new File(['abc'],'a.txt',{lastModified:12});
    assert.equal(await choose(file),false);f.tx.state.entry.shareChoice='plain';
    assert.equal(await choose(new File(['abc'],'a.txt',{lastModified:13})),false);assert.deepEqual(f.xhrs,[]);
    assert.equal(await choose(file),true);
    if(race==='none'){
      await wait(()=>f.xhrs.length===1);
      assert.equal(records.map.get(id).outcomeUnknown,true);assert.equal(f.xhrs[0].body.get('folderPath'),'original');assert.equal(f.xhrs[0].body.get('storageMode'),'r2');
      f.xhrs[0].reply([{src:'/file/uploaded',size:3}]);
    }
    await f.tx.idle();assert.equal(records.access.filter(x=>x==='lock').length,1);
    if(race==='none'){assert.equal(records.map.get(id).status,'success');assert.equal(f.receipts.length,1);}
    else {assert.equal(f.xhrs.length,0);assert.equal(f.receipts.length,0);}
  }
});

test('sampled legacy checkpoint cannot be substituted by another File/session or downgraded to a fresh multipart init',async()=>{
  const id='legacy-chunked-12345', uploadId='a'.repeat(32),file=new File(['abc'],'chunk.bin',{lastModified:2});
  const fileId=await globalThis.KVaultUploadEngine.computeFileId(file);
  const f=rig({handle:(path,b)=>{assert.ok(path.endsWith('/init'));assert.equal(b.uploadId,uploadId);assert.equal(b.fileId,fileId);
    assert.equal(b.resumeOnly,true);assert.equal(b.folderPath,'');assert.equal(b.storageMode,'r2');
    return Response.json({completed:true,result:{src:'/file/old',size:3}});}});
  const store=retryRecord(f,{id,name:file.name,size:3,lastModified:2,mode:'r2',folderPath:'',status:'failed',uploadId,fileId,chunkSize:5*1024**2});
  const open=await f.tx.openEntry(new URLSearchParams({retry:id}));assert.equal(open,true);
  f.tx.state.entry.shareChoice='plain';f.tx.beginOriginalPick();
  assert.equal(await f.tx.pickedOriginal(new File(['xyz'],'chunk.bin',{lastModified:2})),false);assert.deepEqual(f.tx.state.tasks,[]);
  f.tx.beginOriginalPick();assert.equal(await f.tx.pickedOriginal(file),true);await f.tx.idle();
  assert.equal(f.xhrs.length,0);assert.equal(store.map.get(id).status,'success');assert.equal(f.receipts.length,1);
});

test('unknown Range completion needs one explicit lookup of the pinned original and cannot send data/complete again',async()=>{
  let lookup='active',n=0;const id='a'.repeat(32);
  const f=rig({handle(path,b){
    if(b.action==='probe')return Response.json({ok:true,rangeChunked:true,storage:'r2',fileName:'a.bin',size:3,chunkSize:3,totalChunks:1,validator:'v1',finalUrl:'https://source.test/a',acceptRanges:true});
    if(path.endsWith('/init')){
      assert.equal(b.folderPath,'original');assert.equal(b.storageMode,'r2');assert.equal(b.rangeSource.validator,'v1');
      if(n++){assert.equal(b.resumeOnly,true);assert.equal(b.recoverCompleted,true);assert.equal(b.uploadId,id);
        if(lookup==='receipt')return Response.json({completed:true,result:{src:'/file/actual',size:3}});
        if(lookup==='wrong')return Response.json({completed:true,uploadId:'f'.repeat(32),result:{src:'/file/wrong',size:3}});}
      return Response.json({uploadId:id,chunkSize:3,totalChunks:1,storageMode:'r2',parts:[{partNumber:1,etag:'e',size:3}]});
    }
    if(path.endsWith('/complete'))return Response.json({unknown:true});
    assert.fail(path);
  }});
  await f.tx.addLinks('https://source.test/a','original');await f.tx.idle();
  const row=f.tx.state.tasks[0];assert.equal(row.status,'unknown');assert.deepEqual(f.tx.urlBatch('retry'),[]);assert.deepEqual(f.tx.urlBatch('clear'),[]);
  assert.equal(f.tx.canInspect(row),true);f.ws.route={section:'files',path:'another'};f.tx.state.selected='telegram';
  assert.equal(await f.tx.inspect(row),false);lookup='wrong';assert.equal(await f.tx.inspect(row),false);
  assert.equal(row.status,'unknown');assert.equal(f.receipts.length,0);lookup='receipt';assert.equal(await f.tx.inspect(row),true);
  assert.equal(row.status,'done');assert.equal(f.receipts[0].folderPath,'original');
  assert.equal(f.calls.filter(c=>c.path.endsWith('/complete')).length,1);assert.equal(f.calls.filter(c=>c.path.endsWith('/url-chunk')).length,0);
  assert.deepEqual(f.tx.urlBatch('clear'),[row.id]);assert.equal(await f.tx.applyUrlBatch('clear',[row.id],99),false);
  assert.equal(await f.tx.applyUrlBatch('clear',[row.id],1),true);assert.equal(f.tx.state.tasks.length,0);assert.ok(f.prefs.get('uploadHistory'));
});

test('five sections share a single click and capture Files path before entering inline transfers; leaving never reinitializes queue',async()=>{
  const f=rig(),routeCalls=[],pickerCalls=[];f.tx.bindSection(true);
  f.ws.navigate=(section,patch)=>{routeCalls.push([section,patch]);f.ws.route={section,...patch};};
  f.ws.route={section:'files',path:'selected',scope:'folder'};f.ws.canUploadHere=()=>true;
  f.tx.bindPicker(mode=>pickerCalls.push(mode));assert.equal(f.ws.uploadTo(),true);
  assert.deepEqual(pickerCalls,['file']);assert.deepEqual(routeCalls,[['transfers',{transferTab:'queue'}]]);
  assert.equal(f.tx.state.path,'selected');
  await f.tx.picked([new File(['x'],'item')]);await wait(()=>f.xhrs.length===1);
  assert.equal(f.xhrs[0].body.get('folderPath'),'selected');const row=f.tx.state.tasks[0];
  f.ws.route={section:'settings'};f.tx.activateSection();assert.equal(f.tx.state.open,false);
  f.ws.route={section:'transfers',transferTab:'url'};f.tx.activateSection('url');assert.equal(f.tx.state.tab,'url');assert.equal(f.tx.state.path,'selected');
  f.xhrs[0].reply([{src:'/file/confirmed'}]);await f.tx.idle();
  assert.strictEqual(f.tx.state.tasks[0],row);assert.equal(row.status,'done');
});

test('guest advanced URL and history remain manual in-page acts with the public endpoint and a separate receipt key',async()=>{
  const f=rig({role:'guest',existing:{uploadHistory:'[{"url":"/file/admin-secret"}]'},handle:()=>Response.json([{src:'/file/public'}])});
  f.tx.bindSection(true);f.ws.route={section:'transfers',transferTab:'url'};
  f.tx.activateSection('url');assert.equal(f.tx.state.tab,'queue');
  assert.equal(await f.tx.open('history',''),false);assert.equal(await f.tx.addLinks('https://src.test/no-auto',''),false);
  assert.equal(f.tx.selectSurfaceTab('history'),true);assert.equal(f.tx.state.tab,'history');assert.deepEqual(f.tx.state.history,[]);
  assert.ok(!f.reads.includes('uploadHistory'));assert.equal(f.tx.selectSurfaceTab('url'),true);
  assert.equal(await f.tx.addLinks('https://src.test/manual',''),true);await f.tx.idle();
  assert.deepEqual(f.calls.map(c=>c.path),['/api/upload-from-url']);assert.ok(f.prefs.has('kvault:guest-upload-history:v1'));
  assert.equal(f.tx.state.tab,'queue');assert.equal(f.receipts.length,0);assert.equal(f.tx.open('queue','private'),false);
});

test('history downloads use the existing scheduler and only current ordinary links; mount/epoch loss fences the rest',async()=>{
  const ordinary={id:'a',name:'good',url:'/file/a',uploadTime:1,storageMode:'telegram',size:128*1024**2};
  const protectedRow={id:'b',name:'secret',url:'/file/never',uploadTime:2,sharePath:'/s/only',shareProtected:true};
  const changed={id:'c',name:'changed',url:'/file/changed',uploadTime:3};const got=[];
  const f=rig({existing:{uploadHistory:JSON.stringify([ordinary,protectedRow,changed])}});
  let cancelled=0;f.win.KVault={isChunkedTelegramDownload:file=>file.storageMode==='telegram'&&file.size===ordinary.size,
    scheduleDownload:async entries=>{got.push(...entries);entries[0].onJob({cancel:()=>cancelled++});return {kind:'handed-off'};}};
  f.tx.open('history');const ids=f.tx.state.history.map(r=>r.identity);
  f.prefs.set('uploadHistory',JSON.stringify([ordinary,protectedRow,{...changed,shareRequested:true}]));
  assert.equal(await f.tx.downloadHistory(ids,1),true);assert.deepEqual(got.map(x=>x.url),[origin+'/file/a']);
  assert.equal(got[0].source,'home');assert.equal(got[0].file.storageMode,'telegram');assert.equal(got[0].allowStart(),true);
  assert.equal(got[0].maxConcurrency,undefined,'one large Telegram receipt uses the engine limit');
  f.tx.close();f.ws.route.section='settings';assert.equal(got[0].allowStart(),true);
  f.ws.auth=auth('guest',2);f.tx.syncSession();assert.equal(got[0].allowStart(),false);assert.equal(cancelled,1);
  assert.equal(f.tx.observeDownload(),false);assert.equal(await f.tx.downloadHistory(ids,1),false);
});

test('upload capsules summarize bursts without private data and retire on cover or account change',async t=>{
  const f=rig(),messages=[];
  f.ws.feedback=(...args)=>messages.push(args);
  const file=()=>new File(['x'],'private.txt');
  await f.tx.drop([file(),file()],'private');
  await wait(()=>f.xhrs.length===2);
  t.mock.timers.enable({apis:['setTimeout']});
  f.xhrs[0].reply([{src:'/file/secret-a',size:1}]);
  f.xhrs[1].reply([{src:'/file/secret-b',size:1}]);
  await f.tx.idle();
  assert.deepEqual(messages,[]);
  t.mock.timers.tick(250);
  assert.deepEqual(messages,[['2 项上传成功','success']]);
  async function submit(reply){
    const n=f.xhrs.length;
    await f.tx.drop([file()],'private');
    await wait(()=>f.xhrs.length>n);
    f.xhrs[n].reply(reply);await f.tx.idle();
  }
  await submit([]);
  t.mock.timers.tick(3000);
  assert.deepEqual(messages.at(-1),['1 项结果待核对，请查看传输队列','warn']);
  await submit([{src:'/file/secret-c',size:1}]);
  f.ws.auth.covered=true;f.tx.syncSession();
  f.ws.auth.covered=false;f.tx.syncSession();
  t.mock.timers.tick(3000);
  await submit([{src:'/file/secret-d',size:1}]);
  f.ws.auth=auth('guest',2);f.tx.syncSession();
  t.mock.timers.tick(3000);
  assert.equal(messages.length,2);
});

for(const mixed of [true,false])test('ordinary local size refusals are included in the upload capsule: '+(mixed?'mixed results':'all rejected'),async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const messages=[];
  const options=[{...nodes[0],maxBytes:2,directThreshold:2,supportsChunkUpload:false}];
  const f=rig({options,write:req=>req.reply([{src:'/file/ordinary-receipt',size:req.body.get('file').size}])});
  f.ws.feedback=(...args)=>messages.push(args);
  const files=[new File(['big'],'private-large.txt'),new File([mixed?'x':'more'],'another.txt')];
  try{
    await f.tx.drop(files,'ordinary');await f.tx.idle();
    assert.deepEqual(f.tx.state.tasks.map(r=>r.status),mixed?['failed','done']:['failed','failed']);
    assert.equal(f.xhrs.length,mixed?1:0);
    assert.equal(f.receipts.length,mixed?1:0);
    assert.match(f.tx.state.tasks[0].detail,/超过所选存储节点的上限/);
    assert.deepEqual(messages,[]);
    t.mock.timers.tick(250);
    assert.deepEqual(messages,mixed?[['上传成功，1 项上传失败，请查看传输队列','error']]:[['2 项上传失败，请查看传输队列','error']]);
  }finally{f.tx.dispose();}
});

test('URL preflight and admission share validation and snapshot the selected overflow destination',async()=>{
  const f=rig({handle:()=>Response.json({ok:true,rangeChunked:false,size:24})});
  const {state}=f.tx;
  for(const [urlText,urlName,referer] of [
    ['https://user:pass@cdn.test/file.png','',''],
    ['https://cdn.test/file.png','bad/name',''],
    ['https://cdn.test/file.png','','https://user:pass@example.test/'],
    [Array.from({length:21},(_,i)=>'https://cdn.test/'+i).join('\n'),'',''],
  ]){
    Object.assign(state,{urlText,urlName,referer});
    assert.equal(await f.tx.probe(),false);
    assert.equal(await f.tx.addLinks(urlText,''),false);
  }
  assert.deepEqual(f.calls,[]);
  Object.assign(state,{urlText:'https://CDN.test:443/file.png\nhttps://cdn.test/file.png',urlName:' 可选.png ',referer:' https://source.test '});
  assert.equal(await f.tx.probe(),true);
  const probes=()=>f.calls.filter(c=>c.body.action==='probe').map(c=>c.body);
  assert.deepEqual(probes(),[{action:'probe',url:'https://cdn.test/file.png',fileName:'可选.png',
    referer:'https://source.test',customFileName:'可选.png',storageMode:'r2',overflowFallback:false,overflowFallbackMode:''}]);
  state.nodes.push({...nodes[0],id:'telegram',maxBytes:2*nodes[0].maxBytes},{...nodes[0],id:'s3',maxBytes:3*nodes[0].maxBytes});
  assert.equal(await f.tx.probe(),true);
  assert.deepEqual(probes()[1],{...probes()[0],overflowFallback:true,overflowFallbackMode:'s3'});
  state.overflow=false;
  assert.equal(await f.tx.probe(),true);
  assert.deepEqual(probes()[2],probes()[0]);
  assert.deepEqual(state.tasks,[]);
});

test('local files stay on the chosen node unless overflow is enabled and a larger node fits',async()=>{
  const options=[{...nodes[0],maxBytes:2},{...nodes[0],id:'telegram',maxBytes:5},{...nodes[0],id:'github',maxBytes:8}];
  const f=rig({options,write:req=>req.reply([{src:'/file/stored',fileName:'test.txt',size:req.body.get('file').size}])});
  const {state}=f.tx;
  const send=async text=>{
    const file=new File([text],'test.txt');
    await f.tx.drop([file],'');
    await f.tx.idle();
    return state.tasks.at(-1);
  };
  const fits=await send('12'),overflow=await send('1234');
  assert.deepEqual([fits.storage,fits.status],['r2','done']);
  assert.deepEqual([overflow.storage,overflow.status],['github','done']);
  assert.equal((await send('123456789')).status,'failed');
  state.overflow=false;
  assert.equal((await send('123')).status,'failed');
  assert.equal(f.xhrs.length,2);
});

test('setDestination updates active upload path for admitted admins and rejects guests, covered sessions, invalid paths or pending entries',()=>{
  const f=rig();
  f.tx.bindSection(true);
  f.ws.route.section='transfers';
  f.tx.open('queue','');
  assert.equal(f.tx.setDestination('notes/2026'),true);
  assert.equal(f.tx.state.path,'notes/2026');
  assert.equal(f.tx.destination(),'notes/2026');
  assert.equal(f.tx.setDestination(''),true);
  assert.equal(f.tx.state.path,'');
  // Invalid paths and covered/guest states are refused without mutating state.path.
  assert.equal(f.tx.setDestination('bad/../path'),false);
  assert.equal(f.tx.setDestination('notes\\win'),false);
  assert.equal(f.tx.state.path,'');
  f.ws.auth.covered=true;
  assert.equal(f.tx.setDestination('notes'),false);
  assert.equal(f.tx.state.path,'');
  f.ws.auth.covered=false;
  // A ready folder deep-link entry yields to an explicit destination change, while a blocked entry stays fenced.
  f.tx.state.entry={kind:'folder',path:'old',ready:true};
  assert.equal(f.tx.setDestination('new/dir'),true);
  assert.equal(f.tx.state.entry,null);
  assert.equal(f.tx.state.path,'new/dir');
  f.tx.state.entry={kind:'blocked',text:'blocked',ready:false};
  assert.equal(f.tx.setDestination('other'),false);
  assert.equal(f.tx.state.path,'new/dir');
  f.tx.state.entry=null;
  f.ws.auth=auth('guest',2);f.tx.syncSession();
  f.tx.open('queue','');
  assert.equal(f.tx.setDestination('private'),false);
  assert.equal(f.tx.state.path,'');
});


// Mount only the shipped transfer view. The queue below contains synthetic
// presentation rows; no upload, download, or provider request can be sent.
test('browser: ordinary upload queue actions describe their own file at 390px',{
  skip:!process.env.KVAULT_FIRST_PAINT_BROWSER,timeout:60_000,
},async t=>{
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce'});
  const page=await context.newPage(),errors=[],unexpected=[];
  page.on('pageerror',e=>errors.push(e.message));
  const origin='http://127.0.0.1:49231';
  const files=new Set(['/assets/vendor/vue.global.prod.min.js','/assets/js/transfer-records.js','/assets/js/upload-engine.js','/assets/js/index-url-transfer.js',
    ...['transfer','transfer-state','transfer-url','transfer-observers','transfer-entry','transfer-history','panel-motion','file-dialog','files2-controller'].map(x=>'/assets/js/native-workspace/'+x+'.mjs')]);
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div><script src="/assets/vendor/vue.global.prod.min.js"></script><script type="module">
    import {TransferView} from '/assets/js/native-workspace/transfer.mjs';
    const row=(id,name,status,path,link='')=>({id,kind:'file',name,status,path,storage:'R2',total:4,bytes:status==='done'?4:0,detail:status==='done'?'上传完成':status==='cancelled'?'已取消，不会自动重启':status==='queued'?'等待传输':'存储拒绝了文件',link,retryable:['failed','cancelled'].includes(status),cooldownUntil:0,driver:null});
    const tasks=[row('older-entry-01','同名.txt','done','旧目录','/file/older'),...Array.from({length:59},(_,i)=>row('filler-id-'+i,'示例'+i+'.txt','done','填充目录')),
      row('queued-entry-1','等待样本.txt','queued','目录D'),row('cancelled-id-1','已取消样本.txt','cancelled','目录C'),row('failed-entry-1','明确失败样本.txt','failed','目录B'),row('done-entry-01','同名.txt','done','目录A','/file/done')];
    const s=Vue.reactive({open:true,tab:'queue',tasks,observed:[],nodes:[],selected:'',entry:null,path:'',message:'',loading:false});
    const actions=[],tx={state:s,count:0,bindSection(){},activateSection(){},bindPicker(){},clearableIds(){return [];},retry(r){actions.push(r.id);},pause(r){actions.push(r.id);},cancel(r){actions.push(r.id);},selectSurfaceTab(tab){s.tab=tab;}};
    const workspace={transfers:tx,route:{section:'transfers'},auth:{status:'admin',epoch:1}};
    const app=Vue.createApp(TransferView,{workspace});app.directive('product-choice',{});app.mount('#app');window.fixture={s,actions};
  </script></body></html>`;
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin&&u.pathname==='/'&&route.request().method()==='GET')return route.fulfill({contentType:'text/html',body:html});
    if(u.origin===origin&&files.has(u.pathname)&&route.request().method()==='GET')return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(new URL('..'+u.pathname,import.meta.url),'utf8')});
    unexpected.push(u.href);return route.abort();
  });
  const queue='ol[aria-label="本次传输"] > li';
  await page.goto(origin);await page.locator(queue).first().waitFor();
  const cdp=await context.newCDPSession(page);await cdp.send('Accessibility.enable');
  async function verify(count,controlCount){
    assert.equal(await page.locator(queue).count(),count);
    const facts=await page.evaluate(queue=>[...document.querySelectorAll(queue)].flatMap((card,i)=>{
      const name=card.querySelector('.kv-transfer-card__name');return [...card.querySelectorAll('.ntx-card__actions a,.ntx-card__actions button')].map((el,k)=>({
        i,k,text:el.textContent.trim(),name:name.textContent,id:name.id,refSameCard:!!el.getAttribute('aria-describedby')&&document.getElementById(el.getAttribute('aria-describedby'))===name,
      }));
    }),queue);
    assert.equal(facts.length,controlCount);
    const ids=new Map(),dom=await cdp.send('DOM.getDocument');
    for(const {i,k,text,name,id,refSameCard} of facts){
      const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:dom.root.nodeId,selector:`${queue}:nth-child(${i+1}) .ntx-card__actions > :nth-child(${k+1})`});assert.ok(nodeId);
      const {nodes}=await cdp.send('Accessibility.getPartialAXTree',{nodeId,fetchRelatives:false});
      assert.equal(nodes[0]?.name?.value,text,'existing action name stays unchanged');
      assert.equal(nodes[0]?.description?.value,name,'accessible description identifies the file');
      assert.ok(refSameCard,'description must point into its own card');
      if(ids.has(i))assert.equal(ids.get(i),id);else ids.set(i,id);
    }
    assert.equal(new Set(ids.values()).size,ids.size,'duplicate file names must not duplicate DOM IDs');
  }
  await verify(60,6);
  await page.getByRole('button',{name:'显示更多',exact:true}).click();
  await verify(64,8);
  await page.evaluate(()=>{const row=fixture.s.tasks.find(r=>r.id==='failed-entry-1');row.status='done';row.detail='上传完成';row.link='/file/new';row.retryable=false;row.bytes=4;});
  await page.locator(queue).nth(1).getByRole('link',{name:'打开文件',exact:true}).waitFor();
  await verify(64,9);
  // Pure presentation rows for ordinary local downloads; never invoke any transfer control.
  await page.evaluate(async()=>{
    fixture.s.observed=[
      {id:'observed-running-01',kind:'download',name:'观察同名报告.txt',status:'running',local:true,total:4,bytes:1,progress:25,canPause:true,canCancel:true},
      {id:'observed-paused-02',kind:'download',name:'观察同名报告.txt',status:'paused',local:true,total:4,bytes:2,progress:50,canResume:true,canCancel:true},
      {id:'observed-failed-03',kind:'download',name:'下载文档.txt',status:'failed',local:true,total:4,bytes:2,progress:50,canRetry:true}
    ];await Vue.nextTick();
  });
  const observedList=page.locator('ol[aria-label="下载与其他传输"]');
  const observedDetails=page.locator('details.ntx-group').filter({has:observedList});
  const summary=observedDetails.locator('summary');await summary.waitFor();
  assert.equal(await observedDetails.evaluate(el=>el.open),false,'ordinary upload cards leave the separate observed group collapsed');
  await summary.click();
  const observed='ol[aria-label="下载与其他传输"] > li';
  await page.locator(observed).nth(2).waitFor();
  assert.equal(await observedDetails.evaluate(el=>el.open),true);
  assert.equal(await page.locator(observed).count(),3);
  const downloadFacts=await page.evaluate(selector=>[...document.querySelectorAll(selector)].flatMap((card,i)=>{
    const name=card.querySelector('.kv-transfer-card__name');
    return [...card.querySelectorAll('.ntx-row-actions button')].map((el,k)=>({
      i,k,text:el.textContent.trim(),name:name.textContent,id:name.id,
      refSameCard:!!el.getAttribute('aria-describedby')&&document.getElementById(el.getAttribute('aria-describedby'))===name
    }));
  }),observed);
  const expectedDownloadActions=[
    [0,'暂停','观察同名报告.txt'],[0,'取消','观察同名报告.txt'],
    [1,'继续','观察同名报告.txt'],[1,'取消','观察同名报告.txt'],
    [2,'重试','下载文档.txt']
  ];
  assert.deepEqual(downloadFacts.map(r=>[r.i,r.text,r.name]),expectedDownloadActions,'ordinary displayed control names and order remain unchanged');
  const downloadDOM=await cdp.send('DOM.getDocument'),downloadAX=[];
  for(const {i,k} of downloadFacts){
    const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:downloadDOM.root.nodeId,selector:`${observed}:nth-child(${i+1}) .ntx-row-actions > button:nth-child(${k+1})`});
    assert.ok(nodeId);
    const {nodes}=await cdp.send('Accessibility.getPartialAXTree',{nodeId,fetchRelatives:false});
    downloadAX.push({name:nodes[0]?.name?.value??null,description:nodes[0]?.description?.value??null});
  }
  console.log('ordinary observed download action descriptions:',JSON.stringify({facts:downloadFacts,AX:downloadAX}));
  assert.deepEqual(downloadAX.map(r=>r.name),expectedDownloadActions.map(r=>r[1]),'ordinary accessible action names are unchanged');
  assert.deepEqual(downloadAX.map(r=>r.description),expectedDownloadActions.map(r=>r[2]),'each normal download action describes its own filename');
  assert.ok(downloadFacts.every(r=>r.refSameCard),'each description resolves to the title of its own row');
  const downloadIds=[...new Map(downloadFacts.map(r=>[r.i,r.id])).values()];
  assert.equal(downloadIds.length,3);assert.ok(downloadIds.every(Boolean));
  assert.equal(new Set(downloadIds).size,3,'identical ordinary filenames do not duplicate DOM ids');
  const uploadIds=await page.locator(queue+' .kv-transfer-card__name[id]').evaluateAll(els=>els.map(el=>el.id));
  assert.ok(downloadIds.every(id=>!uploadIds.includes(id)),'observed download ids do not collide with uploads');
  assert.deepEqual(await page.evaluate(()=>fixture.actions),[]);
  assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
});

test('browser: large ordinary transfer lists page independently without rendering unrelated rows',{
  skip:!process.env.KVAULT_FIRST_PAINT_BROWSER,timeout:45_000,
},async t=>{
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce'}),errors=[],unexpected=[];
  page.on('pageerror',e=>errors.push(e.message));
  const origin='http://127.0.0.1:49232';
  const files=new Set(['/assets/vendor/vue.global.prod.min.js','/assets/js/transfer-records.js','/assets/js/upload-engine.js','/assets/js/index-url-transfer.js',
    ...['transfer','transfer-state','transfer-url','transfer-observers','transfer-entry','transfer-history','panel-motion','file-dialog','files2-controller'].map(x=>'/assets/js/native-workspace/'+x+'.mjs')]);
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div><script src="/assets/vendor/vue.global.prod.min.js"></script><script type="module">
    import {TransferView} from '/assets/js/native-workspace/transfer.mjs';
    const tasks=Array.from({length:500},(_,i)=>({id:'queued-'+i,kind:'file',name:'普通文件'+i+'.txt',status:i===0?'running':'queued',path:'目录A',storage:'R2',total:4,bytes:0,detail:'等待传输',pauseable:true,retryable:false,cooldownUntil:0,driver:null}));
    const observed=Array.from({length:180},(_,i)=>({id:'observed-'+i,kind:'upload',name:'原任务'+i+'.txt',status:i===179?'running':'done',local:false,total:4,bytes:4,progress:100}));
    const s=Vue.reactive({open:true,tab:'queue',tasks,observed,nodes:[],selected:'',entry:null,path:'',message:'',loading:false});
    const actions=[],tx={state:s,count:500,bindSection(){},activateSection(){},bindPicker(){},clearableIds(){return [];},pause(r){actions.push(r.id);},cancel(r){actions.push(r.id);},selectSurfaceTab(tab){s.tab=tab;}};
    const workspace={transfers:tx,route:{section:'transfers'},auth:{status:'admin',epoch:1}};
    const app=Vue.createApp(TransferView,{workspace});app.directive('product-choice',{});app.mount('#app');window.fixture={s,actions};
  </script></body></html>`;
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin&&u.pathname==='/'&&route.request().method()==='GET')return route.fulfill({contentType:'text/html',body:html});
    if(u.origin===origin&&files.has(u.pathname)&&route.request().method()==='GET')return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(new URL('..'+u.pathname,import.meta.url),'utf8')});
    unexpected.push(u.href);return route.abort();
  });
  const queue=page.getByRole('list',{name:'本次传输'}), other=page.locator('ol[aria-label="下载与其他传输"]');
  const moreQueue=page.getByRole('button',{name:'显示更多',exact:true}),moreOther=page.getByRole('button',{name:'显示更多任务',exact:true});
  const counts=()=>page.evaluate(()=>[document.querySelectorAll('ol[aria-label="本次传输"] > li').length,document.querySelectorAll('ol[aria-label="下载与其他传输"] > li').length]);
  const firstNames=()=>page.evaluate(()=>['本次传输','下载与其他传输'].map(label=>[...document.querySelectorAll('ol[aria-label="'+label+'"] > li .kv-transfer-card__name')].slice(0,2).map(el=>el.textContent)));
  await page.goto(origin);await queue.waitFor();
  const actual=[await counts()];
  await moreQueue.click();await queue.locator('li').nth(119).waitFor();actual.push(await counts());
  await page.locator('details').filter({has:other}).locator('summary').click();
  await moreOther.click();await other.locator('li').nth(119).waitFor();actual.push(await counts());
  await moreQueue.click();await queue.locator('li').nth(179).waitFor();actual.push(await counts());
  assert.deepEqual(actual,[[60,60],[120,60],[120,120],[180,120]],'each button only renders its own next page');
  assert.deepEqual(await firstNames(),[['普通文件0.txt','普通文件499.txt'],['原任务179.txt','原任务0.txt']],'live rows and original ordering are retained');
  await page.evaluate(async()=>{fixture.s.open=false;await Vue.nextTick();fixture.s.open=true;await Vue.nextTick();});
  await queue.waitFor();assert.deepEqual(await counts(),[60,60],'reopening retains the original two page-size bounds');
  assert.deepEqual(await page.evaluate(()=>fixture.actions),[]);assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
});

test('browser: ordinary upload progress updates do not recount the entire pending queue',{
  skip:!process.env.KVAULT_FIRST_PAINT_BROWSER,timeout:45_000,
},async t=>{
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'}),errors=[],unexpected=[];
  page.on('pageerror',e=>errors.push(e.message));
  const origin='http://127.0.0.1:49233';
  const files=new Set(['/assets/vendor/vue.global.prod.min.js','/assets/js/transfer-records.js','/assets/js/upload-engine.js','/assets/js/index-url-transfer.js',
    ...['transfer','transfer-state','transfer-url','transfer-observers','transfer-entry','transfer-history','panel-motion','file-dialog','files2-controller'].map(x=>'/assets/js/native-workspace/'+x+'.mjs')]);
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div><script src="/assets/vendor/vue.global.prod.min.js"></script><script type="module">
    import {TransferView,createWorkspaceTransfers} from '/assets/js/native-workspace/transfer.mjs';
    const workspace={route:{section:'transfers'},auth:{status:'admin',epoch:1}};
    const tx=createWorkspaceTransfers(workspace),s=tx.state;workspace.transfers=tx;
    // Use the real state and count getter, but never initialize a transport owner.
    Object.assign(tx,{bindSection(){},activateSection(){},bindPicker(){},clearableIds(){return [];}});
    Object.assign(s,{open:true,tab:'queue',tasks:Array.from({length:500},(_,i)=>({id:'queued-'+i,kind:'file',name:'普通文件'+i+'.txt',status:i===0?'running':'queued',path:'目录A',storage:'R2',total:1000,bytes:0,detail:'上传中',pauseable:true,retryable:false,cooldownUntil:0,driver:null})),
      observed:Array.from({length:180},(_,i)=>({id:'observed-'+i,kind:'download',name:'原任务'+i+'.txt',status:i===0?'running':'done',local:true,total:4,bytes:4,progress:100}))});
    const originalCount=Object.getOwnPropertyDescriptor(tx,'count').get;let calls=0,rowsVisited=0;
    Object.defineProperty(tx,'count',{get(){calls++;rowsVisited+=s.tasks.length+s.observed.length;return originalCount.call(tx);}});
    const app=Vue.createApp(TransferView,{workspace});app.directive('product-choice',{});app.mount('#app');window.fixture={s,stats:()=>({calls,rowsVisited})};
  </script></body></html>`;
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin&&u.pathname==='/'&&route.request().method()==='GET')return route.fulfill({contentType:'text/html',body:html});
    if(u.origin===origin&&files.has(u.pathname)&&route.request().method()==='GET')return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(new URL('..'+u.pathname,import.meta.url),'utf8')});
    unexpected.push(u.href);return route.abort();
  });
  await page.goto(origin);const header=page.locator('.ntx-page-title');await header.getByText('501 项待处理',{exact:true}).waitFor();
  const metrics=await page.evaluate(async()=>{
    const first=()=>document.querySelector('ol[aria-label="本次传输"] > li:first-child progress');
    const stats=fixture.stats(),progress=[];
    for(let i=1;i<=20;i++){fixture.s.tasks[0].bytes=i*10;await Vue.nextTick();progress.push(first().value);}
    const after=fixture.stats();return {progress,calls:after.calls-stats.calls,rowsVisited:after.rowsVisited-stats.rowsVisited};
  });
  assert.deepEqual(metrics.progress,Array.from({length:20},(_,i)=>i+1),'all twenty real progress updates still render');
  assert.deepEqual({calls:metrics.calls,rowsVisited:metrics.rowsVisited},{calls:0,rowsVisited:0},'unchanged pending count is independent of byte progress');
  await page.evaluate(async()=>{fixture.s.tasks[0].status='done';fixture.s.tasks[0].bytes=1000;await Vue.nextTick();});
  await header.getByText('500 项待处理',{exact:true}).waitFor();
  await page.evaluate(async()=>{for(const row of fixture.s.tasks)row.status='done';fixture.s.observed[0].status='cancelled';await Vue.nextTick();});
  assert.equal(await header.getByRole('status').count(),0,'real count changes, including the last item, remain visible accurately');
  await page.evaluate(async()=>{fixture.s.tasks=[{...fixture.s.tasks[0],id:'new-file',status:'queued',bytes:0}];fixture.s.observed=[{...fixture.s.observed[0],id:'new-download',status:'paused'}];await Vue.nextTick();});
  await header.getByText('2 项待处理',{exact:true}).waitFor();
  await page.evaluate(async()=>{fixture.s.tasks=[];fixture.s.observed=[];await Vue.nextTick();});
  assert.equal(await header.getByRole('status').count(),0,'replacing the displayed queues cannot retain a stale count');
  await page.evaluate(async()=>{fixture.s.observed=[{id:'ordinary-download',kind:'download',name:'普通下载.txt',status:'running',local:true,total:4,bytes:2,progress:50}];await Vue.nextTick();});
  const transfers=page.locator('details.ntx-group').filter({has:page.locator('ol[aria-label="下载与其他传输"]')});
  const ordinary=transfers.getByText('普通下载.txt',{exact:true});await ordinary.waitFor();
  assert.equal(await transfers.evaluate(el=>el.open),true);
  const summary=transfers.locator('summary');await summary.click();
  assert.equal(await transfers.evaluate(el=>el.open),false);
  await page.evaluate(async()=>{fixture.s.observed[0].bytes=3;fixture.s.observed[0].progress=75;await Vue.nextTick();});
  assert.equal(await transfers.evaluate(el=>el.open),false,'byte progress must not override a manual collapse');
  await summary.click();
  for(const status of ['paused','running','done']){
    await page.evaluate(async status=>{Object.assign(fixture.s.observed[0],{status,...(status==='done'?{bytes:4,progress:100}: {})});await Vue.nextTick();},status);
    assert.equal(await transfers.evaluate(el=>el.open),true,'open status group must not collapse upon '+status);
  }
  assert.equal(await transfers.getByText('已完成',{exact:true}).isVisible(),true);
  assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
});

test('browser: changing upload progress only recalculates the changed queue card',{
  skip:!process.env.KVAULT_FIRST_PAINT_BROWSER,timeout:45_000,
},async t=>{
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'}),errors=[],unexpected=[];
  page.on('pageerror',e=>errors.push(e.message));
  const origin='http://127.0.0.1:49234';
  const files=new Set(['/assets/vendor/vue.global.prod.min.js','/assets/js/app-core.js','/assets/js/transfer-records.js','/assets/js/upload-engine.js','/assets/js/index-url-transfer.js',
    ...['transfer','transfer-state','transfer-url','transfer-observers','transfer-entry','transfer-history','panel-motion','file-dialog','files2-controller'].map(x=>'/assets/js/native-workspace/'+x+'.mjs')]);
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div><script src="/assets/vendor/vue.global.prod.min.js"></script><script src="/assets/js/app-core.js"></script><script type="module">
    import {TransferView} from '/assets/js/native-workspace/transfer.mjs';
    const glyphCalls={familyActive:0,familyOther:0,iconActive:0,iconOther:0};
    for(const [method,key] of [['fileIconFamily','family'],['fileIconClass','icon']]){
      const original=window.KVault[method];
      window.KVault[method]=function(...args){
        if(String(args[0])==='普通文件0.txt')glyphCalls[key+'Active']++;
        else if(String(args[0]).startsWith('普通文件'))glyphCalls[key+'Other']++;
        return original.apply(this,args);
      };
    }
    let activeReads=0,otherReads=0;
    const tasks=Array.from({length:500},(_,i)=>({id:'file-'+i,kind:'file',name:'普通文件'+i+'.txt',status:i<2?'running':'queued',path:'目录A',storage:'R2',sourceSize:1000,
      get total(){if(i===0)activeReads++;else otherReads++;return this.sourceSize;},bytes:0,speedBps:100,detail:'等待传输',pauseable:true,retryable:false,cooldownUntil:0,driver:null}));
    Object.assign(tasks[1],{kind:'url',name:'URL 转存',storage:'r2',driver:{phase:'transferring',fileName:'source.bin',storage:'r2',totalBytes:1000,receivedBytes:120,uploadedBytes:120,rangeChunked:true,chunkIndex:1,totalChunks:4,speedBps:100,etaSeconds:9}});
    const s=Vue.reactive({open:true,tab:'queue',tasks,observed:[],nodes:[{id:'r2',label:'原节点',maxBytes:2048}],selected:'r2',entry:null,path:'',message:'',loading:false});
    const actions=[],tx={state:s,count:500,bindSection(){},activateSection(){},bindPicker(){},clearableIds(){return [];},urlBatch(){return [];},canInspect(){return true;},pause(r){actions.push(['pause',r.id,s.tasks.includes(r)]);},cancel(r){actions.push(['cancel',r.id,s.tasks.includes(r)]);}};
    const workspace={transfers:tx,route:{section:'transfers'},auth:{status:'admin',epoch:1}};
    const app=Vue.createApp(TransferView,{workspace});app.directive('product-choice',{});app.mount('#app');window.fixture={s,actions,stats:()=>({activeReads,otherReads,...glyphCalls})};
  </script></body></html>`;
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin&&u.pathname==='/'&&route.request().method()==='GET')return route.fulfill({contentType:'text/html',body:html});
    if(u.origin===origin&&files.has(u.pathname)&&route.request().method()==='GET')return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(new URL('..'+u.pathname,import.meta.url),'utf8')});
    unexpected.push(u.href);return route.abort();
  });
  await page.goto(origin);
  const queue=page.getByRole('list',{name:'本次传输'}),more=page.getByRole('button',{name:'显示更多',exact:true});
  const card=name=>queue.locator('li').filter({has:page.getByText(name,{exact:true})});
  await queue.waitFor();await more.click();await queue.locator('li').nth(119).waitFor();await more.click();await queue.locator('li').nth(179).waitFor();
  const metrics=await page.evaluate(async()=>{
    const active=document.getElementById('ntx-queue-name-file-0').closest('li');
    const stats=fixture.stats(),progress=[];const start=performance.now();
    for(let i=1;i<=20;i++){fixture.s.tasks[0].bytes=i*10;await Vue.nextTick();progress.push(active.querySelector('progress').value);}
    const after=fixture.stats();return {progress,activeReads:after.activeReads-stats.activeReads,otherReads:after.otherReads-stats.otherReads,glyphCalls:Object.fromEntries(['familyActive','familyOther','iconActive','iconOther'].map(key=>[key,after[key]-stats[key]])),elapsedMs:performance.now()-start};
  });
  assert.deepEqual(metrics.progress,Array.from({length:20},(_,i)=>i+1),'the same active upload renders all twenty progress changes');
  console.log('queue card presentation measurement:',JSON.stringify(metrics));
  assert.deepEqual({activeReads:metrics.activeReads,otherReads:metrics.otherReads},{activeReads:20,otherReads:0},'unchanged cards do not need to read their ordinary file totals again');
  assert.match(await card('普通文件0.txt').innerText(),/已发送 200 B \/ 1000 B/);
  assert.match(await card('普通文件0.txt').innerText(),/100 B\/s.*剩余约 8 秒/);
  await page.evaluate(async()=>{fixture.s.tasks[499].name='新图片.png';await Vue.nextTick();});
  const newGlyph=card('新图片.png').locator('.ntx-card__icon');
  assert.equal(await newGlyph.getAttribute('data-family'),'image');
  assert.ok((await newGlyph.locator('i').getAttribute('class')).split(' ').includes('kv-file-icon--image'));
  await page.evaluate(async()=>{
    Object.assign(fixture.s.tasks[499],{name:'更新名称.txt',path:'新目录',storage:'S3',sourceSize:2048,detail:'排队等候'});
    Object.assign(fixture.s.tasks[1].driver,{receivedBytes:450,uploadedBytes:450,chunkIndex:2,etaSeconds:6});
    fixture.s.nodes[0].label='更新节点';await Vue.nextTick();
  });
  assert.match(await card('更新名称.txt').innerText(),/S3 · 新目录 · 2.0 KiB/);
  assert.match(await card('更新名称.txt').innerText(),/排队等候/);
  assert.equal(await card('更新名称.txt').locator('.ntx-card__icon').getAttribute('data-family'),'text');
  assert.match(await card('source.bin').innerText(),/更新节点 · 目录A · 已上传 450 B \/ 1000 B/);
  assert.match(await card('source.bin').innerText(),/45%/);assert.match(await card('source.bin').innerText(),/分片 2\/4.*100 B\/s.*剩余约 6 秒/);
  await page.evaluate(async()=>{
    fixture.s.tasks[499]={...fixture.s.tasks[499],name:'替换名称.txt',path:'替换目录',detail:'新队列项'};
    Object.assign(fixture.s.tasks[0],{status:'done',detail:'上传完成',link:'/file/finished'});
    Object.assign(fixture.s.tasks[1],{status:'done',name:'saved-url.bin',driver:null,detail:'上传完成',link:'/file/url-finished'});
    await Vue.nextTick();
  });
  assert.equal(await card('更新名称.txt').count(),0);
  assert.match(await card('替换名称.txt').innerText(),/替换目录/);assert.match(await card('替换名称.txt').innerText(),/新队列项/);
  // The two old running rows now follow the original ordering; use a fresh queued item
  // and a changed off-page row to ensure re-pagination recreates the correct models.
  await page.evaluate(async()=>{fixture.s.open=false;await Vue.nextTick();fixture.s.tasks[350].name='重新分页.txt';fixture.s.open=true;await Vue.nextTick();});
  await queue.waitFor();assert.equal(await queue.locator('li').count(),60);assert.equal(await card('重新分页.txt').count(),0);
  await more.click();await queue.locator('li').nth(119).waitFor();await more.click();await queue.locator('li').nth(179).waitFor();
  assert.equal(await card('重新分页.txt').count(),1);
  assert.deepEqual(await page.evaluate(()=>fixture.actions),[],'rendering, replacing, and paging never execute a control');
  await card('替换名称.txt').getByRole('button',{name:'暂停',exact:true}).click();
  await card('重新分页.txt').getByRole('button',{name:'取消',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>fixture.actions),[['pause','file-499',true],['cancel','file-350',true]],'unchanged controls still receive the current row object');
  await page.evaluate(async()=>{fixture.s.tasks=fixture.s.tasks.filter(r=>['file-0','file-1','file-499','file-350'].includes(r.id));await Vue.nextTick();});
  assert.equal(await queue.locator('li').count(),4);
  for(const name of ['普通文件0.txt','saved-url.bin']){
    assert.match(await card(name).innerText(),/上传完成.*已保存到目录A/s);
    assert.equal(await card(name).locator('progress').getAttribute('value'),'100');
    assert.equal(await card(name).getByRole('link',{name:'打开文件'}).count(),1);
  }
  assert.equal(await card('source.bin').count(),0,'the completed URL row uses its ordinary receipt name');
  await page.evaluate(async()=>{Object.assign(fixture.s.tasks.find(r=>r.id==='file-499'),{status:'running',bytes:512,detail:'上传中'});await Vue.nextTick();});
  assert.match(await card('替换名称.txt').innerText(),/25%.*已发送 512 B \/ 2.0 KiB/s);
  assert.equal(await card('替换名称.txt').locator('progress').getAttribute('value'),'25');
  // Use the shipped workbench layout/styles for large-file visibility checks.
  for(const style of ['design-system','theme','product-controls','transfer-console','native-workspace','native-workspace-files2','native-workspace-settings','native-workspace-transfer','native-workspace-apple-chrome','native-workspace-apple-controls','native-workspace-motion'])
    await page.addStyleTag({content:fs.readFileSync(new URL('../assets/css/'+style+'.css',import.meta.url),'utf8')});
  await page.evaluate(()=>{
    document.documentElement.dataset.theme='light';document.body.classList.add('nv-body');
    const wrapper=document.createElement('div'),main=document.createElement('main'),app=document.getElementById('app');
    wrapper.id='workspace-entry';wrapper.dataset.section='transfers';wrapper.dataset.authState='admin';main.className='nv-main';app.before(wrapper);wrapper.append(main);main.append(app);
  });
  const layouts=async locator=>{
    const results=[];
    for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:844});
      results.push(await locator.evaluate(el=>{
        const r=el.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(el);
        return {width:innerWidth,visible:el.clientWidth,scroll:el.scrollWidth,fullText:[...range.getClientRects()].every(q=>q.left>=r.left-1&&q.right<=r.right+1),pageFits:document.documentElement.scrollWidth<=innerWidth};
      }));
    }
    assert.ok(results.every(l=>l.fullText&&l.visible>=l.scroll&&l.pageFits),'the refined amount remains fully visible without page overflow');return results;
  };
  // Only set ordinary reported byte counters for a legal 2 GiB file;
  // no payload allocation, network requests or queue/engine operations.
  await page.evaluate(async()=>{
    const M=1024**2;fixture.s.tasks=[{id:'large-file',kind:'file',name:'large-file.bin',status:'running',path:'',storage:'Telegram',total:2048*M,bytes:512*1024,speedBps:4*M,detail:'上传中',pauseable:true,retryable:false,cooldownUntil:0,driver:null}];await Vue.nextTick();
  });
  const large=card('large-file.bin'),meta=large.locator('.kv-transfer-card__meta'),readAmount=()=>meta.innerText();
  assert.equal(await readAmount(),'Telegram · 根目录 · 已发送 512.0 KiB / 2.0 GiB','preserve early sub-MiB progress on a slow large transfer');
  await page.evaluate(async()=>{fixture.s.tasks[0].bytes=1024**2;await Vue.nextTick();});
  assert.equal(await readAmount(),'Telegram · 根目录 · 已发送约 1 / 2048 MiB');
  const amounts=[],percentages=[];
  for(const mib of [1024,1042,1043]){
    await page.evaluate(async n=>{fixture.s.tasks[0].bytes=n*1024**2;await Vue.nextTick();},mib);
    amounts.push(await readAmount());percentages.push(await large.locator('progress').getAttribute('value'));
  }
  console.log('large ordinary upload progress:',JSON.stringify({amounts,percentages,layouts:await layouts(meta)}));
  assert.deepEqual(percentages,['50','50','50'],'keep the established upload percentage contract');
  assert.deepEqual(amounts,[1024,1042,1043].map(n=>'Telegram · 根目录 · 已发送约 '+n+' / 2048 MiB'),'ordinary 18 MiB and 1 MiB progress remain distinguishable before the receipt');
  const longPath='高中学习资料/数学第二轮专题复习/完整作业解析';
  await page.evaluate(async p=>{fixture.s.tasks[0].path=p;await Vue.nextTick();},longPath);
  assert.equal(await readAmount(),'Telegram · '+longPath+' · 已发送约 1043 / 2048 MiB');
  await layouts(meta);
  await page.evaluate(async()=>{fixture.s.tasks[0].path='';await Vue.nextTick();});
  await page.evaluate(async()=>{fixture.s.tasks[0].status='paused';await Vue.nextTick();});
  assert.equal(await readAmount(),amounts[2]);assert.doesNotMatch(await large.innerText(),/MiB\/s|剩余约/);
  await page.evaluate(async()=>{Object.assign(fixture.s.tasks[0],{status:'running',bytes:fixture.s.tasks[0].total});await Vue.nextTick();});
  assert.equal(await large.locator('progress').getAttribute('value'),'99');assert.doesNotMatch(await large.innerText(),/MiB\/s|剩余约|上传完成/);
  assert.equal(await readAmount(),'Telegram · 根目录 · 已发送约 2048 / 2048 MiB');
  await page.evaluate(async()=>{Object.assign(fixture.s.tasks[0],{status:'done',detail:'上传完成',link:'/file/large-finished'});await Vue.nextTick();});
  assert.equal(await large.locator('progress').getAttribute('value'),'100');assert.match(await large.innerText(),/上传完成/);assert.equal(await readAmount(),'Telegram · 根目录 · 2.0 GiB');
  await page.evaluate(async()=>{
    const M=1024**2;fixture.s.tasks=[{...fixture.s.tasks[0],id:'ordinary-one-and-half',name:'one-and-half.bin',status:'running',total:1536*M,bytes:1534*M,speedBps:4*M,detail:'上传中',link:''}];await Vue.nextTick();
  });
  const half=card('one-and-half.bin').locator('.kv-transfer-card__meta'),halfAmounts=[await half.innerText()];
  await page.evaluate(async()=>{fixture.s.tasks[0].bytes=1535*1024**2;await Vue.nextTick();});halfAmounts.push(await half.innerText());
  console.log('normal 1.5 GiB upload:',JSON.stringify({halfAmounts,layouts:await layouts(half)}));
  assert.deepEqual(halfAmounts,['Telegram · 根目录 · 已发送约 1534 / 1536 MiB','Telegram · 根目录 · 已发送约 1535 / 1536 MiB']);
  // Normal files need not have an integer total in GiB or even MiB.
  await page.evaluate(async()=>{
    const M=1024**2;fixture.s.tasks=[{...fixture.s.tasks[0],id:'ordinary-non-round',name:'non-round.bin',total:1568*M+M/2,bytes:1567*M+M/4}];await Vue.nextTick();
  });
  const near=card('non-round.bin'),nearMeta=near.locator('.kv-transfer-card__meta');
  assert.equal(await nearMeta.innerText(),'Telegram · 根目录 · 已发送约 1567 / 1568 MiB');
  await page.evaluate(async()=>{fixture.s.tasks[0].bytes=fixture.s.tasks[0].total-1;await Vue.nextTick();});
  assert.equal(await nearMeta.innerText(),'Telegram · 根目录 · 已发送约 1568 / 1568 MiB');
  assert.equal(await near.locator('progress').getAttribute('value'),'99');assert.doesNotMatch(await near.innerText(),/上传完成/);
  console.log('normal non-round-size upload:',JSON.stringify({amount:await nearMeta.innerText(),layouts:await layouts(nearMeta)}));
  await page.evaluate(async()=>{Object.assign(fixture.s.tasks[0],{status:'done',detail:'上传完成'});await Vue.nextTick();});
  assert.equal(await near.locator('progress').getAttribute('value'),'100');assert.match(await near.innerText(),/上传完成/);
  // A synthetic pre-existing review row; only inspect layout, never use its actions.
  const reviewMessage='已停止等待；未确认撤回，请核对目标目录。';
  await page.evaluate(async detail=>{
    fixture.s.tasks=[{...fixture.s.tasks[0],id:'ordinary-review',name:'review.txt',status:'unknown',detail,link:'',checking:false}];
    await Vue.nextTick();
  },reviewMessage);
  const review=card('review.txt');
  const reviewDetail=review.locator('.ntx-card__foot>.kv-transfer-card__detail');
  assert.equal(await reviewDetail.innerText(),reviewMessage);
  assert.equal(await review.getByRole('button',{name:'向服务器核对原任务',exact:true}).isVisible(),true);
  assert.equal(await review.getByRole('button',{name:'核对目标目录',exact:true}).isVisible(),true);
  const reviewLayouts=[];
  for(const width of [320,390,1280]){
    await page.setViewportSize({width,height:844});
    reviewLayouts.push(await review.evaluate(el=>{
      const body=el.querySelector('.kv-transfer-card__body').getBoundingClientRect();
      const foot=el.querySelector('.ntx-card__foot');
      const detail=foot.querySelector('.kv-transfer-card__detail');
      const r=detail.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(detail);
      const actions=[...foot.querySelectorAll('.ntx-card__actions button')].map(b=>b.getBoundingClientRect());
      return {width:innerWidth,flow:getComputedStyle(foot).flexDirection,visible:detail.clientWidth,scroll:detail.scrollWidth,
        fullText:detail.clientWidth>0&&detail.scrollWidth<=detail.clientWidth+1&&[...range.getClientRects()].every(q=>q.left>=r.left-1&&q.right<=r.right+1),
        controlsFit:actions.length===2&&actions.every(b=>b.width>0&&b.height>0&&b.left>=body.left-1&&b.right<=body.right+1),
        pageFits:document.documentElement.scrollWidth<=innerWidth+1};
    }));
  }
  assert.deepEqual(await page.evaluate(()=>fixture.actions),[['pause','file-499',true],['cancel','file-350',true]],'reported large-file progress never executes a queue action');
  assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
  assert.deepEqual(metrics.glyphCalls,{familyActive:20,familyOther:0,iconActive:20,iconOther:0},
    'an ordinary byte update only formats the changed card glyphs');
  console.log('ordinary review task mobile layout:',JSON.stringify(reviewLayouts));
  assert.ok(reviewLayouts.slice(0,2).every(l=>l.fullText&&l.controlsFit&&l.pageFits),
    'the full existing review explanation and its two ordinary controls must fit at narrow widths');
  assert.equal(reviewLayouts[2].flow,'row','desktop retains the existing compact arrangement');
});
