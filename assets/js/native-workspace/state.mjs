// @ts-check
import { readWorkspaceRoute, workspaceHref, workspaceLogin, workspaceReturn } from '../workspace/routes.js';
import { deriveWorkspaceSession, loadWorkspaceSession } from '../workspace/session.js';

/** Small checked surface of the pinned local Vue global used by the native shell.
 * @typedef {{reactive:<T extends object>(v:T)=>T, ref:<T>(v:T)=>{value:T},
 * computed:<T>(fn:()=>T)=>{readonly value:T}, watch:(source:()=>unknown,cb:(next:any)=>void,opts?:object)=>void,
 * watchSyncEffect:(fn:()=>void)=>void, nextTick:()=>Promise<void>, onBeforeUnmount:(fn:()=>void)=>void,
 * createApp:(root:object)=>{component:(name:string,definition:object)=>unknown,mount:(root:HTMLElement)=>unknown}}} NativeVue */
/** @typedef {'home'|'files'|'settings'} Section */
/** @typedef {{section:Section,path:string,category:string,q:string,scope:'all'|'folder',group:string,locate:string,airdrop:string,receive:boolean}} NativeRoute */
/** @typedef {import('../workspace/session.js').Session} Session */
const fileTypes = new Set(['image', 'video', 'audio', 'document']);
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
  const files = section === 'files';
  const category = files && fileTypes.has(value.category || '') ? value.category : '';
  const rawPath = value.path ?? '';
  // Invalid explicit folders must never become a successful root list/upload.
  return { section, path: files && rawPath !== '' ? folder(rawPath) || '/' : '', category: category || '',
    q: files ? clean(value.q, 480) : '', scope: files && (category || value.scope === 'all') ? 'all' : 'folder',
    group: section === 'settings' && groups.has(value.group || '') ? value.group || '' : '',
    locate: files ? clean(value.locate, 2048) : '',
    airdrop: section === 'home' && /^[0-9]{6}$/.test(value.airdrop || '') ? value.airdrop || '' : '',
    receive: section === 'home' && value.receive === true };
}

/** @param {ReturnType<typeof readWorkspaceRoute>} source */
export function fromAddress(source) {
  const p = source.params;
  return nativeRoute(source.view === 'uploads' ? 'home' : source.view, {path:p.getAll('folder').length > 1 ? '/' : p.has('folder') ? p.get('folder') || '' : p.get('path') || '',
    category:p.get('type') || p.get('category') || '', scope:p.get('scope') === 'all' ? 'all' : 'folder',
    q:p.get('q') || '', group:p.get('group') || '', locate:p.get('locate') || '',
    airdrop:(p.get('airdrop') || '').replace(/\D/g,'').slice(0,6),receive:p.get('receive') === '1'});
}

/** Only the real index is the native three-section entry during the parallel rollout.
 * @param {NativeRoute} route @param {URLSearchParams} [home] */
export function nativeHref(route, home = new URLSearchParams()) {
  const q = new URLSearchParams();
  if (route.section !== 'home') q.set('view', route.section);
  if (route.section === 'home') {
    for (const k of ['upload', 'receive', 'airdrop']) if (home.has(k)) q.set(k, home.get(k) || '');
  } else if (route.section === 'files') {
    if (route.path) q.set('folder', route.path);
    if (route.category) q.set('type', route.category);
    if (route.scope === 'all') q.set('scope','all');
    if (route.q) q.set('q',route.q);
    if (route.locate) q.set('locate',route.locate);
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
  return source.view === 'settings' && source.params.get('group') === 'device' &&
    (source.params.get('upload') === '1' || source.params.get('receive') === '1')
    ? {...source,view:/** @type {const} */ ('home')} : source;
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
 * @param {{reactive: Function}} vue @param {Window & {KVaultTransferCenter?:any}} win */
export function createWorkspace(vue, win) {
  const initial = readWorkspaceRoute(win.location.href);
  const remembered = {home:nativeRoute('home'), files:nativeRoute('files'), settings:nativeRoute('settings')};
  let entry = initial;
  let ticket = 0;
  let epochSignal = new AbortController();
  let inactive = false;
  /** @type {Session|null} */
  let admission = null;
  const scrollAt = {home:0,files:0,settings:0};
  const current = () => win.location.pathname + win.location.search + win.location.hash;
  const auth = vue.reactive({status:'pending', epoch:0, session:null, checking:false, covered:false});
  const setCovered = (/** @type {boolean} */ on) => {
    // CSS covers body-level top-layer UI immediately; its owner also destroys
    // private dialogs synchronously so a still-valid recheck cannot reopen them.
    win.document.documentElement.toggleAttribute('data-native-covered', on);
    auth.covered = on;
  };
  const route = vue.reactive(fromAddress(initial));
  const transfers = vue.reactive({count:0});
  const ws = vue.reactive({auth, route, transfers, notice:'', loginHref:workspaceLogin(win.location.origin,current()),
    navigate, uploadTo, openTransfers, verifiedFetch, verify, logout, href, onUploadReceipt:null});
  let offTransfers = () => {};

  function invalidate() {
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
    scrollAt.home = scrollAt.files = scrollAt.settings = 0;
    remembered.files = nativeRoute('files');
    remembered.settings = nativeRoute('settings');
  }
  /** @param {Session} session */
  function accept(session) {
    const mode = session.mode;
    if (mode === 'promo') {
      auth.status = 'anonymous';
      win.location.replace(promoAddress(session,current(),win.location.origin));
      return;
    }
    if (entry.view === 'uploads' || (entry.view === 'files' && (entry.params.has('locate') || ['trash','shares','transfers'].includes(entry.params.get('section') || ''))) || (entry.view === 'settings' && entry.url.hash && !entry.params.has('group') && session.role === 'admin')) {
      // Existing bookmarked destinations and pending retry/folder hints belong to
      // the retained original workflow in Phase 2. No duplicate shell or template.
      win.location.replace(workspaceHref(entry.view,entry.params,entry.url.hash));
      return;
    }
    admission = session;
    auth.session = session;
    auth.status = session.role === 'admin' ? 'admin' : session.auth.authRequired ? 'guest' : 'open';
    if (auth.status === 'admin') {
      offTransfers = win.KVaultTransferCenter?.subscribe((/** @type {{local:boolean,status:string}[]} */ rows) => {
        if (auth.status === 'admin') transfers.count = rows.filter(r => r.local && ['queued','running','paused'].includes(r.status)).length;
      }) || (() => {});
    }
  }

  /** Initial head-start value or a fresh check; a slower prior response cannot reopen a lost session.
   * A foreground probe covers private DOM but preserves an uninterrupted, still-valid desktop session.
   * @param {Promise<unknown>|null} [first] @param {boolean} [probe] @param {boolean} [denied] */
  async function verify(first = null, probe = false, denied = false) {
    const request = ++ticket;
    entry = readWorkspaceRoute(win.location.href);
    if (!probe) invalidate();
    auth.checking = true;
    setCovered(true);
    try {
      const source = admissionRoute(entry);
      const session = first ? deriveWorkspaceSession(await first,source) : await loadWorkspaceSession(source);
      if (request !== ticket) return;
      if (denied && session.role === 'admin') throw new Error('SESSION_REJECTED');
      if (probe && admission && session.role === admission.role && session.mode === admission.mode) {
        auth.session = admission = session;
      } else {
        if (probe) invalidate();
        accept(session);
      }
    } catch {
      if (request !== ticket) return;
      if (probe) invalidate();
      auth.status = 'error';
    } finally {
      if (request === ticket) { auth.checking = false; setCovered(inactive); }
    }
  }

  /** Only verified administrator requests may enter this helper; never retry a mutation on expiry.
   * @param {string|URL} target @param {RequestInit} [init] @returns {Promise<Response>} */
  async function verifiedFetch(target, init = {}) {
    const url = new URL(target,win.location.origin);
    if (url.origin !== win.location.origin || !url.pathname.startsWith('/api/') ||
        auth.status !== 'admin' || auth.checking || inactive) throw new DOMException('Not admitted', 'AbortError');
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
      void verify(null,false,true);
      throw new DOMException('Session expired','AbortError');
    }
    if (r.status === 403) {
      // A provider or business policy can also say forbidden. Recheck admission,
      // but do not discard the original rejection or replay its operation.
      await verify(null,true);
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
    if (!('locate' in patch) && ['path','q','category','scope'].some(k => k in patch)) next.locate = '';
    return nativeRoute(section,next);
  }
  function homeCaps() {
    const p = new URLSearchParams();
    if (admission?.mode === 'guest-airdrop') p.set('receive','1');
    if (admission?.mode === 'guest-upload' || admission?.mode === 'open') p.set('upload','1');
    return p;
  }
  /** @param {Section} section @param {Partial<NativeRoute>} [patch] */
  function href(section,patch = {}) { return nativeHref(targetRoute(section,patch),homeCaps()); }
  /** @param {Section} section @param {Partial<NativeRoute>} [patch] @param {{replace?:boolean}} [options] */
  function navigate(section, patch = {}, options = {}) {
    if (!Object.hasOwn(remembered,section) || !admission || inactive || auth.checking ||
      (section === 'files' && auth.status !== 'admin')) return;
    const next = targetRoute(section,patch), path = nativeHref(next,homeCaps());
    if (path !== current()) win.history[options.replace ? 'replaceState' : 'pushState'](null,'',path);
    show(next);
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
    const next = readWorkspaceRoute(win.location.href);
    if (!admission || auth.status !== 'admin' || next.view === 'uploads' || next.params.has('locate') ||
        ['trash','shares','transfers'].includes(next.params.get('section') || '') || (next.view === 'settings' && next.url.hash && !next.params.has('group'))) {
      entry = next;
      show(fromAddress(next));
      void verify();
      return;
    }
    show(fromAddress(next));
  }
  /** Undefined means personal default; '' explicitly means the verified root folder.
   * @param {string} [path] */
  function uploadTo(path) {
    if (!admission || inactive || auth.checking || admission.mode === 'guest-airdrop') return;
    const params = new URLSearchParams();
    if (path !== undefined) {
      if (auth.status !== 'admin' || (path !== '' && folder(path) !== path)) return;
      params.set('folder',path);
    }
    win.location.assign(workspaceHref('uploads',params));
  }
  /** @param {string} [tab] */
  function openTransfers(tab = 'history') {
    if (auth.status === 'admin' && tab === 'history' && !inactive && !auth.checking) {
      win.location.assign('/admin/transfers');
    } else uploadTo();
  }
  async function logout() {
    if (auth.status !== 'admin' || inactive || auth.checking) return;
    ++ticket;
    invalidate(); setCovered(true);
    try {
      const r = await win.fetch('/api/auth/logout',{method:'POST',credentials:'same-origin',redirect:'error'});
      if (!r.ok) throw new Error('LOGOUT_FAILED');
      try { win.localStorage.setItem('kvault:native-session-closed',String(Date.now())); } catch { /* storage optional */ }
      void verify();
    } catch { auth.status = 'error'; setCovered(false); }
  }
  const visibility = () => {
    inactive = win.document.visibilityState === 'hidden';
    if (inactive) { if (admission) setCovered(true); }
    else if (admission) void verify(null,true);
  };
  win.addEventListener('popstate',replay);
  win.addEventListener('kvault:session-lost',() => { void verify(null,false,true); });
  win.addEventListener('storage',e => { if (e.key === 'kvault:native-session-closed') void verify(); });
  win.addEventListener('pagehide',() => { ++ticket; inactive = true; invalidate(); setCovered(true); });
  win.addEventListener('pageshow',e => { if (e.persisted) { inactive = false; void verify(); } });
  win.document.addEventListener('visibilitychange',visibility);
  return ws;
}
