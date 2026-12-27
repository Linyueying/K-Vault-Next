// @ts-check
// Explicitly opened, short-lived administrative panels. No storage, logging, implicit mutations or retries.
import {fileStorageIds} from './files2-controller.mjs';
import {createDeploymentVersion} from '../admin-deployment-version.js';
import {connectionReport,airdropReport,usageReport,migrationDiagnostics,matchLocalMigrationKey} from './settings-reports.mjs';
export const PANELS={
  storage:[['usage','用量与配额']],
  security:[['passkeys','通行密钥'],['devices','登录设备'],['airdrop','隔空投送记录']],
  services:[['tokens','API Token'],['webdav','WebDAV 凭据与挂载'],['connections','连接状态检测']],
  site:[['show','影像展作品']],
  maintenance:[['database','数据库维护'],['version','部署版本']],
};
// Same-session handoff; no filenames or object locators in page URL or browser storage.
export const SHOW_REVIEW_LIMIT=24;
const exhibits=new WeakMap();
const cleanText=(v,n)=>typeof v==='string' && v.length<=n && !/[\x00-\x1f\x7f]/u.test(v);
const uint=v=>Number.isSafeInteger(v)&&v>=0;
export function publicationFromRow(row){
  const m=row?.metadata;
  if(!uint(row?.showVersion)||!cleanText(row?.id,1024)||!row.id||!cleanText(row.name,512)||!row.name||!m||
     !['image','video'].includes(m.fileType)||!cleanText(m.fileName,1024)||!m.fileName||!cleanText(m.folderPath,1024)||
     !uint(m.TimeStamp)||!uint(m.fileSize)||!m.fileSize||m.trashedAt||m.folderMarker||m.sharePasswordHash||m.sharePasswordSalt||
     Number(m.shareExpiresAt)>0||!(m.shareMaxDownloads==null||m.shareMaxDownloads===''||m.shareMaxDownloads===0||
       typeof m.shareMaxDownloads==='string'&&/^0+$/.test(m.shareMaxDownloads.trim()))||
     !['none','white','whitelist'].includes(String(m.ListType||'').toLowerCase())||/\.svgz?$/i.test(row.name)||
     /\.svgz?$/i.test(m.fileName)||/svg/i.test(m.mime||m.mimeType||''))return null;
  return {key:row.name,kind:m.fileType,match:{id:row.id,fileName:m.fileName,folder:m.folderPath,at:m.TimeStamp,size:m.fileSize,version:row.showVersion}};
}
const clearExhibit=ws=>{const hold=exhibits.get(ws);if(hold){exhibits.delete(ws);hold.off?.();}};
export function handoffPublication(ws,row,current,watch=globalThis.Vue?.watch){
  return handoffPublications(ws,[row],current,watch);
}
/** Stage only live, source-checked candidates from the current Files view; never publish or retain them in history.
 * @param {any} ws @param {any[]} rows @param {(row:any)=>boolean} current @param {Function} [watch] @returns {boolean} */
export function handoffPublications(ws,rows,current,watch=globalThis.Vue?.watch){
  if(ws.auth.status!=='admin'||ws.auth.checking||ws.route.section!=='files'||!Array.isArray(rows)||
    !rows.length||rows.length>SHOW_REVIEW_LIMIT||!rows.every(row=>current(row)))return false;
  const entries=rows.map(publicationFromRow);
  if(entries.some(x=>!x)||new Set(entries.map(x=>x.key)).size!==entries.length)return false;
  const target=entries.length===1?entries[0]:{entries};
  clearExhibit(ws);
  const epoch=ws.auth.epoch,held={epoch,target};exhibits.set(ws,held);
  held.off=watch?.(()=>[ws.auth.epoch,ws.auth.status],()=>{if(ws.auth.epoch!==epoch||ws.auth.status!=='admin')clearExhibit(ws);},{flush:'sync'});
  ws.navigate('settings',{group:'site'});if(ws.route.section!=='settings'||ws.route.group!=='site'){clearExhibit(ws);return false;}return true;
}
export function takePublication(ws){
  const h=exhibits.get(ws);clearExhibit(ws);return h&&h.epoch===ws.auth.epoch&&ws.auth.status==='admin'&&ws.route.section==='settings'&&ws.route.group==='site'?h.target:null;
}
const SCOPE={upload:'上传',read:'读取',delete:'删除',paste:'文本粘贴',share:'分享'};
export {SCOPE};
const storages=fileStorageIds;
export const TOKEN_STORAGES=storages;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const tokenId=/^[a-zA-Z0-9_-]{6,128}$/;
const passkeyId=/^[a-zA-Z0-9_-]{1,1366}$/;
const STATUS=['ready','checking','idle','review','kv','unavailable','binding_mismatch','unknown','unsupported','unbound','missing'];
const valid=(condition)=>{if(!condition) throw Error('INVALID');};
const aborted=()=>new DOMException('Cancelled','AbortError');
const copy=x=>JSON.parse(JSON.stringify(x));
const stamp=x=>typeof x==='number' && Number.isFinite(x) && x>=0 ? x : null;
export const availableDatabaseActions=d=>{
  if(!d || d.busy) return [];
  if(['idle','review'].includes(d.phase)) return ['start'];
  if(d.phase==='checking') return d.canPause?['continue','pause']:['continue'];
  if(d.phase==='ready') {
    if(d.cleanup==='done') return d.retained>0?['cleanup_restart']:[];
    if(['idle','running','paused'].includes(d.cleanup)) return ['cleanup'];
  }
  return [];
};
const databaseView=d=>{
  valid(d && typeof d.phase==='string');
  return {...migrationDiagnostics(d),phase:STATUS.includes(d.phase)?d.phase:'unknown',busy:d.busy===true,canPause:d.canPause===true,
    canConfigure:d.canConfigureLegacyWrite===true && ['idle','review'].includes(d.phase) && d.busy!==true,scanned:stamp(d.scanned),imported:stamp(d.imported),
    cleanup:typeof d.cleanup?.phase==='string'?d.cleanup.phase:'',retained:stamp(d.cleanup?.retained),retryAfter:stamp(d.retryAfter)};
};
const showID=id=>Number.isSafeInteger(id)&&id>0;
function showPage(d,before) {
  valid(Array.isArray(d?.items)&&d.items.length<=12);
  let prev=before??Infinity;
  const rows=d.items.map(r=>{
    valid(showID(r?.id)&&r.id<prev&&[null,'image','video'].includes(r.kind));prev=r.id;
    const text=(x,max)=>typeof x==='string'?Array.from(x).slice(0,max).join(''):'';
    const customTitle=text(r.customTitle,120),name=r.kind && r.fileName!==r.fileKey?text(r.fileName,512):'';
    // For deleted/protected media the backend may fall back to a storage key as the file name or title.
    // Never retain that fallback, src, the raw fileKey or directory/provider locators.
    const sourcePending=r.kind===null&&r.sourcePending===true,c=r.candidate;
    const candidate=sourcePending&&cleanText(c?.fileName,1024)&&c.fileName&&cleanText(c.folder,1024)&&
      uint(c.size)&&c.size>0&&uint(c.at)&&typeof c.stamp==='string'&&/^[a-f0-9]{64}$/.test(c.stamp)?
      {fileName:c.fileName,folder:c.folder,size:c.size,at:c.at,stamp:c.stamp}:null;
    return {id:r.id,kind:r.kind,title:customTitle||name||'未命名作品',customTitle,caption:text(r.caption,800),tag:text(r.tag,40),
      at:stamp(r.publishedAt),sourcePending,candidate};
  });
  valid(d.next===null || (showID(d.next)&&rows.length>0&&d.next===prev));return {rows,next:d.next};
}
function showPatch(p){
  const text=(v,n)=>{valid(typeof v==='string'&&Array.from(v.trim()).length<=n&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(v));return v.trim();};
  const title=text(p.title,120),caption=text(p.caption,800),tag=text(p.tag,40);
  const normal=Array.from(tag.normalize('NFKC').trim().replace(/^#+/,'').replace(/\s+/gu,' ').trim()).slice(0,40).join('');
  return {title,caption,tag:normal};
}
function tokenView(data) {
  valid(data?.success===true && typeof data.stepUpRequired==='boolean' && Array.isArray(data.tokens) && Array.isArray(data.scopes));
  return {needsProof:data.stepUpRequired,scopes:data.scopes.filter(s=>Object.hasOwn(SCOPE,s)),rows:data.tokens.map(t=>{
    valid(tokenId.test(t?.id) && typeof t.enabled==='boolean' && Array.isArray(t.scopes));
    const p=t.policies||{},unknown=Object.keys(p).filter(k=>!['allowedStorages','folderPrefix','maxFileSize'].includes(k));
    return {id:t.id,name:String(t.name||'').slice(0,120),enabled:t.enabled,scopes:[...t.scopes],expiresAt:stamp(t.expiresAt),
      createdAt:stamp(t.createdAt),lastUsedAt:stamp(t.lastUsedAt),quota:stamp(t.usageCount),
      policies:{allowedStorages:Array.isArray(p.allowedStorages)?p.allowedStorages.filter(x=>storages.includes(x)):[],
        folderPrefix:typeof p.folderPrefix==='string'?p.folderPrefix:'',maxFileSize:stamp(p.maxFileSize)||0},extraPolicies:unknown.length>0};
  })};
}
function authView(panel,data) {
  if(panel==='passkeys') {
    valid(data?.success===true && Array.isArray(data.credentials));
    return {rows:data.credentials.map(c=>{valid(passkeyId.test(c?.id));return {id:c.id,label:String(c.label||'未命名'),createdAt:stamp(c.createdAt)};})};
  }
  valid(Array.isArray(data?.sessions));return {rows:data.sessions.map(s=>{valid(uuid.test(s?.id) && typeof s.current==='boolean');
    return {id:s.id,current:s.current,agent:String(s.userAgent||'未标识的设备').slice(0,200),lastSeen:stamp(s.lastSeenAt)};
  })};
}
function davView(settings,mount) {
  const d=settings?.webdav;valid(d && typeof d.username==='string' && typeof d.hasPassword==='boolean' &&
    typeof d.enabled==='boolean' && typeof d.readOnly==='boolean' && typeof d.backend==='string');
  valid(['library','ready','unsupported','missing'].includes(mount?.status) && typeof mount.rootPath==='string' && Array.isArray(mount.folders));
  return {credentials:{username:d.username,hasPassword:d.hasPassword,enabled:d.enabled,readOnly:d.readOnly,backend:d.backend},canSave:settings.hasKvBinding===true,
    mount:{status:mount.status,root:mount.rootPath,folders:mount.folders.filter(p=>typeof p==='string' && p.length<=2048)}};
}
const tokenForm = row => ({
  name:row?.name||'',scopes:row?[...row.scopes]:['upload','read'],enabled:row?.enabled??true,days:'',
  allowed:row?[...row.policies.allowedStorages]:[],folder:row?.policies.folderPrefix||'',
  maxMiB:row?.policies.maxFileSize ? row.policies.maxFileSize/1048576 : '',
});
export {tokenForm};
function tokenPatch(row,draft,scopes) {
  const form=copy(draft),changes={};
  const name=String(form.name||'').trim();
  valid(name && name.length<=120 && Array.isArray(form.scopes) && form.scopes.length && form.scopes.every(s=>scopes.includes(s)));
  if(!row || name!==row.name)changes.name=name;
  if(!row || JSON.stringify([...row.scopes].sort())!==JSON.stringify([...form.scopes].sort()))changes.scopes=[...new Set(form.scopes)];
  valid(typeof form.enabled==='boolean');if(!row || form.enabled!==row.enabled)changes.enabled=form.enabled;
  if(form.days!=='') {const days=Number(form.days);valid(Number.isInteger(days) && days>=0 && days<=3650);if(days>0)changes.expires_in=days*86400;else if(row)changes.expiresAt=null;}
  const allowed=form.allowed, folder=String(form.folder||'').trim().replace(/^\/+|\/+$/g,''),bytes=form.maxMiB===''?0:Math.round(Number(form.maxMiB)*1048576);
  valid(Array.isArray(allowed)&&allowed.every(s=>storages.includes(s))&&folder.length<=1024&&Number.isSafeInteger(bytes)&&bytes>=0&&(!folder || !folder.split('/').some(s=>!s||s==='.'||s==='..')));
  const policyChanged=!row || JSON.stringify([...allowed].sort())!==JSON.stringify([...row.policies.allowedStorages].sort()) ||
    folder!==row.policies.folderPrefix || bytes!==row.policies.maxFileSize;
  if(policyChanged) {
    // Policies are replaced atomically by the API. Unknown restrictions must never be dropped.
    valid(!row?.extraPolicies);
    const p={};if(allowed.length)p.allowedStorages=[...allowed];if(folder)p.folderPrefix=folder;if(bytes)p.maxFileSize=bytes;
    if(row || Object.keys(p).length)changes.policies=Object.keys(p).length?p:null;
  }
  valid(Object.keys(changes).length);return changes;
}
export const DB_SERIES_LIMIT=12;
function waitForBatch(ms,signal){
  if(signal.aborted)return;
  return new Promise(resolve=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};
    const timer=setTimeout(done,ms);signal.addEventListener('abort',done,{once:true});});
}
export function databaseSeriesKind(d){
  if(!d || d.busy)return '';
  if(d.phase==='checking'&&Number.isSafeInteger(d.scanned)&&Number.isSafeInteger(d.imported))return 'continue-series';
  // Starting or restarting destructive cleanup always remains a separate, manual operation.
  return d.phase==='ready' && d.readyAt>0 && d.cleanup==='running' && Number.isSafeInteger(d.deleted)&&Number.isSafeInteger(d.retained)?'cleanup-series':'';
}
const messages={VALID:'请检查输入与当前服务器状态。',READ:'无法读取此项。未执行写入。',
  SAVE:'更改结果未确认。请重新读取核对，勿重复提交。'};
/** Dependencies are the existing verified workspace fetch, existing passkey step-up and local vendored WebAuthn. */
export function createAdvancedSettings(ws,group,{reactive=x=>x,passkey=()=>globalThis.KVaultPasskey,
  webauthn=()=>globalThis.SimpleWebAuthnBrowser,visible=/** @returns {boolean} */ ()=>true,waitBetween=waitForBatch,onSettingsChanged=/** @type {(group: 'webdav'|'storage', receipt: unknown) => void} */ (()=>{})}={}) {
  const originEpoch=ws.auth.epoch;
  const s=reactive({publishResults:[],publishing:false,series:null,locatorResult:'',panel:'',busy:false,loaded:false,data:null,review:'',message:'',issued:'',failed:false});
  let days=7,revision=0,transport=new AbortController(),pending=null,ownDialog=false,dead=false,viewSerial=0;
  let showBefore=null,showPast=[],seriesJob=null,publication=null,publishJob=null;
  const current=(rev)=>!dead && rev===revision && ws.auth.epoch===originEpoch && ws.auth.status==='admin' && ws.route.section==='settings' && ws.route.group===group;
  const assertActive=rev=>{if(!current(rev) || ws.auth.checking) throw aborted();};
  function close() {
    stopPublication();stopSeries();seriesJob=null;revision++;viewSerial++;transport.abort();transport=new AbortController();
    if(ownDialog){passkey()?.cancelStepUp?.();webauthn()?.WebAuthnAbortService?.cancelCeremony?.();ownDialog=false;}
    pending=null;publication=null;showBefore=null;showPast=[];Object.assign(s,{publishResults:[],publishing:false,series:null,locatorResult:'',panel:'',busy:false,loaded:false,data:null,review:'',message:'',issued:'',failed:false});
  }
  function conceal() {stopPublication();stopSeries();if(publication){publication=null;s.loaded=false;s.message='未提交的公开操作已取消；请重新从文件选择。';}s.locatorResult='';s.issued='';s.review='';pending=null;viewSerial++;if(ownDialog){passkey()?.cancelStepUp?.();}}
  async function json(rev,path,method='GET',body,extra={}) {
    assertActive(rev);
    const r=await ws.verifiedFetch(path,{method,signal:transport.signal,cache:'no-store',
      headers:{Accept:'application/json',...(body===undefined?{}:{'Content-Type':'application/json'}),...extra},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    if(!current(rev))throw aborted();
    if(!r.ok){const err=/** @type {Error & {status?:number}} */ (Error('HTTP'));err.status=r.status;throw err;}
    const data=await r.json();if(!current(rev))throw aborted();return data;
  }
  function settledError(err,write) {
    if(err.name==='AbortError') return write?'操作已停止；已发出请求的结果需重新读取核对，未自动重试。':'操作已取消，未自动重试。';
    if(err.message==='INVALID')return messages.VALID;
    if(err.status===403)return '站点拒绝了此操作，请检查权限或重新完成二次认证。';
    if(err.status===409)return '状态已经变化，请重新读取后再选择。';
    if(err.status===400)return '服务器拒绝了提交的参数。';
    if(err.status===429)return '请求过于频繁，请稍后重试。';
    return write?messages.SAVE:messages.READ;
  }
  function stopSeries(){
    if(seriesJob){seriesJob.abort();if(s.series)s.series.stopped=true;}
  }
  async function runSeries(rev,kind){
    const operation=kind==='continue-series'?'continue':'cleanup',path='/api/admin/d1-upgrade';
    const job=seriesJob=new AbortController(), canAct=()=>!job.signal.aborted&&current(rev)&&!ws.auth.checking&&visible();
    let replies=0,old=s.data;
    const finish=(msg,failed=false)=>({feedback:msg+' 已收到 '+replies+' 次批次回执。',skipRefresh:true,failed});
    const status=view=>{if(current(rev))s.data={...s.data,...view};};
    s.series={kind,done:0,stopped:false};
    try{
      for(let page=0;page<DB_SERIES_LIMIT;page++){
        if(!canAct())return finish('已停止后续请求。停止本机续跑不会解除服务端维护状态。');
        let fresh;
        try{fresh=databaseView(await json(rev,path));}catch{return finish('未能核对服务状态，本批未提交。请重新读取。',true);}
        if(!canAct())return finish('已停止后续请求，本批未提交。');
        status(fresh);
        if(databaseSeriesKind(fresh)!==kind || fresh.readyAt!==old.readyAt ||
           (operation==='continue'&&fresh.scanned!==null&&old.scanned!==null&&fresh.scanned<old.scanned) ||
           (operation==='cleanup'&&fresh.deleted!==null&&old.deleted!==null&&fresh.deleted<old.deleted))
          return finish('服务状态已变化，本批未提交。');
        let view;
        try{view=databaseView(await json(rev,path,'POST',{action:operation}));}catch{throw Error('NO_RECEIPT');}
        if(!current(rev))throw aborted();
        // A busy/ambiguous response is not an acknowledgement to replay the operation.
        if(view.busy || (operation==='continue'? (!['checking','ready','review'].includes(view.phase) || (view.phase==='ready'?!view.readyAt:
           !Number.isSafeInteger(view.scanned)||!Number.isSafeInteger(view.imported))):
           view.phase!=='ready'||view.readyAt!==fresh.readyAt||!['running','paused','done'].includes(view.cleanup)||
           !Number.isSafeInteger(view.deleted)||!Number.isSafeInteger(view.retained)))throw Error('NO_RECEIPT');
        replies++;status(view);if(s.series)s.series.done=replies;
        if(!canAct())return finish('已停止后续请求。在途批次已收到回执。');
        if(databaseSeriesKind(view)!==kind)return finish('本轮已停止，请查看服务端状态。');
        if(replies===DB_SERIES_LIMIT)return finish('已到本次确认的批次上限。如需继续，请再次确认。');
        const gap=Math.max(750,view.retryAfter||0);if(gap>60000)return finish('服务端要求较长等待，已停止；请稍后重新读取。');
        old=view;await waitBetween(gap,job.signal);
      }
    }finally{if(seriesJob===job){seriesJob=null;if(current(rev))s.series=null;}}
  }
  async function matchLocator(key){
    const rev=revision,data=s.data,serial=viewSerial;
    if(s.panel!=='database'||s.busy||!data?.codes?.length||!current(rev)||ws.auth.checking||!visible())return;
    const note=await matchLocalMigrationKey(key,data.codes);
    if(current(rev)&&!ws.auth.checking&&visible()&&serial===viewSerial&&s.data===data)s.locatorResult=note;
  }
  async function readShow(rev,before){
    return showPage(await json(rev,'/api/manage/show'+(before===null?'':'?before='+before)),before);
  }
  async function pageShow(direction){
    if(s.panel!=='show'||!s.loaded||s.busy||s.review||!current(revision)||ws.auth.checking)return;
    if(direction==='next'?!showID(s.data.next):direction!=='back'||!showPast.length)return;
    const before=direction==='next'?s.data.next:showPast.at(-1),rev=revision;
    s.busy=true;s.message='';s.failed=false;
    try{
      const part=await readShow(rev,before);assertActive(rev);
      if(direction==='next')showPast.push(showBefore);else showPast.pop();
      showBefore=before;s.data={...part,canBack:showPast.length>0};
    }catch(e){if(current(rev)){s.failed=true;s.message=settledError(e,false);}}
    finally{if(current(rev))s.busy=false;}
  }
  async function dataFor(rev,panel) {
    if(panel==='passkeys'){valid(ws.auth.session?.auth?.passkeyAvailable===true);return authView(panel,await json(rev,'/api/auth/passkey'));}
    if(panel==='devices')return authView(panel,await json(rev,'/api/auth/sessions'));
    if(panel==='connections')return {rows:null}; // The legacy status GET actively probes providers. Never run it on navigation.
    if(panel==='tokens')return tokenView(await json(rev,'/api/admin/tokens'));
    if(panel==='webdav')return davView(...await Promise.all([json(rev,'/api/manage/settings'),json(rev,'/api/manage/webdav-root')]));
    if(panel==='database'){
      // The upgrade endpoint remains available before cutover, while ordinary
      // settings are deliberately blocked. Only the legacy-write editor needs
      // those settings, and only when the fresh diagnostic permits an edit.
      const d=databaseView(await json(rev,'/api/admin/d1-upgrade'));
      const cfg=d.canConfigure?await json(rev,'/api/manage/settings').catch(()=>null):null;
      return {...d,dual:cfg?.storage?.writeKvLegacy,dualSource:cfg?.storage?.source==='kv'?'kv':'env',kv:cfg?.hasKvBinding===true,d1:cfg?.hasD1Binding===true};
    }
    if(panel==='show')return {...await readShow(rev,showBefore),canBack:showPast.length>0};
    if(panel==='usage')return usageReport(await json(rev,'/api/manage/usage'));
    if(panel==='airdrop')return airdropReport(await json(rev,'/api/manage/airdrop-stats?days='+days));
    if(panel==='version'){
      const version=createDeploymentVersion({reactive:x=>x,read:()=>json(rev,'/api/manage/version'),now:Date.now});
      await version.load(true);valid(!version.state.failed && version.state.report);
      return {message:version.message,channel:version.channel,commit:version.state.report.current?.commit||'',upstream:version.state.report.upstream?.commit||'',checkedAt:stamp(version.state.report.checkedAt),compare:version.compareLink};
    }
    throw Error('INVALID');
  }
  async function open(panel,{range=7}={}) {
    close();days=[1,7,30].includes(range)?range:7;
    if(!current(revision) || !PANELS[group]?.some(([key])=>key===panel))return;
    const rev=revision;s.panel=panel;s.busy=true;
    try {const data=await dataFor(rev,panel);if(current(rev)){s.data=data;s.loaded=true;}}
    catch(e){if(current(rev)){s.failed=true;s.message=settledError(e,false);}}
    finally{if(current(rev))s.busy=false;}
  }
  function openPublication(target){
    close();if(group!=='site'||!current(revision)||ws.auth.checking||!visible())return;
    const entries=target?.entries??[target];
    if(!Array.isArray(entries)||entries.length<1||entries.length>SHOW_REVIEW_LIMIT||
      !entries.every(x=>x?.match&&['image','video'].includes(x.kind)))return;
    publication=copy(entries.length===1?entries[0]:{entries});s.panel='publication';
    const display=x=>({name:x.match.fileName,folder:x.match.folder,kind:x.kind,size:x.match.size,at:x.match.at});
    s.data=entries.length===1?display(entries[0]):{items:entries.map(display)};s.loaded=true;
  }
  function stopPublication(){if(publishJob)publishJob.stop=true;}
  async function publishBatch(rev,entries,patches){
    const job=publishJob={stop:false};s.publishing=true;
    // Display only the exact filenames/folders the administrator saw, never database IDs, keys or raw errors.
    s.publishResults=entries.map(x=>({name:x.match.fileName,folder:x.match.folder,state:'waiting'}));
    const confirmed=['added','existing'];
    try{
      for(let i=0;i<entries.length;i++){
        if(job.stop||!visible()||!current(rev)||ws.auth.checking)break;
        const x=entries[i],p=patches[i],r=s.publishResults[i];r.state='sending';
        try{
          const d=await json(rev,'/api/manage/show','POST',{action:'publish-indexed',entries:[{key:x.key,title:p.title}],tag:p.tag,ifMatch:x.match});
          if(d?.rejected!==0||!((d.added===1&&d.existing===0)||(d.added===0&&d.existing===1)))throw Error('NO_RECEIPT');
          r.state=d.added?'added':'existing';
        }catch(e){r.state=e.status===409?'changed':[400,401,403].includes(e.status)?'denied':'uncertain';break;}
      }
      if(!current(rev))throw aborted();
      for(const row of s.publishResults)if(row.state==='waiting')row.state='unattempted';
      const complete=s.publishResults.filter(r=>confirmed.includes(r.state)).length,untried=s.publishResults.filter(r=>r.state==='unattempted').length;
      return {feedback:'已核对回执 '+complete+' / '+entries.length+' 项，未提交 '+untried+' 项。'+(complete===entries.length?'已存在的作品未被覆盖。':'已停止后续发布；请查看逐项结果，回执不明项须先到作品清单核对。'),
        failed:s.publishResults.some(r=>['changed','denied','uncertain'].includes(r.state)),skipRefresh:true,finished:true};
    }finally{if(publishJob===job){publishJob=null;if(current(rev))s.publishing=false;}}
  }
  async function step(rev,target) {
    assertActive(rev);
    const api=passkey();valid(api?.header==='X-KVault-Step-Up' && typeof api.stepUp==='function');
    ownDialog=true;
    try{const grant=await api.stepUp(target);assertActive(rev);valid(typeof grant==='string' && grant);return {[api.header]:grant};}
    finally {if(current(rev))ownDialog=false;}
  }
  const row=id=>s.data?.rows?.find(r=>r.id===id);
  function proof(rev,target,force=false) {return force || s.data.needsProof || ws.auth.session?.auth?.passkeyAvailable===true ? step(rev,'api-token:'+target):{};}
  function build(kind,params,rev) {
    if(s.panel==='connections'){
      valid(kind==='probe'&&visible());const serial=viewSerial;
      return {desc:'将连接本部署已配置的存储服务并消耗少量请求；原状态接口也可能触发已过期 Telegram 上传任务的例行清理。仅查看用量无需运行此检测。',run:async()=>{
        assertActive(rev);valid(visible()&&serial===viewSerial);
        const rows=connectionReport(await json(rev,'/api/status'));
        if(serial!==viewSerial||!visible())return {feedback:'已离开检测页，未保留结果。',skipRefresh:true};
        s.data={rows};return {toast:'连接检测完成。',skipRefresh:true};
      }};
    }
    if(s.panel==='tokens'){
      const id=params.id||'',r=id?row(id):null,base='/api/admin/tokens';
      valid(['new','edit','toggle','rotate','delete'].includes(kind) && (kind==='new' ? !id : r && tokenId.test(id)));
      const action={new:'create',edit:'update',toggle:'update',rotate:'rotate',delete:'delete'}[kind];
      const patch=['new','edit'].includes(kind)?tokenPatch(r,params.draft,s.data.scopes):kind==='toggle'?{enabled:!r.enabled}:undefined;
      const desc=kind==='new'?'创建 API Token（密钥只显示一次）':kind==='edit'?'更新 Token 的已更改权限、限制或名称':
        kind==='rotate'?'轮换密钥：旧密钥立即失效':kind==='delete'?'永久删除 Token：现有调用会立即失效':(r.enabled?'停用':'启用')+' Token';
      const summary=['new','edit'].includes(kind) ? ' · '+params.draft.name+' · 权限：'+params.draft.scopes.map(k=>SCOPE[k]).join('、')+
        ' · 有效期：'+(params.draft.days===''?(r?'保持不变':'永久'):Number(params.draft.days)===0?'永久':params.draft.days+' 天')+
        ' · 节点：'+(params.draft.allowed.join('、')||'不限')+' · 目录：'+(params.draft.folder||'不限')+
        ' · 每文件上限：'+(params.draft.maxMiB?params.draft.maxMiB+' MiB':'不限') : r?' · '+r.name+'（'+r.id+'）':'';
      return {desc:desc+summary,run:async()=>{
        const target=action+(id?':'+id:'');
        let freshProof=false;
        if(kind==='edit' && (Object.hasOwn(patch,'policies') || Object.hasOwn(patch,'scopes'))) {
          // The legacy API replaces policies as a unit and has no ETag. Refuse a visibly stale edit rather than drop constraints.
          const fresh=tokenView(await json(rev,'/api/admin/tokens')),live=fresh.rows.find(x=>x.id===id);
          valid(live && (!Object.hasOwn(patch,'policies') || (!live.extraPolicies && JSON.stringify(live.policies)===JSON.stringify(r.policies))) &&
            (!Object.hasOwn(patch,'scopes') || JSON.stringify([...live.scopes].sort())===JSON.stringify([...r.scopes].sort())));
          freshProof=fresh.needsProof;
        }
        const headers=await proof(rev,target,freshProof);assertActive(rev);
        const data=await json(rev,base+(id?'/'+encodeURIComponent(id):'')+(kind==='rotate'?'/rotate':''),
          ['new','rotate'].includes(kind)?'POST':kind==='delete'?'DELETE':'PATCH',patch,headers);
        valid(data.success===true);
        if(['new','rotate'].includes(kind)) {valid(typeof data.token==='string' && typeof data.tokenInfo?.id==='string' && tokenId.test(data.tokenInfo.id) &&
          (!id || data.tokenInfo.id===id) && data.token.startsWith('kvault_'+data.tokenInfo.id+'_') && /^[A-Za-z0-9]{40}$/.test(data.token.slice(('kvault_'+data.tokenInfo.id+'_').length)));return {issued:data.token};}
        valid(kind==='delete'?data.deleted===true:data.token?.id===id);
      }};
    }
    if(s.panel==='devices'){
      const id=params.id;
      valid(kind==='revoke' && (id==='others'?s.data.rows.some(x=>!x.current):uuid.test(id) && row(id)?.current===false));
      return {desc:id==='others'?'退出所有其他设备（不影响当前会话）':'退出选中的登录设备',run:async()=>{
        const headers=await step(rev,'session:revoke:'+id);
        const d=await json(rev,'/api/auth/sessions?'+(id==='others'?'scope=others':'id='+encodeURIComponent(id)),'DELETE',undefined,headers);
        valid(Number.isInteger(d.revoked) && d.revoked>=0);
      }};
    }
    if(s.panel==='passkeys') {
      valid(ws.auth.session?.auth?.passkeyAvailable===true);
      if(kind==='add'){
        const label=String(params.label||'').trim();valid(label && label.length<=80 && passkey()?.supported?.() && webauthn()?.startRegistration);
        return {desc:'为当前账户添加通行密钥 · '+label,run:async()=>{
          const headers=await step(rev,'passkey:add');
          const data=await json(rev,'/api/auth/passkey','POST',{action:'register-options'},headers);
          valid(data.success===true && data.options && data.transaction);assertActive(rev);
          ownDialog=true;
          let response;try{response=await webauthn().startRegistration({optionsJSON:data.options});}finally{if(current(rev))ownDialog=false;}
          assertActive(rev);const done=await json(rev,'/api/auth/passkey','POST',{action:'register-verify',transaction:data.transaction,response,label});
          valid(done.success===true);
        }};
      }
      const {id}=params;valid(kind==='revoke' && passkeyId.test(id) && row(id));
      return {desc:'撤销「'+row(id).label+'」并退出使用此通行密钥登录的会话',run:async()=>{
        const headers=await step(rev,'passkey:revoke:'+id);
        const done=await json(rev,'/api/auth/passkey','POST',{action:'revoke',id},headers);valid(done.success===true && typeof done.signedOut==='boolean');
        if(done.signedOut){await ws.verify();return {signedOut:true};}
      }};
    }
    if(s.panel==='webdav') {
      if(kind==='mount'){
        const path=params.path,m=s.data.mount;
        valid(typeof path==='string' && m.status!=='unsupported' && (path===''||m.folders.includes(path)) && (m.status==='missing' || path!==m.root));
        return {desc:'切换全部 WebDAV 客户端的挂载到 '+(path||'文件库根目录')+'，请先暂停备份任务',run:async()=>{
          const d=await json(rev,'/api/manage/webdav-root','PUT',{rootPath:path});
          valid(['library','ready'].includes(d.status) && d.rootPath===path);
        }};
      }
      valid(kind==='credentials'&&s.data.canSave);const d=s.data.credentials,patch={};
      const username=String(params.username||'').trim(),password=String(params.password||''),backend=params.backend;
      valid(username.length<=64 && (!username || /^[A-Za-z0-9._@-]+$/.test(username)) && (!d.enabled || !!username) &&
        (!password || (password.length>=6 && password.length<=128)) && storages.filter(x=>x!=='webdav').includes(backend));
      if(d.username!==username)patch.username=username;if(password)patch.password=password;if(d.backend!==backend)patch.backend=backend;
      valid(Object.keys(patch).length);
      return {desc:'更新 WebDAV '+[patch.username!==undefined?'账号':null,patch.password?'密码（不回显）':null,patch.backend?'存储节点':null].filter(Boolean).join('、'),run:async()=>{
        const data=await json(rev,'/api/manage/settings','POST',{webdav:patch});valid(data.success===true &&
          (patch.username===undefined || data.webdav?.username===patch.username) && (!patch.password||data.webdav?.hasPassword===true) &&
          (!patch.backend || data.webdav?.backend===patch.backend));onSettingsChanged('webdav',data);
      }};
    }
    if(s.panel==='publication'){
      const selected=publication;valid(kind==='publish'&&selected&&visible());
      if(selected.entries){
        const entries=selected.entries;
        valid(Array.isArray(params.items)&&params.items.length===entries.length&&params.items.every(p=>p?.approved===true));
        const patches=params.items.map(p=>showPatch({title:p.title,caption:'',tag:params.tag}));
        return {desc:'将按清单顺序公开 '+entries.length+' 个文件，公开标签：'+(patches[0].tag||'无')+'。无需登录即可看到原文件名和媒体；可能被保存或转发，撤下不能收回副本。遇到变化或不明回执会停止后续发布。',run:async()=>{
          assertActive(rev);valid(visible()&&publication===selected);publication=null;
          return publishBatch(rev,entries,patches);
        }};
      }
      const patch=showPatch({title:params.title,tag:params.tag,caption:''}),m=selected.match;
      const desc='公开文件「'+m.fileName+'」，来源：'+(m.folder||'根目录')+'，公开标题：'+(patch.title||'沿用文件名称')+
        '，标签：'+(patch.tag||'无')+'。任何能访问本站影像展的人无需登录即可看到媒体和原文件名，也可能保存或转发；撤下不能收回副本。';
      return {desc,run:async()=>{
        assertActive(rev);valid(visible()&&publication===selected);publication=null;
        const d=await json(rev,'/api/manage/show','POST',{action:'publish-indexed',entries:[{key:selected.key,title:patch.title}],tag:patch.tag,ifMatch:m});
        if(d?.rejected!==0||!((d.added===1&&d.existing===0)||(d.added===0&&d.existing===1)))throw Error('NO_RECEIPT');
        return d.added?{toast:'作品已发布。',skipRefresh:true,finished:true}:{feedback:'这项作品已在影像展中，本次没有修改原作品。',skipRefresh:true,finished:true};
      }};
    }
    if(s.panel==='show'){
      const {id}=params,r=row(id);
      if(kind==='confirm-source'){
        valid(showID(id)&&r?.sourcePending&&r.candidate&&visible());
        const c=r.candidate;
        const desc='重新公开当前文件「'+c.fileName+'」，来源：'+(c.folder||'根目录')+'，大小：'+c.size+' 字节，上传时间：'+
          new Date(c.at).toLocaleString()+'。无法确认它是否为原作品。保留标题「'+(r.customTitle||'沿用文件名称')+
          '」、说明「'+(r.caption||'无')+'」和标签「'+(r.tag||'无')+'」。任何访客均可查看、保存或转发该文件及原文件名。';
        return {desc,publishes:true,run:async()=>{
          assertActive(rev);valid(visible());
          const d=await json(rev,'/api/manage/show','POST',{action:kind,id,stamp:c.stamp});
          if(d?.ok!==true||d.id!==id)throw Error('NO_RECEIPT');
        }};
      }
      valid(showID(id)&&r&&['edit','remove'].includes(kind)&&(kind==='remove'||r.kind||r.sourcePending));
      const patch=kind==='edit'?showPatch(params):null;
      valid(!patch || patch.title!==r.customTitle || patch.caption!==r.caption || patch.tag!==r.tag);
      const desc=kind==='remove'?'从公开影像展撤下「'+r.title+'」，不删除网盘原文件。':
        (r.sourcePending?'仅编辑文案，不会公开作品「':'修改已展示的作品「')+r.title+'」：标题「'+(patch.title||'沿用文件名称')+'」，标签「'+(patch.tag||'无')+'」，说明 '+Array.from(patch.caption).length+' 字。';
      return {desc,run:async()=>{
        // No optimistic ETag is supported. Catch observable changes before the write; never retry a lost receipt.
        const fresh=(await readShow(rev,id===Number.MAX_SAFE_INTEGER?null:id+1)).rows.find(x=>x.id===id);
        if(!fresh || fresh.kind!==r.kind || fresh.sourcePending!==r.sourcePending || fresh.customTitle!==r.customTitle || fresh.caption!==r.caption || fresh.tag!==r.tag){const e=/** @type {Error & {status?:number}} */ (Error('STALE'));e.status=409;throw e;}
        const action=patch&&r.sourcePending?'edit-pending':kind;
        const d=await json(rev,'/api/manage/show','POST',{action,id,...(patch||{})});
        if(d?.ok!==true || (patch && (d.title!==patch.title || d.caption!==patch.caption || d.tag!==patch.tag)))throw Error('NO_RECEIPT');
      }};
    }
    if(s.panel==='airdrop'){
      valid(kind==='clear' && s.data?.loaded);
      return {desc:'永久清空所有隔空投送历史记录，不限当前所选日期。此操作不可撤销。',run:async()=>{
        const data=await json(rev,'/api/manage/airdrop-stats','DELETE');valid(data.success===true);
      }};
    }
    if(s.panel==='database'){
      if(['continue-series','cleanup-series'].includes(kind)){
        valid(databaseSeriesKind(s.data)===kind&&visible());
        const desc=kind==='continue-series'?'续跑已开始的 D1 迁移，核对通过后 D1 接管；不会转入清理。':'续跑已开始的旧 KV 清理：每批会永久删除服务端确认已由 D1 接管的记录，不能撤销。';
        return {desc:desc+' 本次最多 '+DB_SERIES_LIMIT+' 批，每批前重新读取状态，离开或切到后台即停止后续请求。',run:()=>runSeries(rev,kind)};
      }
      const restore=kind==='dual-default',dual=kind==='dual'||restore,d=s.data;valid(!restore || d.dualSource==='kv');valid(dual? d.canConfigure && !d.busy && d.kv && d.d1 && typeof d.dual==='boolean':availableDatabaseActions(d).includes(kind));
      const desired=!d.dual;
      const desc=restore?'恢复部署时的 KV 双写策略，后续索引写入将按部署配置执行':dual?(desired?'启用':'关闭')+'旧 KV 索引双写':({start:'开始或重新开始迁移。请先等待在途上传完成，迁移期间业务接口会暂停。',continue:'继续下一批迁移',
        pause:'暂停迁移',cleanup:'清理一批已由 D1 接管的旧 KV 记录，删除不可恢复。',cleanup_restart:'重新检查并清理保留的旧 KV 记录，删除不可恢复。'})[kind];
      return {desc,run:async()=>{
        // Re-read immediately before any migration-dependent write. A busy/changed service never grants an override.
        const fresh=databaseView(await json(rev,'/api/admin/d1-upgrade'));
        if(dual){
          valid(fresh.canConfigure && !fresh.busy);
          const cfg=await json(rev,'/api/manage/settings');valid(cfg.hasKvBinding===true && cfg.hasD1Binding===true && cfg.storage?.writeKvLegacy===d.dual);
          valid(!restore || cfg.storage.source==='kv');
          const result=restore?await json(rev,'/api/manage/settings?group=storage','DELETE'):await json(rev,'/api/manage/settings','POST',{storage:{writeKvLegacy:desired}});
          valid(result.success===true && (restore?result.storage?.source==='env':result.storage?.writeKvLegacy===desired));
          onSettingsChanged('storage',result);
        } else {
          valid(fresh.phase===d.phase && availableDatabaseActions(fresh).includes(kind));
          const result=await json(rev,'/api/admin/d1-upgrade','POST',{action:kind});valid(result && typeof result.phase==='string');
          if(result.busy || ['unavailable','binding_mismatch','unknown'].includes(result.phase)) throw Error('NO_RECEIPT');
        }
      }};
    }
    throw Error('INVALID');
  }
  function prepare(kind,params={}) {
    if(!s.loaded || s.busy || !current(revision) || ws.auth.checking)return;
    pending=null;s.review='';s.issued='';s.failed=false;s.message='';
    try{pending=build(kind,params,revision);s.review=pending.desc;}
    catch(e){s.failed=true;s.message=settledError(e,false);}
  }
  function cancel(){pending=null;s.review='';}
  async function commit(){
    if(!pending || !current(revision) || s.busy || ws.auth.checking)return;
    const operation=pending,rev=revision,seen=viewSerial;cancel();s.locatorResult='';s.busy=true;s.message='';s.failed=false;
    try {
      const result=await operation.run();if(!current(rev) || result?.signedOut)return;
      if(result?.issued && seen===viewSerial && visible())s.issued=result.issued;
      if(result?.finished)s.loaded=false;
      if(result?.failed){s.failed=true;s.loaded=false;}
      if(result?.feedback)s.message=result.feedback;
      else if(result?.issued) {
        if(seen===viewSerial&&visible()&&s.issued)ws.feedback?.('密钥已生成。');
      }else if(seen===viewSerial&&visible()){const message=result?.toast||'已收到服务器回执。';s.message=ws.feedback?.(message)??message;}
      if(result?.skipRefresh)return;
      try{const data=await dataFor(rev,s.panel);if(current(rev))s.data=data;}catch{if(current(rev)){s.loaded=false;s.message=[s.message,'列表尚未刷新，请重新读取。'].filter(Boolean).join(' ');}}
    }catch(e){if(current(rev)){s.failed=true;s.message=settledError(e,true);s.loaded=false;}}
    finally{if(current(rev))s.busy=false;}
  }
  return {s,open,openPublication,stopPublication,pageShow,matchLocator,stopSeries,prepare,commit,cancel,close,conceal,
    get confirmLabel(){return s.panel==='publication'||pending?.publishes?'确认公开':'确认操作';},
    dispose(){close();dead=true;}};
}
