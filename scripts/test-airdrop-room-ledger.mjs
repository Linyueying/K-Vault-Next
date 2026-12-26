import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest as site } from '../functions/_middleware.js';
import { onRequestPost as create } from '../functions/api/airdrop/create.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { seedExplicitDedupAuthority } from './fixtures/explicit-dedup-authority.mjs';

let fixtureSequence=180;
const rooms=env=>env._db.prepare('SELECT * FROM airdrop_sessions ORDER BY code').all().map(r=>({...r}));
const ledger=env=>env._db.prepare('SELECT * FROM airdrop_room_daily ORDER BY quota_day,subject').all().map(r=>({...r}));
async function fixture(t,limit=1){
  invalidateRuntimeConfigCache();
  const ip='192.0.2.'+fixtureSequence++;
  const legacyKey=(now=Date.now())=>'airdrop:count:'+ip+':'+new Date(now).toISOString().slice(0,10);
  const values=new Map(),writes=[];
  const env={...makeMigratedEnv(),BASIC_USER:'fixture',BASIC_PASS:'local-secret',AIRDROP_ENABLED:'true',
    AIRDROP_GUEST_ALLOWED:'true',AIRDROP_DAILY_LIMIT:String(limit),DISABLE_RATE_LIMIT:'true',
    R2_BUCKET:{async put(){writes.push('put');},async delete(){writes.push('delete');},async get(){return null;}},
    img_url:{async get(key,opts){const v=values.get(key)??null;return v!==null&&(opts==='json'||opts?.type==='json')?JSON.parse(v):v;},
      async put(key,value){values.set(key,value);},async delete(key){values.delete(key);},
      async getWithMetadata(key){return {value:values.get(key)??null,metadata:null};},async list(){return {keys:[],list_complete:true};},
    }};
  t.after(()=>{env._db.close();invalidateRuntimeConfigCache();});
  await seedExplicitDedupAuthority(env._db,env.img_url,'room-ledger-fixture-owner');
  async function send(){
    const request=new Request('https://fixture.invalid/api/airdrop/create',{method:'POST',headers:{'CF-Connecting-IP':ip}});
    const ctx={request,env,data:{},waitUntil(){}};
    const r=await site({...ctx,next:()=>create(ctx)});
    return {status:r.status,body:await r.json(),cache:r.headers.get('Cache-Control')};
  }
  return {env,values,writes,send,legacyKey};
}
function interceptRoomBatch(t,env,fault){
  const realPrepare=env.DB.prepare,realBatch=env.DB.batch;
  t.mock.method(env.DB,'prepare',sql=>{
    const statement=realPrepare(sql);
    return {...statement,bind(...args){return {...statement.bind(...args),fixtureSql:sql};}};
  });
  let attempts=0;
  t.mock.method(env.DB,'batch',async statements=>{
    if(!statements.some(s=>s.fixtureSql?.includes('INSERT OR REPLACE INTO airdrop_sessions')))return realBatch(statements);
    attempts++;
    return fault(statements,realBatch);
  });
  return ()=>attempts;
}
const oldRoom=(db,code,token,created,expires,status='waiting')=>db.prepare(
  "INSERT INTO airdrop_sessions(code,status,sender_token,files_json,created_at,expires_at) VALUES(?,?,?,'[]',?,?)"
).run(code,status,token,created,expires);

test('old daily tally remains a monotonic floor, even at exhaustion; next UTC day has a new counter',async t=>{
  let clock=Date.UTC(2026,10,4,15);
  t.mock.method(Date,'now',()=>clock);
  const f=await fixture(t,2); f.values.set(f.legacyKey(),'3');
  assert.equal((await f.send()).status,429);
  assert.equal(rooms(f.env).length,0);
  assert.deepEqual(ledger(f.env).map(({legacy_floor,created})=>({legacy_floor,created})),[{legacy_floor:3,created:0}]);
  f.values.set(f.legacyKey(),'1');
  assert.equal((await f.send()).status,429);
  assert.equal(ledger(f.env)[0].legacy_floor,3);
  const oldKey=f.legacyKey();clock=Date.UTC(2026,10,5,0,0,1);
  const allowed=await f.send();assert.equal(allowed.status,200,JSON.stringify(allowed));
  assert.equal(rooms(f.env)[0].created_at,clock);
  const all=ledger(f.env);
  assert.deepEqual(all.map(({quota_day,legacy_floor,created})=>({quota_day,legacy_floor,created})),[
    {quota_day:'2026-11-04',legacy_floor:3,created:0},{quota_day:'2026-11-05',legacy_floor:0,created:1}]);
  assert.equal(f.values.get(oldKey),'1');assert.equal(f.values.has(f.legacyKey()),false);
  assert.deepEqual(f.writes,[]);
});
test('a known exhausted quota persists the old floor without invoking expired-room cleanup',async t=>{
  const f=await fixture(t);const now=Date.now();
  oldRoom(f.env._db,'006666','expired-waiting',now-300000,now-1000);
  const prior=rooms(f.env);f.values.set(f.legacyKey(),'2');
  assert.equal((await f.send()).status,429);
  assert.deepEqual(rooms(f.env),prior);
  assert.equal(ledger(f.env)[0].legacy_floor,2);assert.equal(ledger(f.env)[0].created,0);
  assert.deepEqual(f.writes,[]);
});
test('a known code collision does not charge or replace a live room; reusable terminal code is atomically replaced only once',async t=>{
  const f=await fixture(t,1),now=Date.now();
  oldRoom(f.env._db,'001234','original-active',now,now+60000);
  oldRoom(f.env._db,'002345','expired-old',now-3*86400000,now-2*86400000,'expired');
  oldRoom(f.env._db,'009876','unrelated',now,now+60000);
  const prior=rooms(f.env), codes=[1234,2345];
  const realRandom=crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto,'getRandomValues',array=>{
    if(array instanceof Uint32Array&&array.length===1&&codes.length){array[0]=codes.shift();return array;}
    return realRandom(array);
  });
  const r=await f.send();assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.body.code,'002345');
  assert.equal(codes.length,0);const after=rooms(f.env);assert.equal(after.length,3);
  assert.deepEqual(after.find(x=>x.code==='001234'),prior.find(x=>x.code==='001234'));
  assert.deepEqual(after.find(x=>x.code==='009876'),prior.find(x=>x.code==='009876'));
  assert.equal(after.find(x=>x.code==='002345').sender_token,r.body.senderToken);
  assert.notEqual(r.body.senderToken,'expired-old');
  assert.equal(ledger(f.env)[0].created,1);
  assert.equal((await f.send()).status,429);
  assert.deepEqual(rooms(f.env),after);
});
test('ledger failure after a room insert rolls back the room, floor and counter together',async t=>{
  const f=await fixture(t,2);f.values.set(f.legacyKey(),'1');
  f.env._db.exec("CREATE TRIGGER fixture_reject_debit BEFORE UPDATE OF created ON airdrop_room_daily WHEN NEW.created>OLD.created BEGIN SELECT RAISE(ABORT,'fixture debit failure'); END");
  const r=await f.send();assert.equal(r.status,503,JSON.stringify({r,rooms:rooms(f.env),ledger:ledger(f.env)}));assert.equal(r.body.code,'AIRDROP_CREATE_UNCONFIRMED');assert.equal(r.cache,'no-store');
  assert.deepEqual(rooms(f.env),[]);assert.deepEqual(ledger(f.env),[]);assert.equal(f.values.get(f.legacyKey()),'1');
  f.env._db.exec('DROP TRIGGER fixture_reject_debit');
  assert.equal((await f.send()).status,200);assert.equal((await f.send()).status,429);
  assert.equal(rooms(f.env).length,1);assert.equal(ledger(f.env)[0].created,1);
});
test('lost batch response can recover exactly the originally committed room and token, never allocate another',async t=>{
  const f=await fixture(t);let once=true;
  const attempts=interceptRoomBatch(t,f.env,async (statements,real)=>{
    const receipts=await real(statements);if(once){once=false;throw Error('fixture committed, reply lost');}return receipts;
  });
  const r=await f.send();assert.equal(r.status,200,JSON.stringify(r));assert.equal(attempts(),1);
  assert.equal(rooms(f.env).length,1);assert.equal(rooms(f.env)[0].code,r.body.code);
  assert.equal(rooms(f.env)[0].sender_token,r.body.senderToken);assert.equal(ledger(f.env)[0].created,1);
  assert.equal((await f.send()).status,429);assert.equal(rooms(f.env).length,1);
});
test('lost commit with unavailable exact receipt retains both room and debit, and does not issue another code',async t=>{
  const f=await fixture(t);let lost=true;
  const attempts=interceptRoomBatch(t,f.env,async (statements,real)=>{
    const receipts=await real(statements);if(lost){lost=false;throw Error('fixture reply lost');}return receipts;
  });
  const prepared=f.env.DB.prepare;t.mock.method(f.env.DB,'prepare',sql=>{
    if(sql.includes('airdrop_sessions r JOIN airdrop_room_daily'))throw Error('fixture exact receipt unavailable');
    return prepared(sql);
  });
  const r=await f.send();assert.equal(r.status,503);assert.equal(r.body.code,'AIRDROP_CREATE_UNCONFIRMED');assert.equal(attempts(),1);
  assert.equal(rooms(f.env).length,1);assert.equal(ledger(f.env)[0].created,1);
  const old=rooms(f.env);assert.equal((await f.send()).status,429);assert.deepEqual(rooms(f.env),old);
});
test('malformed transactional receipt never turns a committed room into a fabricated success or spare quota',async t=>{
  const f=await fixture(t);let first=true;
  const attempts=interceptRoomBatch(t,f.env,async(statements,real)=>{
    const receipts=await real(statements);if(first){first=false;receipts[2]={meta:{changes:1}};}return receipts;
  });
  const r=await f.send();assert.equal(r.status,503);assert.equal(r.body.code,'AIRDROP_CREATE_UNCONFIRMED');assert.equal(attempts(),1);
  assert.equal(rooms(f.env).length,1);assert.equal(ledger(f.env)[0].created,1);
  assert.equal((await f.send()).status,429);assert.equal(rooms(f.env).length,1);
});
test('wrong authoritative binding, unreadable or malformed historical count fail closed with no new room/debit',async t=>{
  const f=await fixture(t);const now=Date.now();oldRoom(f.env._db,'007777','old-expired-waiting',now-60000,now-1000);
  const old=rooms(f.env);f.values.set('config:d1-authority',JSON.stringify({databaseId:'other-fixture-owner',activatedAt:now}));
  assert.equal((await f.send()).status,503);assert.deepEqual(rooms(f.env),old);assert.deepEqual(ledger(f.env),[]);assert.deepEqual(f.writes,[]);
  f.values.set('config:d1-authority',JSON.stringify({databaseId:'room-ledger-fixture-owner',activatedAt:now}));
  // Healthy authority may perform existing expiration cleanup; no new room.
  f.values.set(f.legacyKey(),'malformed-tally');
  assert.equal((await f.send()).status,503);assert.equal(rooms(f.env).length,1);assert.deepEqual(ledger(f.env),[]);
  f.values.delete(f.legacyKey());const read=f.env.img_url.get;t.mock.method(f.env.img_url,'get',async(key,...opts)=>{
    if(key===f.legacyKey())throw Error('fixture tally unavailable');return read(key,...opts);
  });
  assert.equal((await f.send()).status,503);assert.equal(rooms(f.env).length,1);assert.deepEqual(ledger(f.env),[]);
});
test('new room ledger prunes at most 32 older rows and still returns the exact committed quota receipt',async t=>{
  const f=await fixture(t);const insert=f.env._db.prepare("INSERT INTO airdrop_room_daily VALUES('2025-01-01',?,0,1)");
  for(let i=0;i<40;i++)insert.run('old-'+i);
  const r=await f.send();assert.equal(r.status,200,JSON.stringify(r));
  assert.equal(ledger(f.env).length,9);assert.equal(rooms(f.env).length,1);
  assert.equal(ledger(f.env).at(-1).created,1);
  assert.equal((await f.send()).status,429);
});
