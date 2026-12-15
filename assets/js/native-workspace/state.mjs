// @ts-check
import {readStorage,fileSorts} from './files2-controller.mjs';
import {resolveNativeBookmark} from './bookmark-target.mjs';
import { readWorkspaceRoute, workspaceLogin, workspaceReturn } from '../workspace/routes.js';
import { deriveWorkspaceSession, loadWorkspaceSession } from '../workspace/session.js';

/** Small checked surface of the pinned local Vue global used by the native shell.
 * @typedef {{reactive:<T extends object>(v:T)=>T, ref:<T>(v:T)=>{value:T},
 * computed:<T>(fn:()=>T)=>{readonly value:T}, watch:(source:()=>unknown,cb:(next:any)=>void,opts?:object)=>void,
 * watchSyncEffect:(fn:()=>void)=>void, nextTick:()=>Promise<void>, onBeforeUnmount:(fn:()=>void)=>void,
 * createApp:(root:object)=>{component:(name:string,definition:object)=>unknown,mount:(root:HTMLElement)=>unknown}}} NativeVue */
/** @typedef {'home'|'files'|'shares'|'transfers'|'settings'} Section */
/** @typedef {'files'|'bundles'|'collect'} ShareTab */
/** @typedef {'queue'|'url'|'history'} TransferTab */
/** @typedef {''|'shares'|'bundles'|'links'|'trash'} FileTool */
/** @typedef {{section:Section,path:string,category:string,q:string,scope:'all'|'folder',storage:string,sort:string,favorite:boolean,tool:FileTool,shareTab:ShareTab,transferTab:TransferTab,collectDraft:boolean,group:string,locate:string,airdrop:string,receive:boolean}} NativeRoute */
/** @typedef {import('../workspace/session.js').Session} Session */
const fileTypes = new Set(['image', 'video', 'audio', 'document']);
const indexes=new Set(['/','/index','/index.html']);
/** @param {URLSearchParams} p @param {string} key */
const once=(p,key)=>p.getAll(key).length===1?p.get(key)||'':'';
/** @param {ReturnType<typeof readWorkspaceRoute>} source @returns {'shares'|'transfers'|null} */
function newView(source){
  if(!indexes.has(source.url.pathname))return null;
  const v=once(source.url.searchParams,'view');return v==='shares'||v==='transfers'?v:null;
}
/** @param {unknown} value @returns {ShareTab} */
const shareTab=value=>value==='collect'||value==='bundles'?value:'files';
/** @param {unknown} value @returns {TransferTab} */
const transferTab=value=>value==='history'||value==='url'?value:'queue';
const groups = new Set(['device', 'storage', 'security', 'services', 'site', 'maintenance']);
/** @param {unknown} s @param {number} max */
const clean = (s, max) => typeof s === 'string' && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s) ? s : '';
/** @param {unknown} value */
function folder(value) {
  const s = clean(value, 2048);
  return !s.includes('\\') && s.split('/').every(x => x && x.trim() === x && x !== '.' && x !== '..') ? s : '';
}

/** Normalize only owned display parameters. Never coerce an explicit upload destination.
 * @param {Section} section @param {Partial<NativeRoute>} [value] @returns {NativeRoute} */
export function nativeRoute(section, value = {}) {
  // Existing in-app callers may still use old File tools. Only Trash remains a Files subview.
  if(section==='files' && ['shares','bundles','links'].includes(value.tool||'')) {
    return nativeRoute('shares',{shareTab:value.tool==='links'?'collect':value.tool==='bundles'?'bundles':'files',path:value.path,collectDraft:value.collectDraft});
  }
  const files = section === 'files', shares=section==='shares', tab=shares?shareTab(value.shareTab):'files';
  const category = files && fileTypes.has(value.category || '') ? value.category : '';
  const rawPath = value.path === undefined ? '' : value.path;
  // Selecting a destination does not imply opening the legacy Collect draft.
  const shareTarget=shares&&(tab==='bundles'||tab==='collect');
  const path=(files||shareTarget)&&rawPath!==''?folder(rawPath)||'/':'';
  const draft=shares&&tab==='collect'&&value.collectDraft===true&&path!=='/';
  const tool=files && value.tool==='trash'?'trash':'';
  return { section, path, category: category || '',
    q: files ? clean(value.q, 480) : '', scope: files && (category || value.scope === 'all') ? 'all' : 'folder',
    storage:files?readStorage(value.storage):'',sort:files&&Object.hasOwn(fileSorts,value.sort||'')?value.sort||'':'',
    favorite:files && value.favorite===true,tool,shareTab:tab,transferTab:section==='transfers'?transferTab(value.transferTab):'queue',collectDraft:draft,
    group: section === 'settings' && groups.has(value.group || '') ? value.group || '' : '',
    locate: files ? clean(value.locate, 2048) : '',
    airdrop: section === 'home' && /^[0-9]{6}$/.test(value.airdrop || '') ? value.airdrop || '' : '',
    receive: section === 'home' && value.receive === true };
}

/** Display routes are inert. URL/legacy hints never authorize reads, writes, retry or a destination.
 * @param {ReturnType<typeof readWorkspaceRoute>} source @param {unknown} [oldFolder] @returns {NativeRoute} */
export function fromAddress(source,oldFolder){
  const p=source.params,b=resolveNativeBookmark(source,oldFolder),v=newView(source),tab=once(p,'tab');
  const rawCode=once(p,'airdrop').trim().replace(/[ -]/g,''),code=/^[0-9]{6}$/.test(rawCode)?rawCode:'',receive=once(p,'receive')==='1';
  const airEntry=b?.transferEntry==='upload'&&!p.has('retry')&&(code.length===6||receive);
  const section=airEntry?'home':b?.section||v||(source.view==='uploads'?'transfers':source.view);
  const loc=once(p,'locate'),badLocate=p.has('locate')&&(!clean(loc,2048)||['.','..'].includes(loc));
  let path=b?.path??(badLocate||p.getAll('folder').length>1||(!p.has('folder')&&p.getAll('path').length>1)?'/':
    p.has('folder')?p.get('folder')||'':p.has('path')?p.get('path')||'':section==='files'&&!p.has('locate')&&!p.has('scope')&&typeof oldFolder==='string'?oldFolder:'');
  if(section==='shares'){
    // Never inherit an old Files history folder or guess between conflicting targets.
    const dirs=[...p.getAll('folder'),...p.getAll('path')];
    path=badLocate||dirs.length>1?'/':dirs[0]??'';
  }
  return nativeRoute(section,{path,category:p.get('type')||p.get('category')||'',scope:p.get('scope')==='all'?'all':'folder',
    storage:p.getAll('storage').length>1?'!':p.get('storage')||'',sort:once(p,'sort'),
    favorite:once(p,'favorite')==='1',tool:b?.fileTool||'',shareTab:b?.shareTab||shareTab(tab),transferTab:b?.transferTab||transferTab(tab),
    collectDraft:b?b.collectDraft:v==='shares'&&tab==='collect'&&p.has('folder'),
    q:p.get('q')||'',group:b?.group||once(p,'group'),locate:b?.locate??(badLocate?'':loc),airdrop:code,receive});
}

/** Address each of the five primary sections at the index; caller-owned inbound bookmarks are not rewritten.
 * @param {NativeRoute} route @param {URLSearchParams} [home] */
export function nativeHref(route, home = new URLSearchParams()) {
  const q = new URLSearchParams();
  if (route.section !== 'home') q.set('view', route.section);
  if (route.section === 'home') {
    for (const k of ['upload', 'receive', 'airdrop']) if (home.has(k)) q.set(k, home.get(k) || '');
  } else if (route.section === 'files') {
    if (route.tool==='trash') q.set('tool','trash');
    if (route.path) q.set('folder', route.path);
    if (route.favorite) q.set('favorite','1');
    if (route.storage) q.set('storage',route.storage);if (route.sort) q.set('sort',route.sort);
    if (route.category) q.set('type', route.category);
    if (route.scope === 'all') q.set('scope','all');
    if (route.q) q.set('q',route.q);
    if (route.locate) q.set('locate',route.locate);
  } else if(route.section==='shares'){
    if(route.shareTab!=='files')q.set('tab',route.shareTab);
    if(route.collectDraft)q.set('folder',route.path);
    else if(route.shareTab!=='files'&&route.path)q.set('path',route.path);
  } else if(route.section==='transfers'){
    if(route.transferTab!=='queue')q.set('tab',route.transferTab);
    if(home.get('upload')==='1')q.set('upload','1');
  } else if (route.group) {
    q.set('group',route.group);
    if (route.group === 'device') for (const k of ['upload','receive']) if (home.get(k) === '1') q.set(k,'1');
  }
  return '/' + (q.size ? '?' + q : '');
}

/** Local-only device preferences keep the explicit guest workflow that admitted the visitor;
 * ordinary guest settings bookmarks still go to promo. Never reinterpret any other section.
 * @param {ReturnType<typeof readWorkspaceRoute>} source */
export function admissionRoute(source) {
  const old=resolveNativeBookmark(source);
  if(old)return old.admission;
  const p=source.params,v=newView(source),selectors=source.url.searchParams.getAll('view');
  if(indexes.has(source.url.pathname)&&selectors.length>1&&selectors.some(x=>x==='shares'||x==='transfers'))
    return {...source,view:/** @type {const} */('files')};
  // The previous public session verifier only understands home/upload scope. Project the
  // native read-only view, not any permission: private Shares stays private even with ?upload=1.
  if(v){
    const publicQueue=v==='transfers'&&once(p,'upload')==='1'&&(!p.has('tab')||once(p,'tab')==='queue')&&
      !['folder','path','retry','locate','airdrop','receive','section','tool'].some(k=>p.has(k));
    return {...source,view:publicQueue?/** @type {const} */('home'):/** @type {const} */('files')};
  }
  return indexes.has(source.url.pathname)&&source.view==='settings'&&once(p,'group')==='device'&&
    (once(p,'upload')==='1'||once(p,'receive')==='1')?{...source,view:/** @type {const} */('home')}:source;
}

/** @param {Session} session @param {string} here @param {string} origin */
export function promoAddress(session, here, origin) {
  const p = new URLSearchParams({from: workspaceReturn(here, origin)});
  if (session.canPublicReceive) p.set('receive','1');
  if (session.canPublicUpload) p.set('upload',session.auth.authRequired ? 'guest' : 'public');
  return '/promo.html?' + p;
}

/** One store for all views. Admission is from the scoped server response only. A fresh
 * epoch aborts pending private reads and drops every previously mounted private view.
 * @param {{reactive: Function}} vue @param {Window & {KVault?:{showToast?:(text:string,tone:string,opts?:{dialog:Element})=>boolean|void,clearToasts?:()=>void},KVaultTransferCenter?:any,KVaultConsistency?:{forgetGlobalCheckpoint?:()=>void}}} win */
export function createWorkspace(vue, win) {
  const initial = readWorkspaceRoute(win.location.href);
  const remembered = {home:nativeRoute('home'),files:nativeRoute('files'),shares:nativeRoute('shares'),transfers:nativeRoute('transfers'),settings:nativeRoute('settings')};
  let entry = initial;
  let presented='',lastReplay='',aliasPanel=false;
  /** @type {{controller:AbortController, done?:Promise<void>}|null} */
  let checkJob = null;
  let epochSignal = new AbortController();
  let inactive = win.document.visibilityState === 'hidden';
  let toolSession=''; // Same-document history marker only; never store a folder, query, capability or return URL.
  /** @type {Session|null} */
  let admission = null;
  const scrollAt = {home:0,files:0,shares:0,transfers:0,settings:0};
  const current = () => win.location.pathname + win.location.search + win.location.hash;
  const auth = vue.reactive({status:'pending', epoch:0, session:null, checking:false, covered:false, showRetry:false});
  const setCovered = (/** @type {boolean} */ on) => {
    auth.showRetry = false;
    // CSS covers body-level top-layer UI immediately; its owner also destroys
    // private dialogs synchronously so a still-valid recheck cannot reopen them.
    win.document.documentElement.toggleAttribute('data-native-covered', on);
    // Do not wait for Vue's next patch: a queued focus/activation must not
    // enter the old view. Initial skeleton and failure actions stay usable.
    for (const surface of win.document.querySelectorAll?.('#workspace-entry > :is(.nv-main,.nv-bar)') || []) {
      surface.toggleAttribute('inert', on && !!admission);
    }
    auth.covered = on;
    if (on) win.KVault?.clearToasts?.();
  };
  const route = vue.reactive(fromAddress(initial,win.history.state?.kvaultFileFolder));
  const transfers = vue.reactive({count:0});
  const ws = vue.reactive({auth, route, transfers, notice:'', loginHref:workspaceLogin(win.location.origin,current()),
    feedback, navigate, closeFileTool, applyLocatedFolder, uploadTo, openTransfers, verifiedFetch, verify, logout, href, onUploadReceipt:null});
  let offTransfers = () => {};

  /** Short, non-sensitive feedback uses the existing polite capsule stack.
   * Return text only for an inline fallback, never announce a result twice.
   * @param {string} text @param {'success'|'info'|'warn'|'error'} [tone] @returns {string} */
  function feedback(text,tone='success') {
    if (!admission || inactive || auth.checking || auth.covered) return '';
    try {
      if (!win.KVault?.showToast) return text;
      const dialogs=Array.from(win.document.querySelectorAll?.('dialog[open]')||[]).filter(el=>el.matches(':modal'));
      const dialog=dialogs.at(-1);
      const shown=dialog?win.KVault.showToast(text,tone,{dialog}):win.KVault.showToast(text,tone);
      return shown===false?text:'';
    } catch { return text; }
  }

  function invalidate() {
    toolSession='';presented='';aliasPanel=false;
    auth.status = 'pending';
    auth.session = null;
    admission = null;
    auth.epoch++;
    epochSignal.abort();
    epochSignal = new AbortController();
    transfers.count = 0;
    ws.notice = '';
    offTransfers();
    offTransfers = () => {};
    for(const section of /** @type {Section[]} */(Object.keys(remembered))){scrollAt[section]=0;remembered[section]=nativeRoute(section);}
  }
  /** @param {Session} session */
  function accept(session) {
    const mode = session.mode;
    if(session.role!=='admin' || mode==='promo')win.KVaultConsistency?.forgetGlobalCheckpoint?.();
    if (mode === 'promo') {
      auth.status = 'anonymous';
      win.location.replace(promoAddress(session,current(),win.location.origin));
      return;
    }
    admission = session;
    auth.session = session;
    auth.status = session.role === 'admin' ? 'admin' : session.auth.authRequired ? 'guest' : 'open';
    if (auth.status === 'admin' && !ws.transfers?.syncSession) {
      offTransfers = win.KVaultTransferCenter?.subscribe((/** @type {{local:boolean,status:string}[]} */ rows) => {
        if (auth.status === 'admin') transfers.count = rows.filter(r => r.local && ['queued','running','paused'].includes(r.status)).length;
      }) || (() => {});
    }
  }

  // A deep link may open a read-only review. Only the transfer owner resolves its actual original target.
  function presentBookmark(){
    if(!admission||inactive||auth.checking||entry.url.href!==win.location.href)return;
    const b=resolveNativeBookmark(entry),canonical=newView(entry)==='transfers';
    const special=canonical&&['folder','retry','path'].some(k=>entry.params.has(k));
    const args=route.section==='transfers'?(b?.transferParams||(special?new URLSearchParams(entry.params):null)):null;
    if(!args){
      if(aliasPanel)ws.transfers?.close?.();aliasPanel=false;presented='';return;
    }
    if(presented===entry.url.href)return;
    presented=entry.url.href;aliasPanel=true;
    if(!b && args.has('path')){
      // Keep every explicit destination, including duplicates. The owner rejects ambiguity;
      // no invalid path is converted into a root upload or written back to the address bar.
      for(const path of args.getAll('path'))args.append('folder',path);args.delete('path');
    }
    if(ws.transfers?.openEntry)void ws.transfers.openEntry(args);
    else ws.notice='传输面板暂时不可用；未开始任何传输。';
  }

  /** Initial head-start value or a fresh check; a slower prior response cannot reopen a lost session.
   * A foreground probe covers private DOM but preserves an uninterrupted, still-valid desktop session.
   * @param {Promise<unknown>|null} [first] @param {boolean} [probe] @param {boolean} [denied] */
  function verify(first = null, probe = false, denied = false) {
    return startCheck(first, denied ? 'denied' : probe ? 'foreground' : 'initial');
  }

  function cancelCheck() {
    checkJob?.controller.abort();
    checkJob = null;
  }

  /** @typedef {'initial'|'foreground'|'denied'|'policy'} CheckMode */
  /** @param {Promise<unknown>|null} first @param {CheckMode} mode */
  function startCheck(first, mode) {
    if (mode === 'policy' && checkJob?.done) return checkJob.done;
    cancelCheck();
    checkJob = {controller:new AbortController()};
    checkJob.done = runCheck(checkJob.controller,first,mode);
    return checkJob.done;
  }

  /** @param {AbortController} job @param {Promise<unknown>|null} first @param {CheckMode} mode */
  async function runCheck(job, first, mode) {
    const probe = mode === 'foreground' || mode === 'policy';
    entry = readWorkspaceRoute(win.location.href);
    if (!probe) invalidate();
    if (mode !== 'policy') {
      auth.checking = true;
      setCovered(true);
    }
    // Mask private surfaces immediately. Only a slow foreground check needs a retry UI.
    const hint = mode === 'foreground' ? setTimeout(() => {
      if (checkJob?.controller === job && !inactive) auth.showRetry = true;
    }, 1000) : undefined;
    // Bound both response headers and JSON consumption. The initial head-start
    // promise and older fetch implementations may ignore an abort signal.
    const deadline = setTimeout(() => job.abort(), 12_000);
    /** @type {Promise<never>} */
    const cancelled = new Promise((_,reject) => {
      job.signal.addEventListener('abort', () => reject(new DOMException('Session check cancelled','AbortError')), {once:true});
    });
    try {
      const source = admissionRoute(entry);
      let session = await Promise.race([
        first ? first.then(value => deriveWorkspaceSession(value,source)) : loadWorkspaceSession(source,{signal:job.signal,continuity:true}),
        cancelled,
      ]);
      if (checkJob?.controller !== job) return;
      if (mode === 'denied' && session.role === 'admin') throw new Error('SESSION_REJECTED');
      // Navigation may continue during a business refusal. Scope any downgrade to the current URL.
      if (mode === 'policy' && session.role !== 'admin') session = deriveWorkspaceSession(session.auth,admissionRoute(entry));
      // Tags never grant admission. Losing or changing an established tag
      // invalidates private state even for another login with the same role.
      const previousTag = admission?.auth.viewerTag;
      const changed = previousTag !== undefined && previousTag !== session.auth.viewerTag;
      if (probe && admission && !changed && session.role === admission.role && session.mode === admission.mode) {
        auth.session = admission = session;
      } else {
        if (probe) invalidate();
        accept(session);
      }
    } catch {
      if (checkJob?.controller !== job) return;
      if (probe) invalidate();
      auth.status = 'error';
    } finally {
      clearTimeout(deadline);
      clearTimeout(hint);
      if (checkJob?.controller === job) {
        checkJob = null;
        if (mode !== 'policy') { auth.checking = false; setCovered(inactive); presentBookmark(); }
      }
    }
  }

  /** Only verified administrator requests may enter this helper; never retry a mutation on expiry.
   * @param {string|URL} target @param {RequestInit} [init] @returns {Promise<Response>} */
  async function verifiedFetch(target, init = {}) {
    const url = new URL(target,win.location.origin);
    if (url.origin !== win.location.origin || !url.pathname.startsWith('/api/') ||
        auth.status !== 'admin' || auth.checking || auth.covered || inactive) throw new DOMException('Not admitted', 'AbortError');
    const epoch = auth.epoch;
    const local = new AbortController();
    const owner = epochSignal.signal;
    const cancel = () => local.abort();
    // Browsers with AbortSignal.any also cancel body consumption after headers;
    // on older clients the joined cancellation signal lives with its component/epoch.
    const signals = init.signal ? [owner,init.signal] : [owner];
    let signal = owner;
    if (signals.length > 1) {
      if (typeof AbortSignal.any === 'function') signal = AbortSignal.any(signals);
      else {
        for (const s of signals) {
          if (s.aborted) cancel();
          else s.addEventListener('abort',cancel,{ once:true, signal:local.signal });
        }
        signal = local.signal;
      }
    }
    const r = await win.fetch(url, {...init, signal, credentials:'same-origin',cache:'no-store',redirect:'error'});
    if (auth.epoch !== epoch || auth.status !== 'admin') throw new DOMException('Session changed','AbortError');
    let unavailable = false;
    if (r.status === 503 && r.headers.get('Content-Type')?.includes('application/json')) {
      const body = await r.clone().json().catch(() => null);
      unavailable = ['ADMIN_AUTH_NOT_CONFIGURED','SESSION_UNAVAILABLE'].includes(body?.error?.code);
    }
    if (epoch !== auth.epoch || auth.status !== 'admin') throw new DOMException('Session changed','AbortError');
    if (r.status === 401 || unavailable) {
      if(r.status===401)win.KVaultConsistency?.forgetGlobalCheckpoint?.();
      void verify(null,false,true);
      throw new DOMException('Session expired','AbortError');
    }
    if (r.status === 403) {
      // A provider refusal is not a logout. Toggling the foreground guard here
      // would reopen the rejected list and trigger another 403 indefinitely.
      await startCheck(null,'policy');
      if (epoch !== auth.epoch || auth.status !== 'admin') throw new DOMException('Session changed','AbortError');
    }
    return r;
  }

  /** @param {Section} section @param {Partial<NativeRoute>} [patch] */
  function targetRoute(section, patch = {}) {
    const from = route.section === section ? route : remembered[section];
    const next = {...from,...patch};
    if (section === 'home') { next.airdrop = ''; next.receive = false; }
    if (section === 'settings' && admission && auth.status !== 'admin') next.group = 'device';
    if(section==='shares'&&!('collectDraft' in patch)){
      next.collectDraft=false;
      if(!('path' in patch)&&(from.collectDraft||next.shareTab!==from.shareTab))next.path='';
    }
    if(section==='transfers'&&auth.status!=='admin')next.transferTab='queue';
    if (section==='files' && !('tool' in patch)) next.tool=''; // Opening a sheet never becomes the tab's default.
    if ('tool' in patch && !('collectDraft' in patch)) next.collectDraft=false;
    if (!('locate' in patch)) next.locate=''; // Direct navigation never replays a previous locate.
    return nativeRoute(section,next);
  }
  function homeCaps() {
    const p = new URLSearchParams();
    if (admission?.mode === 'guest-airdrop') p.set('receive','1');
    if (admission?.mode === 'guest-upload' || admission?.mode === 'open') p.set('upload','1');
    return p;
  }
  /** @param {Section} section @param {Partial<NativeRoute>} [patch] */
  function href(section,patch = {}) {
    const next=targetRoute(section,patch);
    if(next.section==='files' && route.section==='files' && !route.locate && Object.hasOwn(patch,'tool') && Object.keys(patch).every(k=>k==='tool')){
      // Change just the panel on this document, including when opened on a legacy path alias.
      // Keep caller-owned parameters (including repeated entries), the explicit empty folder, and opaque fragment.
      const url=new URL(win.location.href),p=url.searchParams;
      p.set('view','files');for(const k of ['section','tab','tool'])p.delete(k);if(next.tool)p.set('tool',next.tool);
      return '/?'+p+url.hash;
    }
    return nativeHref(next,homeCaps());
  }
  function closeFileTool(){
    if(auth.status!=='admin'||auth.checking||inactive||route.section!=='files'||!route.tool)return;
    if(toolSession && win.history.state?.kvFileTool===toolSession && typeof win.history.back==='function')win.history.back();
    else navigate('files',{tool:''},{replace:true}); // Direct/reloaded bookmark: stay in this library, never Back off-site.
  }
  /** @param {Section} section @param {Partial<NativeRoute>} [patch] @param {{replace?:boolean}} [options] */
  function navigate(section, patch = {}, options = {}) {
    if (!Object.hasOwn(remembered,section) || !admission || inactive || auth.checking ||
      (['files','shares'].includes(section) && auth.status!=='admin') || (section==='transfers'&&admission.mode==='guest-airdrop'))return;
    const next = targetRoute(section,patch), path = href(section,patch);
    if (path !== current()) {
      const own=next.section==='files' && next.tool && (!options.replace || (toolSession && win.history.state?.kvFileTool===toolSession));
      if(own && !toolSession)toolSession=String(Date.now())+':'+Math.random();
      win.history[options.replace ? 'replaceState' : 'pushState'](own?{kvFileTool:toolSession}:null,'',path);
    }
    entry=readWorkspaceRoute(win.location.href);lastReplay='';show(next);presentBookmark();
  }
  /** Follow the server-verified directory without overwriting the original URL or granting new scope.
   * @param {string} key @param {string} path @returns {boolean} */
  function applyLocatedFolder(key,path){
    if(!admission||inactive||auth.checking||auth.status!=='admin'||route.section!=='files'||!key||route.tool||
      route.locate!==key||(path!==''&&folder(path)!==path))return false;
    if(route.path!==path||route.q||route.category||route.scope!=='folder'||route.favorite||route.storage)
      show(nativeRoute('files',{...route,path,q:'',category:'',favorite:false,scope:'folder',storage:''}));
    return true;
  }
  /** @param {NativeRoute} next */
  function show(next) {
    const before = route.section;
    const changed = next.section !== before;
    const position = JSON.stringify(remembered[next.section]) === JSON.stringify(next) ? scrollAt[next.section] : 0;
    if (changed) scrollAt[before] = win.scrollY;
    remembered[before] = {...route};
    Object.assign(route,next);
    ws.loginHref = workspaceLogin(win.location.origin,current());
    if (changed) Promise.resolve().then(() => { if (route.section === next.section) win.scrollTo(0,position); });
  }
  function replay() {
    const next=readWorkspaceRoute(win.location.href),oldFolder=win.history.state?.kvaultFileFolder;
    const key=JSON.stringify([next.url.href,typeof oldFolder==='string'?oldFolder:'']);
    if(key===lastReplay)return;
    lastReplay=key;entry=next;
    let same=false;
    if(admission&&!auth.checking){
      const checked=deriveWorkspaceSession(admission.auth,admissionRoute(next));
      same=checked.role===admission.role&&checked.mode===admission.mode;
    }
    // Stop the previous principal before publishing a route requiring a different scope.
    if(same){show(fromAddress(next,oldFolder));presentBookmark();}
    else{void verify();show(fromAddress(next,oldFolder));}
  }
  // If a transfer service fails to install, never reload an old alias or trigger an upload fallback.
  /** @param {string} [path] */
  function uploadTo(path){if(admission&&!inactive&&!auth.checking)ws.notice='传输面板暂不可用。';}
  /** @param {TransferTab} [tab] @param {string} [path] */
  function openTransfers(tab='queue',path){if(admission&&!inactive&&!auth.checking)navigate('transfers',{transferTab:tab});}
  async function logout() {
    if (auth.status !== 'admin' || inactive || auth.checking) return;
    cancelCheck();
    win.KVaultConsistency?.forgetGlobalCheckpoint?.();
    invalidate(); setCovered(true);
    try {
      const r = await win.fetch('/api/auth/logout',{method:'POST',credentials:'same-origin',redirect:'error'});
      if (!r.ok) throw new Error('LOGOUT_FAILED');
      try { win.localStorage.setItem('kvault:native-session-closed',String(Date.now())); } catch { /* storage optional */ }
      void verify();
    } catch { auth.status = 'error'; setCovered(false); }
  }
  const visibility = () => {
    const hidden = win.document.visibilityState === 'hidden';
    if (inactive === hidden) return;
    inactive = hidden;
    if (inactive) { if (admission) setCovered(true); }
    else if (admission) void verify(null,true);
    else if (!auth.checking && auth.status==='error') setCovered(false);
  };
  win.addEventListener('popstate',replay);
  win.addEventListener('hashchange',replay);
  win.addEventListener('kvault:session-lost',() => { void verify(null,false,true); });
  win.addEventListener('storage',e => { if (e.key === 'kvault:native-session-closed') { win.KVaultConsistency?.forgetGlobalCheckpoint?.();void verify(); } });
  win.addEventListener('pagehide',() => { cancelCheck(); inactive = true; invalidate(); setCovered(true); });
  win.addEventListener('pageshow',e => { if (e.persisted) { inactive = false; void verify(); } });
  win.document.addEventListener('visibilitychange',visibility);
  return ws;
}
