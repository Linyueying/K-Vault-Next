// Local fixtures only: real route handlers, SQLite migrations, no network or deployed resources.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { onRequest as site } from '../functions/_middleware.js';
import { onRequestPost as direct } from '../functions/upload.js';
import { onRequestPost as mirror } from '../functions/api/upload-from-url.js';
import { createGuestAdmission, checkGuestUpload } from '../functions/utils/guest.js';
import { guestD1Remaining } from '../functions/utils/guest-quota-d1.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { MIGRATIONS } from '../functions/utils/schema.js';
import { makeMigratedEnv, wrapAsD1 } from './test-utils.mjs';

const ip = '192.0.2.17';
const day = () => new Date().toISOString().slice(0, 10);
const legacyKey = () => `guest:${ip}:${day()}`;
function historical0041Database() {
    const db=new DatabaseSync(':memory:');
    db.exec('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER)');
    const at=MIGRATIONS.findIndex(m=>m.id==='0041_file_content_lookup');
    assert.equal(at,40);
    // Actually execute only the historical schema, including its markers;
    // don't delete a current marker while leaving the new table in place.
    for(const migration of MIGRATIONS.slice(0,at+1)){
        for(const sql of migration.statements)db.exec(sql);
        db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.id,1);
    }
    return {_db:db,DB:wrapAsD1(db)};
}
function fixture(t, { limit = 2, maxBytes = 1024, authoritative = true, prior0041=false } = {}) {
    invalidateRuntimeConfigCache();
    const db = prior0041?historical0041Database():makeMigratedEnv();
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
async function siteRequest(env, request, handler) {
    const pending=[];
    const context={env,request,data:{},params:{},waitUntil(p){pending.push(Promise.resolve(p));}};
    context.next=()=>handler(context);
    const response=await site(context);
    await Promise.allSettled(pending);
    return response;
}
function directRequest(env, {valid=true, admin=false, throughRoot=false, storage='r2', clientIp=ip}={}) {
    const form = new FormData();
    form.set('storageMode',storage);
    if (valid) form.set('file',new File([new Uint8Array([12])],'fixture.bin'));
    const request=new Request('https://unit.test/upload', {method:'POST',body:form,
        headers:{'CF-Connecting-IP':clientIp, ...(admin?{Authorization:'Basic '+btoa('fixture:fixture')}:{})}});
    return throughRoot?siteRequest(env,request,direct):direct({env,request});
}
function urlRequest(env, extra={}, accept='application/json', throughRoot=false, clientIp=ip) {
    const request=new Request('https://unit.test/api/upload-from-url',{
        method:'POST', headers:{'CF-Connecting-IP':clientIp,'Content-Type':'application/json',Accept:accept},
        body:JSON.stringify({url:'https://source.example.test/demo',storageMode:'r2',...extra})});
    return throughRoot?siteRequest(env,request,mirror):mirror({env,request});
}
function mockOrigin(t, body=()=>new Response(new Uint8Array([7]),{headers:{'Content-Length':'1'}})) {
    t.mock.method(globalThis,'fetch', async (input,init) => {
        assert.equal(new URL(input).hostname,'source.example.test','all traffic must stay in the fixture');
        if (init?.method==='HEAD') return new Response(null,{headers:{'Content-Length':'1'}});
        return body();
    });
}
test('a genuinely 0041-ready deployment lazily upgrades on the first guest request, but wrong identity or DDL failure never writes',async t=>{
    for(const [kind,successful,isUrl] of [['direct',true,false],['URL',true,true],['wrong DB',false,false],['DDL failure',false,true]]){
        await t.test(kind,async t=>{
            const {env,entries,writes,rows}=fixture(t,{prior0041:true,limit:1});
            const db=env._db;
            const currentVersions=MIGRATIONS.map(migration=>migration.id);
            const historicalVersions=currentVersions.slice(0,41);
            // Lock the known extension while also requiring the complete
            // ledger for every current runtime migration, not just its count.
            assert.deepEqual(currentVersions.slice(40,44),[
                '0041_file_content_lookup','0042_guest_upload_quota','0043_bundle_mutation_generation','0044_airdrop_room_quota',
            ]);
            const versions=()=>db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row=>row.version);
            const quotaType=()=>db.prepare("SELECT type FROM sqlite_master WHERE name='guest_upload_daily'").get()?.type;
            const sentinel=()=>db.prepare("SELECT * FROM files WHERE id='old-sentinel'").get();
            assert.deepEqual(versions(),historicalVersions);assert.equal(quotaType(),undefined);
            db.exec("INSERT INTO files(id,kv_key,storage,storage_key,file_name,file_size,folder_path,uploaded_at) VALUES('old-sentinel','r2:old-sentinel','r2','old-sentinel','old.txt',2,'',1)");
            const before=sentinel();
            if(kind==='wrong DB')entries.set('config:d1-authority',{value:JSON.stringify({databaseId:'different-fixture',activatedAt:1})});
            if(kind==='DDL failure')db.exec('CREATE VIEW guest_upload_daily AS SELECT 1 AS placeholder');
            let sourceCalls=0;
            mockOrigin(t,()=>{sourceCalls++;return new Response(new Uint8Array([7]),{headers:{'Content-Length':'1'}})});
            const response=isUrl?await urlRequest(env,{},'application/json',true,'192.0.2.45'):await directRequest(env,{throughRoot:true,clientIp:'192.0.2.44'});
            assert.equal(response.status,successful?200:503,await response.clone().text());
            assert.deepEqual(versions(),successful?currentVersions:historicalVersions);
            assert.equal(db.prepare("SELECT version FROM schema_migrations WHERE version='0042_guest_upload_quota'").get()?.version,successful?'0042_guest_upload_quota':undefined);
            assert.deepEqual(sentinel(),before);
            if(successful){
                assert.equal(quotaType(),'table');assert.equal(writes.length,1);
                assert.equal(rows()[0].admitted,1);assert.equal(db.prepare('SELECT count(*) n FROM files WHERE is_folder=0').get().n,2);
            }else{
                assert.equal((await response.json()).code,'D1_UNAVAILABLE');
                assert.equal(quotaType(),kind==='DDL failure'?'view':undefined);
                assert.deepEqual(writes,[]);assert.equal(sourceCalls,0);
                assert.equal(db.prepare('SELECT count(*) n FROM files WHERE is_folder=0').get().n,1);
            }
        });
    }
});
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
test('ordinary direct and URL routes share the last D1 slot before a destination reply exists',async t=>{
    const {env,writes,rows}=fixture(t,{limit:1});
    mockOrigin(t);
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    env.R2_BUCKET.put=async k=>{
        writes.push(k);
        if(writes.length===1){started.resolve();await release.promise;}
    };
    const first=directRequest(env,{throughRoot:true});
    try{
        await Promise.race([started.promise,first.then(()=>assert.fail('first normal upload must dispatch'))]);
        const denied=await urlRequest(env,{},'application/json',true);
        assert.equal(denied.status,429);
        assert.equal((await denied.json()).code,'GUEST_DAILY_LIMIT_REACHED');
        assert.equal(writes.length,1);
        assert.equal(rows()[0].admitted,1,'reserve before any provider receipt');
    }finally{release.resolve();await first;}
    assert.equal((await first).status,200);
    assert.equal(rows()[0].admitted,1);
    assert.equal(env._db.prepare('SELECT count(*) n FROM files WHERE is_folder=0').get().n,1);
});
test('late authority/quota failures refuse before provider dispatch and do not fall back to legacy writes',async t=>{
    const {env,entries,writes,rows}=fixture(t,{limit:1});
    const underlying=env.DB;
    let broken=false,reservationReads=0;
    env.DB={...underlying,prepare(sql){
        const stmt=underlying.prepare(sql);
        if(broken&&sql.includes('INSERT INTO guest_upload_daily'))return {bind(){return {async first(){reservationReads++;throw Error('fixture temporarily unavailable');}}}};
        return stmt;
    }};
    mockOrigin(t,()=>{broken=true;return new Response(new Uint8Array([1]),{headers:{'Content-Length':'1'}});});
    const denied=await urlRequest(env);
    assert.equal(denied.status,503);
    assert.equal(denied.headers.get('Cache-Control'),'no-store');
    assert.equal((await denied.json()).code,'GUEST_LIMIT_UNAVAILABLE');
    assert.equal(broken,true);assert.equal(reservationReads,1);
    assert.deepEqual(writes,[]);
    assert.deepEqual(rows(),[]);
    assert.equal(entries.has(legacyKey()),false);
});
test('D1 ledger failures and malformed reservation receipts are not valid admissions',async t=>{
    const {env,rows,writes}=fixture(t);
    const underlying=env.DB;
    let reservationReads=0;
    for(const result of [undefined,{used:'1'},{used:0}]){
        env.DB={...underlying,prepare(sql){
            if(sql.includes('INSERT INTO guest_upload_daily'))return {bind(){return {async first(){reservationReads++;return result;}}}};
            return underlying.prepare(sql);
        }};
        const denied=await directRequest(env);
        assert.equal(denied.status,503);
        assert.equal((await denied.json()).code,'GUEST_LIMIT_UNAVAILABLE');
        assert.deepEqual(writes,[]);assert.deepEqual(rows(),[]);
    }
    assert.equal(reservationReads,3);
});
test('a higher legacy count observed on the same UTC day remains a floor even when no new slot was granted',async t=>{
    const {env,entries,rows,writes}=fixture(t,{limit:2});
    const req=new Request('https://unit.test/',{headers:{'CF-Connecting-IP':ip}});
    entries.set(legacyKey(),{value:'2'});
    assert.equal((await checkGuestUpload(req,env,0)).status,429);
    assert.equal(rows()[0].legacy_floor,2);
    assert.equal(rows()[0].admitted,0,'observation of old usage is not a new charge');
    entries.set(legacyKey(),{value:'0'});
    assert.equal((await checkGuestUpload(req,env,0)).status,429);
    await assert.rejects(()=>createGuestAdmission(req,env).beforeWrite(1),e=>e.status===429);
    assert.equal(rows()[0].legacy_floor,2);
    assert.equal(rows()[0].admitted,0);
    assert.deepEqual(writes,[]);
});
test('historical floor persistence errors stop ordinary uploads without any unmetered destination attempt',async t=>{
    const {env,entries,rows,writes}=fixture(t,{limit:3});
    entries.set(legacyKey(),{value:'1'});
    const underlying=env.DB;
    let attempted=0;
    env.DB={...underlying,prepare(sql){
        if(sql.includes('RETURNING legacy_floor')&&!sql.includes('AS used'))return {bind(){return {async first(){attempted++;throw Error('fixture seed unavailable');}}}};
        return underlying.prepare(sql);
    }};
    const denied=await directRequest(env);
    assert.equal(denied.status,503);assert.equal((await denied.json()).code,'GUEST_LIMIT_UNAVAILABLE');
    assert.equal(attempted,1);assert.deepEqual(rows(),[]);assert.deepEqual(writes,[]);
    assert.equal(entries.get(legacyKey()).value,'1');
});
test('reservation response loss never starts a provider or refunds a potentially committed slot',async t=>{
    const {env,rows,writes}=fixture(t,{limit:1});
    const underlying=env.DB;
    let committed=0;
    env.DB={...underlying,prepare(sql){
        const stmt=underlying.prepare(sql);
        if(sql.includes('RETURNING legacy_floor+admitted AS used'))return {bind(...values){
            return {async first(){await stmt.bind(...values).first();committed++;throw Error('fixture lost D1 result');}};
        }};
        return stmt;
    }};
    const first=await directRequest(env,{clientIp:'192.0.2.31'});
    assert.equal(first.status,503);assert.equal(committed,1);assert.deepEqual(writes,[]);
    assert.equal(rows()[0].admitted,1);
    env.DB=underlying;
    const second=await directRequest(env,{clientIp:'192.0.2.31'});
    assert.equal(second.status,429);assert.deepEqual(writes,[]);assert.equal(rows()[0].admitted,1);
});
test('both preflights can pass but only the first destination starts: URL progress reports terminal 429',async t=>{
    const {env,rows,writes}=fixture(t,{limit:1});
    const connecting=Promise.withResolvers(),source=Promise.withResolvers();
    t.mock.method(globalThis,'fetch',async input=>{
        assert.equal(new URL(input).hostname,'source.example.test');
        connecting.resolve();await source.promise;
        return new Response(new Uint8Array([1]),{headers:{'Content-Length':'1'}});
    });
    const pending=await urlRequest(env,{},'application/x-ndjson',false,'192.0.2.32');
    const result=pending.text();
    try{
        await connecting.promise;
        assert.equal((await directRequest(env,{clientIp:'192.0.2.32'})).status,200);
    }finally{source.resolve();}
    const events=(await result).trim().split('\n').map(JSON.parse);
    const final=events.find(e=>e.type==='result');
    assert.equal(final.status,429);assert.equal(final.data.code,'GUEST_DAILY_LIMIT_REACHED');
    assert.equal(writes.length,1);assert.equal(rows()[0].admitted,1);
});
test('ordinary direct Telegram and buffered S3 uploads reserve before their own provider writes',async t=>{
    const {env,rows}=fixture(t,{limit:1});
    Object.assign(env,{TG_BOT_TOKEN:'local-fixture',TG_CHAT_ID:'local',TELEGRAM_METADATA_MODE:'on',TG_UPLOAD_NOTIFY:'false',
        S3_ENDPOINT:'https://s3.example.test',S3_BUCKET:'fixture',S3_REGION:'us-east-1',
        S3_ACCESS_KEY_ID:'fixture-key',S3_SECRET_ACCESS_KEY:'fixture-secret'});
    const sends=[];
    t.mock.method(globalThis,'fetch',async(input,init)=>{
        const url=new URL(input);
        if(url.hostname==='api.telegram.org'){
            assert.match(url.pathname,/sendDocument$/);
            assert.equal(rows().reduce((a,r)=>a+r.admitted,0),1);
            sends.push('telegram');return Response.json({ok:true,result:{message_id:101,document:{file_id:'fixture-local-tg',file_size:1}}});
        }
        assert.equal(url.hostname,'s3.example.test');
        assert.equal(init.method,'PUT');
        assert.equal(Buffer.from(init.body).byteLength,1);
        assert.equal(rows().reduce((a,r)=>a+r.admitted,0),2);
        sends.push('s3');return new Response(null,{headers:{'x-amz-version-id':'fixture-version'}});
    });
    for(const [storage,clientIp] of [['telegram','192.0.2.33'],['s3','192.0.2.34']]){
        const response=await directRequest(env,{storage,clientIp});
        assert.equal(response.status,200,await response.text());
        assert.equal((await directRequest(env,{storage,clientIp})).status,429);
    }
    assert.deepEqual(sends,['telegram','s3']);
    assert.equal(rows().reduce((a,r)=>a+r.admitted,0),2);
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
test('new guest requests cannot be admitted by an optional/unconfirmed D1 or legacy KV counter',async t=>{
    const {env,rows,entries,writes}=fixture(t,{authoritative:false});
    const req=new Request('https://unit.test/',{headers:{'CF-Connecting-IP':ip}});
    assert.equal((await checkGuestUpload(req,env,1)).status,503);
    await assert.rejects(()=>createGuestAdmission(req,env).beforeWrite(1),e=>e.status===503);
    const missing=createGuestAdmission(req,{...env,DB:undefined,img_url:undefined});
    await assert.rejects(()=>missing.beforeWrite(1),e=>e.status===503);
    const denied=await directRequest(env);
    assert.equal(denied.status,503);
    assert.equal((await denied.json()).code,'GUEST_LIMIT_UNAVAILABLE');
    assert.deepEqual(writes,[]);
    assert.deepEqual(rows(),[]);
    assert.equal(entries.has(legacyKey()),false);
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
    Object.assign(env,{TG_BOT_TOKEN:'123:local-fixture',TG_CHAT_ID:'local',TELEGRAM_METADATA_MODE:'off',TELEGRAM_LINK_MODE:'signed',FILE_URL_SECRET:'local-fixture-link'});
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
