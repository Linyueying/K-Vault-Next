// Local real Pages/Workerd race rehearsal. The only injected behavior is a
// deterministic pause at the older genuine SQL mutation (or a lost receipt).
// All files, credentials and bindings are disposable; no remote resources.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
const root=resolve(process.argv[2] || fileURLToPath(new URL('../..',import.meta.url)));
const cli=resolve(process.env.KVAULT_WRANGLER_CLI || join(root,'node_modules/wrangler/bin/wrangler.js'));
const {Miniflare}=createRequire(cli)('miniflare');
const {createApiToken}=await import(pathToFileURL(join(root,'functions/utils/api-token.js')).href);
const temp=await mkdtemp(join(tmpdir(),'kvault-share-cas-')),out=join(temp,'compiled'),origin='https://share-cas-fixture.invalid';
const user='synthetic-admin',adminPassword='local-cas-fixture-only';
const basic='Basic '+Buffer.from(user+':'+adminPassword).toString('base64');
const older='older intended synthetic password',newer='newer intended synthetic password';
const keyRow=async key=>(await worker.getD1Database('DB')).prepare('SELECT share_password_hash,share_password_salt,share_title FROM files WHERE kv_key=?').bind(key).first();
const row=async slug=>(await worker.getD1Database('DB')).prepare('SELECT * FROM bundles WHERE slug=?').bind(slug).first();
const members=async slug=> (await (await worker.getD1Database('DB')).prepare('SELECT file_id FROM bundle_files WHERE bundle_slug=? ORDER BY position,file_id').bind(slug).all()).results.map(r=>r.file_id);
let worker,token,unexpected=0;
const observations=[];
function expect(condition,label){observations.push({label,ok:Boolean(condition)});}
async function request(path,{method='GET',headers={},body,admin=false,apiToken=false}={}){
 const url=new URL(path,origin);assert.equal(url.origin,origin);
 const h=new Headers(headers);
 if(admin)h.set('Authorization',basic);
 if(apiToken)h.set('Authorization','Bearer '+token);
 if(method!=='GET'&&method!=='HEAD')h.set('Origin',origin);
 let content;
 if(body instanceof FormData){
  const req=new Request(url,{method,headers:h,body});content=await req.arrayBuffer();h.set('Content-Type',req.headers.get('content-type'));
 }else if(body!==undefined){h.set('Content-Type','application/json');content=JSON.stringify(body);}
 return worker.dispatchFetch(url.href,{method,headers:Object.fromEntries(h),redirect:'manual',...(content!==undefined?{body:content}:{})});
}
const manageBundle=(body,fixture='')=>request('/api/manage/share-bundle',{admin:true,method:'POST',body,headers:fixture?{'X-Local-Cas-Fixture':fixture}:{}});
const manageFile=(key,body,fixture='')=>request('/api/manage/share/'+encodeURIComponent(key),{admin:true,method:'POST',body,headers:fixture?{'X-Local-Cas-Fixture':fixture}:{}});
const apiFile=(key,body,fixture='')=>request('/api/v1/file/'+encodeURIComponent(key)+'/share',{apiToken:true,method:'PATCH',body,headers:fixture?{'X-Local-Cas-Fixture':fixture}:{}});
async function control(name){const r=await request('/__local_cas_fixture/'+name);assert.equal(r.status,200);return r.json();}
async function race(olderRequest,newerRequest,observeNew){
 const pending=olderRequest();
 let reached=false;
 try{
  for(let i=0;i<200;i++){
   if((await control('status')).reached){reached=true;break;}
   await sleep(20);
  }
  assert.equal(reached,true,'older legitimate request did not reach its specific held SQL mutation');
  const newerResponse=await newerRequest();
  const confirmed=await observeNew();
  await control('release');
  return { newerStatus:newerResponse.status,oldStatus:(await pending).status,confirmed };
 }finally{
  if(reached)await control('release').catch(()=>{});
 }
}
async function upload(name,password=''){
 const form=new FormData();form.set('storageMode','r2');form.set('file',new Blob([Buffer.from('synthetic bytes '+name)],{type:'text/plain'}),name);
 if(password)form.set('password',password);
 const r=await request('/upload',{admin:true,method:'POST',body:form});assert.equal(r.status,200);
 const list=await request('/api/manage/list?view=browser&scope=all',{admin:true});assert.equal(list.status,200);
 return (await list.json()).keys.find(f=>f.metadata.fileName===name).name;
}
try{
 execFileSync(process.execPath,[cli,'pages','functions','build','functions','--outdir',out,
  '--compatibility-date','2026-05-03','--compatibility-flag','enable_request_signal'],{
   cwd:root,stdio:'inherit',env:{PATH:process.env.PATH,HOME:temp,XDG_CONFIG_HOME:join(temp,'config'),CLOUDFLARE_CF_FETCH_ENABLED:'false',WRANGLER_SEND_METRICS:'false'}});
 // Only this local wrapper can pause/lose a receipt; no product source
 // change and no fixture path is exposed in deployment.
 await writeFile(join(out,'race-wrapper.js'),`
   import product from './index.js';
   let releaseRequested=false,reached=false,lostWrites=0;
   async function hold(){
     releaseRequested=false;reached=true;
     // Workerd associates promises with their originating request. Keep
     // this bounded wait/timer in that same request; the control endpoint
     // only flips a flag, never resolves the prior request's promise.
     for(let i=0;i<2000&&!releaseRequested;i++)await new Promise(resolve=>setTimeout(resolve,5));
     if(!releaseRequested)throw Error('synthetic SQL pause was not released');
     reached=false;releaseRequested=false;
   }
   export default {async fetch(request,env,context){
     const url=new URL(request.url);
     if(url.pathname==='/__local_cas_fixture/status')return Response.json({reached,lostWrites});
     if(url.pathname==='/__local_cas_fixture/release'){releaseRequested=true;return Response.json({ok:true});}
     const mode=request.headers.get('X-Local-Cas-Fixture');
     if(!mode)return product.fetch(request,env,context);
     const headers=new Headers(request.headers);headers.delete('X-Local-Cas-Fixture');
     const req=new Request(request,{headers});
     const actual=env.DB, targets=new WeakSet();
     const DB={prepare(sql){
       const statement=actual.prepare(sql);
       if(mode.startsWith('file')&&sql.startsWith('UPDATE files SET share_'))return {bind(...args){
         const bound=statement.bind(...args);
         return {async run(){
           if(mode==='file-hold')await hold();
           const receipt=await bound.run();
           if(mode==='file-lost'){lostWrites++;throw Error('synthetic local receipt lost after commit');}
           return receipt;
         }};
       }};
       const target=mode.startsWith('bundle')&& (/^(?:UPDATE bundles SET|INSERT INTO bundles \\(|DELETE FROM bundle_files WHERE bundle_slug)/.test(sql));
       if(!target)return statement;
       return {bind(...args){const bound=statement.bind(...args);targets.add(bound);return bound;}};
     },async batch(statements){
       if(mode.startsWith('bundle')&&targets.has(statements[0])){
         if(mode==='bundle-hold')await hold();
         const receipt=await actual.batch(statements);
         if(mode==='bundle-lost'){lostWrites++;throw Error('synthetic local batch receipt lost after commit');}
         return receipt;
       }
       return actual.batch(statements);
     }};
     return product.fetch(req,{...env,DB},context);
   }};
 `);
 worker=new Miniflare({modules:true,modulesRoot:out,scriptPath:join(out,'race-wrapper.js'),rootPath:temp,
  modulesRules:[{type:'ESModule',include:['**/*.js']}],host:'127.0.0.1',cf:false,compatibilityDate:'2026-05-03',
  compatibilityFlags:['enable_request_signal'],bindings:{BASIC_USER:user,BASIC_PASS:adminPassword,FILE_URL_SECRET:'synthetic-local-signing-key'},
  d1Databases:['DB'],kvNamespaces:['img_url'],r2Buckets:['R2_BUCKET'],
  serviceBindings:{ASSETS:()=>new Response(null,{status:404})},
  outboundService:()=>{unexpected++;return new Response(null,{status:502});}
 });
 await worker.ready;
 const upgrade='/api/admin/d1-upgrade';
 let r=await request(upgrade,{admin:true});assert.equal(r.status,200);assert.equal((await r.json()).phase,'idle');
 r=await request(upgrade,{admin:true,method:'POST',body:{action:'start'}});
 let phase=(await r.json()).phase;
 for(let i=0;i<40&&phase==='checking';i++)phase=(await (await request(upgrade,{admin:true,method:'POST',body:{action:'continue'}})).json()).phase;
 assert.equal(phase,'ready');
 const a=await upload('a.txt','initial synthetic password'),b=await upload('b.txt');
 // Legitimate share-scope token seeded through the actual token store in
 // this isolated DB, then exercised through the real v1 middleware.
 ({token}=await createApiToken({name:'local share-scoped operator',scopes:['share']},
   {DB:await worker.getD1Database('DB'),img_url:await worker.getKVNamespace('img_url')}));
 let result=await race(()=>apiFile(a,{action:'update',title:'only title'},'file-hold'),
  ()=>manageFile(a,{action:'update',password:newer}),()=>keyRow(a));
 let latest=await keyRow(a);
 expect(result.newerStatus===200&&result.oldStatus===200&&latest.share_password_hash===result.confirmed.share_password_hash&&latest.share_title==='only title','actual file title-only safely coexists with password write');
 result=await race(()=>apiFile(a,{action:'update',password:older},'file-hold'),
  ()=>manageFile(a,{action:'update',password:'second newer synthetic password'}),()=>keyRow(a));
 latest=await keyRow(a);
 console.log(JSON.stringify({scenario:'file-explicit-password',newerStatus:result.newerStatus,olderStatus:result.oldStatus,preservesNew:latest.share_password_hash===result.confirmed.share_password_hash}));
 expect(result.newerStatus===200&&result.oldStatus===409&&latest.share_password_hash===result.confirmed.share_password_hash,'actual stale file password rejected without overwrite');
 const make=async(slug,fileIds=[a,b])=>assert.equal((await manageBundle({slug,fileIds,password:older})).status,200);
 await make('password-race');
 result=await race(()=>manageBundle({action:'update',slug:'password-race',title:'stale title'},'bundle-hold'),
  ()=>manageBundle({action:'update',slug:'password-race',password:newer,fileIds:[b]}),
  async()=>({row:await row('password-race'),members:await members('password-race')}));
 const currentRow=await row('password-race'),currentMembers=await members('password-race');
 console.log(JSON.stringify({scenario:'bundle-stale-title',newerStatus:result.newerStatus,olderStatus:result.oldStatus,preservesNew:JSON.stringify(currentRow)===JSON.stringify(result.confirmed.row),membersMatch:JSON.stringify(currentMembers)===JSON.stringify(result.confirmed.members)}));
 expect(result.newerStatus===200&&result.oldStatus===409&&JSON.stringify(currentRow)===JSON.stringify(result.confirmed.row)&&JSON.stringify(currentMembers)===JSON.stringify(result.confirmed.members),'actual stale bundle update preserves newer password and members');
 await make('revoked-race');
 result=await race(()=>manageBundle({action:'update',slug:'revoked-race',title:'stale edit'},'bundle-hold'),
  ()=>manageBundle({action:'revoke',slug:'revoked-race'}),async()=>row('revoked-race'));
 console.log(JSON.stringify({scenario:'bundle-revoke',newerStatus:result.newerStatus,olderStatus:result.oldStatus,revived:Boolean(await row('revoked-race'))}));
 expect(result.newerStatus===200&&result.oldStatus===409&&!(await row('revoked-race'))&&(await members('revoked-race')).length===0,'actual stale bundle cannot resurrect revoked record or relations');
 await make('recreated-race');
 result=await race(()=>manageBundle({action:'revoke',slug:'recreated-race'},'bundle-hold'),async()=>{
  assert.equal((await manageBundle({action:'revoke',slug:'recreated-race'})).status,200);
  return manageBundle({slug:'recreated-race',fileIds:[b],password:newer});
 },async()=>({row:await row('recreated-race'),members:await members('recreated-race')}));
 expect(result.newerStatus===200&&result.oldStatus===409&&JSON.stringify(await row('recreated-race'))===JSON.stringify(result.confirmed.row)&&JSON.stringify(await members('recreated-race'))===JSON.stringify(result.confirmed.members),'actual stale revoke cannot delete recreated bundle');
 result=await race(()=>manageBundle({slug:'same-slug',fileIds:[a],title:'older'},'bundle-hold'),
  ()=>manageBundle({slug:'same-slug',fileIds:[b],title:'winner'}),async()=>({row:await row('same-slug'),members:await members('same-slug')}));
 expect(result.newerStatus===200&&result.oldStatus===409&&JSON.stringify(await row('same-slug'))===JSON.stringify(result.confirmed.row)&&JSON.stringify(await members('same-slug'))===JSON.stringify(result.confirmed.members),'actual simultaneous create never overwrites same slug');
 await make('alias-source');
 result=await race(()=>manageBundle({action:'update',slug:'alias-source',newSlug:'stale-alias'},'bundle-hold'),
  ()=>manageBundle({action:'revoke',slug:'alias-source'}),async()=>row('alias-source'));
 expect(result.newerStatus===200&&result.oldStatus===409&&!(await row('stale-alias'))&&(await members('stale-alias')).length===0,'actual stale alias cannot copy a revoked source');
 await make('alias-current');
 const aliasSource=await row('alias-current');
 r=await manageBundle({action:'update',slug:'alias-current',newSlug:'alias-success'});
 expect(r.status===200&&JSON.stringify(await row('alias-current'))===JSON.stringify(aliasSource)&&Boolean(await row('alias-success')),'legacy alias success retains existing source');
 r=await manageBundle({slug:'empty-live',folderPath:'no-files'});assert.equal(r.status,200);
 const oldLive=await row('empty-live');
 r=await manageBundle({action:'update',slug:'empty-live'});
 const live=await row('empty-live');
 expect(r.status===200&&Boolean(live.mutation_generation)&&live.mutation_generation!==oldLive.mutation_generation&&(await members('empty-live')).length===0,'actual empty live bundle valid no-op rotates generation');
 const lost=await manageBundle({action:'revoke',slug:'empty-live'},'bundle-lost');
 expect(lost.status===503&&!(await row('empty-live'))&&(await control('status')).lostWrites===1,'actual lost revoke receipt is 503 after single committed operation, never replayed');
 const lostFile=await manageFile(a,{action:'update',password:'actual unknown reply fixture password'},'file-lost');
 expect(lostFile.status===503&&(await control('status')).lostWrites===2,'actual lost file receipt is 503 with a single committed mutation');
 expect(unexpected===0,'unexpected outbound=0');
 for(const observation of observations)console.log((observation.ok?'PASS ':'FAIL ')+observation.label);
 assert.deepEqual(observations.filter(item=>!item.ok),[],'local race invariants');
}finally{try{await worker?.dispose();}finally{await rm(temp,{recursive:true,force:true});}}
