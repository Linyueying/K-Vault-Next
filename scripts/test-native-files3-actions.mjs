import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {actionsState,createFileActions,fileAction} from '../assets/js/native-workspace/files3-actions.mjs';
import {createFileToolsReader,fileToolState} from '../assets/js/native-workspace/files3-tools-read.mjs';
import {useNativeFileTools} from '../assets/js/native-workspace/files3-tools-view.mjs';
import {onRequest as manage} from '../functions/api/manage/_middleware.js';
import {onRequest as single} from '../functions/api/manage/share/[id].js';
import {onRequest as shares} from '../functions/api/manage/shares.js';
import {onRequest as bundle} from '../functions/api/manage/share-bundle.js';
import {onRequest as bundles} from '../functions/api/manage/share-bundles.js';
import {onRequest as collect} from '../functions/api/manage/collect.js';
import {onRequest as intake} from '../functions/api/collect.js';
import {onRequestGet as bin,onRequestPost as trash} from '../functions/api/manage/trash.js';
import {registerFileRecord,ensureFolderMarker} from '../functions/utils/file-record.js';
import {makeMigratedEnv} from './test-utils.mjs';
const origin='https://synthetic.invalid',tick=()=>new Promise(r=>setImmediate(r));
function live(t){const env=makeMigratedEnv();t.after(()=>env._db.close());env.BASIC_USER='fixture-admin';env.BASIC_PASS='local-fixture-only';
  env._db.exec("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'synthetic','{}',1)");
  const records=new Map(),objects=new Map();
  env.img_url={get:async(k,type)=>k==='config:d1-authority'?{databaseId:'synthetic'}:records.get(k)?.value??null,
    getWithMetadata:async k=>records.get(k)||{value:null,metadata:null},put:async(k,value,{metadata}={})=>{records.set(k,{value,metadata});},delete:async k=>records.delete(k),
    list:async({prefix=''}={})=>({keys:[...records].filter(([k])=>k.startsWith(prefix)).map(([name,{metadata}])=>({name,metadata})),list_complete:true})};
  env.R2_BUCKET={head:async k=>objects.get(k)||null,get:async k=>objects.get(k)||null,delete:async k=>objects.delete(k),put:async(k,bytes,opts={})=>{
    if(opts.onlyIf?.etagDoesNotMatch==='*'&&objects.has(k))return null;const body=Buffer.from(bytes),row={size:body.length,body,customMetadata:opts.customMetadata,etag:crypto.randomUUID()};objects.set(k,row);return row;}};
  const routes={'/api/manage/shares':shares,'/api/manage/share-bundle':bundle,'/api/manage/share-bundles':bundles,'/api/manage/collect':collect};const requests=[];
  const ws={auth:{status:'admin',epoch:1},route:{section:'files'},verifiedFetch:async(path,init={})=>{const url=new URL(path,origin);const headers=new Headers(init.headers);
    headers.set('Origin',origin);headers.set('Authorization','Basic '+btoa(`${env.BASIC_USER}:${env.BASIC_PASS}`));const request=new Request(url,{...init,headers});requests.push([request.method,url.pathname]);
    const isSingle=url.pathname.startsWith('/api/manage/share/');const ctx={env,request,params:isSingle?{id:url.pathname.slice('/api/manage/share/'.length)}:{}};
    ctx.next=()=>{const fn=isSingle?single:url.pathname==='/api/manage/trash'?(request.method==='POST'?trash:bin):routes[url.pathname];assert.equal(typeof fn,'function',url.pathname);return fn(ctx);};return manage[1](ctx);}};
  async function seed(key,name){assert.equal((await registerFileRecord(env,key,{fileName:name,fileSize:4,TimeStamp:1800000000000,storageType:'r2',r2Key:key.slice(3),folderPath:''})).ok,true);
    objects.set(key.slice(3),{body:Buffer.from('test'),size:4,etag:crypto.randomUUID(),customMetadata:{}});}
  const a=actionsState(),writer=createFileActions(ws,a,origin,()=>{}),r=fileToolState(),reader=createFileToolsReader(ws,r);
  async function act(k,target,f={}){assert.equal(writer.stage(fileAction(k,target,f),()=>true),true);await writer.confirm();assert.equal(a.needsReview,false,a.feedback);return a.feedback;}
  async function upload(cap,name){const data='abc';return intake({env,request:new Request(origin+'/api/collect',{method:'POST',headers:{Origin:origin,Authorization:'Collect '+cap,
    'Content-Type':'application/octet-stream','X-Submission-Key':crypto.randomUUID(),'X-File-Name':encodeURIComponent(name),'X-File-Size':'3'},body:data})});}
  return {env,ws,requests,objects,seed,act,a,r,reader,writer,upload};}

test('native commands → real authenticated Pages + migrated SQLite: single and bundle create/edit/revoke',async t=>{
  const {seed,act,a,r,reader,env}=live(t); await seed('r2:a.png','相片.png');await seed('r2:b.txt','备注.txt');
  const f={key:'r2:a.png',label:'相片.png'};await act('share-file',f,{title:'相片',slug:'spring-files',days:2,password:'fixture-only'});assert.equal(a.link,origin+'/s/spring-files',a.feedback);
  const sec=env._db.prepare('SELECT share_password_hash AS hash,share_expires_at AS expires FROM files WHERE kv_key=?').get(f.key);assert.ok(sec.hash);assert.ok(sec.expires);
  await act('edit-share',f,{title:'仅更新标题',slug:'spring-files',days:'',password:''});const kept=env._db.prepare('SELECT share_password_hash AS hash,share_expires_at AS expires FROM files WHERE kv_key=?').get(f.key);assert.deepEqual(kept,sec);
  assert.equal(env._db.prepare('SELECT share_title AS title FROM files WHERE kv_key=?').get(f.key).title,'仅更新标题');
  await act('edit-share',f,{days:1});assert.equal(env._db.prepare('SELECT share_title AS title FROM files WHERE kv_key=?').get(f.key).title,'仅更新标题','changing expiry cannot clear a title omitted by the historical D1 list');
  await reader.open('shares');assert.equal(r.rows[0].kvKey,f.key);assert.ok(r.rows[0].passwordProtected);assert.ok(!Object.hasOwn(r.rows[0],'sharePasswordHash'));
  await act('revoke-share',f);await reader.open('shares');assert.deepEqual(r.rows,[]);
  await act('share-set',{keys:[f.key,'r2:b.txt'],label:'两项'},{slug:'two-files',days:7});assert.equal(a.link,origin+'/s/two-files');
  await reader.open('bundles');assert.ok(r.rows.some(row=>row.slug==='two-files'&&row.fileCount===2),r.error);
  assert.throws(()=>fileAction('edit-bundle',{slug:'two-files'},{slug:'other-name'}),/不会同时撤销/);
  await act('edit-bundle',{slug:'two-files',label:'两项'},{slug:'two-files',title:'新标题',days:''});assert.equal(a.link,origin+'/s/two-files');
  await reader.open('bundles');assert.equal(r.rows[0].title,'新标题');await act('revoke-bundle',{slug:'two-files'});await reader.open('bundles');assert.deepEqual(r.rows,[]);
});

test('real Collect handler: link appears once, two synthetic private R2 submissions can be accepted/rejected, revocation keeps records',async t=>{
  const {act,a,r,reader,writer,upload,env}=live(t);await act('collect-create',{path:'',label:'根目录'},{title:'收件',storage:'r2',days:2,maxFiles:4,fileMiB:1,totalMiB:3});
  const u=new URL(a.secret);assert.equal(u.pathname,'/collect.html');const token=u.hash.slice(1);assert.match(token,/^[a-f0-9]{64}$/u);writer.hide();assert.equal(a.secret,'');
  await reader.open('links');assert.equal(r.rows.length,1,r.error);const link=r.rows[0];assert.equal(JSON.stringify(link).includes(token),false);
  assert.equal((await upload(token,'保留.txt')).status,201);assert.equal((await upload(token,'拒收.txt')).status,201);
  await reader.open('inbox',link.id);assert.equal(r.rows.length,2,r.error);const one=r.rows.find(row=>row.name==='保留.txt'),two=r.rows.find(row=>row.name==='拒收.txt');
  await act('collect-accept',one);await act('collect-reject',two);await reader.open('inbox',link.id);assert.deepEqual(r.rows.map(v=>v.state).sort(),['accepted','rejected']);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM files WHERE file_name='保留.txt' AND trashed_at IS NULL").get().n,1);
  await act('collect-revoke',link);await reader.open('links');assert.equal(r.rows[0].revoked,1);assert.equal((await upload(token,'不可再收.txt')).status,404);
});

test('Collect history: only a confirmed, revoked, settled link can be cleared, exactly once and without deleting files',async t=>{
  const {act,a,r,reader,upload,env,ws,objects}=live(t);
  const create=title=>act('collect-create',{path:'',label:'根目录'},{title,storage:'r2',days:2,maxFiles:4,fileMiB:1,totalMiB:3});
  await create('另一条');await create('待归档');
  const token=new URL(a.secret).hash.slice(1);
  await reader.open('links');const link=r.rows.find(row=>row.title==='待归档');
  const clear=(confirmed=true)=>ws.verifiedFetch('/api/manage/collect',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'clear-record',id:link.id,confirmed})});
  assert.throws(()=>fileAction('collect-clear-record',link));
  assert.equal((await clear()).status,409,'active link');
  assert.equal((await upload(token,'保存.txt')).status,201);
  await act('collect-revoke',link);await reader.open('links');
  const revoked=r.rows.find(row=>row.id===link.id);
  assert.match(await act('collect-clear-record',revoked),/查看投递/);
  await reader.open('inbox',link.id);assert.equal(r.rows[0].state,'received');
  await act('collect-accept',r.rows[0]);
  const key=env._db.prepare('SELECT storage_key FROM files WHERE file_name=?').get('保存.txt').storage_key;
  const before=objects.get(key);assert.ok(before);
  assert.equal((await clear(false)).status,400);
  const result=await Promise.all([clear(),clear()]);
  assert.deepEqual(result.map(x=>x.status).sort(),[200,409]);
  const receipt=await result.find(x=>x.ok).json();
  const command=fileAction('collect-clear-record',revoked);
  assert.match(command.success(receipt,origin).toast,/已清除/);
  assert.throws(()=>command.success({...receipt,id:'0'.repeat(32)},origin));
  await reader.open('links');assert.deepEqual(r.rows.map(row=>row.title),['另一条']);
  await reader.open('inbox',link.id);assert.deepEqual(r.rows,[]);
  assert.equal((await upload(token,'不可再收.txt')).status,404);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM files WHERE storage_key=? AND trashed_at IS NULL').get(key).n,1);
  assert.equal(objects.get(key),before);
});

test('real Pages trash: versioned restore/undo, stale purge rejected, permanent remove only after current-version confirmation',async t=>{
  const {seed,act,a,r,reader,env,objects}=live(t);const target={id:'r2:sample.bin',kind:'file',label:'样本.bin',storage:'r2'};await seed(target.id,target.label);
  await act('trash-file',target);assert.equal(a.undo.id,target.id,a.feedback);assert.ok(objects.has('sample.bin'));
  await reader.open('trash');assert.equal(r.rows[0].kind,'file',r.error);assert.equal(r.rows[0].id,target.id);
  const first=a.undo;await act('restore',first);await reader.open('trash');assert.deepEqual(r.rows,[]);
  await new Promise(resolve=>setTimeout(resolve,5));await act('trash-file',target);await reader.open('trash');const fresh=r.rows[0];assert.notEqual(fresh.trashedAt,first.trashedAt);
  assert.match(await act('purge',first),/冲突|拒绝/);assert.ok(objects.has('sample.bin'));await act('purge',fresh);assert.ok(!objects.has('sample.bin'),a.feedback);
  await reader.open('trash');assert.deepEqual(r.rows,[]);assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM files WHERE kv_key=? AND trashed_at IS NULL').get(target.id).n,0);
});

test('confirm is single-use, distinct accepted targets serialize; wrong origin/session, stale target and uncertain writes cannot replay',async()=>{
  const calls=[];const ws={auth:{status:'admin',epoch:1},route:{section:'files'},verifiedFetch(url,init){return new Promise(resolve=>calls.push({body:JSON.parse(init.body),reply:(b,s=200)=>resolve(Response.json(b,{status:s}))}));}};
  const a=actionsState(),writer=createFileActions(ws,a,origin,()=>{});const target=name=>({kind:'file',id:name,label:name});const command=name=>fileAction('trash-file',target(name));
  let valid=false;assert.equal(writer.stage(command('first'),()=>valid),false);valid=true;assert.ok(writer.stage(command('first'),()=>valid));valid=false;await writer.confirm();assert.equal(calls.length,0);
  valid=true;assert.ok(writer.stage(command('first'),()=>valid));const p=writer.confirm();await writer.confirm();assert.equal(calls.length,1);assert.equal(writer.stage(command('first'),()=>true),false);
  assert.ok(writer.stage(command('second'),()=>true));const q=writer.confirm();assert.equal(calls.length,1);calls[0].reply({success:true,entry:{id:'first',trashedAt:200}});await p;await tick();assert.equal(calls[1].body.id,'second');
  calls[1].reply({bad:'possibly applied'},502);await q;assert.ok(a.needsReview);assert.equal(writer.stage(command('second'),()=>true),false);await writer.confirm();assert.equal(calls.length,2);
  writer.reviewed();assert.equal(calls.length,2);assert.ok(writer.stage(command('third'),()=>true));ws.auth.epoch++;await writer.confirm();assert.equal(calls.length,2);
  writer.invalidate();ws.auth.status='guest';assert.equal(writer.stage(command('fourth'),()=>true),false);
});

test('pending folder operation is not success or a blind resend; wiping/changing owner drops late Collect secrets',async()=>{
  const calls=[];const ws={auth:{status:'admin',epoch:1},route:{section:'files'},verifiedFetch(path,init){return new Promise(resolve=>calls.push({path,b:JSON.parse(init.body),reply:v=>resolve(Response.json(v))}));}};
  const a=actionsState(),writer=createFileActions(ws,a,origin,()=>{});const f=fileAction('trash-folder',{kind:'folder',id:'相册',label:'相册'});assert.match(f.body.operation,/^tree:/u);
  writer.stage(f,()=>true);let p=writer.confirm();const job={id:'tree:'+crypto.randomUUID(),kind:'folder',processing:true,operation:'trash',trashedAt:100,folderPath:'相册'};
  calls[0].reply({success:true,pending:true,entry:job});await p;assert.equal(a.undo,null);assert.match(a.feedback,/尚未完成/);assert.equal(calls.length,1);
  const again=()=>fileAction('trash-folder',{kind:'folder',id:'相册',label:'相册'});writer.reconcileJobs([]);assert.equal(writer.stage(again(),()=>true),false,'no second new UUID while the first operation is pending');
  assert.ok(writer.stage(fileAction('resume',job),()=>true));p=writer.confirm();assert.equal(calls.at(-1).b.action,'resume');
  assert.equal(calls.at(-1).b.id,job.id);calls.at(-1).reply({success:true,completedAction:'trash',entry:{...job,processing:false}});await p;assert.equal(a.undo.id,job.id);

  const make=()=>fileAction('collect-create',{path:''},{storage:'r2',title:'Private',days:1,maxFiles:1,fileMiB:1,totalMiB:1});
  writer.stage(make(),()=>true);p=writer.confirm();writer.hide();calls.at(-1).reply({id:'a'.repeat(32),url:origin+'/collect.html#'+'b'.repeat(64)});await p;assert.equal(a.secret,'');
  writer.stage(make(),()=>true);p=writer.confirm();calls.at(-1).reply({id:'a'.repeat(32),url:'https://elsewhere.test/collect.html#'+'b'.repeat(64)});await p;assert.ok(a.needsReview);assert.equal(a.secret,'');
});

test('vendored native Vue action UI shows the exact record, closes on confirm, and exposes undo via capsule',async t=>{
  const sandbox={};runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  for(const [k,v] of Object.entries({Vue:sandbox.Vue,KVault:{formatBytes:n=>String(n)},location:new URL(origin)})) {const old=Object.getOwnPropertyDescriptor(globalThis,k);Object.defineProperty(globalThis,k,{value:v,configurable:true});t.after(()=>old?Object.defineProperty(globalThis,k,old):delete globalThis[k]);}
  const {Vue}=sandbox,req=[],capsules=[];const ws=Vue.reactive({auth:{status:'admin',epoch:1},route:{section:'files',path:'',scope:'folder',q:'',category:''},
    feedback:(text,tone='success',opts)=>{capsules.push([text,tone,opts]);return '';},
    verifiedFetch:async(url,init={})=>{
    req.push({url,init});const body=init.body?JSON.parse(init.body):null;return Response.json(init.method==='POST'?(body?.action==='restore'?{success:true}:{success:true,entry:{id:'r2:test',trashedAt:100}}):{success:true,entries:[],next:null});}});
  const x={name:'r2:test',metadata:{fileName:'not HTML <test>'}};const effect=Vue.effectScope();t.after(()=>effect.stop());const view=effect.run(()=>useNativeFileTools(ws,{mayFile:r=>r===x,mayFolder:()=>true,folder:()=>'',selected:()=>[],refresh:async()=>{},committed:()=>{}}));
  const visit=(node,out=[])=>{if(Array.isArray(node))node.forEach(v=>visit(v,out));else if(node&&typeof node==='object'){out.push(node);visit(node.children,out);}return out;};
  view.trashFile({name:'r2:test',metadata:{}},{});assert.equal(view.render(),null);view.trashFile(x,{});await tick();let rows=visit(view.render());assert.equal(req.filter(v=>v.init.method==='POST').length,0);
  assert.ok(rows.some(v=>v.type==='strong'&&v.children==='not HTML <test>'));const action=rows.find(v=>v.type==='button'&&v.children==='确认：移入回收站');assert.ok(action);const done=action.props.onClick();await action.props.onClick();
  assert.equal(view.render(),null,'trash confirmation dialog closes immediately on confirm');
  await done;assert.equal(req.filter(v=>v.init.method==='POST').length,1);assert.equal(view.render(),null);
  assert.equal(capsules.at(-1)[0],'已移入回收站。');assert.equal(capsules.at(-1)[2]?.actionLabel,'撤销');
  capsules.at(-1)[2].action();await tick();rows=visit(view.render());
  const restore=rows.find(v=>v.type==='button'&&v.children==='确认：恢复');assert.ok(restore);
  const restored=restore.props.onClick();assert.equal(view.render(),null,'restore confirmation dialog closes immediately on confirm');
  await restored;assert.equal(capsules.at(-1)[0],'已恢复。');assert.equal(view.render(),null);
  ws.auth.epoch++;assert.equal(view.render(),null);
});

test('real folder bundle follows newly registered members without a new snapshot; file aliases stay explicit',async t=>{
  const {env,act,a,r,reader}=live(t);const p='资料/照片';await ensureFolderMarker(env,p);await act('share-folder',{path:p,label:p},{slug:'live-album',days:5,recursive:true});
  assert.equal(a.link,origin+'/s/live-album',a.feedback);await reader.open('bundles');const first=r.rows.find(row=>row.slug==='live-album');assert.equal(first.folderShare,true);assert.equal(first.fileCount,0);
  await registerFileRecord(env,'r2:new.jpg',{fileName:'新照片.jpg',folderPath:p+'/春',storageType:'r2',r2Key:'new.jpg',TimeStamp:1800000000000,fileSize:8});await reader.open('bundles');
  assert.equal(r.rows.find(row=>row.slug==='live-album').fileCount,1);await act('revoke-bundle',{slug:'live-album'});await reader.open('bundles');assert.deepEqual(r.rows,[]);
});

test('deletion result surfaces in the top capsule on success and failure, inline only as fallback',async()=>{
  const capsules=[];
  const make=(reply)=>{const ws={auth:{status:'admin',epoch:1},route:{section:'files'},
    feedback:(text,tone='success')=>{capsules.push([text,tone]);return '';},
    verifiedFetch:async()=>reply};const a=actionsState();return {a,writer:createFileActions(ws,a,origin,()=>{})};};
  const target={kind:'file',id:'r2:gone.bin',label:'gone.bin'};
  const okCase=make(Response.json({success:true,entry:{id:target.id,trashedAt:200}}));
  assert.ok(okCase.writer.stage(fileAction('trash-file',target),()=>true));await okCase.writer.confirm();
  assert.deepEqual(capsules.at(-1),['已移入回收站。','success']);assert.equal(okCase.a.feedback,'');
  const failCase=make(Response.json({success:false},{status:409}));
  assert.ok(failCase.writer.stage(fileAction('trash-file',target),()=>true));await failCase.writer.confirm();
  assert.deepEqual(capsules.at(-1),['状态或短链已冲突，请核对后重试。','error']);assert.equal(failCase.a.feedback,'');
  // Without a capsule channel the inline line still carries the failure.
  const bare={auth:{status:'admin',epoch:1},route:{section:'files'},verifiedFetch:async()=>Response.json({success:false},{status:409})};
  const a=actionsState(),writer=createFileActions(bare,a,origin,()=>{});
  assert.ok(writer.stage(fileAction('trash-file',target),()=>true));await writer.confirm();
  assert.match(a.feedback,/冲突/);
});

test('move, create and rename dialogs close on selection/confirmation and report status only via capsule',async t=>{
  const {organizerCommand,useFileOrganizer}=await import('../assets/js/native-workspace/files4-organize.mjs');
  const capsules=[];
  const row={name:'item-1',metadata:{fileName:'菜单回归.pdf',folderPath:'',TimeStamp:1728359869440,storageType:'r2'}};
  const make=(reply)=>{const ws={auth:{status:'admin',epoch:1},route:{section:'files'},
    feedback:(text,tone='success')=>{capsules.push([text,tone]);return '';},
    verifiedFetch:async()=>reply};const a=actionsState();return {a,writer:createFileActions(ws,a,origin,()=>{})};};
  const command=()=>organizerCommand({kind:'move-file',row},'目录',p=>p===''||p==='目录');
  const okCase=make(Response.json({success:true,key:'item-1',targetFolderPath:'目录',requested:1,moved:1,notFound:[]}));
  assert.ok(okCase.writer.stage(command(),()=>true));await okCase.writer.confirm();
  assert.deepEqual(capsules.at(-1),['文件已移动。','success']);assert.equal(okCase.a.feedback,'');
  const failCase=make(Response.json({success:false},{status:409}));
  assert.ok(failCase.writer.stage(command(),()=>true));await failCase.writer.confirm();
  assert.equal(capsules.at(-1)[1],'error');assert.match(capsules.at(-1)[0],/冲突/);assert.equal(failCase.a.feedback,'');
  const createFail=make(Response.json({success:false},{status:409}));
  assert.ok(createFail.writer.stage(organizerCommand({kind:'create',path:''},'重复目录',p=>p===''),()=>true));
  await createFail.writer.confirm();
  assert.equal(capsules.at(-1)[1],'error');assert.match(capsules.at(-1)[0],/冲突/);assert.equal(createFail.a.feedback,'');

  const sandbox={};runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  for(const [k,v] of Object.entries({Vue:sandbox.Vue,KVault:{},location:new URL(origin)})) {const old=Object.getOwnPropertyDescriptor(globalThis,k);Object.defineProperty(globalThis,k,{value:v,configurable:true});t.after(()=>old?Object.defineProperty(globalThis,k,old):delete globalThis[k]);}
  const {Vue}=sandbox,events=[],progressEvents=[];
  let replyRename=null,releaseRefresh=null,delayRefresh=false;
  const folders=new Set(['','目录','子目录']);
  const ws=Vue.reactive({auth:{status:'admin',epoch:1,covered:false,checking:false},route:{section:'files',path:'',tool:''},
    feedback:(text,tone='success',opts)=>{events.push([text,tone]);opts?.onProgressReady?.({update:m=>events.push(['update',m]),dismiss:()=>progressEvents.push(['dismiss',text])});return '';},
    verifiedFetch:async(url,init={})=>{
      const body=JSON.parse(init.body);
      if(url==='/api/manage/files/move-folder')return Response.json({success:true,key:body.exactFile.key,targetFolderPath:body.targetFolderPath,requested:1,moved:1,notFound:[]});
      if(url.startsWith('/api/manage/editName/'))return new Promise(resolve=>{replyRename=(ok=true)=>resolve(ok?Response.json({success:true,key:body.exactFile.key,fileName:body.displayName}):Response.json({success:false},{status:409}));});
      if(url==='/api/manage/folders'&&init.method==='POST')return Response.json({success:true,path:body.path});
      return Response.json({success:true,requireAbsentTarget:true,sourcePath:body.exactFolder.sourcePath,targetPath:body.exactFolder.targetPath,updatedFiles:0,updatedMarkers:1});
    },navigate:()=>{}});
  const visit=(node,out=[])=>{if(Array.isArray(node))node.forEach(v=>visit(v,out));else if(node&&typeof node==='object'){out.push(node);visit(node.children,out);}return out;};
  const ctx={mayFile:r=>r===row,has:p=>folders.has(p),children:p=>p===''?[{path:'目录',name:'目录',parent:'',count:0},{path:'子目录',name:'子目录',parent:'',count:0}]:[],
    crumbs:()=>null,ready:()=>true,load:async()=>{},refresh:async()=>{if(delayRefresh)await new Promise(resolve=>{releaseRefresh=resolve;});},listReady:()=>true};
  const effect=Vue.effectScope();t.after(()=>effect.stop());
  const org=effect.run(()=>useFileOrganizer(ws,ctx));

  // 1) move-file closes immediately on choosing destination.
  org.fileButtons(row)[1].props.onClick({});await tick();
  let nodes=visit(org.render());
  nodes.find(n=>n.type==='button'&&Array.isArray(n.children)&&n.children.some(c=>c?.children==='目录')).props.onClick();
  await tick();nodes=visit(org.render());
  nodes.find(n=>n.type==='button'&&n.children==='移动到此处').props.onClick();
  assert.equal(org.render(),null,'move-file dialog closes immediately on submit');
  await tick();await tick();
  assert.deepEqual(events.at(-1),['文件已移动。','success']);assert.equal(org.render(),null);

  // 2) rename-file closes immediately on confirm.
  delayRefresh=true;
  let focused=0;
  const opener={isConnected:true,closest:()=>null,focus:()=>{focused++;}};
  org.fileButtons(row)[0].props.onClick({currentTarget:opener});await tick();
  nodes=visit(org.render());
  nodes.find(n=>n.type==='input').props.onInput({target:{value:'改名.pdf'}});await tick();
  visit(org.render()).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await tick();
  visit(org.render()).find(n=>n.type==='button'&&n.children==='确认重命名').props.onClick();
  assert.equal(org.render(),null,'rename-file dialog closes immediately on confirm');
  await tick();
  assert.equal(focused,1,'confirmation returns keyboard focus to the connected original opener');
  assert.equal(typeof replyRename,'function','the simulated write is pending');
  assert.deepEqual(events.at(-1),['正在重命名文件…','info'],'a pending write has a visible capsule even though the dialog is gone');
  assert.equal(progressEvents.some(e=>e[1]==='正在重命名文件…'),false);
  replyRename();
  await tick();
  assert.equal(typeof releaseRefresh,'function','the list refresh can still be pending after the receipt');
  assert.deepEqual(events.at(-1),['文件已重命名。','success']);assert.equal(org.render(),null);
  assert.equal(progressEvents.filter(e=>e[1]==='正在重命名文件…').length,1,'confirmed result replaces the pending capsule without waiting for list refresh');
  releaseRefresh();delayRefresh=false;
  await tick();

  // 3) create folder closes immediately on confirm.
  org.header('',true,true)[0].props.onClick({});await tick();
  visit(org.render()).find(n=>n.type==='input').props.onInput({target:{value:'新目录'}});await tick();
  visit(org.render()).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await tick();
  visit(org.render()).find(n=>n.type==='button'&&n.children==='确认新建').props.onClick();
  assert.equal(org.render(),null,'create-folder dialog closes immediately on confirm');
  await tick();await tick();
  assert.deepEqual(events.at(-1),['文件夹已创建。','success']);assert.equal(org.render(),null);

  // 4) move-set closes immediately on choosing destination and clears review state on full success.
  org.moveSelected([{kind:'file',row},{kind:'folder',path:'子目录'}],{});await tick();
  nodes=visit(org.render());
  nodes.find(n=>n.type==='button'&&Array.isArray(n.children)&&n.children.some(c=>c?.children==='目录')).props.onClick();
  await tick();nodes=visit(org.render());
  nodes.find(n=>n.type==='button'&&n.children==='移动到此处').props.onClick();
  assert.equal(org.render(),null,'batch move dialog closes immediately on submit');
  await tick();await tick();await tick();
  assert.deepEqual(events.at(-1),['已移动 2 项。','success']);
  assert.equal(org.render(),null);
  assert.equal(org.header('',true,true).filter(Boolean).length,1,'successful batch move leaves no stale review button');

  // A rejected simulated rename must also remove the waiting capsule.
  org.fileButtons(row)[0].props.onClick({currentTarget:opener});await tick();
  visit(org.render()).find(n=>n.type==='input').props.onInput({target:{value:'冲突名称.pdf'}});await tick();
  visit(org.render()).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await tick();
  visit(org.render()).find(n=>n.type==='button'&&n.children==='确认重命名').props.onClick();
  assert.equal(org.render(),null);
  assert.deepEqual(events.at(-1),['正在重命名文件…','info']);
  replyRename(false);await tick();
  assert.equal(events.at(-1)[1],'error');assert.match(events.at(-1)[0],/冲突/);
  assert.equal(progressEvents.filter(e=>e[1]==='正在重命名文件…').length,2);
});
