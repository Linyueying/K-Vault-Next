// @ts-check
import {resolvePageRoute} from './routes.js';
import {loadScript, loadStyle, setViewStyles} from './workspace-assets.js';
import {commonStyles, commonScripts, productCornerModule, workspaceHtmlAttrs} from './workspace-resources.js';
import WorkspaceDock from './workspace-dock.js';

const win = /** @type {any} */ (window);
const knownSettings = /^#(?:device|storage|security|services|site|maintenance)-settings$/;
/** @param {'admin'|'home'|'upload'} id @returns {void} Apply only the current view's scoped page defaults. */
function setPresentation(id) {
  setViewStyles(id);
  const html = document.documentElement;
  for (const key of ['data-product-corners','data-default-system-theme']) if (!(key in workspaceHtmlAttrs[id])) html.removeAttribute(key);
  for (const [name,value] of Object.entries(workspaceHtmlAttrs[id])) html.setAttribute(name,value);
  html.dataset.workspace = id;
  win.ThemeManager?.refreshDefault?.();
  document.body.classList.toggle('home-body', id === 'home');
  document.title = id === 'home' ? 'K-Vault-NEXT' : id === 'admin' ? 'K-Vault · 管理后台' : '上传 · K-Vault-NEXT';
  // Decorative path rendering is optional; it never blocks a working view.
  import(productCornerModule).catch(() => {});
}
/** Confirm admin access independently of file and settings APIs. @returns {Promise<{authRequired:boolean, authenticated:boolean}>} */
async function checkSession() {
  const res = await fetch('/api/auth/check',{credentials:'include',cache:'no-store'});
  if (res.status === 401) return {authRequired:true,authenticated:false};
  if (!res.ok) throw Error('认证检查失败，请重试');
  const data = await res.json();
  if (typeof data?.authRequired !== 'boolean' || typeof data.authenticated !== 'boolean') throw Error('认证检查失败，请重试');
  return data;
}
/** @param {URL} url @returns {string} Never put an unapproved fragment (particularly a secret) in a login query. */
function loginUrl(url) {
  let hash = knownSettings.test(url.hash) && /^\/admin\/system\/?$/.test(url.pathname) ? url.hash : '';
  let pathname = url.pathname;
  if (/^\/admin\/(storage|access)\/?$/.test(pathname)) {
    hash = pathname.includes('storage') ? '#storage-settings' : '#services-settings';
    pathname = '/admin/system';
  }
  return '/login.html?redirect=' + encodeURIComponent(pathname+url.search+hash);
}
/** @param {HTMLElement} mount @param {any} api @returns {void} Delegate *after* local link/form handlers, but before the document's leave guard. */
function attachNavigation(mount,api) {
  mount.addEventListener('click', event => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download') || (link.target && link.target.toLowerCase() !== '_self')) return;
    const url = new URL(link.href,location.href);
    if (url.origin !== location.origin || resolvePageRoute(url.pathname)?.kind !== 'workspace') return;
    // The file tab remembers the last file context; explicitly addressed deep links always win.
    if (link.dataset.dockSlot === '1' && win.kvApp?._fileHref?.startsWith('/admin/files')) {
      const remembered = new URL(win.kvApp._fileHref,location.origin);
      url.search = remembered.search;
    }
    if (url.href === location.href) { event.preventDefault(); return; }
    event.preventDefault();
    // Let the in-document admin sections retain their original enter motion and state.
    if (api.readyAdmin() && (link.dataset.dockSlot === '1' || link.dataset.dockSlot === '2')) {
      win.kvApp.goSection(link.dataset.dockSlot === '1' ? 'files' : 'system', url.pathname+url.search+url.hash);
    } else api.navigate(url.href);
  });
  mount.addEventListener('submit', event => {
    const form = event.target;
    if (event.defaultPrevented || !(form instanceof HTMLFormElement) || form.id !== 'homeSearch' || form.method !== 'get') return;
    const url = new URL(form.action,location.href);
    if (url.origin !== location.origin || resolvePageRoute(url.pathname)?.kind !== 'workspace') return;
    if (form.target && form.target.toLowerCase() !== '_self') return;
    url.search = '';
    for (const [name,value] of new FormData(form)) if (typeof value === 'string') url.searchParams.append(name,value); else return;
    event.preventDefault(); api.navigate(url.href);
  });
}

/** Start one persistent Vue root for home, files/settings and advanced uploads.
 * @param {{id:string,kind:string,pathname:string}} route First allowlisted workspace route. @returns {Promise<void>} */
export async function startWorkspace(route) {
  const mount = document.getElementById('kv-entry');
  if (!mount || !['home','admin','upload'].includes(route.id) || win.KVaultWorkspace) return;
  const initial = /** @type {'home'|'admin'|'upload'} */ (route.id);
  setPresentation(initial);
  await Promise.all([...commonStyles.map(url => loadStyle(url)), ...commonScripts.map(loadScript)]);
  const {h,shallowReactive,reactive,markRaw,nextTick,createApp} = win.Vue;
  const owners = shallowReactive({home:null,admin:null,upload:null});
  const hrefs = reactive({home:'',admin:'',upload:''});
  const state = shallowReactive({view:initial, busy:true, error:'', adminSection:'files', session:null});
  let visit = 0, uploadSource = '/', started = false;
  const imported = new Map();
  /** @param {string} name @returns {Promise<object>} Only enter a whitelisted view; retry failed resources. */
  function obtain(name) {
    if (!imported.has(name)) {
      const promise = name === 'admin' ? import('./admin-view.js').then(m => m.loadAdminView()) :
        name === 'upload' ? import('./upload-view.js').then(m => m.loadUploadView()) :
          import('./home-view.js').then(m => m.loadHomeView());
      imported.set(name,promise.catch(error => { imported.delete(name); throw error; }));
    }
    return imported.get(name);
  }
  /** @param {URL} url @param {boolean} push @returns {Promise<void>} Discard stale loads/auth results without destroying owners. */
  async function show(url,push) {
    const target = url.origin === location.origin ? resolvePageRoute(url.pathname) : null;
    if (!target || target.kind !== 'workspace') return;
    if (target.id !== 'admin' && target.id !== 'upload' && target.id !== 'home') return;
    const dest = target.id, from = state.view, seq = ++visit;
    let preflight = null;
    // A guest with an active owner may be headed for a different *document* (login).
    // Decide before changing the URL, hiding the owner's view, or clearing transfer history.
    if (started && push && from !== 'admin' && dest === 'admin' && win.KVaultTransferNavigation.hasActive()) {
      try { preflight = await checkSession(); }
      catch { /* The normal retry surface handles transient authentication failures. */ }
      if (seq !== visit) return;
      if (preflight?.authRequired && !preflight.authenticated && win.KVaultTransferNavigation.offerLogin(loginUrl(url))) return;
    }
    const old = location.href, same = old === url.href;
    if (started && from === 'admin' && dest !== 'admin') win.kvApp?.suspendWorkspace();
    if (dest === 'upload' && from !== 'upload' && push) uploadSource = old.slice(location.origin.length);
    // Store the source alongside this entry so Back/Forward don't accidentally borrow a later panel's origin.
    if (push && !same) history.pushState(dest === 'upload' ? {kvaultUploadFrom:uploadSource} : null,'',url);
    if (dest === 'upload' && !push) {
      const source = history.state?.kvaultUploadFrom;
      uploadSource = typeof source === 'string' && source.startsWith('/') && !source.startsWith('//') &&
        resolvePageRoute(new URL(source,location.origin).pathname)?.kind === 'workspace' ? source : '/';
    }
    setPresentation(dest);
    state.view = dest;
    state.error = '';
    // Reverify an existing admin owner on return without canceling its in-flight operations.
    const verify = dest === 'admin' && (!owners.admin || from !== 'admin' || !state.session);
    state.busy = !owners[dest] || verify;
    if (dest === 'admin') state.adminSection = /^\/admin\/(system|storage|access)\/?$/.test(url.pathname) ? 'system' : 'files';
    if (!same || !push) hrefs[dest] = url.href;
    started = true;
    try {
      if (verify) {
        const session = preflight || await checkSession();
        if (seq !== visit) return;
        if (!session.authRequired || !session.authenticated) {
          if (state.session) win.dispatchEvent(new Event('kvault:session-lost'));
          if (!session.authRequired) throw Error('此站点尚未配置管理员登录');
          if (win.KVaultTransferNavigation.offerLogin(loginUrl(url))) {
            state.error = '请在新标签页登录，本页传输仍在继续'; state.busy = false; return;
          }
          location.replace(loginUrl(url)); return;
        }
        state.session = session;
      }
      const previous = owners[dest];
      const view = previous || await obtain(dest);
      if (seq !== visit) return;
      owners[dest] = markRaw(view);
      state.busy = false;
      await nextTick();
      if (seq !== visit) return;
      if (dest === 'admin' && previous) win.kvApp?.resumeWorkspace(history.state);
      window.scrollTo(0,0);
    } catch (error) {
      if (seq !== visit) return;
      state.busy = false;
      state.error = error?.message || '工作区暂时无法加载';
    }
  }
  const api = {
    /** @param {string} href @returns {Promise<void>} */
    navigate(href) { return show(new URL(href,location.href),true); },
    activeView:() => state.view,
    // No key, URL or provider data crosses owners. The admin reads its authorized list itself.
    filePublished:() => win.kvApp?.noteWorkspaceReceipt(),
    returnHref:() => uploadSource,
    /** @param {() => boolean} check @returns {() => void} */
    registerTaskSource: check => win.KVaultTransferNavigation.watch(check),
    readyAdmin:() => state.view === 'admin' && !state.busy && !state.error && !!win.kvApp,
    /** @param {string} section @returns {void} */
    syncAdminSection(section) { if (state.view === 'admin' && section !== 'suspended') state.adminSection = section; },
  };
  win.KVaultWorkspace = api;
  win.addEventListener('kvault:session-lost',() => {
    visit++; // an already-running protected import or check cannot resurrect this revoked owner
    state.session = null;
    if (state.view === 'admin') { state.busy = false; state.error = '登录已失效，请重新登录'; }
    owners.admin = null;
    win.KVaultTransferCenter?.setHistoryEnabled(false);
  });
  const app = createApp({
    name:'WorkspaceRoot',
    render() {
      const visible = id => state.view === id && !state.busy && !state.error;
      const nodes = Object.keys(owners).map(id => owners[id] ? h('div',{
        key:id,'data-workspace-view':id,hidden:!visible(id),inert:!visible(id),
      },[h(owners[id],{...(id === 'admin' ? {workspaceSession:state.session} :
        {routeHref:hrefs[id],workspaceActive:visible(id)})})]) : null);
      if (state.busy || state.error) nodes.push(h('main',{class:'workspace-status',role:state.error?'alert':'status'},
        state.error ? [h('h1','工作区暂时无法打开'),h('p',state.error),
          h('button',{type:'button',class:'btn',onClick:()=>show(new URL(location.href),false)},'重试'),
          h('a',{class:'btn',href:'/'},'返回首页')] : '正在加载…'));
      if (state.view !== 'upload') nodes.push(h(WorkspaceDock,{key:'dock',position:state.view === 'home' ? 0 : state.adminSection === 'system' ? 2 : 1}));
      return h('div',{id:'kv-workspace'},nodes);
    },
  });
  win.KVaultControls?.installVue(app);
  app.mount(mount);
  attachNavigation(mount,api);
  win.addEventListener('popstate',() => { void show(new URL(location.href),false); });
  // Same-document anchor links can also be entered by manually editing the location.
  await show(new URL(location.href),false);
}
