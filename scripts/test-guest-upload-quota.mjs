// Local fixtures only: real route handlers, SQLite migrations, no network or deployed resources.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { onRequestPost as direct } from '../functions/upload.js';
import { onRequestPost as mirror } from '../functions/api/upload-from-url.js';
import { createGuestAdmission, checkGuestUpload } from '../functions/utils/guest.js';
import { guestD1Remaining } from '../functions/utils/guest-quota-d1.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { makeMigratedEnv, wrapAsD1 } from './test-utils.mjs';

const ip = '192.0.2.17';
const day = () => new Date().toISOString().slice(0, 10);
const legacyKey = () => `guest:${ip}:${day()}`;
function fixture(t, { limit = 2, maxBytes = 1024, authoritative = true } = {}) {
    invalidateRuntimeConfigCache();
    const db = makeMigratedEnv();
    t.after(() => { db._db.close(); invalidateRuntimeConfigCache(); });
    const entries = new Map();
    const img_url = {
        async get(k,o) {
            const v=entries.get(k)?.value ?? null;
            return v && (o==='json' || o?.type==='json') ? JSON.parse(v) : v;
        },
        async put(k,value,o) { entries.set(k,{value, metadata:o?.metadata, expirationTtl:o?.expirationTtl}); },
        async getWithMetadata(k) { return entries.get(k) ?? {value:null, metadata:null}; },
        async delete(k) { entries.delete(k); },
        async list() { return {keys:[], list_complete:true}; },
    };
    if (authoritative) {
        db._db.exec("INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES(1,'quota-fixture',1)");
        entries.set('config:d1-authority',{value:JSON.stringify({databaseId:'quota-fixture', activatedAt:1})});
    }
    const writes=[];
    const env = { ...db, img_url, BASIC_USER:'fixture', BASIC_PASS:'fixture',
        GUEST_UPLOAD:'true', GUEST_DAILY_LIMIT:String(limit), GUEST_MAX_FILE_SIZE:String(maxBytes),
        R2_BUCKET:{ async put(k){writes.push(k);}, async head(){return null;} } };
    return { env, entries, writes, rows:() => db._db.prepare('SELECT * FROM guest_upload_daily').all() };
}
function directRequest(env, {valid=true, admin=false}={}) {
    const form = new FormData();
    form.set('storageMode','r2');
    if (valid) form.set('file',new File([new Uint8Array([12])],'fixture.bin'));
    return direct({env, request:new Request('https://unit.test/upload', {method:'POST',body:form,
        headers:{'CF-Connecting-IP':ip, ...(admin?{Authorization:'Basic '+btoa('fixture:fixture')}:{})}})});
}
function urlRequest(env, extra={}, accept='application/json') {
    return mirror({env, request:new Request('https://unit.test/api/upload-from-url',{
        method:'POST', headers:{'CF-Connecting-IP':ip,'Content-Type':'application/json',Accept:accept},
        body:JSON.stringify({url:'https://source.example.test/demo',storageMode:'r2',...extra})})});
}
function mockOrigin(t, body=()=>new Response(new Uint8Array([7]),{headers:{'Content-Length':'1'}})) {
    t.mock.method(globalThis,'fetch', async (input,init) => {
        assert.equal(new URL(input).hostname,'source.example.test','all traffic must stay in the fixture');
        if (init?.method==='HEAD') return new Response(null,{headers:{'Content-Length':'1'}});
        return body();
    });
}
test('atomic D1 conditional writes preserve distinct slots, imported count, UTC rollover and cleanup',async t=>{
    const {env,rows}=fixture(t);
    const first=env.DB, second=wrapAsD1(env._db);
    const settings={day:'2031-01-02',ip,limit:3,legacy:1,reserve:true};
    const admitted=await Promise.all([first,second,first].map(db=>guestD1Remaining(db,settings)));
    assert.deepEqual(admitted.sort((a,b)=>a-b),[-1,0,1]);
    assert.equal(await guestD1Remaining(first,{...settings,legacy:0,reserve:false}),-1,'never lower imported floor');
    assert.equal(rows()[0].admitted,2);
    assert.notEqual(rows()[0].subject,ip);
    const prev=rows()[0].subject;
    assert.equal(await guestD1Remaining(second,{...settings,day:'2031-01-03',legacy:0}),2);
    assert.notEqual(rows()[1].subject,prev);
    await guestD1Remaining(first,{...settings,day:'2031-01-04',legacy:0});
    assert.deepEqual(rows().map(r=>r.quota_day).sort(),['2031-01-03','2031-01-04']);
});
test('per-request gate charges exactly once across retries, honors legacy successes, and fails closed',async t=>{
    const {env,rows,entries}=fixture(t);
    const request=new Request('https://unit.test/',{headers:{'CF-Connecting-IP':ip}});
    entries.set(legacyKey(),{value:'1'});
    const gate=createGuestAdmission(request,env);
    await Promise.all([gate.beforeWrite(1),gate.beforeWrite(1)]);
    await Promise.all([gate.afterSuccess(),gate.afterSuccess()]);
    assert.equal(rows()[0].admitted,1);
    assert.equal(entries.get(legacyKey()).value,'1','no double accounting in KV');
    assert.equal((await checkGuestUpload(request,env,1)).status,429);
    const down={...env, DB:undefined};
    assert.equal((await checkGuestUpload(request,down,1)).status,503,'no fallback to legacy KV');
    entries.set(legacyKey(),{value:'bad'});
    assert.equal((await checkGuestUpload(request,env,1)).status,503);
});
test('regular upload and mirror share one gate; invalid form, URL probe and authenticated uploads do not use it',async t=>{
    const {env,writes,rows}=fixture(t,{limit:1});
    mockOrigin(t);
    assert.equal((await directRequest(env,{valid:false})).status,400);
    assert.equal((await urlRequest(env,{action:'probe'})).status,200);
    assert.deepEqual(rows(),[]);
    const accepted=await directRequest(env);
    assert.equal(accepted.status,200,await accepted.text());
    assert.equal(rows()[0].admitted,1);
    const denied=await urlRequest(env);
    assert.equal(denied.status,429);
    assert.equal((await denied.json()).code,'GUEST_DAILY_LIMIT_REACHED');
    assert.equal(writes.length,1);
    const admin=await directRequest(env,{admin:true});
    assert.equal(admin.status,200,await admin.text());
    assert.equal(writes.length,2);
    assert.equal(rows()[0].admitted,1);
});
test('mirror charges at the destination, not the origin; ambiguous R2 receipts stay counted',async t=>{
    const {env,writes,rows}=fixture(t,{limit:1,maxBytes:2});
    let truncated=true;
    mockOrigin(t,()=>truncated ? new Response(new Uint8Array([1,2,3])) : new Response(new Uint8Array([1])));
    assert.equal((await urlRequest(env)).status,413);
    assert.deepEqual(rows(),[]);
    assert.equal(writes.length,0);
    truncated=false;
    env.R2_BUCKET.put=async k=>{writes.push(k);throw new Error('simulated lost receipt');};
    const unknown=await urlRequest(env);
    assert.equal(unknown.status,409,await unknown.clone().text());
    assert.equal((await unknown.json()).code,'UPLOAD_RESULT_UNKNOWN');
    assert.equal(writes.length,1);
    assert.equal(rows()[0].admitted,1);
    assert.equal((await directRequest(env)).status,429);
});
test('optional D1 does not select the hard-limit path: legacy successes count once and missing ledgers deny writes',async t=>{
    const {env,rows,entries}=fixture(t,{authoritative:false});
    const req=new Request('https://unit.test/',{headers:{'CF-Connecting-IP':ip}});
    const gate=createGuestAdmission(req,env);
    await gate.beforeWrite(1);
    assert.equal(entries.has(legacyKey()),false,'no early charge for legacy');
    await gate.afterSuccess(); await gate.afterSuccess();
    assert.equal(entries.get(legacyKey()).value,'1');
    assert.deepEqual(rows(),[]);
    const missing=createGuestAdmission(req,{...env,DB:undefined,img_url:undefined});
    await assert.rejects(()=>missing.beforeWrite(1),e=>e.status===503);
});
test('a database already in cutover is never silently charged to KV when its marker is missing',async t=>{
    const {env,entries,rows}=fixture(t);
    entries.delete('config:d1-authority');
    const request=new Request('https://unit.test/',{headers:{'CF-Connecting-IP':ip}});
    await assert.rejects(()=>createGuestAdmission(request,env).beforeWrite(1),e=>e.status===503);
    assert.deepEqual(rows(),[]);
    assert.equal(entries.has(legacyKey()),false);
});
test('R2 mirror multipart (two parts) reserves before create and charges the request once',async t=>{
    const n=8*1024*1024+1;
    const {env,rows}=fixture(t,{limit:1,maxBytes:n});
    const calls=[];
    mockOrigin(t,()=>new Response(new Uint8Array(n),{headers:{'Content-Length':String(n)}}));
    env.R2_BUCKET.createMultipartUpload=async () => {
        assert.equal(rows()[0]?.admitted,1,'reserve before first mutation');
        calls.push('create');
        return {async uploadPart(n){calls.push(n);return {partNumber:n,etag:'synthetic-'+n};},
            async complete(){calls.push('complete');},async abort(){calls.push('abort');}};
    };
    const response=await urlRequest(env);
    assert.equal(response.status,200,await response.text());
    assert.deepEqual(calls,['create',1,2,'complete']);
    assert.equal(rows()[0].admitted,1);
});
test('Telegram mirror shares one admission for sendAudio and its supported document fallback',async t=>{
    const {env,rows}=fixture(t,{limit:1});
    Object.assign(env,{TG_BOT_TOKEN:'123:local-fixture',TG_CHAT_ID:'local',TELEGRAM_METADATA_MODE:'off'});
    const methods=[];
    t.mock.method(globalThis,'fetch',async (input,init)=>{
        const url=new URL(input);
        if(url.hostname==='source.example.test')return new Response(new Uint8Array([9]),{headers:{'Content-Type':'audio/mpeg','Content-Length':'1'}});
        assert.equal(url.hostname,'api.telegram.org','mock handles every request, no network');
        const method=url.pathname.split('/').at(-1);
        if(method==='sendMessage')return Response.json({ok:true});
        methods.push(method);
        assert.equal(rows()[0].admitted,1);
        if(method==='sendAudio')return Response.json({ok:false},{status:400});
        assert.equal(method,'sendDocument');
        assert.equal(init.method,'POST');
        return Response.json({ok:true,result:{message_id:1,document:{file_id:'fixture-id',file_size:1}}});
    });
    const response=await urlRequest(env,{storageMode:'telegram',customFileName:'sample.mp3'});
    assert.equal(response.status,200,await response.text());
    assert.deepEqual(methods,['sendAudio','sendDocument']);
    assert.equal(rows()[0].admitted,1);
});
test('NDJSON mirror reports a gate closure during origin read without starting storage writes',async t=>{
    const {env,entries,rows,writes}=fixture(t);
    mockOrigin(t,()=>{
        entries.set('config:guest',{value:JSON.stringify({enabled:false})});
        invalidateRuntimeConfigCache('guest');
        return new Response(new Uint8Array([1]),{headers:{'Content-Length':'1'}});
    });
    const response=await urlRequest(env,{},'application/x-ndjson');
    assert.match(response.headers.get('Content-Type'),/ndjson/);
    const events=(await response.text()).trim().split('\n').map(line=>JSON.parse(line));
    const result=events.find(event=>event.type==='result');
    assert.equal(result.status,401);
    assert.equal(result.data.requireLogin,true);
    assert.equal(result.data.code,'GUEST_UPLOAD_DISABLED');
    assert.deepEqual(rows(),[]);
    assert.equal(writes.length,0);
});

test('independent processes each using a separate SQLite connection share the same D1 admission limit',async t=>{
    const dir=mkdtempSync(join(tmpdir(),'kv-guest-quota-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const path=join(dir,'quota.sqlite');
    const setup=new DatabaseSync(path);
    try {
        setup.exec('PRAGMA journal_mode=WAL');
        setup.exec(readFileSync(new URL('../migrations/0042_guest_upload_quota.sql',import.meta.url),'utf8'));
    } finally { setup.close(); }
    const moduleUrl=new URL('../functions/utils/guest-quota-d1.js',import.meta.url).href;
    const program=`
        import {DatabaseSync} from 'node:sqlite';
        const {guestD1Remaining}=await import(process.argv[2]);
        const connection=new DatabaseSync(process.argv[1]);
        try {
            connection.exec('PRAGMA busy_timeout=5000');
            const db={prepare:sql=>({bind:(...args)=>({first:async()=>connection.prepare(sql).get(...args)??null})})};
            const n=await guestD1Remaining(db,{day:'2031-02-01',ip:'192.0.2.9',limit:2,legacy:0,reserve:true});
            process.stdout.write(String(n));
        } finally { connection.close(); }`;
    const run=promisify(execFile);
    const children=await Promise.all(Array.from({length:4},()=>
        run(process.execPath,['--input-type=module','-e',program,path,moduleUrl],{timeout:15000})));
    assert.deepEqual(children.map(({stdout})=>Number(stdout)).sort((a,b)=>a-b),[-1,-1,0,1]);
});
