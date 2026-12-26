// Isolated real Pages/Workerd validation. Uses only temporary D1/KV/R2.
// No Cloudflare account, external provider or real credentials accepted.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {cp,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=fileURLToPath(new URL('../..',import.meta.url));
// Optional exact previous source enables a genuine prior-version site and
// backup, instead of initializing the upgraded schema first.
const previousRoot=process.argv[2]?resolve(process.argv[2]):null;
let precedingVersions, currentVersions;
if(previousRoot){
  const preceding=await import(pathToFileURL(join(previousRoot,'functions/utils/schema.js')).href);
  const current=await import(pathToFileURL(join(root,'functions/utils/schema.js')).href);
  assert.equal(preceding.MIGRATIONS.at(-1).id,'0044_airdrop_room_quota');
  assert.equal(current.MIGRATIONS.at(-1).id,'0045_bundle_visitor_key');
  assert.deepEqual(current.MIGRATIONS.slice(0,-1),preceding.MIGRATIONS);
  precedingVersions=preceding.MIGRATIONS.map(m=>m.id);
  currentVersions=current.MIGRATIONS.map(m=>m.id);
}
const cli=resolve(process.env.KVAULT_WRANGLER_CLI || join(root,'node_modules/wrangler/bin/wrangler.js'));
const {Miniflare}=createRequire(cli)('miniflare');
const temp=await mkdtemp(join(tmpdir(),'kvault-bundle-key-'));
const out=join(temp,'compiled'),previousOut=join(temp,'compiled-previous'), origin='https://bundle-key-fixture.invalid';
const user='synthetic-admin',pass='disposable-local-only-site-password';
const secret=randomBytes(32).toString('hex');
const group='synthetic visitor password';
const independent='synthetic member password';
const auth='Basic '+Buffer.from(user+':'+pass).toString('base64');
const dbId='79cc9f7e-df8e-487e-8e23-b0c2338ba550',wrongId='773621e5-7bd7-4dad-8498-3b3dbc38d3ee';
const payload=Buffer.from('ordinary local R2 fixture bytes');
const lockedBytes=Buffer.from('independent member fixture bytes');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const groupHeader={'X-Share-Password':group};
const visitorCookie=response=>response.headers.get('set-cookie')?.split(';',1)[0] || '';
let worker,unexpected=0;
const adminPath='/api/manage/share-bundle',upgrade='/api/admin/d1-upgrade';
async function stop(){
  await worker?.dispose();worker=undefined;
}
// Copy a coherent, stopped-state snapshot of all three local bindings. Never
// copy a live SQLite/WAL directory or overwrite the source/backup directory.
async function copyState(from,to){
  assert.ok(from===temp||from.startsWith(temp+'/'));
  assert.ok(to.startsWith(temp+'/')&&from!==to);
  await mkdir(to);
  for(const name of ['d1','kv','r2']) await cp(join(from,name),join(to,name),{recursive:true,errorOnExist:true,force:false});
}
async function start({explicit='',database=dbId,mode='',persistRoot=temp,previous=false}={}) {
  await stop();
  const modulesRoot=previous?previousOut:out;
  assert.ok(!previous || (previousRoot&&!mode));
  worker=new Miniflare({
    modules:true,modulesRoot,rootPath:temp,scriptPath:join(modulesRoot,mode?'fault-wrapper.js':'index.js'),
    modulesRules:[{type:'ESModule',include:['**/*.js']}],
    host:'127.0.0.1',cf:false,compatibilityDate:'2026-05-03',compatibilityFlags:['enable_request_signal'],
    bindings:{BASIC_USER:user,BASIC_PASS:pass,...(explicit?{FILE_URL_SECRET:explicit}:{}),
      ...(mode?{FIXTURE_KEY_WRITE_FAULT:mode}:{})},
    kvNamespaces:{img_url:'0000000000000000000000000000006a'},kvPersist:join(persistRoot,'kv'),
    d1Databases:{DB:database},d1Persist:join(persistRoot,'d1'),
    r2Buckets:{R2_BUCKET:'bundle-visitor-key-fixture'},r2Persist:join(persistRoot,'r2'),
    serviceBindings:{ASSETS:()=>new Response(null,{status:404})},
    outboundService:()=>{unexpected++;return new Response(null,{status:502});}
  });
  await worker.ready;
}
async function request(path,{method='GET',headers={},body,admin=false}={}) {
  const url=new URL(path,origin);assert.equal(url.origin,origin);
  const h=new Headers(headers);
  if(admin)h.set('Authorization',auth);
  if(method!=='GET'&&method!=='HEAD')h.set('Origin',origin);
  let content;
  if(body instanceof FormData){
    const req=new Request(url,{method,headers:h,body});
    content=await req.arrayBuffer();h.set('Content-Type',req.headers.get('content-type'));
  }else if(body!==undefined){h.set('Content-Type','application/json');content=JSON.stringify(body);}
  return worker.dispatchFetch(url.href,{method,headers:Object.fromEntries(h),redirect:'manual',
    ...(content!==undefined?{body:content}:{})});
}
const db=()=>worker.getD1Database('DB');
const keyRow=async()=> (await db()).prepare('SELECT * FROM bundle_visitor_key').first();
const keyTablePresent=async()=>Boolean(await (await db()).prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bundle_visitor_key'").first());
const versions=async()=> (await (await db()).prepare('SELECT version FROM schema_migrations ORDER BY version').all()).results.map(row=>row.version);
const definitionSnapshot=async()=>{
  const current=await db();
  return {
    bundles:(await current.prepare('SELECT * FROM bundles ORDER BY slug').all()).results,
    members:(await current.prepare('SELECT * FROM bundle_files ORDER BY bundle_slug,position,file_id').all()).results,
    files:(await current.prepare('SELECT * FROM files ORDER BY id').all()).results,
  };
};
const status=(res,code,label)=>assert.equal(res.status,code,label);
const write=(body,admin=true)=>request(adminPath,{admin,method:'POST',body});
const update=(slug,options={})=>write({action:'update',slug,title:'updated synthetic',...options});
const list=(slug,headers={})=>request('/api/share-info?b='+slug,{headers});
async function pathFor(response,name) {
  status(response,200,'share listing');const body=await response.json();
  return body.files.find(file=>file.fileName===name).fileUrl;
}
async function checkBytes(path,bytes,headers={}) {
  const r=await request(path,{headers});status(r,200,'scoped file read');
  assert.equal(digest(Buffer.from(await r.arrayBuffer())),digest(bytes));
  assert.match(r.headers.get('cache-control'),/private.*no-store/);
}
async function assertPending() {
  const row=await keyRow();assert.equal(row.state,0);
  assert.equal(row.signing_key,null);assert.equal(row.database_id,null);
}
async function upload(name,body,filePassword='') {
  const form=new FormData();form.set('storageMode','r2');form.set('file',new Blob([body],{type:'text/plain'}),name);
  if(filePassword)form.set('password',filePassword);
  const result=await request('/upload',{admin:true,method:'POST',body:form});
  status(result,200,'fixture upload');
  assert.ok((await result.json())[0]?.src);
}
try {
  const build=(source,destination)=>execFileSync(process.execPath,[cli,'pages','functions','build','functions','--outdir',destination,
    '--compatibility-date','2026-05-03','--compatibility-flag','enable_request_signal'],{
    cwd:source,stdio:'inherit',env:{PATH:process.env.PATH,HOME:temp,XDG_CONFIG_HOME:join(temp,'config'),
      CLOUDFLARE_CF_FETCH_ENABLED:'false',WRANGLER_SEND_METRICS:'false'}});
  build(root,out);
  if(previousRoot)build(previousRoot,previousOut);
  // Fault injection only in the disposable runtime wrapper, never production
  // source: intercept the actual D1 conditional UPDATE receipt before/after
  // executing it. All other D1 statements and real Pages admission are intact.
  await writeFile(join(out,'fault-wrapper.js'),`
    import product from './index.js';
    export default {fetch(request,env,context){
      const actual=env.DB;
      if(new URL(request.url).pathname!=='/api/manage/share-bundle')return product.fetch(request,env,context);
      const DB={batch:statements=>actual.batch(statements),prepare(sql){
        const statement=actual.prepare(sql);
        if(!sql.startsWith('UPDATE bundle_visitor_key SET'))return statement;
        return {bind(...args){
          const bound=statement.bind(...args);
          return {async run(){
            if(env.FIXTURE_KEY_WRITE_FAULT==='after')await bound.run();
            throw new Error('synthetic local key write receipt unavailable');
          }};
        }};
      }};
      return product.fetch(request,{...env,DB},context);
    }};
  `);
  await start({explicit:secret,previous:Boolean(previousRoot)});
  let phase=(await (await request(upgrade,{admin:true})).json()).phase;
  assert.equal(phase,'idle');
  let s=await request(upgrade,{admin:true,method:'POST',body:{action:'start'}});status(s,200,'start takeover');
  phase=(await s.json()).phase;
  for(let i=0;i<40&&phase==='checking';i++){
    s=await request(upgrade,{admin:true,method:'POST',body:{action:'continue'}});status(s,200,'continue takeover');
    phase=(await s.json()).phase;
  }
  assert.equal(phase,'ready');
  await upload('normal.txt',payload);
  await upload('locked.txt',lockedBytes,independent);
  const r=await request('/api/manage/list?view=browser&scope=all',{admin:true});status(r,200,'fixture list');
  const entries=(await r.json()).keys;
  const normal=entries.find(f=>f.metadata.fileName==='normal.txt').name;
  const locked=entries.find(f=>f.metadata.fileName==='locked.txt').name;
  for(const [slug,password] of [['old-public',''],['legacy-protected',group],['legacy-second',group]]){
    status(await write({slug,password,fileIds:[normal,locked]}),200,'create old explicit-config bundle');
  }
  const explicit=await list('legacy-protected',groupHeader);
  const explicitPath=await pathFor(explicit.clone(),'normal.txt'),explicitCookie=visitorCookie(explicit);
  assert.match(explicitPath,/\/s\d+\.[a-f0-9]{64}$/);
  await checkBytes(explicitPath,payload,{Cookie:explicitCookie});
  // Preserve the actual pre-initialization site and its existing public/
  // protected definitions. With the preceding source, this backup genuinely
  // predates the key table as well as the signing key.
  const beforeBackup=join(temp,'before-key-backup');
  if(previousRoot){
    assert.equal(await keyTablePresent(),false);
    assert.deepEqual(await versions(),precedingVersions);
    const prior=await definitionSnapshot();
    await stop();
    await copyState(temp,beforeBackup);
    await start({explicit:secret});
    await checkBytes(explicitPath,payload,{Cookie:explicitCookie});
    assert.deepEqual(await versions(),currentVersions);
    assert.deepEqual(await definitionSnapshot(),prior);
    await assertPending();
    console.log('PASS actual old 0044 Pages -> 0045 Pages migration; full original ledger, bundle/file metadata/member order and explicit receipt/bytes retained; pending key only');
  }else{
    await assertPending();
    await stop();
    await copyState(temp,beforeBackup);
  }
  console.log('PASS real Workerd explicit config v1 with actual D1 takeover, uploads and scoped bytes; dedicated key pending');

  await start();
  status(await list('legacy-protected',groupHeader),503,'legacy protected pending');
  const oldPublic=await pathFor(await list('old-public'),'normal.txt');
  assert.match(oldPublic,/\/s\d+\.[a-f0-9]{64}$/);
  await checkBytes(oldPublic,payload);
  status(await write({action:'update',slug:'legacy-protected'},false),401,'unauthorized write');
  await assertPending();
  console.log('PASS real Workerd no-env legacy pending remains fail-closed; unprotected old digest and valid bytes; no public or unauthorized initialization');

  await start({mode:'before'});
  const lostBefore=await update('legacy-protected');status(lostBefore,503,'unconfirmed key write');
  assert.equal((await lostBefore.json()).error,'BUNDLE_VISITOR_KEY_UNAVAILABLE');
  await assertPending();

  await start({mode:'after'});
  const concurrent=await Promise.all([update('legacy-protected'),update('legacy-second')]);
  for(const rr of concurrent)status(rr,200,'concurrent genuine admin write');
  const key=await keyRow();assert.equal(key.state,1);assert.match(key.signing_key,/^[a-f0-9]{64}$/);
  const first=await list('legacy-protected',groupHeader),second=await list('legacy-second',groupHeader);
  const path=await pathFor(first.clone(),'normal.txt'),other=await pathFor(second.clone(),'normal.txt');
  const cookie=visitorCookie(first),otherCookie=visitorCookie(second);
  const generation=p=>/\.v2\.([a-f0-9]{32})\./.exec(p)?.[1];
  assert.ok(generation(path));assert.equal(generation(path),generation(other));
  assert.ok(!path.includes(key.signing_key)&&!cookie.includes(key.signing_key));
  await checkBytes(path,payload,{Cookie:cookie});await checkBytes(other,payload,{Cookie:otherCookie});
  await checkBytes(oldPublic,payload);
  const head=await request(path,{method:'HEAD',headers:{Cookie:cookie}});status(head,200,'HEAD');assert.equal(head.body,null);
  const part=await request(path,{headers:{Cookie:cookie,Range:'bytes=0-3'}});status(part,206,'Range');
  assert.equal(digest(Buffer.from(await part.arrayBuffer())),digest(payload.subarray(0,4)));
  const memberPath=await pathFor(first.clone(),'locked.txt');
  status(await request(memberPath,{headers:{Cookie:cookie}}),401,'independent lock');
  const unlock=await request(memberPath+'?unlock=1',{method:'POST',headers:{Cookie:cookie,'X-File-Password':independent}});
  status(unlock,204,'independent unlock');await checkBytes(memberPath,lockedBytes,{Cookie:cookie+'; '+visitorCookie(unlock)});
  console.log('PASS real Workerd synthetic lost receipt before D1 mutation rejects; competing legitimate admin writes after actual D1 mutation confirm one v2 generation; both stored hashes, HEAD/Range and independent lock preserved');

  await start();
  await checkBytes(path,payload,{Cookie:cookie});assert.deepEqual(await keyRow(),key);
  const corrupted=await (await db()).prepare('UPDATE bundle_visitor_key SET database_id=?').bind('wrong-local-owner').run();
  assert.equal(corrupted.success,true);status(await list('legacy-protected',groupHeader),503,'wrong key identity');
  status(await request(path,{headers:{Cookie:cookie}}),503,'wrong key read');
  status(await update('legacy-protected'),503,'wrong key write');
  assert.equal((await keyRow()).signing_key,key.signing_key);
  await (await db()).prepare('DELETE FROM bundle_visitor_key').run();
  status(await list('legacy-protected',groupHeader),503,'missing active state');
  status(await update('legacy-protected'),503,'missing state not reinitialized');
  assert.equal(await keyRow(),null);
  await (await db()).prepare('INSERT INTO bundle_visitor_key(singleton,state,database_id,signing_key) VALUES(1,1,?,?)')
    .bind(key.database_id,key.signing_key).run();
  await checkBytes(path,payload,{Cookie:cookie});
  console.log('PASS real Workerd same-state restart; corrupt or lost key state rejected; restoring exact original synthetic row restores authorized old v2 bytes');

  await start({database:wrongId});
  status(await list('legacy-protected',groupHeader),503,'wrong D1 binding');
  status(await update('legacy-protected'),503,'wrong D1 admin');
  assert.equal(await (await db()).prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bundle_visitor_key'").first(),null);
  await start();await checkBytes(path,payload,{Cookie:cookie});assert.deepEqual(await keyRow(),key);
  await start({explicit:secret});await checkBytes(explicitPath,payload,{Cookie:explicitCookie});
  const explicitAgain=await list('legacy-protected',groupHeader);
  assert.equal(await pathFor(explicitAgain.clone(),'normal.txt'),explicitPath);
  assert.deepEqual(await keyRow(),key);
  await start();await checkBytes(path,payload,{Cookie:cookie});
  assert.equal(unexpected,0);
  console.log('PASS real Workerd wrong empty D1 binding refuses reads/writes/schema creation; original storage restoration and explicit v1 config continuity; D1 key unchanged; unexpected outbound=0');

  const activeBackup=join(temp,'active-key-backup'),activeRestore=join(temp,'active-key-restored');
  const beforeRestore=join(temp,'before-key-restored');
  await stop();
  await copyState(temp,activeBackup); // original complete site -> immutable local backup
  await copyState(activeBackup,activeRestore); // backup -> separate restored state
  await start({persistRoot:activeRestore});
  const restoredIdentity=await (await db()).prepare('SELECT database_id,ready_at FROM deployment_d1_upgrade WHERE singleton=1').first();
  assert.equal(restoredIdentity.database_id,key.database_id);
  assert.ok(restoredIdentity.ready_at>0);
  const restoredKv=await worker.getKVNamespace('img_url');
  assert.equal((await restoredKv.get('config:d1-authority','json')).databaseId,key.database_id);
  assert.deepEqual(await keyRow(),key);
  await checkBytes(path,payload,{Cookie:cookie});
  await checkBytes(memberPath,lockedBytes,{Cookie:cookie+'; '+visitorCookie(unlock)});
  await checkBytes(oldPublic,payload);
  console.log('PASS real Workerd coherent stopped D1/KV/R2 backup restored into a separate local state; owner, original key, v2/member grants and stored hashes all match');

  await stop();
  await copyState(beforeBackup,beforeRestore);
  await start({persistRoot:beforeRestore});
  if(previousRoot){
    assert.equal(await keyTablePresent(),false);
    assert.deepEqual(await versions(),precedingVersions);
  }else await assertPending();
  status(await list('legacy-protected',groupHeader),503,'pre-key backup cannot restore later grant');
  if(previousRoot)assert.deepEqual(await versions(),currentVersions);
  status(await request(path,{headers:{Cookie:cookie}}),503,'old v2 unavailable before explicit initialization');
  await checkBytes(oldPublic,payload);
  await assertPending();
  status(await update('legacy-protected'),200,'explicit admin initializes restored pre-key state');
  const replacement=await keyRow();
  assert.equal(replacement.state,1);assert.notEqual(replacement.signing_key,key.signing_key);
  assert.equal(replacement.database_id,key.database_id);
  status(await request(path,{headers:{Cookie:cookie}}),401,'old grant is not valid for different key');
  const refreshed=await list('legacy-protected',groupHeader),freshPath=await pathFor(refreshed.clone(),'normal.txt');
  assert.notEqual(generation(freshPath),generation(path));
  status(await request(path,{headers:{Cookie:visitorCookie(refreshed)}}),404,'pre-key restore cannot regenerate original locator');
  await checkBytes(freshPath,payload,{Cookie:visitorCookie(refreshed)});
  // The recovery target never modified the source or either backup.
  await start();assert.deepEqual(await keyRow(),key);await checkBytes(path,payload,{Cookie:cookie});
  assert.equal(unexpected,0);
  console.log('PASS real Workerd older pre-key backup needs explicit admin initialization, cannot reproduce original v2 grant/locator; new authorized receipt works and source state remains intact; external=0');
}finally{
  try {await stop();}
  finally{await rm(temp,{recursive:true,force:true});}
}
