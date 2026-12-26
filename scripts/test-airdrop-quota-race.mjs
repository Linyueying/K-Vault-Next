/**
 * 隔空投送 —— 当日额度并发竞态回归测试
 *
 * 使用真实 SQLite（makeMigratedEnv）+ 带延迟的 KV 驱动真实 onRequestPost，断言：
 *   [1] 并发 N 个 create，恰好放行 dailyLimit 次、其余 429
 *   [2] 顺序请求正常耗尽额度并在超额后返回 429
 *   [3] 不同 IP 互不影响额度
 *   [4] 建房间 D1 未提交时事务不扣额度，下一次请求仍可成功
 *   [5] 同一 IP 发起额度耗尽后，收端 join 仍不受影响
 *   [6] DISABLE_RATE_LIMIT=true 时每日额度依然独立生效（第 2 次返回 429）
 *   [7] 已准入且完成配对的房间可传多个文件，只计一次建房名额；后续政策/角色/房龄门禁不变
 */
import assert from 'node:assert/strict';
import { onRequest as site } from '../functions/_middleware.js';
import { onRequestPost as uploadPost } from '../functions/api/airdrop/upload.js';
import { seedExplicitDedupAuthority } from './fixtures/explicit-dedup-authority.mjs';
import { onRequestPost as createPost } from '../functions/api/airdrop/create.js';
import { onRequestPost as joinPost } from '../functions/api/airdrop/join.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { resetSchemaCache } from '../functions/utils/schema.js';
import { makeMigratedEnv } from './test-utils.mjs';

let pass = 0;
let fail = 0;

function ok(msg) { pass++; console.log(`  ✅ ${msg}`); }
function bad(msg) { fail++; console.log(`  ❌ ${msg}`); }
function info(msg) { console.log(`  ℹ️  ${msg}`); }

function resetConfigCache() {
  invalidateRuntimeConfigCache();
  resetSchemaCache();
}

// ── 最小 KV 打桩（带一点延迟，放大读-改-写竞态） ──────────────────
function makeKv(store = new Map()) {
  return {
    store,
    async get(key, opts) {
      await new Promise((r) => setTimeout(r, 1));
      const raw = store.get(key);
      if (raw === undefined) return null;
      return opts === 'json' || opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value) {
      await new Promise((r) => setTimeout(r, 1));
      store.set(key, value);
    },
    async delete(key) { store.delete(key); },
    async getWithMetadata(key) { return {value:store.get(key)??null,metadata:null}; },
    async list() { return {keys:[],list_complete:true}; },
  };
}

function req(path, headers = {}, ip = '9.9.9.9', init = {}) {
  const h = new Headers(headers);
  if (ip) h.set('CF-Connecting-IP', ip);
  return new Request(`https://example.com${path}`, { ...init, headers: h });
}

function ctx(env, request) {
  return { request, env, params: {}, waitUntil() {}, next: async () => new Response(null) };
}

function makeEnv(extra = {}) {
  const base = makeMigratedEnv();
  return {
    ...base,
    img_url: makeKv(),
    AIRDROP_ENABLED: 'true',
    AIRDROP_DAILY_LIMIT: '3',
    AIRDROP_TTL_MINUTES: '5',
    AIRDROP_GUEST_ALLOWED: 'true',
    AIRDROP_GUEST_RECEIVE_ALLOWED: 'true',
    R2_BUCKET: null,
    TG_BOT_TOKEN: 'x',
    TG_CHAT_ID: '1',
    ...extra,
  };
}

const authorityReady = new WeakMap();
async function postCreate(env, ip) {
  if (!authorityReady.has(env)) authorityReady.set(env,
    seedExplicitDedupAuthority(env._db,env.img_url,'local-room-fixture'));
  await authorityReady.get(env);
  return createPost(ctx(env, req('/api/airdrop/create', {}, ip, { method: 'POST' })));
}

console.log('\n[1] 并发建房间：成功数恰好等于每日额度');
{
  resetConfigCache();
  const env = makeEnv({ AIRDROP_DAILY_LIMIT: '3' });
  const N = 12;
  const results = await Promise.all(
    Array.from({ length: N }, () => postCreate(env, '1.2.3.4'))
  );
  const created = results.filter((r) => r.status === 200).length;
  const limited = results.filter((r) => r.status === 429).length;
  info(`并发 ${N} 次（限额 3）：成功 ${created}，被限 ${limited}`);
  if (created === 3 && limited === N - 3) ok(`并发下恰好放行 ${created} 次、拦截 ${limited} 次`);
  else bad(`并发额度异常：期望 3 成功 / ${N - 3} 被限，实际 ${created} / ${limited}`);
}

console.log('\n[2] 顺序建房间：额度应被正常耗尽（未误伤）');
{
  resetConfigCache();
  const env = makeEnv({ AIRDROP_DAILY_LIMIT: '3' });
  const statuses = [];
  for (let i = 0; i < 5; i++) {
    const r = await postCreate(env, '5.6.7.8');
    statuses.push(r.status);
  }
  info(`顺序 5 次（限额 3）：状态 ${statuses.join(', ')}`);
  const okCount = statuses.filter((s) => s === 200).length;
  if (okCount === 3) ok('顺序请求恰好放行 3 次');
  else bad(`顺序请求放行 ${okCount} 次，期望 3`);
  if (statuses.slice(3).every((s) => s === 429)) ok('超出后正确返回 429');
  else bad(`超出后状态异常：${statuses.slice(3).join(', ')}`);
}

console.log('\n[3] 不同 IP 互不影响额度');
{
  resetConfigCache();
  const env = makeEnv({ AIRDROP_DAILY_LIMIT: '2' });
  const a = await Promise.all([postCreate(env, '10.0.0.1'), postCreate(env, '10.0.0.1'), postCreate(env, '10.0.0.1')]);
  const b = await postCreate(env, '10.0.0.2');
  const aOk = a.filter((r) => r.status === 200).length;
  const aLimited = a.filter((r) => r.status === 429).length;
  info(`IP-A 连打 3（限额 2）成功 ${aOk} / 被限 ${aLimited}；IP-B 1 次 → ${b.status}`);
  if (aOk === 2 && aLimited === 1 && b.status === 200) {
    ok('额度按 IP 隔离，不互相消耗');
  } else {
    bad(`IP 额度隔离失效：aOk=${aOk}, aLimited=${aLimited}, b=${b.status}`);
  }
}

console.log('\n[4] 建房间失败时事务不扣额度');
{
  resetConfigCache();
  const env = makeEnv({ AIRDROP_DAILY_LIMIT: '1' });
  let failInserts = true;
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    if (failInserts && /INSERT(?:\s+OR\s+REPLACE)?\s+INTO\s+airdrop_sessions/i.test(sql)) {
      throw new Error('simulated D1 insert failure');
    }
    return origPrepare(sql);
  };
  const failed = await postCreate(env, '15.0.0.1');
  failInserts = false;
  const retry = await postCreate(env, '15.0.0.1');
  const after = await postCreate(env, '15.0.0.1');
  info(`故障→${failed.status}，重试→${retry.status}，再试→${after.status}`);
  if (failed.status >= 500 && retry.status === 200 && after.status === 429) {
    ok('建房间未提交不占额度，重试成功且随后限额生效');
  } else {
    bad(`事务额度异常：failed=${failed.status}, retry=${retry.status}, after=${after.status}`);
  }
}

console.log('\n[5] 同一 IP 发起额度耗尽后，收端 join 仍不受影响');
{
  resetConfigCache();
  const env = makeEnv({ AIRDROP_DAILY_LIMIT: '2' });
  const ip = '20.0.0.1';
  const first = await postCreate(env, ip);
  const body = await first.json();
  const code = body.code;
  await postCreate(env, ip);
  const exhausted = await postCreate(env, ip);
  const j = await joinPost(ctx(env, req('/api/airdrop/join', { 'content-type': 'application/json' }, ip,
    { method: 'POST', body: JSON.stringify({ code }) })));
  info(`同 IP 发起额度耗尽后 create → ${exhausted.status}；join → ${j.status}`);
  if (exhausted.status === 429 && j.status === 200) ok('join 不受发起额度影响');
  else bad(`额度语义串味：create=${exhausted.status}, join=${j.status}`);
}

console.log('\n[6] 限流开关：DISABLE_RATE_LIMIT=true 时每日额度仍独立生效');
{
  resetConfigCache();
  const env = makeEnv({ AIRDROP_DAILY_LIMIT: '1', DISABLE_RATE_LIMIT: 'true' });
  const r1 = await postCreate(env, '30.0.0.1');
  const r2 = await postCreate(env, '30.0.0.1');
  info(`关闭限流后第 1 次 → ${r1.status}，第 2 次 → ${r2.status}`);
  if (r1.status === 200 && r2.status === 429) ok('关闭限流不影响每日额度（两者独立）');
  else bad(`关闭限流后行为异常：r1=${r1.status}, r2=${r2.status}`);
}

console.log('\n[7] 实际已配对房间中的多文件传输只消耗一次建房名额');
for(const limit of [1,2]){
  resetConfigCache();
  const writes=[];
  const env=makeEnv({AIRDROP_DAILY_LIMIT:String(limit),BASIC_USER:'fixture',BASIC_PASS:'fixture',
    R2_BUCKET:{async put(key,body){writes.push(await new Response(body).text());},async delete(){},async get(){return null;}}});
  await seedExplicitDedupAuthority(env._db,env.img_url,'local-airdrop-room-'+limit);
  const ip='192.0.2.'+(30+limit), receiverIp='192.0.2.'+(40+limit);
  async function actual(path,handler,body,headers={},client=ip){
    const context=ctx(env,req(path,headers,client,{method:'POST',body}));
    context.data={};context.next=()=>handler(context);
    return site(context);
  }
  async function file(room,token,number,final=false,headers={}){
    const form=new FormData();form.set('file',new File(['fixture '+number],number+'.txt'));
    const query=new URLSearchParams({code:room.code,token,node:'r2',final:final?'1':'0'});
    return actual('/api/airdrop/upload?'+query,uploadPost,form,headers);
  }
  try {
    const created=await actual('/api/airdrop/create',createPost,null);
    assert.equal(created.status,200);
    const room=await created.json();
    const joined=await actual('/api/airdrop/join',joinPost,JSON.stringify({code:room.code}),
      {'Content-Type':'application/json'},receiverIp);
    assert.equal(joined.status,200);
    const receive=await joined.json();
    // The read-only recipient cannot become a sender, and switching off the
    // current guest capability still blocks the already paired sender.
    assert.equal((await file(room,receive.receiverToken,'receiver')).status,403);
    env.AIRDROP_GUEST_ALLOWED='false';resetConfigCache();
    const disabled=await file(room,room.senderToken,'guest-disabled');
    assert.equal(disabled.status,401);assert.equal((await disabled.json()).code,'AIRDROP_GUEST_DENIED');
    env.AIRDROP_GUEST_ALLOWED='true';resetConfigCache();
    env.AIRDROP_ENABLED='false';resetConfigCache();
    assert.equal((await file(room,room.senderToken,'service-disabled')).status,403);
    env.AIRDROP_ENABLED='true';resetConfigCache();
    assert.deepEqual(writes,[]);
    assert.equal((await file(room,room.senderToken,'oversized',false,{'Content-Length':String(101*1024*1024)})).status,413);
    assert.deepEqual(writes,[]);
    for(let i=0;i<3;i++){
      const response=await file(room,room.senderToken,i,i===2);
      assert.equal(response.status,200,'limit '+limit+' file '+i+': '+await response.clone().text());
    }
    const manifest=env._db.prepare('SELECT file_count,status,total_size FROM airdrop_sessions WHERE code=?').get(room.code);
    assert.equal(manifest.file_count,3);assert.equal(manifest.status,'uploaded');assert.equal(manifest.total_size,27);
    assert.deepEqual(writes,['fixture 0','fixture 1','fixture 2']);
    assert.equal((await file(room,room.senderToken,'already-sent')).status,409);
    const quotaKey='airdrop:count:'+ip+':'+new Date().toISOString().slice(0,10);
    assert.equal(env.img_url.store.get(quotaKey),undefined,'new room counts must not mirror to legacy KV');
    assert.deepEqual(env._db.prepare('SELECT legacy_floor,created FROM airdrop_room_daily').all().map(x=>({...x})),
      [{legacy_floor:0,created:1}],'exactly one created room, not three file uploads');
    if(limit===2){
      const next=await actual('/api/airdrop/create',createPost,null);assert.equal(next.status,200);
      const expired=await next.json();env._db.prepare('UPDATE airdrop_sessions SET expires_at=1 WHERE code=?').run(expired.code);
      assert.equal((await file(expired,expired.senderToken,'expired')).status,404);
    }
    assert.equal((await actual('/api/airdrop/create',createPost,null)).status,429);
    assert.deepEqual(writes,['fixture 0','fixture 1','fixture 2']);
    ok('房间限额 '+limit+'：3 文件完整上传到中转清单；拒绝失效权限/重复发送，新房间限额仍生效');
  } catch(e){bad('房间限额 '+limit+'：'+e.message);}
  finally{env._db.close();resetConfigCache();}
}

console.log('\n═══════════════════════════════════════════════════════════');
console.log(` 隔空投送额度并发测试：${pass} 通过 / ${fail} 失败`);
console.log('═══════════════════════════════════════════════════════════');
if (fail > 0) process.exit(1);
