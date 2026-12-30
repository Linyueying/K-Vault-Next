// @ts-check
import '../upload-engine.js';
import { bindUrlTask, parseTransferUrls, urlProbeBody } from './transfer-url.mjs';
import { transferObserver } from './transfer-observers.mjs';
import { historyIdentity,historyLimit } from './transfer-history.mjs';
import {transferFolder as validPath,transferEntry,originalRecord,sameOriginal,existingDestination} from './transfer-entry.mjs';

const guestHistory = 'kvault:guest-upload-history:v1';
const modes = ['r2', 'telegram', 's3', 'github', 'huggingface', 'discord'];
const terminal = new Set(['done', 'cancelled', 'failed', 'unknown']);
const stale = () => new DOMException('上传权限已变更', 'AbortError');
/** A scoped response is necessary for public writes. Never substitute admin access on an open site.
 * @param {any} auth @returns {'admin'|'guest'|'open'|null} */
export function uploadRole(auth) {
  const s = auth?.session, a = s?.auth;
  if (auth?.status === 'admin' && s?.role === 'admin' && a?.authRequired === true && a.authenticated === true) return 'admin';
  const b = a?.uploadBootstrap;
  if (s?.canPublicUpload !== true || b?.version !== 1 || b.status !== 200 || b.storage?.guestUpload?.enabled !== true) return null;
  if (auth.status === 'guest' && s.mode === 'guest-upload' && a.authRequired === true && a.authenticated === false) return 'guest';
  return auth.status === 'open' && s.mode === 'open' && a.authRequired === false && a.authenticated === true ? 'open' : null;
}

/** The public uploader historically offers only Telegram/R2, never private multipart control.
 * @param {any} session @param {string} role @returns {any[]} */
export function publicUploadNodes(session, role) {
  const st = session?.auth?.uploadBootstrap?.storage;
  if (!['guest','open'].includes(role) || st?.guestUpload?.enabled !== true) return [];
  const cap = st.guestUpload.maxFileSize || 5 * 1024 * 1024;
  if (!Number.isSafeInteger(cap) || cap < 1) return [];
  if (role === 'guest' && [...modes,'webdav'].some(k => st[k] !== undefined)) return [];
  return (role === 'guest' ? ['telegram'] : ['telegram','r2']).flatMap(id => {
    const lim = st.uploadLimits?.[id];
    if ((role === 'open' && st[id]?.configured !== true) || !Number.isSafeInteger(lim?.maxBytes) || lim.maxBytes < 1 ||
        !Number.isSafeInteger(lim.directThreshold) || lim.directThreshold < 1 || lim.directThreshold > lim.maxBytes ||
        lim.supportsChunkUpload !== false) return [];
    return [{id, label:id === 'r2' ? 'Cloudflare R2' : 'Telegram', maxBytes:Math.min(cap,lim.maxBytes),
      directThreshold:Math.min(cap,lim.directThreshold), supportsChunkUpload:false, streamDirect:lim.streamDirect === true}];
  });
}

function needReceipt(msg = '存储回执无法确认，请先核对目标目录。') {
  return Object.assign(new Error(msg), {code:'UPLOAD_RESULT_UNKNOWN', outcomeUnknown:true});
}
const textName = (v, fallback) => typeof v === 'string' && v && v.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(v) ? v : fallback;
const number = v => Number.isSafeInteger(v) && v >= 0;
const safeTime = v => Number.isSafeInteger(v) && v > 0 && v<=8640000000000000 ? v : 0;
// Share metadata may point at an encoded opaque key (not just a custom slug).
// Never offer a raw direct link in lieu of a password- or time-protected link.
function shareLink(raw, fallback, origin) {
  let path = '';
  if (typeof raw.sharePath === 'string' && /^\/s\/[^/\\?#\u0000-\u001f\u007f]+$/.test(raw.sharePath)) {
    try { const u = new URL(raw.sharePath,origin); const decoded=decodeURIComponent(raw.sharePath.slice(3));
      if (u.origin===origin && u.pathname.startsWith('/s/') && decoded && !['.','..'].includes(decoded)) path=u.pathname;
    } catch {}
  }
  const slug = typeof raw.shareSlug === 'string' && /^[a-z0-9_-]{1,64}$/.test(raw.shareSlug) ? raw.shareSlug : '';
  if(!path && slug)path='/s/'+slug;
  const protectedLink=!!(raw.shareProtected || raw.sharePasswordProtected || raw.shareExpiresAt || raw.shareRequested || raw.sharePath || raw.shareSlug);
  return {sharePath:path,shareSlug:slug,link:path || (protectedLink?'':fallback)};
}
/** Validate the raw server key before forming any clickable link (keys may contain literal # and ?).
 * @param {any} raw @param {string} origin @returns {string} */
export function receiptURL(raw, origin) {
  if (typeof raw !== 'string' || !raw.startsWith('/file/') || raw.length <= 6 || raw.length > 8192 ||
      /[\u0000-\u001f\u007f]/.test(raw) || ['.','..'].includes(raw.slice(6))) throw needReceipt();
  return origin + '/file/' + encodeURIComponent(raw.slice(6));
}
function historyURL(input, origin) {
  try { const u = new URL(input,origin);
    return typeof input === 'string' && u.origin === origin && !u.username && !u.password && !u.search && !u.hash && u.pathname.startsWith('/file/') && u.pathname.length > 6 ? u.href : '';
  } catch { return ''; }
}
function readPrefs(storage, key, fallback='') { try { return storage?.getItem(key) ?? fallback; } catch { return fallback; } }
function shareSnapshot(state) {
  if (!state.shareEnabled) return null;
  const slug = state.slug.trim(), password = state.password, ttl = Number(state.ttl) || 0;
  if ((slug && !/^[A-Za-z0-9_-]{1,64}$/.test(slug)) || password.length > 200 || ![0,3600,86400,604800,2592000,31536000].includes(ttl))
    throw Error('请检查分享短链、密码和有效期。');
  return {slug:slug || undefined,password:password || undefined,expires_in:ttl || undefined};
}

/**
 * A document-owned, route-independent queue. Nothing is fetched at module evaluation,
 * construction, or tab switching. File objects, controllers and raw source/return
 * data never go into shared history. Only a verified receipt may publish to Files.
 * @param {any} workspace @param {{win?:any, reactive?:Function, engine?:any}} [hooks]
 * @returns {any}
 */
export function createWorkspaceTransfers(workspace, hooks = {}) {
  const win = hooks.win || window, reactive = hooks.reactive || win.Vue.reactive;
  const engine = hooks.engine || win.KVaultUploadEngine, origin = win.location.origin;
  // File, controller, checkpoints and URL credentials are keyed by private row ID.
  const internals = new Map(), accepted = new WeakMap();
  const state = reactive({open:false, tab:'queue', path:'', entry:null,records:[], historyDownloadBusy:false,nodes:[], selected:'', loading:false, message:'', tasks:[], history:[], observed:[],
    overflow:true, shareEnabled:false, slug:'', password:'', ttl:0, urlText:'', urlName:'', referer:'', probing:false, probeLabel:''});
  let probeJob=null, preview=null, entrySeq=0,sourceRecord=null,originalPick=null;
  let sectionHost=false,guestIntent=null;
  let current = null, dead = false, pick = null, pickRequest = null, serial = 0, marker = '';
  const readStorage = () => { try { return win.localStorage; } catch { return null; } };
  // A global drop/search result isn't itself evidence of one destination.
  const destination = () => state.entry ? (state.entry.kind==='folder' && state.entry.ready ? state.entry.path : null) : sectionHost&&workspace.route.section==='transfers' ? state.path : workspace.route.section !== 'files' ? '' :
    (!workspace.route.category && !(workspace.route.scope==='all' && workspace.route.q) &&
      workspace.canUploadHere?.() === true ? workspace.route.path : null);
  const owns = owner => !!owner && !dead && current === owner && owner.epoch === workspace.auth.epoch && owner.role === uploadRole(workspace.auth);
  const check = owner => { if (!owns(owner) || workspace.auth.checking) throw stale(); };
  const mayStart = () => !!current && owns(current) && !workspace.auth.checking;
  const note = e => { state.message = e?.message || String(e); };
  const blank = () => Object.assign(state, {open:false,tab:'queue',path:'',entry:null,records:[],historyDownloadBusy:false,nodes:[],selected:'',loading:false,message:'',tasks:[],history:[],observed:[],
    shareEnabled:false,slug:'',password:'',ttl:0,urlText:'',urlName:'',referer:'',probing:false,probeLabel:''});
  function reset() {
    ++entrySeq; sourceRecord=null;originalPick=null;guestIntent=null;cancelProbe(); const old = current; current = null; old?.observer?.close(); old?.abort.abort();
    clearTimeout(old?.feedbackTimer);
    for(const job of old?.historyJobs||[]){try{job.cancel?.();}catch{}}old?.historyJobs?.clear();
    for (const d of internals.values()) { d.run?.abort(); d.url?.stop(); }
    internals.clear(); pickRequest = null; blank();
  }
  function syncSession() {
    const role = uploadRole(workspace.auth);
    const next = String(workspace.auth.epoch) + ':' + (role || 'none');
    if(current && workspace.auth.covered) {
      clearTimeout(current.feedbackTimer);
      current.feedbackTimer=current.feedbackTotals=null;current.nextFeedback=0;
    }
    if (next === marker || dead) return;
    marker = next; reset();
    if (!role) return;
    const owner = {epoch:workspace.auth.epoch, role, admittedAt:Date.now(), scope:++serial,
      abort:new AbortController(), keys:role === 'admin' ? 'uploadHistory' : guestHistory,
      protocol:null, client:null, fetched:null, populated:false,observer:null,historyJobs:new Set(),queueHead:0};
    current = owner;
    owner.protocol = engine.createFileUploader({env:win, fetch:(target, init) => request(owner,target,init)});
    owner.client = engine.createAdminFilesUploader({protocol:owner.protocol, assertAllowed:() => check(owner),
      fetcher:(target,init) => request(owner,target,init),
      ...(role !== 'admin' && {publicNodes:() => publicUploadNodes(workspace.auth.session,role)})});
    state.overflow = readPrefs(readStorage(),'overflowFallback','1') !== '0';
  }
  async function request(owner, target, init = {}) {
    check(owner);
    const url = new URL(target,origin);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash) throw stale();
    let path = url.pathname;
    const c = /^\/api\/chunked-upload\/(init|chunk|prepare|complete|abort)$/.exec(path);
    if (owner.role === 'admin') {
      if (c) path = '/api/manage/upload/' + c[1];
      if (!/^\/api\/manage\/upload\/(options|url|init|prepare|complete|abort)$/.test(path) &&
          path !== '/api/chunked-upload/url-chunk') throw stale();
      return workspace.verifiedFetch(path, init);
    }
    if (path !== '/api/upload-from-url' || (init.method || 'GET').toUpperCase() !== 'POST') throw stale();
    const response = await win.fetch(path,{...init,credentials:'same-origin',cache:'no-store',redirect:'error'});
    if (!owns(owner)) throw stale();
    return response;
  }
  function restoreHistory() {
    if (!mayStart()) { state.history=[]; return; }
    try {
      const raw = JSON.parse(readPrefs(readStorage(),current.keys,'[]'));
      state.history = (Array.isArray(raw) ? raw : []).slice(0,historyLimit).flatMap((it,idx) => {
        const url = historyURL(it?.url || it?.path,origin);
        if (!url) return [];
        return [{id:textName(it.id,'old-'+idx),identity:historyIdentity(it), name:textName(it.fileName || it.name,'未命名文件'),url,
          size:number(it.size) ? it.size : 0, folderPath:current.role === 'admin' && validPath(it.folderPath) ? it.folderPath : '',
          storageMode:textName(it.storageMode,''),uploadTime:safeTime(it.uploadTime || it.time),...shareLink(it,url,origin)}];
      });
    } catch {state.history=[];}
  }
  const historyActive=epoch=>mayStart() && current.epoch===epoch && state.open && state.tab==='history' && (!sectionHost||workspace.route.section==='transfers'&&(current.role==='admin'||guestIntent==='history'));
  function removeLocalHistory(keys,epoch) {
    if(!historyActive(epoch) || !Array.isArray(keys))return false;
    const allowed=new Set(state.history.map(r=>r.identity)), removing=new Set(keys.filter(k=>allowed.has(k)));
    if(!removing.size)return false;
    try {
      const storage=readStorage(), raw=JSON.parse(readPrefs(storage,current.keys,'[]'));
      if(!storage || !Array.isArray(raw))throw Error();
      const kept=raw.filter(it=>!it||!removing.has(historyIdentity(it)));
      storage.setItem(current.keys,JSON.stringify(kept));restoreHistory();
      const message='已移除 '+(raw.length-kept.length)+' 条本机记录；没有改动云端文件。';
      state.message=workspace.feedback?.(message)??message;return true;
    }catch{state.message='浏览器未允许更新本机记录。';return false;}
  }
  /** Start explicitly selected ordinary receipt downloads. Re-read the current
   * owner's records, including protection, before handing only approved rows to
   * the shared download scheduler. Never derive a file URL from a share target.
   * @param {string[]} ids @param {number} epoch @returns {Promise<boolean>} */
  async function downloadHistory(ids,epoch){
    if(!historyActive(epoch)||state.historyDownloadBusy||!Array.isArray(ids))return false;
    restoreHistory();
    const owner=current, selected=new Set(ids), rows=state.history.filter(r=>selected.has(r.identity)&&r.link===r.url);
    if(!rows.length || typeof win.KVault?.scheduleDownload!=='function'){
      state.message='没有可直接下载的普通记录。受保护的文件请打开分享页。';return false;
    }
    const allowStart=()=>owns(owner),admin=owner.role==='admin', skipped=selected.size-rows.length;
    state.historyDownloadBusy=true;
    try{
      // The scheduler batches native handoffs, streams Telegram when appropriate
      // and rechecks allowStart for each waiting item and any user-driven retry.
      const outcome=await win.KVault.scheduleDownload(rows.map(r=>{
        let handle=null;
        const file={size:r.size,storageMode:r.storageMode};
        return {url:r.url,fileName:r.name,file,source:'home',
          maxConcurrency:win.KVault.isChunkedTelegramDownload?.(file,r.url)?undefined:3,
          allowStart,trackTransfer:admin,...(admin&&{observeNativeAdmin:observeDownload}),
          onJob:job=>{if(!allowStart()){job.cancel();return;}handle=job;owner.historyJobs.add(job);},
          onSettled:()=>{if(handle)owner.historyJobs.delete(handle);},
          notify:(msg,type,opts)=>{if(allowStart()&&(opts?.action||type==='warn'||type==='error'))win.KVault.showToast?.(msg,type,opts?.action?{...opts,action:()=>{if(allowStart())opts.action();}}:opts);}};
      }));
      if(!allowStart())return false;
      const items=outcome?.kind==='batch'?outcome.outcomes||[]:[outcome];
      const saved=items.filter(x=>x?.kind==='saved').length, handed=items.filter(x=>x?.kind==='handed-off').length;
      const remaining=rows.length-saved-handed, summary='已接收 '+saved+' 项，已交给浏览器 '+handed+' 项。';
      state.message=remaining||skipped?summary+(remaining?'另有 '+remaining+' 项未确认或未启动。':'')+(skipped?'另有 '+skipped+' 条链接未直接下载。':''):
        (workspace.feedback?.(summary,'info')??summary);
      return saved+handed>0;
    }catch{if(allowStart())state.message='本次下载未确认，请查看浏览器下载记录。';return false;}
    finally{if(owns(owner))state.historyDownloadBusy=false;}
  }
  function observeDownload() {
    const owner=current;if(!mayStart() || owner.role!=='admin')return false;
    if(!owner.observer && win.KVaultTransferCenter){
      try{owner.observer=transferObserver(win.KVaultTransferCenter,{own:()=>owns(owner),watch:win.Vue?.watch,
        admittedAt:owner.admittedAt,scope:owner.scope,view:rows=>{state.observed=rows;}});}
      catch{return false;}
    }
    return !!owner.observer;
  }
  async function prepare(owner) {
    check(owner);if(owner.role==='admin')observeDownload();
    if (owner.populated) return;
    if (owner.fetched) return owner.fetched;
    state.loading=true;
    owner.fetched = (async () => {
      const nodes = await owner.client.getOptions({signal:owner.abort.signal});
      check(owner);
      state.nodes = nodes;
      const pref = readPrefs(readStorage(),'storageMode');
      const saved = pref === 'auto' ? '' : pref;
      state.selected = saved && (owner.role==='admin'||nodes.some(n=>n.id===saved)) ? (nodes.some(n => n.id === saved) ? saved : '') : nodes[0]?.id || '';
      state.message = !nodes.length ? '没有可用的上传节点。' : !state.selected ? '原存储节点不可用，请在面板选择另一个节点。' : '';
      owner.populated=true;
    })().finally(() => {if (owns(owner)) state.loading=false; owner.fetched=null;});
    return owner.fetched;
  }
  // Old receipt records are local administrator data: never enumerate them at
  // app construction, for guests, or merely as a side effect of importing code.
  const records=()=>win.KVaultTransferRecords;
  function listRecords(owner){
    if(!owns(owner)||owner.role!=='admin')return;
    try{const own=new Set(state.tasks.map(r=>r.id));
      // Success receipts already have their own history. Recovery only needs
      // failures and uncertain writes, never another "recent uploads" feed.
      state.records=(records()?.list()||[]).map(originalRecord).filter(r=>r&&r.status==='failed'&&!own.has(r.id)).slice(0,200)
        .map(({id,name,status,outcomeUnknown,size,mode,retryable,matchable})=>({id,name,status,outcomeUnknown,size,mode,canRecover:!outcomeUnknown&&retryable&&matchable}));
    }catch{state.records=[];}
  }
  function clearEntry(){++entrySeq;sourceRecord=null;originalPick=null;state.entry=null;}
  // Five-section mode uses the primary router, never a modal or document.
  // Leaving a view releases only transient UI; queues/receipts/pickers stay live.
  function close(){clearEntry();guestIntent=null;state.open=false;}
  function routeTo(tab){
    if(current?.role!=='admin')tab='queue';
    if(sectionHost&&(workspace.route.section!=='transfers'||(workspace.route.transferTab||'queue')!==tab))workspace.navigate('transfers',{transferTab:tab});
  }
  function activateSection(tab) {
    if(!sectionHost)return false;
    if(workspace.route.section!=='transfers'){
      if(state.open){close();cancelProbe();}return false;
    }
    // A focus-time probe covers the view. Do not destroy an admitted queue
    // or reinterpret a pending old destination as an ordinary root upload.
    if(!mayStart() || state.entry)return false;
    const next=current.role==='admin' && ['queue','url','history'].includes(tab)?tab:'queue';
    if(current.role!=='admin'&&state.open&&guestIntent===state.tab)return true;
    if(state.open&&state.tab===next)return true;
    return open(next,state.path,true);
  }
  function ordinaryQueue(){
    if(!mayStart())return false;
    clearEntry();guestIntent=null;state.path=destination()??'';if(sectionHost)workspace.navigate('transfers',{transferTab:'queue'});
    return open('queue',state.path,true);
  }
  function bindSection(enabled){sectionHost=enabled===true;}
  // The old console explicitly offered authenticated-scope guests their OWN
  // per-browser receipts and quota-checked POST /api/upload-from-url. These
  // are local choices, not URL-selectable administrator routes or capabilities.
  function selectSurfaceTab(tab){
    if(!['queue','url','history'].includes(tab)||!mayStart())return false;
    if(sectionHost&&current.role!=='admin'){
      if(workspace.route.section!=='transfers'||blocksEntry('')||state.path!=='')return false;
      guestIntent=tab==='queue'?null:tab;return open(tab,'',true,tab);
    }
    return open(tab,state.path);
  }
  function savePreference(key){
    if(!mayStart())return false;
    if(key==='storageMode'&&!state.nodes.some(n=>n.id===state.selected))return false;
    if(current.role!=='admin' && key!=='storageMode')return false;
    const value=key==='storageMode'?state.selected:key==='overflowFallback'?(state.overflow?'1':'0'):null;
    return value!==null && !!win.KVaultDevicePrefs?.set(key,value);
  }
  /** Update the admitted admin's active upload destination after explicit folder confirmation.
   * @param {string} path @returns {boolean} */
  function setDestination(path){
    if(!mayStart()||workspace.auth.covered||current?.role!=='admin'||!validPath(path))return false;
    if(state.entry&&!(state.entry.kind==='folder'&&state.entry.ready))return false;
    if(state.entry?.kind==='folder'&&state.entry.path!==path)clearEntry();
    state.path=path;
    return true;
  }

  const blocksEntry=path=>state.entry && !(state.entry.kind==='folder'&&state.entry.ready&&state.entry.path===path);
  /** Old upload/transfer URL including retry, folder, and display-only tab.
   * Never clicks a picker or adds a task. Phase 4 invokes this after admission.
   * @param {URLSearchParams} params @returns {Promise<boolean>} */
  async function openEntry(params) {
    syncSession();clearEntry();guestIntent=null;
    if(!mayStart()){workspace.notice='请先确认登录或访客上传权限。';return false;}
    const owner=current,seq=entrySeq,entry=transferEntry(params),stay=()=>owns(owner)&&seq===entrySeq&&state.open;
    const show=(kind,text,extra={})=>{state.entry={kind,text,ready:false,...extra};};
    state.open=true;state.tab='queue';state.path=null;state.message='';
    if(sectionHost&&workspace.route.section!=='transfers')routeTo(entry.tab||'queue');
    if(entry.kind==='blocked'){show('blocked',entry.text);return false;}
    if(entry.kind==='panel'){
      if(sectionHost&&owner.role!=='admin'&&entry.tab!=='queue'){const opened=open('queue','',true);state.message='访客链接只打开队列；可手动访问自己的本机记录或访客 URL 转存。';return opened;}
      return open(entry.tab,'',true);
    }
    show(entry.kind,'正在核对原目标…');
    try {
      if(entry.kind==='retry'){
        if(owner.role!=='admin')throw Error('请登录后在创建记录的浏览器中核对，未发起上传。');
        const r=originalRecord(records()?.read(entry.id));
        if(!r)throw Error('此浏览器找不到可识别的原传输记录。');
        const summary={id:r.id,name:r.name,size:r.size,mode:r.mode,path:r.folderPath};
        if(r.status==='success'||r.outcomeUnknown||!r.retryable||!r.matchable){
          show('blocked',r.status==='success'?'原记录已成功，不会再次上传。':r.outcomeUnknown?'保存结果待核对，不会重传。':'原记录缺少可安全匹配的断点或不允许重试。',summary);return false;
        }
        // Without a cross-tab lock a stale retry link could replay a direct write.
        if(!win.navigator?.locks?.request || typeof records()?.withLock!=='function')throw Error('此浏览器不能锁定跨页重试，请先核对原任务。');
        const found=await existingDestination(workspace,r.folderPath,owner.abort.signal);
        if(!stay())return false;check(owner);if(!found)throw Error('找不到原目录；不会改投其他目录。');
        await prepare(owner);if(!stay())return false;check(owner);
        const node=state.nodes.find(n=>n.id===r.mode);
        if(!node || r.size>node.maxBytes&&!engine.matchesNativeS3Resume({mode:r.mode,fileName:r.name,size:r.size,uploadId:r.uploadId},{name:r.name,size:r.size},r.fileId))
          throw Error('原存储节点不可用或大小超过当前限制，不会切换节点。');
        sourceRecord=r;
        show('retry','选择同一个文件以恢复这条记录。',{...summary,ready:true,shareChoice:'',slug:'',password:'',ttl:0,requiresShare:r.shareRequested===true});return true;
      }
      if(owner.role!=='admin'&&(entry.path||owner.role==='guest'))throw Error('访客不能使用指定目录的旧上传链接。');
      const found=await existingDestination(workspace,entry.path,owner.abort.signal);
      if(!stay())return false;check(owner);if(!found)throw Error('找不到指定目录，未改投根目录。');
      show('folder','已确认链接指定的目录。',{path:entry.path,ready:true});
      return open(sectionHost&&owner.role!=='admin'?'queue':entry.tab,entry.path,true);
    }catch(error){if(stay())show('blocked',error?.message||'无法核对原记录。');return false;}
  }
  function reviewRecord(id){return openEntry(new URLSearchParams({retry:id}));}
  function beginOriginalPick(){
    if(!mayStart()||state.entry?.kind!=='retry'||!state.entry.ready||!sourceRecord)return false;
    originalPick={seq:entrySeq,id:sourceRecord.id,owner:current};return true;
  }
  async function pickedOriginal(file){
    const owner=current,r=sourceRecord,e=state.entry,seq=entrySeq;
    const from=originalPick;originalPick=null;
    if(!from||from.seq!==seq||from.id!==r?.id||from.owner!==owner||!mayStart()||owner.role!=='admin'||!r||e?.kind!=='retry'||!e.ready||e.checking||!file)return false;
    e.checking=true;e.text='';
    try{
      if(file.name!==r.name||file.size!==r.size||file.lastModified!==r.lastModified)throw Error('所选文件的名称、大小或修改时间与原文件不符。');
      if(!sameOriginal(r,originalRecord(records()?.read(r.id))))throw Error('原记录已变更，请重新打开重试记录。');
      let share=null;
      if(!['plain','protected'].includes(e.shareChoice))throw Error('旧记录不保存明文分享选项，请先明确本次分享设置。');
      if(r.shareRequested===true&&e.shareChoice==='plain')throw Error('原记录使用了分享设置，请重新填写原分享选项。');
      if(e.shareChoice==='protected'){
        if(!e.password&&!e.ttl&&!e.slug)throw Error('请输入原访问密码或选择有效期。');
        share=shareSnapshot({shareEnabled:true,slug:e.slug,password:e.password,ttl:e.ttl});
      }
      // Refuse mismatching bytes BEFORE putting anything into the queue so the
      // owner may choose again. The shared transport also guards its public API.
      if(r.fileId&&r.uploadId&&await engine.computeFileId(file)!==r.fileId)throw Error('所选文件的采样指纹与原记录不符，请重新选择。');
      if(state.tasks.some(t=>t.id===r.id))throw Error('这条任务已在本页队列，请回队列操作。');
      if(seq!==entrySeq||!mayStart())return false;
      const row=newRow('file',file.name,file.size,r.folderPath,r.mode,r.id);
      row.shareRequested=!!share || !!r.uploadId&&r.shareRequested!==false;
      internals.set(row.id,{owner,file,share,original:r,queued:performance.now()});
      clearEntry();state.path=r.folderPath;state.tab='queue';state.message=workspace.feedback?.('已按原记录加入队列','info')??'已按原记录加入队列';void pump();return true;
    }catch(error){if(seq===entrySeq&&owns(owner))e.text=error.message||'无法恢复这条传输。';return false;}
    finally{e.checking=false;}
  }
  function open(tab = 'queue', path = destination(), viaRoute=false, localGuestTab='') {
    syncSession();
    if (!mayStart()) { workspace.notice = '暂时无法上传，请先确认登录或访客上传权限。'; return false; }
    if (blocksEntry(path)) { state.open=true;return false; }
    if(sectionHost && current.role!=='admin' && tab!=='queue' && !(guestIntent===tab && localGuestTab===tab)){
      workspace.notice='请从访客传输队列手动打开自己的工具。';return false;
    }
    if(tab==='queue')guestIntent=null;
    if (path!==null && (!validPath(path) || (current.role !== 'admin' && path !== ''))) { workspace.notice = '无法向此次指定的目录上传。'; return false; }
    state.open=true; state.tab=['queue','url','history'].includes(tab) ? tab : 'queue'; state.path=path;
    if(!viaRoute)routeTo(state.tab);
    if (state.tab === 'history') restoreHistory();
    const owner=current;
    void prepare(owner).catch(e => { if (owns(owner)) {note(e); if(e?.status===401) expire(owner);} });
    return true;
  }
  function expire(owner) { if (owns(owner) && owner.role === 'admin') void workspace.verify?.(null,false,true); }
  // Summarize bursts without sending filenames, URLs or provider errors to the global stack.
  // Keep the actionable receipt / retry details in the queue, even when the tab is covered.
  function report(owner,status) {
    if(!workspace.feedback||!owns(owner)||workspace.auth.checking||workspace.auth.covered)return;
    const totals=owner.feedbackTotals??={done:0,failed:0,unknown:0};
    totals[status]++;
    if(owner.feedbackTimer)return;
    owner.feedbackTimer=setTimeout(()=>{
      owner.feedbackTimer=null;owner.feedbackTotals=null;
      if(!owns(owner)||workspace.auth.checking||workspace.auth.covered)return;
      owner.nextFeedback=Date.now()+2600;
      const {done,failed,unknown}=totals;
      const summary=[done&&(done===1?'上传成功':done+' 项上传成功'),failed&&failed+' 项上传失败',unknown&&unknown+' 项结果待核对'].filter(Boolean);
      workspace.feedback(summary.join('，')+(failed||unknown?'，请查看传输队列':''),unknown?'warn':failed?'error':'success');
    },Math.max(240,(owner.nextFeedback||0)-Date.now()));
  }
  function publish(owner,row,receipt,storage) {
    if (!owns(owner)) throw stale();
    const url = receiptURL(receipt?.src,origin);
    if(row.kind==='file' && [receipt?.size,receipt?.fileSize].some(n=>number(n) && n!==row.total))
      throw needReceipt('存储回执的大小与原文件不符，请核对目标目录。');
    const links = shareLink({...receipt,shareRequested:row.shareRequested},url,origin);
    const size = number(receipt.size) ? receipt.size : number(receipt.fileSize) ? receipt.fileSize : row.total || 0;
    const reported = textName(receipt.fileName || receipt.originalName || receipt.name,row.name);
    // A legacy remote source can reflect its entire signed URL as a filename.
    const name = row.kind==='url' && /[\\/:?#&=]/.test(reported) ? 'URL 转存' : reported;
    const nameKnown = row.kind==='file' || (name!=='URL 转存' && !!(receipt.fileName || receipt.originalName || receipt.name));
    const observedMime=receipt.fileType || receipt.mimeType || internals.get(row.id)?.file?.type || '';
    const fileType=typeof observedMime==='string' && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(observedMime)?observedMime:'';
    const record = {id:row.id,name,fileName:name,url,size,storageMode:storage,folderPath:row.path,uploadTime:Date.now(),
      sharePath:links.sharePath,shareSlug:links.shareSlug,shareProtected:!!receipt.sharePasswordProtected,shareRequested:row.shareRequested,
      shareExpiresAt:Number(receipt.shareExpiresAt) || 0};
    accepted.set(row,'receipt:'+ ++serial);
    row.storage=storage;row.status='done'; row.detail=links.link?'上传完成':'文件已保存；分享链接未确认。'; row.bytes=row.total=size;
    row.url=url; row.link=links.link; row.name=name;
    try {
      const storage = readStorage();
      const raw = JSON.parse(readPrefs(storage,owner.keys,'[]'));
      // Preserve older fields/password settings in existing entries; never store
      // a task's File, its source URL, raw server receipt or share password.
      const list = [record, ...(Array.isArray(raw) ? raw : []).filter(old => (old?.url || old?.path) !== url)].slice(0,historyLimit);
      storage?.setItem(owner.keys,JSON.stringify(list));
    } catch { /* blocked/full local storage cannot undo a server receipt */ }
    if (state.tab==='history') restoreHistory();
    // A signed Telegram delivery key need not be the D1/KV file key.
    // Only the already verified Files consumer sees it, never the public bus.
    if (owner.role==='admin') {
      const deliveryKey=receipt.src.slice(6);
      const detail={...record,epoch:owner.epoch,key:deliveryKey,deliveryKey,fileType,nameKnown};
      try { workspace.onUploadReceipt?.(detail); } catch {}
      if(internals.get(row.id)?.directoryDrop){try {workspace.onUploadFolders?.(row.path);} catch {}}
      try { win.dispatchEvent?.(new Event('kvault:upload-published')); } catch {}
    }
    report(owner,'done');
    return record;
  }
  function newRow(kind, name, size, path, storage, id='') {
    const row = reactive({id:id || win.crypto?.randomUUID?.() || 'transfer-'+Date.now().toString(36)+'-'+ (++serial).toString(36),kind,name,total:size,bytes:0,speedBps:0,
      path,storage,status:'queued',detail:'等待传输',url:'',link:'',shareRequested:false,pauseable:true,retryable:false,cooldownUntil:0,driver:null});
    state.tasks.push(row); current?.observer?.bind(row);
    return row;
  }
  // A second unfinished Telegram session disables first/next permit handoff
  // for both files. Leave it queued, but let unrelated work use the other slot.
  const pump = engine.createTaskScheduler(active => {
    if (!mayStart()) return null;
    const limit=current.role==='admin' ? (current.protocol.telegramDirectLimit?.() ?? 2) : 1;
    if (active.size>=limit) return null;
    // Picks append. Skip the settled prefix once per batch, retaining queued
    // rows blocked on a lock or another multipart file. Requeue/clear rewind it.
    const rows=state.tasks;
    while(current.queueHead<rows.length && rows[current.queueHead].status!=='queued')current.queueHead++;
    if(current.queueHead===rows.length)return null;
    const node=state.nodes.find(n=>n.id==='telegram');
    const telegramParts=row=>node && row.kind==='file' && row.storage==='telegram' &&
      engine.usesChunkedUpload(row.total,node,internals.get(row.id)?.original?.uploadId);
    // Borrow extra slots only for a contiguous run of local direct files.
    // Never skip an earlier URL, multipart or other provider to fill them.
    const eligible=row=>{
      const d=internals.get(row.id);
      return node?.streamDirect && row.kind==='file' && row.storage==='telegram' && row.total>0 &&
        d?.owner===current && !d.original && !d.share?.slug && !d.share?.password &&
        !/^audio\//i.test(d.file?.type) && !telegramParts(row);
    };
    if(active.size>=2 && ![...active].every(eligible))return null;
    const sendingParts=[...active].some(t=>telegramParts(t) && internals.get(t.id)?.dispatch!=='complete');
    for(let i=current.queueHead;i<rows.length;i++){
      const row=rows[i];
      if(row.status!=='queued'||active.has(row)||sendingParts&&telegramParts(row))continue;
      return active.size<2 || eligible(row) ? row : null;
    }
    return null;
  }, run);
  function recordFile(row,d,status,unknown){
    if(!owns(d.owner)||d.owner.role!=='admin'||row.kind!=='file'||!d.file || !records())return false;
    const r={id:row.id,status,name:d.file.name,size:d.file.size,lastModified:d.file.lastModified,
      mode:row.storage,folderPath:row.path,outcomeUnknown:unknown,shareRequested:row.shareRequested,updatedAt:Date.now(),
      retryable:row.retryable!==false||unknown,uploadId:status==='success'?null:(d.uploadId||d.original?.uploadId||null),
      fileId:status==='success'?null:(d.fileId||d.original?.fileId||null),chunkSize:d.chunkSize||d.original?.chunkSize||null};
    return records().save(r);
  }
  async function run(row){
    const d=internals.get(row.id), owner=d?.owner;
    if(!owns(owner)||row.status!=='queued')return;
    const store=owner.role==='admin'&&row.kind==='file'?records():null;
    if(!store)return perform(row);
    // Critical section is the whole actual transfer, not just enqueue/selection.
    // Prior save-success wins. After an ambiguous direct/complete dispatch, the
    // on-disk record is fenced as unknown even if this tab vanishes mid-request.
    const attempt=async acquired=>{
      if(!owns(owner)||row.status!=='queued')return;
      const seen=originalRecord(store.read(row.id));
      if(!acquired || seen?.status==='success'||seen?.outcomeUnknown || d.original&&!sameOriginal(d.original,seen)){
        row.status=seen?.outcomeUnknown?'unknown':'failed';row.retryable=false;
        row.detail=seen?.status==='success'?'原记录已成功，未重新上传。':!acquired?'另一个标签页正在处理原文件。':'原记录已变更，请先核对。';
        owner.observer?.update(row);return;
      }
      if(d.original && row.path){
        try{if(!await existingDestination(workspace,row.path,owner.abort.signal))throw Error();check(owner);}
        catch{if(owns(owner)&&row.status==='queued'){row.status='failed';row.retryable=false;row.detail='未确认原目录，未发起重试。';owner.observer?.update(row);}return;}
      }
      if(row.status!=='queued'||!owns(owner))return;
      await perform(row);
      if(!owns(owner))return;
      if(['failed','unknown'].includes(row.status) || d.directRejected){
        recordFile(row,d,'failed',row.status==='unknown');
        if(d.original)d.original=originalRecord(store.read(row.id));
      }
    };
    try{await store.withLock(row.id,attempt);}
    catch{if(owns(owner)&&row.status==='queued'){row.status='failed';row.retryable=false;row.detail='无法锁定原传输，未重新发送。';owner.observer?.update(row);}}
  }
  async function perform(row) {
    const d=internals.get(row.id), owner=d?.owner;
    if (!owns(owner)) return;
    let settled=()=>{}; d.settled=new Promise(resolve=>{settled=()=>resolve(undefined);});
    const abort = new AbortController(); d.run=abort; row.status='running'; row.retryable=false; row.detail='连接中'; owner.observer?.update(row);
    try {
      if (row.kind==='url') {
        await d.url.run();
        if (!owns(owner) || row.status !== 'running') return;
        const task=d.url.task;
        row.bytes=task.receivedBytes; row.total=task.totalBytes;
        if (task.phase==='done') return;
        row.status=task.outcomeUnknown ? 'unknown' : task.phase==='paused' ? 'paused' : task.phase==='canceled' ? 'cancelled' : 'failed';
        row.cooldownUntil=Math.max(task.nativeCooldownUntil || 0,Date.now() + Math.max(0,Number(task.cooldownSeconds)||0)*1000);
        row.detail=task.message || d.url.label(); row.retryable=!task.outcomeUnknown && task.retryable === true;
      } else {
        const result = await owner.client.upload(d.file,{folderPath:row.path,storage:row.storage,metricsQueuedAt:d.queued,
          signal:abort.signal,shareOptions:d.share,resumeSlot:d,retryOriginal:d.original || undefined,
          onDispatch:kind => { d.dispatch=kind; d.directRejected=false; row.pauseable=false;
            // Fence an existing retry BEFORE sending, or refuse it when storage is unavailable.
            if(owner.role==='admin'&&d.original&&!recordFile(row,d,'failed',true))throw Error('无法保存原任务的防重发标记。');
            if(!d.original)recordFile(row,d,'failed',true);
            // The server cursor has advanced past the final part. Overlap
            // publication with the next file, keeping this task's slot and lock.
            if(kind==='complete' && row.storage==='telegram')void pump();
          },
          // Keep the on-disk fence and lock through automatic retries. A pause
          // or cancellation here has no unconfirmed write to reconcile.
          onDirectRejected:()=>{d.dispatch=null;d.directRejected=true;row.pauseable=true;},
          onSession:(id,clear,info) => { d.uploadId=id;d.clear=clear;if(info){d.fileId=info.fileId;d.chunkSize=info.chunkSize;} },
          onProgress:p => { if (!owns(owner) || row.status!=='running' || p.phase==='success') return;
            row.bytes=p.bytes; row.speedBps=p.speedBps; row.detail=p.text || '上传中'; },
          onReceipt:r => {d.receipt=r;},
        });
        if (!owns(owner) || row.status!=='running') return;
        if (!d.receipt || receiptURL(d.receipt.src,origin)!==result.url) throw needReceipt();
        publish(owner,row,d.receipt,row.storage);recordFile(row,d,'success',false);
      }
    } catch(error) {
      if (!owns(owner) || row.status!=='running') return;
      if (error.status===401) {expire(owner); if(!owns(owner)) return;}
      const unknown = error.outcomeUnknown || engine.isUnknownResult(error) || (d.dispatch && (!error.status || error.status>=500 || error.status===408));
      row.status = unknown ? 'unknown' : 'failed'; row.detail=unknown ? needReceipt().message : (error.message || '传输失败');
      row.cooldownUntil=Date.now() + Math.max(0,Number(error.retryAfterMs)||0);
      row.retryable=!unknown && ![401,403,413].includes(error.status) && error.retryable!==false;
    } finally {
      if (d.run===abort) d.run=null; settled(); owner.observer?.update(row);
      if(row.status==='failed'||row.status==='unknown')report(owner,row.status);
      if (row.status==='done') {
        d.file=d.receipt=d.share=d.clear=d.url=null; row.driver=null;
      }
    }
  }
  // File admission and URL preflight must agree on the largest eligible node.
  function overflowNode(option) {
    if (current.role !== 'admin' || !state.overflow) return;
    return modes.map(id => state.nodes.find(n => n.id===id))
      .filter(n => n && n.maxBytes>option.maxBytes).sort((a,b) => b.maxBytes-a.maxBytes)[0];
  }
  function choice(option, size) {
    if (size<=option.maxBytes) return option;
    const fallback=overflowNode(option);
    return fallback && fallback.maxBytes>=size ? fallback : option;
  }
  async function admit(path, make) {
    if (!validPath(path)) { workspace.notice='请打开并确认一个目标目录后再上传。'; return false; }
    if (!open('queue',path)) return false;
    const owner=current;
    try {
      await prepare(owner); check(owner);
      const option=state.nodes.find(n => n.id===state.selected);
      if (!option) throw Error('请先选择可用的存储节点。');
      const share=owner.role==='admin' ? shareSnapshot(state) : null;
      make(owner,option,share); void pump(); return true;
    } catch (e) { if(owns(owner)) note(e); return false; }
  }
  /** Stage normal files and one directory tree against the same admitted destination.
   * @param {Iterable<File>|ArrayLike<File>} files
   * @param {string|null} [path]
   * @param {{folders:Map<File,string>,empty:string[]}|null} [tree]
   * @returns {Promise<boolean>} */
  async function drop(files,path=destination(),tree=null) {
    const selected=Array.from(files || []).filter(f => typeof f?.slice==='function' && typeof f.name==='string' && number(f.size));
    /** @type {Map<File,string>} */ const paths=new Map();
    /** @type {string[]} */ let empty=[];
    if(tree) {
      if(uploadRole(workspace.auth)!=='admin'){
        workspace.notice='访客上传不支持文件夹，请选择单个或多个文件。';return false;
      }
      if(!validPath(path)){workspace.notice='请打开并确认一个目标目录后再上传。';return false;}
      const localPath=relative=>{
        const target=path?path+'/'+relative:relative;
        if(!relative||!validPath(relative)||!validPath(target)||relative.split('/').some(part=>part.length>512))
          throw Error('文件夹名称或路径无效，没有上传，也没有改投根目录。');
        return target;
      };
      try {
        for(const f of selected)if(tree.folders.has(f))paths.set(f,localPath(tree.folders.get(f)));
        empty=[...new Set(tree.empty.map(localPath))];
        // KV marker keys have a 512-byte limit. Do not start a partially valid tree.
        if(empty.length>100||empty.some(p=>new TextEncoder().encode('folder:'+p).length>512))
          throw Error('空文件夹过多或路径过长，请分批拖入或缩短目录名。');
      } catch(e){workspace.notice=e.message;return false;}
    }
    if(!selected.length&&!empty.length)return false;
    const staged=selected.length?admit(path,(owner,option,share) => {
      for (const file of selected) {
        const node=choice(option,file.size);
        const row=newRow('file',file.name,file.size,paths.get(file)??path,node.id);
        if (file.size>node.maxBytes && !(node.id==='s3' && owner.role==='admin')) {
          row.status='failed';row.detail='文件超过所选存储节点的上限';owner.observer?.update(row);report(owner,'failed');continue;
        }
        row.shareRequested=!!(share?.slug || share?.password || share?.expires_in);
        internals.set(row.id,{owner,file,share,directoryDrop:paths.has(file),queued:performance.now()});
      }
    }):open('queue',path);
    const owner=current;
    if(!await staged||!owns(owner))return false;
    if(!empty.length)return true;
    // Non-empty directories are derived from uploaded file metadata. Only
    // empty leaves need explicit markers; one request at a time, never replay.
    let confirmed=0;
    try {
      for(const target of empty){
        check(owner);
        const response=await workspace.verifiedFetch('/api/manage/folders',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:target}),signal:owner.abort.signal
        });
        if(!response.ok)throw Error();
        const result=await response.json();
        check(owner);
        if(result?.success!==true||result.path!==target)throw Error();
        confirmed++;
      }
      state.message='已创建 '+confirmed+' 个空文件夹。';
      return true;
    } catch {
      if(owns(owner))state.message='已确认 '+confirmed+'/'+empty.length+' 个空文件夹，其余未确认；请在「文件」中核对。';
      return false;
    } finally {
      if(confirmed&&owns(owner))workspace.onUploadFolders?.();
    }
  }
  function choose(path=destination(),pickerKind='file') {
    if (!validPath(path)) {workspace.notice='请先选择并确认目标目录。';return false;}
    if (!open('queue',path)) return false;
    pickRequest={owner:current,path};
    // Do not await capability fetching before opening the Android picker.
    pick?.(pickerKind==='folder'?'folder':'file'); return true;
  }
  // Keep an explicit picker selection bound to its original owner and folder.
  // If authentication is changing during the picker callback, do not send a
  // write during the check or carry it into a different admission.
  function waitForPickerAdmission(owner) {
    if (!owns(owner)) return Promise.resolve(false);
    if (!workspace.auth.checking && !workspace.auth.covered) return Promise.resolve(true);
    const watch=win.Vue?.watch;
    if (!watch) return Promise.resolve(false);
    return new Promise(resolve=>{
      const signal=owner.abort.signal;
      const stop=watch(()=>[workspace.auth.checking,workspace.auth.covered,workspace.auth.epoch],()=>{
        if (!owns(owner)) finish(false);
        else if (!workspace.auth.checking && !workspace.auth.covered) finish(true);
      },{flush:'post'});
      const timer=setTimeout(()=>{
        if (owns(owner)) state.message='会话验证超时，没有上传。请重新选择文件。';
        finish(false);
      },20000);
      function abort(){finish(false);}
      function finish(ok){stop();clearTimeout(timer);signal.removeEventListener('abort',abort);resolve(ok);}
      signal.addEventListener('abort',abort,{once:true});
    });
  }
  async function picked(files) {
    const prev=pickRequest; pickRequest=null;
    if (!prev || !files?.length || !(await waitForPickerAdmission(prev.owner))) return false;
    if (!owns(prev.owner) || workspace.auth.checking || workspace.auth.covered) return false;
    return drop(files,prev.path);
  }
  function probeKey(owner,option,fallback,url,name,referer) {
    return JSON.stringify([owner.epoch,option.id,fallback,url,name,referer]);
  }
  function cancelProbe() {
    probeJob?.abort();probeJob=null;preview=null;state.probing=false;state.probeLabel='';
  }
  async function probe() {
    const owner=current;
    cancelProbe();
    if(!mayStart()||sectionHost&&owner.role!=='admin'&&(guestIntent!=='url'||state.tab!=='url'||!state.open))return false;
    let job;
    try {
      const {urls,name,referer}=parseTransferUrls(state.urlText,state);
      if(urls.length!==1)throw Error('请每次预检一条链接。');
      job=probeJob=new AbortController();state.probing=true;state.message='';
      await prepare(owner); check(owner);
      const option=state.nodes.find(n=>n.id===state.selected);
      if(!option)throw Error('请先选择可用的存储节点。');
      if(job.signal.aborted)return false;
      const url=urls[0], fallback=overflowNode(option)?.id || '';
      const key=probeKey(owner,option,fallback,url,name,referer);
      const {response,data}=await engine.fetchJson(owner.role==='admin'?'/api/manage/upload/url':'/api/upload-from-url',{
        fetcher:(u,i)=>request(owner,u,i), timeoutMs:30000,request:{method:'POST',headers:{'Content-Type':'application/json'},
          signal:job.signal,body:JSON.stringify(urlProbeBody(url,name,referer,option.id,fallback))}});
      if(!owns(owner) || job!==probeJob || job.signal.aborted)return false;
      if(!response.ok || data?.ok!==true)throw Error('无法预检这个链接，请检查地址或稍后再试。');
      preview={key,data};
      const mib=number(data.size)?' · '+(data.size/1048576).toFixed(2)+' MiB':' · 大小未知';
      const leaf=textName(data.fileName,'');
      const info=[leaf&&!/[\\/:?#&=]/.test(leaf)?leaf:'',state.nodes.find(n=>n.id===data.storage)?.label||''].filter(Boolean).join(' · ');
      state.probeLabel=data.exceedsLimit?'预检：源文件超过此节点的转存上限。':
        (data.rangeChunked?'支持 Range 分片转存':'可按单请求转存')+mib+(info?' · '+info:'');
      return true;
    } catch(e) {
      if(owns(owner) && (!job || job===probeJob) && !job?.signal.aborted)note(e);return false;
    } finally {if(job && job===probeJob){probeJob=null;state.probing=false;}}
  }
  async function addLinks(raw,path=state.path) {
    if(sectionHost&&current?.role!=='admin'&&(guestIntent!=='url'||state.tab!=='url'||!state.open))return false;
    let values;try{values=parseTransferUrls(raw,state);}catch(e){note(e);return false;}
    const {name,referer,urls}=values;
    return admit(path,(owner,option,share) => {
      const fallback=overflowNode(option)?.id || '';
      for(const url of urls) {
        const probed=urls.length===1 && preview?.key===probeKey(owner,option,fallback,url,name,referer) ? preview.data : null;
        if(probed?.exceedsLimit)throw Error('预检已确认源文件超限，请选择其他可用节点。');
        const display = name && urls.length===1 ? name : 'URL 转存';
        const row=newRow('url',display,null,path,option.id);
        const driver=bindUrlTask({engine,protocol:owner.protocol,role:owner.role,win,origin,reactive,
          fetcher:(target,init)=>request(owner,target,init),guard:()=>check(owner),current:()=>owns(owner),expire:()=>expire(owner),
          publish:(receipt,storage)=>publish(owner,row,receipt,storage)},
        {url,name:urls.length===1?name:'',referer,path,storage:option.id,share,fallback,probe:probed});
        row.shareRequested=!!(share?.slug || share?.password || share?.expires_in); row.driver=driver.task;
        internals.set(row.id,{owner,url:driver});
      }
      state.urlText=state.urlName=state.referer=''; cancelProbe();
    });
  }
  function pause(row) {
    const d=internals.get(row.id);
    if (!owns(d?.owner) || !['queued','running'].includes(row.status) || d.dispatch ||
        (row.kind==='url' && row.status==='running' && (!d.url.task.rangeChunked || d.url.task.pendingUrlComplete))) return false;
    row.status='paused';row.detail='已暂停，任务留在本机';
    if(row.kind==='url' && d.run) d.url.pause(); else d.run?.abort();
    d.owner.observer?.update(row);
    return true;
  }
  function retry(row) {
    const d=internals.get(row.id);
    if (!mayStart() || !owns(d?.owner) || !['paused','failed','cancelled'].includes(row.status) ||
        (row.status!=='paused' && !row.retryable) || row.cooldownUntil>Date.now()) return false;
    if(row.kind==='url') d.url.requeue();
    current.queueHead=0;
    d.dispatch=null; row.pauseable=true;row.speedBps=0;row.detail='等待恢复';const last=row.status;row.status='queued';
    if(last==='paused')d.owner.observer?.update(row);else d.owner.observer?.bind(row);
    void pump();return true;
  }
  async function cancel(row) {
    const d=internals.get(row.id), owner=d?.owner;
    if (!owns(owner) || !['queued','paused','running','failed'].includes(row.status)) return false;
    row.status='cancelling';row.detail='确认取消结果…';row.retryable=false;
    try {
      if(row.kind==='url') {
        await d.url.cancel(); if(!owns(owner))return false;
        if(d.url.task.outcomeUnknown || d.url.task.cancelPending) throw needReceipt();
      } else {
        d.run?.abort(); await d.settled;
        if(!owns(owner))return false;
        if(d.uploadId) {
          const id=d.uploadId;
          const {response,data}=await engine.fetchJson('/api/manage/upload/abort',{fetcher:(u,i)=>request(owner,u,i),timeoutMs:12000,
            request:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uploadId:id}),signal:owner.abort.signal}});
          if(!owns(owner))return false;
          if(!response.ok || data?.ok!==true || data.alreadyCompleted===true)throw needReceipt();
          d.clear?.();d.clear=null;d.uploadId=null;
        } else if(d.dispatch)throw needReceipt();
      }
      row.status='cancelled';row.detail='已取消，不会自动重启';row.retryable=true;owner.observer?.update(row); return true;
    } catch {
      if (owns(owner)) {row.status='unknown';row.detail='已停止等待；未确认撤回，请核对目标目录。';row.retryable=false;owner.observer?.update(row);}
      return false;
    }
  }
  function canInspect(row){
    const d=internals.get(row.id);
    return !!(mayStart()&&owns(d?.owner)&&d.owner.role==='admin'&&row.status==='unknown'&&!row.checking&&
      row.cooldownUntil<=Date.now()&&(row.kind==='url'?d.url?.canInspect():d.file&&/^[a-f0-9]{16,64}$/i.test(d.uploadId||'')&&/^sha256-sample-v1-[a-f0-9]{64}$/.test(d.fileId||'')));
  }
  async function inspect(row){
    if(!canInspect(row))return false;
    const d=internals.get(row.id),owner=d.owner;row.checking=true;row.detail='仅核对已存在的原任务…';
    try{
      if(row.kind==='url'){await d.url.inspect(owner.abort.signal);}
      else{
        const orig={name:d.file.name,size:d.file.size,lastModified:d.file.lastModified,mode:row.storage,folderPath:row.path,
          fileId:d.fileId,uploadId:d.uploadId,chunkSize:d.chunkSize};
        /** @type {{receipt?:{src:string,[key:string]:unknown}}} */const observed={};
        const result=await owner.client.upload(d.file,{folderPath:row.path,storage:row.storage,signal:owner.abort.signal,
          shareOptions:d.share,retryOriginal:orig,receiptOnly:true,onReceipt:r=>{observed.receipt=r;}});
        check(owner);if(!observed.receipt||receiptURL(observed.receipt.src,origin)!==result.url)throw needReceipt();
        publish(owner,row,observed.receipt,row.storage);recordFile(row,d,'success',false);
        // The read-only verifier has no write slot. Release the row's original
        // checkpoint only after its verified receipt was accepted.
        d.clear?.();
      }
      if(!owns(owner)||row.status!=='done')return false;
      row.detail='已按原任务核实存储回执。';d.file=d.receipt=d.share=d.clear=d.url=null;row.driver=null;
      owner.observer?.bind(row);owner.observer?.update(row);return true;
    }catch{if(owns(owner)){
      row.cooldownUntil=Math.max(row.cooldownUntil,d.url?.task?.nativeCooldownUntil||0);
      row.detail='还没有核实原任务的完成回执；未创建新任务，也没有重发文件或分片。';
    }return false;}finally{row.checking=false;}
  }
  // Only publish() issues a key. In particular a cancelled native upload
  // still offers retry, and a failed task can retain a live resume checkpoint.
  function receiptKey(row) {
    if(row.status!=='done'||row.checking||row.retryable||row.driver)return '';
    const d=internals.get(row.id);
    return d?.owner===current&&!d.run ? accepted.get(row)||'' : '';
  }
  const queueActive=()=>mayStart()&&state.open&&state.tab==='queue'&&!blocksEntry(state.path)&&
    (!sectionHost||workspace.route.section==='transfers'&&(workspace.route.transferTab||'queue')==='queue');
  /** Keep this exact snapshot during confirmation. No file IDs or URLs.
   * @returns {string[]} */
  function clearableIds() {
    if(!queueActive())return [];
    const ids=state.tasks.map(receiptKey).filter(Boolean);
    if(current.role==='admin'&&current.observer)ids.push(...state.observed.map(current.observer.key).filter(Boolean));
    return ids;
  }
  /** Remove only confirmed uploads from this queue; dismiss other settled
   * summaries in this view only. No registry writes, deletes or transport calls.
   * @param {string[]} ids @param {number} epoch @returns {number} */
  function clearCompleted(ids,epoch) {
    if(!Array.isArray(ids)||!queueActive()||current.epoch!==epoch)return 0;
    const requested=new Set(ids), selected=new Set(clearableIds().filter(id=>requested.has(id)));
    if(!selected.size)return 0;
    const owner=current, keep=state.tasks.filter(row=>!selected.has(receiptKey(row)));
    const removed=state.tasks.length-keep.length;
    if(removed){
      for(const row of state.tasks)if(selected.has(receiptKey(row)))internals.delete(row.id);
      owner.queueHead=0;
      state.tasks=keep;
    }
    return removed+(owns(owner)&&owner.role==='admin'&&owner.observer ? owner.observer.dismiss(selected) : 0);
  }
  function urlBatch(verb){
    if(!mayStart()||!['retry','cancel','clear'].includes(verb))return [];
    return state.tasks.filter(r=>r.kind==='url'&&!r.checking&&(verb==='retry'?r.status==='failed'&&r.retryable&&r.cooldownUntil<=Date.now():
      verb==='cancel'?['queued','running','paused'].includes(r.status):
      !!receiptKey(r))).map(r=>r.id);
  }
  async function applyUrlBatch(verb,ids,epoch){
    if(!mayStart()||current.epoch!==epoch||!['retry','cancel','clear'].includes(verb)||!Array.isArray(ids))return false;
    const owner=current,valid=new Set(urlBatch(verb)),selected=new Set(ids.filter(x=>valid.has(x)));
    if(verb==='clear')return clearCompleted(state.tasks.filter(r=>selected.has(r.id)).map(receiptKey),epoch)>0;
    if(verb==='cancel')for(const row of state.tasks)if(selected.has(row.id)&&row.status==='queued')pause(row);
    for(const row of [...state.tasks]){
      if(!owns(owner))return false;if(!selected.has(row.id))continue;
      if(verb==='cancel')await cancel(row);else retry(row);
    }
    return true;
  }
  const stopWatching = win.Vue?.watch?.(()=>[workspace.auth.epoch,workspace.auth.status,workspace.auth.session,workspace.auth.covered],
    syncSession,{flush:'sync'});
  function preference(e){
    if(!mayStart())return;
    const k=e.type==='storage'?e.key:e.detail?.key;
    if(!['overflowFallback','storageMode'].includes(k))return;
    const val=readPrefs(readStorage(),k);
    if(k==='storageMode'&&current.populated){
      const allowed=state.nodes.some(n=>n.id===val);
      state.selected=val&&allowed?val:val&&current.role==='admin'?'':state.nodes[0]?.id||'';cancelProbe();
    }else if(k==='overflowFallback'){state.overflow=val!=='0';cancelProbe();}
  }
  win.addEventListener?.('storage',preference);win.addEventListener?.('kvault:device-preference',preference);
  function dispose() {stopWatching?.();win.removeEventListener?.('storage',preference);win.removeEventListener?.('kvault:device-preference',preference);dead=true;reset();pick=null;}
  return {state,clearableIds,clearCompleted,downloadHistory,observeDownload,bindSection,activateSection,ordinaryQueue,selectSurfaceTab,savePreference,setDestination,canInspect,inspect,urlBatch,applyUrlBatch,open,openEntry,reviewRecord,beginOriginalPick,pickedOriginal,refreshRecords:()=>{if(mayStart())listRecords(current);},removeLocalHistory,historyActive,close,syncSession,dispose,choose,picked,drop,addLinks,probe,cancelProbe,pause,retry,cancel,
    get count(){return state.tasks.filter(t=>!terminal.has(t.status)).length + state.observed.filter(t=>t.local && ['queued','running','paused'].includes(t.status)).length;},
    observedAction:(row,verb)=>current?.observer?.action(row,verb) || false,
    bindPicker:cb=>{pick=cb;}, idle:()=>pump(), destination,
    forFolder:path=>choose(path)};
}
