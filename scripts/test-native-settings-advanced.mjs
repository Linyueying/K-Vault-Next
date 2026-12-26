// Normal authenticated operations with a synthetic account, memory KV, local SQLite D1 and no external providers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {makeMigratedEnv} from './test-utils.mjs';
import {createSession} from '../functions/utils/auth.js';
import {invalidateRuntimeConfigCache} from '../functions/utils/runtime-config.js';
import {listBrowserQuery} from '../functions/utils/browser-category.js';
import {onRequestGet as publicShow} from '../functions/api/show.js';
import {TABLES} from '../functions/utils/schema.js';
import {usageReport,airdropReport,USAGE_TABLES} from '../assets/js/native-workspace/settings-reports.mjs';
import {onRequestGet as usage} from '../functions/api/manage/usage.js';
import * as exhibition from '../functions/api/manage/show.js';
import * as stats from '../functions/api/manage/airdrop-stats.js';
import {onRequest as d1Upgrade} from '../functions/api/admin/d1-upgrade.js';
import {onRequest as adminGate} from '../functions/api/admin/_middleware.js';
import {onRequest as manageGate} from '../functions/api/manage/_middleware.js';
import {onRequest as tokens} from '../functions/api/admin/tokens.js';
import {onRequest as token} from '../functions/api/admin/tokens/[id].js';
import {onRequestPost as rotate} from '../functions/api/admin/tokens/[id]/rotate.js';
import * as passkey from '../functions/api/auth/passkey.js';
import * as sessions from '../functions/api/auth/sessions.js';
import * as settings from '../functions/api/manage/settings.js';
import * as dav from '../functions/api/manage/webdav-root.js';
import {handoffPublication,takePublication,publicationFromRow,DB_SERIES_LIMIT,databaseSeriesKind,availableDatabaseActions,createAdvancedSettings,tokenForm} from '../assets/js/native-workspace/settings-advanced-model.mjs';

const origin='https://native-work.localhost', header='X-KVault-Step-Up';
const later=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};};
const json=d=>Response.json(d);
async function lane(t,group) {
  invalidateRuntimeConfigCache();
  const kv=new Map();
  const env={...makeMigratedEnv(),BASIC_USER:'isolated-account',BASIC_PASS:crypto.randomUUID(),img_url:{
    async get(k,o){if(!kv.has(k))return null;return o?.type==='json'?JSON.parse(kv.get(k)):kv.get(k);},
    async put(k,v){kv.set(k,v);},async delete(k){kv.delete(k);},async list(){return {keys:[],list_complete:true};},
  }};
  t.after(()=>env._db.close());
  const current='k_vault_session='+await createSession(env.BASIC_USER,env);
  const calls=[],targets=[];
  async function serve(path,init={},cookie=current) {
    const url=new URL(path,origin),mut=(init.method||'GET')!=='GET';
    const request=new Request(url,{...init,headers:{Cookie:cookie,Origin:origin,...init.headers}});
    let fn,gate;
    const [,id,rotation]=/^\/api\/admin\/tokens\/([^/]+)(\/rotate)?$/.exec(url.pathname)||[];
    if(id){fn=rotation?rotate:token;gate=adminGate;}
    else if(path==='/api/admin/tokens'){fn=tokens;gate=adminGate;}
    else if(path==='/api/admin/d1-upgrade'){fn=d1Upgrade;gate=adminGate;}
    else if(url.pathname==='/api/auth/sessions')fn=mut?sessions.onRequestDelete:sessions.onRequestGet;
    else if(url.pathname==='/api/auth/passkey')fn=mut?passkey.onRequestPost:passkey.onRequestGet;
    else if(url.pathname==='/api/manage/usage'){fn=usage;gate=manageGate;}
    else if(url.pathname==='/api/manage/airdrop-stats'){fn=mut?stats.onRequestDelete:stats.onRequestGet;gate=manageGate;}
    else if(url.pathname==='/api/manage/show'){fn=mut?exhibition.onRequestPost:exhibition.onRequestGet;gate=manageGate;}
    else if(url.pathname==='/api/manage/settings'){fn=mut?settings.onRequestPost:settings.onRequestGet;gate=manageGate;}
    else if(url.pathname==='/api/manage/webdav-root'){fn=mut?dav.onRequestPut:dav.onRequestGet;gate=manageGate;}
    else throw Error('Unexpected local route: '+url.pathname);
    const ctx={env,request,params:{id},waitUntil:()=>{},next:()=>fn(ctx)};
    calls.push([request.method,url.pathname,!!request.headers.get(header)]);
    const chain=gate?(Array.isArray(gate)?gate:[gate]):[];
    const invoke=i=>i===chain.length?fn(ctx):chain[i]({...ctx,next:()=>invoke(i+1)});
    return invoke(0);
  }
  const ws={auth:{status:'admin',epoch:1,session:{auth:{passkeyAvailable:true}}},route:{section:'settings',group},verifiedFetch:serve};
  const proof={header,async stepUp(target){
    targets.push(target);
    const r=await serve('/api/auth/passkey',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'step-password',target,password:env.BASIC_PASS})});
    assert.equal(r.status,200);return (await r.json()).grant;
  }};
  const hub=createAdvancedSettings(ws,group,{passkey:()=>proof});
  return {env,ws,hub,serve,proof,calls,targets};
}
test('API Token: actual session, native create/edit/toggle/rotate/delete, operation-bound proofs and no plaintext in list',async t=>{
  const {hub,targets,calls}=await lane(t,'services');const s=hub.s;await hub.open('tokens');
  assert.equal(s.loaded,true);assert.equal(s.data.needsProof,true);
  const draft={...tokenForm(),name:'isolated artifact',days:'7',allowed:['r2'],folder:'example',maxMiB:'2'};
  hub.prepare('new',{draft});assert.ok(s.review.includes('7 天'));assert.equal(targets.length,0);await hub.commit();
  assert.ok(s.loaded && !s.failed,s.message);
  const id=s.data.rows[0].id,initial=s.issued;
  assert.ok(Boolean(initial));assert.ok(!JSON.stringify(s.data).includes(initial));
  const row=s.data.rows[0];assert.ok(row.expiresAt>Date.now()+6*86400000 && row.expiresAt<Date.now()+8*86400000);
  assert.equal(row.policies.maxFileSize,2*1048576);
  hub.conceal();assert.equal(s.issued,'');assert.ok(!JSON.stringify(s).includes(initial));
  const edit=tokenForm(row);edit.scopes=['read'];edit.days='0';hub.prepare('edit',{id,draft:edit});await hub.commit();
  assert.ok(!s.failed,s.message);assert.deepEqual(s.data.rows[0].scopes,['read']);assert.equal(s.data.rows[0].expiresAt,null);
  hub.prepare('toggle',{id});await hub.commit();assert.equal(s.data.rows[0].enabled,false);
  hub.prepare('rotate',{id});await hub.commit();assert.ok(s.issued && s.issued!==initial);hub.conceal();
  hub.prepare('delete',{id});await hub.commit();assert.deepEqual(s.data.rows,[]);
  assert.deepEqual(targets,['api-token:create','api-token:update:'+id,'api-token:update:'+id,'api-token:rotate:'+id,'api-token:delete:'+id]);
  assert.ok(calls.filter(([m,p])=>m!=='GET' && p.startsWith('/api/admin/tokens')).every(([, ,grant])=>grant));
});
test('revoking other devices uses exact targeted proof; current device never offered for DELETE',async t=>{
  const {env,hub,targets,calls}=await lane(t,'security');await createSession(env.BASIC_USER,env);
  await hub.open('devices');assert.equal(hub.s.data.rows.length,2);
  const me=hub.s.data.rows.find(x=>x.current),other=hub.s.data.rows.find(x=>!x.current);
  hub.prepare('revoke',{id:me.id});await hub.commit();assert.deepEqual(targets,[]);
  hub.prepare('revoke',{id:other.id});await hub.commit();
  assert.ok(!hub.s.failed,hub.s.message);assert.equal(hub.s.data.rows.length,1);assert.equal(hub.s.data.rows[0].current,true);
  assert.deepEqual(targets,['session:revoke:'+other.id]);assert.equal(calls.filter(([m])=>m==='DELETE').length,1);
});
test('WebDAV credentials and mount: actual scoped reads, redaction, blank secret unchanged, no implicit writes',async t=>{
  const {hub,env,calls,ws}=await lane(t,'services');
  const bind=crypto.randomUUID();await hub.open('webdav');assert.equal(hub.s.loaded,true);
  hub.prepare('credentials',{username:'test_user',password:bind,backend:'r2'});assert.ok(hub.s.review);
  assert.equal(JSON.stringify(hub.s).includes(bind),false);
  hub.cancel();await hub.commit();assert.equal(calls.filter(([m])=>m==='POST').length,0);
  hub.prepare('credentials',{username:'test_user',password:bind,backend:'r2'});await hub.commit();assert.ok(!hub.s.failed,hub.s.message);
  assert.equal(hub.s.data.credentials.hasPassword,true);assert.equal(hub.s.data.credentials.username,'test_user');
  assert.ok(!JSON.stringify(hub.s).includes(bind));
  hub.prepare('credentials',{username:'renamed',password:'',backend:'r2'});await hub.commit();assert.ok(!hub.s.failed,hub.s.message);
  const stored=JSON.parse(await env.img_url.get('config:webdav'));assert.ok(stored.password===bind);
  hub.prepare('mount',{path:'not-returned'});await hub.commit();assert.equal(calls.filter(([m])=>m==='PUT').length,0);
  env._db.prepare('INSERT INTO files (id,is_folder,storage,storage_key,file_name,file_size,folder_path,uploaded_at) VALUES (?,1,?, ?,?,0,?,?)')
    .run('folder:example-mount','r2','folder:example-mount','example-mount','example-mount',Date.now());
  await hub.open('webdav');assert.ok(hub.s.data.mount.folders.includes('example-mount'));
  hub.prepare('mount',{path:'example-mount'});await hub.commit();
  assert.ok(!hub.s.failed,hub.s.message);assert.equal(hub.s.data.mount.root,'example-mount');
  ws.auth.epoch++;hub.close();assert.equal(hub.s.data,null);
});
test('guest, stale epochs, unselected group, cancelled or unavailable step-up never fall back to write',async()=>{
  const gate=later();let writes=0,cancelled=0,n=0;
  const ws={auth:{status:'guest',epoch:1},route:{section:'settings',group:'services'},verifiedFetch:async(_url,init)=>{
    n++;if(init.method!=='GET'){writes++;return json({});}return json({success:true,stepUpRequired:true,scopes:['read','upload'],tokens:[]});
  }};
  let hub=createAdvancedSettings(ws,'services',{passkey:()=>({header,stepUp:()=>gate.promise,cancelStepUp:()=>{cancelled++;}})});
  await hub.open('tokens');assert.equal(n,0);
  ws.auth.status='admin';ws.auth.epoch++;await hub.open('tokens');assert.equal(n,0);
  hub=createAdvancedSettings(ws,'services',{passkey:()=>({header,stepUp:()=>gate.promise,cancelStepUp:()=>{cancelled++;}})});
  ws.route.group='security';await hub.open('tokens');assert.equal(n,0);
  ws.route.group='services';await hub.open('tokens');
  const draft={...tokenForm(),name:'isolated'};
  hub.prepare('new',{draft});const submitted=hub.commit();hub.close();gate.resolve('discarded');await submitted;
  assert.equal(cancelled,1);assert.equal(writes,0);assert.equal(hub.s.issued,'');
  hub=createAdvancedSettings(ws,'services',{passkey:()=>null});await hub.open('tokens');hub.prepare('new',{draft});await hub.commit();
  assert.equal(writes,0);assert.ok(hub.s.failed);
});
test('permission rejection is reported, never automatically replayed; malformed proof requirement fails closed',async()=>{
  const ws={auth:{status:'admin',epoch:2},route:{section:'settings',group:'services'}};
  let writes=0,mode='bad';
  ws.verifiedFetch=async(_p,i)=>{if(i.method!=='GET'){writes++;return json({});}
    return json({success:true,tokens:[],scopes:['read','upload'],...(mode==='bad'?{}:{stepUpRequired:true})});};
  const hub=createAdvancedSettings(ws,'services',{passkey:()=>({header,stepUp:async()=>{throw new DOMException('Cancelled','AbortError');}})});
  await hub.open('tokens');assert.ok(hub.s.failed);const draft={...tokenForm(),name:'isolated'};hub.prepare('new',{draft});await hub.commit();assert.equal(writes,0);
  mode='ready';await hub.open('tokens');hub.prepare('new',{draft});await hub.commit();assert.ok(hub.s.failed);assert.equal(writes,0);
});
test('additional unsupported token policies can never be removed by ordinary name/permission edits',async()=>{
  let sent;
  const r={id:'synthToken12',name:'old',enabled:true,scopes:['read'],policies:{allowedStorages:['r2'],allowedMimeTypes:['image/png']}};
  const ws={auth:{status:'admin',epoch:1},route:{section:'settings',group:'services'},verifiedFetch:async(_p,i)=>{
    if(i.method==='GET')return json({success:true,tokens:[r],scopes:['read'],stepUpRequired:false});sent=JSON.parse(i.body);return json({success:true,token:{id:r.id}});
  }};
  const hub=createAdvancedSettings(ws,'services');await hub.open('tokens');
  const d=tokenForm(hub.s.data.rows[0]);d.folder='new';hub.prepare('edit',{id:r.id,draft:d});await hub.commit();assert.equal(sent,undefined);
  d.folder='';d.name='new';hub.prepare('edit',{id:r.id,draft:d});await hub.commit();assert.deepEqual(sent,{name:'new'});
});
test('usage and Airdrop reports use local handlers on explicit open, no live providers; clearing requires separate confirmation',async t=>{
  const network=globalThis.fetch;let callsToNetwork=0;globalThis.fetch=async()=>{callsToNetwork++;throw Error('unexpected network');};
  try{
    const a=await lane(t,'storage');await a.hub.open('usage');assert.ok(a.hub.s.loaded,a.hub.s.message);
    const d1=a.hub.s.data.sources.find(s=>s.label==='D1');assert.ok(d1.tables.some(r=>r.name==='files'&&r.rows===0));
    assert.deepEqual([...USAGE_TABLES].sort(),TABLES.filter(x=>x!=='schema_migrations').sort());
    assert.deepEqual(d1.tables.find(r=>r.name==='bundle_visitor_key'),{name:'bundle_visitor_key',rows:1});
    assert.equal(JSON.stringify(d1).includes('signing_key'),false);
    assert.equal(d1.analyticsUnavailable,true);assert.equal(d1.details.find(m=>m.label==='读查询次数').value,null);
    const b=await lane(t,'security');await b.hub.open('airdrop',{range:30});assert.ok(b.hub.s.data.loaded);
    assert.equal(b.hub.s.data.range,30);assert.equal(b.hub.s.data.total,0);b.hub.prepare('clear');assert.ok(b.hub.s.review.includes('所有'));
    assert.equal(b.calls.filter(([m])=>m==='DELETE').length,0);await b.hub.commit();assert.ok(!b.hub.s.failed,b.hub.s.message);
    assert.equal(b.calls.filter(([m])=>m==='DELETE').length,1);assert.equal(callsToNetwork,0);
  }finally{globalThis.fetch=network;}
});
test('missing usage, failed statistics, room credentials and IPs are not presented as zero or retained',()=>{
  const u=usageReport({success:true,r2:[{binding:'store',error:'private detail'}],kv:null,d1:{storage:{sizeEstimated:true,usedBytes:0}},plan:{detectionError:'unavailable'}});
  assert.equal(u.sources[0].available,false);assert.equal(u.sources[0].bytes,null);assert.equal(u.sources[1].estimated,true);
  assert.equal(JSON.stringify(u).includes('private detail'),false);assert.equal(airdropReport({statsError:'private detail'}).loaded,false);
  const a=airdropReport({stats:{recent:[{code:'private-code',senderIp:'private-ip',receiverIp:'private-ip',fileName:'sample'}],byDay:[]}});
  assert.ok(a.loaded);assert.ok(!JSON.stringify(a).includes('private-'));
});
test('D1 controls re-check fresh state and do not advance migration on invalidation or retry',async()=>{
  let d={phase:'idle',busy:false,canConfigureLegacyWrite:true}, cfg={hasD1Binding:true,hasKvBinding:true,storage:{writeKvLegacy:true}}, actions=[];
  const ws={auth:{status:'admin',epoch:1},route:{section:'settings',group:'maintenance'},verifiedFetch:async(p,i)=>{
    if(i.method==='GET')return json(p.includes('d1-upgrade')?d:cfg);
    const body=JSON.parse(i.body);actions.push(body);
    if(body.storage){cfg={...cfg,storage:body.storage};return json({...cfg,success:true});}
    d={phase:'checking',canPause:true};return json(d);
  }};
  const hub=createAdvancedSettings(ws,'maintenance');await hub.open('database');hub.prepare('dual');
  d={phase:'checking',busy:true};await hub.commit();assert.deepEqual(actions,[]);assert.ok(hub.s.failed);
  d={phase:'idle',busy:false,canConfigureLegacyWrite:true};await hub.open('database');hub.prepare('dual');await hub.commit();
  assert.deepEqual(actions,[{storage:{writeKvLegacy:false}}]);
  hub.prepare('start');await hub.commit();assert.deepEqual(actions[1],{action:'start'});assert.equal(actions.length,2);
  assert.deepEqual(availableDatabaseActions(hub.s.data),['continue','pause']);
  assert.deepEqual(availableDatabaseActions({phase:'ready',cleanup:'done',retained:0}),[]);
});
test('original D1 upgrade endpoint allows a confirmed start on an isolated empty source without implicit continuation',async t=>{
  const {hub,calls}=await lane(t,'maintenance');await hub.open('database');
  assert.ok(hub.s.loaded,hub.s.message);assert.equal(hub.s.data.phase,'idle');
  hub.prepare('start');assert.ok(hub.s.review);await hub.commit();assert.ok(!hub.s.failed,hub.s.message);
  assert.ok(['checking','ready','review'].includes(hub.s.data.phase));assert.equal(calls.filter(([m,p])=>m==='POST'&&p.includes('d1-upgrade')).length,1);
});
test('database diagnostics remain available when normal settings are down; no KV write or fake healthy status',async()=>{
  const calls=[];const ws={auth:{status:'admin',epoch:1},route:{section:'settings',group:'maintenance'},verifiedFetch:async url=>{
    calls.push(url);return url.includes('d1-upgrade')?json({phase:'binding_mismatch'}):new Response('',{status:503});}};
  const hub=createAdvancedSettings(ws,'maintenance');await hub.open('database');assert.ok(hub.s.loaded);
  assert.equal(hub.s.data.phase,'binding_mismatch');assert.equal(hub.s.data.kv,false);assert.deepEqual(availableDatabaseActions(hub.s.data),[]);
  hub.prepare('dual');assert.ok(!hub.s.review);assert.deepEqual(calls,['/api/admin/d1-upgrade']);
});
test('original registration target, challenge and one-time verification are scoped to same active panel',async()=>{
  const calls=[],targets=[],g=later();
  const ws={auth:{status:'admin',epoch:1,session:{auth:{passkeyAvailable:true}}},route:{section:'settings',group:'security'},verifiedFetch:async(_p,i)=>{
    if(i.method==='GET')return json({success:true,credentials:[]});
    const b=JSON.parse(i.body);calls.push(b.action);
    if(b.action==='register-options') {assert.ok(i.headers[header]);return json({success:true,options:{challenge:'fixture'},transaction:'local'});}
    return json({success:true});
  }};
  const hub=createAdvancedSettings(ws,'security',{passkey:()=>({header,supported:()=>true,stepUp:async t=>{targets.push(t);return 'local';}}),
    webauthn:()=>({startRegistration:()=>g.promise})});
  await hub.open('passkeys');hub.prepare('add',{label:'fixture'});const writing=hub.commit();await new Promise(r=>setImmediate(r));
  ws.route.section='home';hub.dispose();g.resolve({fixture:true});await writing;
  assert.deepEqual(targets,['passkey:add']);assert.deepEqual(calls,['register-options']);
});

test('native Show lists only projected metadata and explicitly edits/withdraws existing entries through the authenticated handlers',async t=>{
  const {env,ws,hub,serve,calls}=await lane(t,'site');
  const file=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,uploaded_at,share_password_hash) VALUES(?,?,'r2',?,?,?)");
  const add=env._db.prepare("INSERT INTO show_entries(file_key,published_at,title,caption,tag,source_ref) VALUES(?,?,'','','','d1:'||?)");
  for(let i=1;i<=14;i++){const key='synthetic-'+i+'.jpg';file.run(key,'r2:'+key,'作品 '+i+'.jpg',1750000000000,i===14?'not-public':null);add.run('r2:'+key,1750000000000,key);}
  assert.equal(calls.length,0);assert.equal((await serve('/api/manage/show',{},'')).status,401);await hub.open('show');
  const {s}=hub;assert.ok(s.loaded,s.message);assert.equal(s.data.rows.length,12);assert.equal(s.data.next,3);assert.equal(s.data.rows[0].kind,null);
  assert.equal(JSON.stringify(s.data).includes('synthetic'),false);assert.equal(JSON.stringify(s.data).includes('/file/'),false);
  hub.prepare('edit',{id:14,title:'do not publish',caption:'',tag:''});await hub.commit();assert.ok(!s.review);assert.ok(!calls.some(([m])=>m==='POST'));
  await hub.pageShow('next');assert.deepEqual(s.data.rows.map(r=>r.id),[2,1]);assert.ok(s.data.canBack);
  await hub.pageShow('back');assert.equal(s.data.rows[0].id,14);assert.ok(!s.data.canBack);
  const changes={id:13,title:' 编辑后的名称 ',caption:'合成说明',tag:' ＃　周末  检查 '};
  hub.prepare('edit',changes);assert.match(s.review,/编辑后的名称/);hub.cancel();await hub.commit();assert.ok(!calls.some(([m])=>m==='POST'));
  hub.prepare('edit',changes);await hub.commit();assert.ok(!s.failed,s.message);
  const [returned]=((await (await serve('/api/manage/show?before=14')).json()).items);
  assert.equal(returned.title,'编辑后的名称');assert.equal(returned.tag,'周末 检查');assert.equal(returned.caption,'合成说明');
  hub.prepare('remove',{id:13});assert.match(s.review,/不删除网盘原文件/);await hub.commit();assert.ok(!s.failed,s.message);
  assert.equal((await (await serve('/api/manage/show?before=14')).json()).items[0].id,12);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM files').get().n,14);
  assert.equal(calls.filter(([m])=>m==='POST').length,2);
  hub.prepare('remove',{id:12});ws.auth.epoch++;await hub.commit();assert.equal(calls.filter(([m])=>m==='POST').length,2);
});
test('native Show refuses an outdated edit and does not retry a write with an invalid acknowledgement',async()=>{
  const owner={id:2,kind:'image',fileKey:'private-key.jpg',fileName:'display.png',title:'name',customTitle:'name',caption:'',tag:'',publishedAt:10};
  let live={...owner},writes=0;const ws={route:{section:'settings',group:'site'},auth:{epoch:7,status:'admin'},verifiedFetch:async(_url,i)=>{
    if(i.method==='POST'){writes++;return json({ok:true,title:'wrong',caption:'',tag:''});}return json({items:[live],next:null});}};
  const hub=createAdvancedSettings(ws,'site');await hub.open('show');hub.prepare('edit',{id:2,title:'new',caption:'',tag:''});
  live={...live,tag:'changed elsewhere'};await hub.commit();assert.equal(writes,0);assert.ok(hub.s.failed);assert.match(hub.s.message,/状态已经变化/);
  await hub.open('show');hub.prepare('edit',{id:2,title:'new',caption:'',tag:live.tag});await hub.commit();await hub.commit();
  assert.equal(writes,1);assert.ok(hub.s.failed);assert.match(hub.s.message,/结果未确认/);
});

test('usage details separate unknown from true zero, R2 monthly operations and daily D1, exposing only known schema counters',()=>{
  const report=usageReport({success:true,plan:{type:'free'},kv:{storage:{keyCount:0}},r2:[{bucketName:'fixture',storage:{objectCount:2,uploadCount:null,payloadSize:1024,metadataSize:128},operations:{classA:{used:0,limit:100,remaining:100}}}],
    d1:{analyticsError:'unredacted provider error',schema:{healthy:false,error:'unredacted schema error'},storage:{usedBytes:0,sizeEstimated:true,tableCount:1,expectedTableCount:36,rowsByTable:{files:null,pastes:0,'unredacted name':12}}}});
  const [kv,r2,d1]=report.sources;assert.equal(kv.details[0].value,0);assert.equal(kv.bytes,null);
  assert.equal(r2.period,'当月');assert.equal(r2.details.find(m=>m.label==='分片上传数').value,null);assert.equal(r2.details.find(m=>m.label==='文件数据').value,1024);
  assert.equal(d1.period,'今日');assert.equal(d1.bytes,null);assert.equal(d1.schema,false);assert.deepEqual(d1.tables,[{name:'files',rows:null},{name:'pastes',rows:0}]);
  assert.ok(!JSON.stringify(report).includes('unredacted'));const paid=usageReport({success:true,r2:[{storage:{totalBytes:null}}],plan:{type:'paid'}});
  assert.equal(paid.sources[0].metered,true);
});

test('migration diagnostic samples use the existing first eight SHA-256 bytes locally and never retain keys/errors, including stale auth',async()=>{
  const secret='synthetic fixture candidate',bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(secret)));
  const hash=Array.from(bytes.slice(0,8),b=>b.toString(16).padStart(2,'0')).join('');
  let calls=0;const d={phase:'review',locators:[{locator:hash,kind:'file_origin',raw:secret},{locator:secret,kind:'bad'}, {locator:'0000000000000000',kind:secret}],
    conflicts:{file_origin:2,[secret]:99},error:secret};
  const ws={auth:{status:'admin',epoch:1},route:{section:'settings',group:'maintenance'},verifiedFetch:async u=>{calls++;return json(u.includes('upgrade')?d:{});}};
  const h=createAdvancedSettings(ws,'maintenance');await h.open('database');assert.equal(calls,1);
  assert.deepEqual(h.s.data.conflicts,[{label:'文件来源未确认',n:2}]);assert.equal(h.s.data.codes.length,2);assert.ok(!JSON.stringify(h.s).includes(secret));
  await h.matchLocator('not a candidate');assert.match(h.s.locatorResult,/不能据此判断/);
  await h.matchLocator(secret);assert.ok(h.s.locatorResult.includes(hash));assert.equal(calls,1);assert.ok(!JSON.stringify(h.s).includes(secret));
  h.conceal();assert.equal(h.s.locatorResult,'');const stale=h.matchLocator(secret);ws.auth.epoch++;await stale;assert.equal(h.s.locatorResult,'');
});

test('after explicit start and separate confirmation, local migrated D1 reaches ready and never switches to old KV cleanup',async t=>{
  const {hub,calls}=await lane(t,'maintenance');await hub.open('database');
  hub.prepare('continue-series');assert.ok(!hub.s.review);hub.prepare('start');await hub.commit();assert.equal(hub.s.data.phase,'checking');
  const n=()=>calls.filter(([m,p])=>m==='POST'&&p.includes('d1-upgrade')).length;assert.equal(n(),1);
  hub.prepare('continue-series');assert.match(hub.s.review,/不会转入清理/);hub.cancel();await hub.commit();assert.equal(n(),1);
  hub.prepare('continue-series');await hub.commit();assert.equal(hub.s.failed,false,hub.s.message);assert.equal(hub.s.data.phase,'ready');
  assert.equal(hub.s.data.cleanup,'idle');assert.equal(n(),2);assert.match(hub.s.message,/1 次批次回执/);
  hub.prepare('cleanup-series');await hub.commit();assert.equal(n(),2);
});
function seriesLane({clean=false,post,wait=async()=>{}}={}){
  const ctx={phase:clean?{phase:'ready',readyAt:12,cleanup:{phase:'running',deleted:0,retained:1}}:{phase:'checking',scanned:1,imported:0,canPause:true,retryAfter:1575},
    log:[],shown:true};
  const ws={auth:{status:'admin',epoch:1},route:{section:'settings',group:'maintenance'},verifiedFetch:async(path,i)=>{
    if(!path.includes('upgrade'))return json({});const action=i.method==='POST'?JSON.parse(i.body).action:'GET';ctx.log.push(action);
    if(action!=='GET'&&post)return post(ctx,action);return json(ctx.phase);}};
  return {...ctx,ctx,ws,hub:createAdvancedSettings(ws,'maintenance',{waitBetween:wait,visible:()=>ctx.shown})};
}
test('migration series is bounded, checks each batch, honors retryAfter and never repeats a busy or malformed write',async()=>{
  let gaps=[];const a=seriesLane({wait:async ms=>{gaps.push(ms);}});await a.hub.open('database');
  a.hub.prepare('continue-series');await a.hub.commit();assert.equal(a.ctx.log.filter(x=>x==='continue').length,DB_SERIES_LIMIT);
  assert.deepEqual(gaps,Array(DB_SERIES_LIMIT-1).fill(1575));assert.match(a.hub.s.message,/上限/);
  for(let i=1;i<a.ctx.log.length;i++)if(a.ctx.log[i]==='continue')assert.equal(a.ctx.log[i-1],'GET');
  for(const receipt of [{phase:'checking',busy:true},{phase:'checking'},null]){
    const b=seriesLane({post:()=>receipt===null?Promise.reject(Error('lost receipt')):json(receipt)});await b.hub.open('database');
    b.hub.prepare('continue-series');await b.hub.commit();await b.hub.commit();
    assert.deepEqual(b.ctx.log,['GET','GET','continue']);assert.ok(b.hub.s.failed);assert.match(b.hub.s.message,/结果未确认/);
  }
});
test('stopping or hiding lets the in-flight cleanup settle but never sends the next batch; leaving cancels stale UI',async()=>{
  for(const mode of ['stop','hide','leave']){
    const task=later(),entered=later();const a=seriesLane({clean:true,post:async(ctx,act)=>{assert.equal(act,'cleanup');entered.resolve();await task.promise;return json({...ctx.phase,cleanup:{phase:'running',deleted:4,retained:1}});}});
    await a.hub.open('database');assert.equal(databaseSeriesKind(a.hub.s.data),'cleanup-series');
    a.hub.prepare('cleanup-series');assert.match(a.hub.s.review,/永久删除/);const doing=a.hub.commit();await entered.promise;
    if(mode==='stop')a.hub.stopSeries();else if(mode==='hide'){a.ctx.shown=false;a.hub.conceal();}else {a.ws.auth.epoch++;a.hub.dispose();}
    task.resolve();await doing;assert.deepEqual(a.ctx.log,['GET','GET','cleanup']);
    if(mode==='leave')assert.equal(a.hub.s.data,null);else {assert.equal(a.hub.s.data.deleted,4);assert.match(a.hub.s.message,/在途批次已收到回执/);}
  }
});
test('a newer operator or maintenance transition is seen in preflight and never starts a different operation as a fallback',async()=>{
  const a=seriesLane();await a.hub.open('database');a.hub.prepare('continue-series');a.ctx.phase={phase:'review',scanned:1,imported:0};
  await a.hub.commit();assert.deepEqual(a.ctx.log,['GET','GET']);assert.match(a.hub.s.message,/本批未提交/);
  assert.equal(databaseSeriesKind({phase:'ready',cleanup:'done',retained:5}),'');assert.equal(databaseSeriesKind({phase:'ready',cleanup:'paused'}),'');
});

test('real indexed file -> native confirmation -> real public Show, with no implicit request, no key in page state, no duplicate/changed title on retry',async t=>{
  const {env,ws,hub,calls}=await lane(t,'site');const add=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at,file_size) VALUES(?,?,'r2',?,'合成相册',123,26)");
  add.run('sample.png','r2:sample.png','展示用图片.png');
  const row=(await(await listBrowserQuery(env,{folder:'合成相册',term:'',type:''},'')).json()).keys[0];
  assert.notEqual(row.showVersion,undefined);assert.ok(publicationFromRow(row));
  ws.route.section='files';ws.navigate=(section,patch)=>{assert.deepEqual(patch,{group:'site'});ws.route={section,...patch};};
  assert.equal(handoffPublication(ws,row,()=>false),false);assert.ok(handoffPublication(ws,row,r=>r===row));
  assert.ok(!JSON.stringify(ws.route).includes(row.id));const selected=takePublication(ws);assert.equal(takePublication(ws),null);
  hub.openPublication(selected);assert.equal(calls.length,0);assert.ok(!JSON.stringify(hub.s).includes(row.name));
  const form={title:' 公开合成作品 ',tag:' ＃周末 '};hub.prepare('publish',form);assert.match(hub.s.review,/合成相册/);assert.match(hub.s.review,/展示用图片.png/);
  assert.match(hub.s.review,/无需登录/);assert.match(hub.s.review,/撤下不能收回副本/);assert.equal(calls.length,0);
  hub.cancel();await hub.commit();assert.equal(calls.length,0);hub.prepare('publish',form);await Promise.all([hub.commit(),hub.commit()]);
  assert.equal(calls.length,1);assert.equal(calls[0][0],'POST');assert.ok(!hub.s.failed,hub.s.message);assert.equal(hub.s.loaded,false);
  const now=await(await publicShow({env,request:new Request(origin+'/api/show')})).json();assert.equal(now.items.length,1);
  assert.equal(now.items[0].title,'公开合成作品');assert.equal(now.items[0].tag,'周末');
  hub.openPublication(selected);hub.prepare('publish',{title:'改变标题',tag:''});await hub.commit();assert.match(hub.s.message,/没有修改原作品/);
  assert.equal((await(await publicShow({env,request:new Request(origin+'/api/show')})).json()).items[0].title,'公开合成作品');
});
test('denied, hidden, changed or uncertain Show selection cannot be replayed; no guest, receipt or KV entry can stage it',async()=>{
  const indexed={id:'fixture-id',showVersion:1,name:'r2:fixture-id',metadata:{TimeStamp:17,folderPath:'示例',fileSize:1,fileName:'作品.jpg',fileType:'image',ListType:'None'}};
  for(const extra of [{showVersion:undefined},{metadata:{...indexed.metadata,shareMaxDownloads:1}},{metadata:{...indexed.metadata,fileName:'a.svg'}},{metadata:{...indexed.metadata,sharePasswordHash:'synthetic'}}])
    assert.equal(publicationFromRow({...indexed,...extra}),null);
  let posts=0,clear;const ws={auth:{epoch:1,status:'admin'},route:{section:'files'},navigate(section,p){ws.route={section,...p};},
    verifiedFetch:async(_u,i)=>{assert.equal(i.method,'POST');posts++;return json({unknown:true});}};
  let target=publicationFromRow(indexed);ws.auth.status='guest';assert.equal(handoffPublication(ws,indexed,()=>true),false);
  ws.auth.status='admin';assert.ok(handoffPublication(ws,indexed,()=>true,(_f,fn)=>{clear=fn;return()=>{};}));
  ws.auth.epoch++;clear();assert.equal(takePublication(ws),null);
  const h=createAdvancedSettings(ws,'site');h.openPublication(target);h.prepare('publish',{title:'',tag:''});h.conceal();await h.commit();assert.equal(posts,0);
  h.openPublication(target);h.prepare('publish',{title:'',tag:''});await h.commit();await h.commit();assert.equal(posts,1);assert.ok(h.s.failed);assert.match(h.s.message,/结果未确认/);
  h.openPublication(target);h.prepare('publish',{title:'',tag:''});ws.route.section='home';await h.commit();assert.equal(posts,1);
});

test('Show: manager can review the current D1 candidate without a raw locator; no implicit publishing',async t=>{
  const {env,ws,hub,serve,calls}=await lane(t,'site');
  env._db.exec(`INSERT INTO files(id,kv_key,storage,file_name,file_size,uploaded_at,folder_path)
    VALUES('internal.jpg','r2:internal.jpg','r2','核对照片.jpg',1024,1700000000000,'相册');
    INSERT INTO show_entries(file_key,published_at,title,caption,tag)
    VALUES('r2:internal.jpg',1750000000000,'原展示名','原说明','周末')`);
  const listed=async()=>(await(await publicShow({env,request:new Request(origin+'/api/show')})).json()).items;
  const posts=()=>calls.filter(([m])=>m==='POST').length;
  await hub.open('show');
  const r=hub.s.data.rows[0];
  assert.ok(r.sourcePending&&r.candidate);assert.ok(!JSON.stringify(r).includes('internal.jpg'));
  assert.deepEqual(await listed(),[]);
  const review=()=>hub.prepare('confirm-source',{id:r.id});
  review();assert.equal(hub.confirmLabel,'确认公开');assert.match(hub.s.review,/核对照片.jpg/);assert.match(hub.s.review,/原说明/);
  hub.cancel();await hub.commit();assert.equal(posts(),0);
  review();hub.conceal();await hub.commit();assert.equal(posts(),0);
  const proof={action:'confirm-source',id:r.id,stamp:r.candidate.stamp};
  assert.equal((await serve('/api/manage/show',{method:'POST',body:JSON.stringify(proof)},'')).status,401);
  assert.deepEqual(await listed(),[]);
  hub.prepare('edit',{id:r.id,title:r.customTitle,caption:'修改说明',tag:r.tag});assert.equal(hub.confirmLabel,'确认操作');assert.match(hub.s.review,/不会公开/);
  await hub.commit();assert.equal(posts(),2);assert.deepEqual(await listed(),[]);
  review();assert.match(hub.s.review,/修改说明/);await Promise.all([hub.commit(),hub.commit()]);
  assert.equal(posts(),3);assert.equal(hub.s.failed,false,hub.s.message);
  assert.equal(hub.s.data.rows[0].kind,'image');assert.equal((await listed())[0].caption,'修改说明');
  ws.auth.epoch++;review();await hub.commit();assert.equal(posts(),3);
});
