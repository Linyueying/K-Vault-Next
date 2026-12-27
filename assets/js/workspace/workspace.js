// @ts-check
import { legacyDocument, legacyHref, readWorkspaceRoute, workspaceHref, workspaceLogin, workspaceReturn } from './routes.js';
import { loadWorkspaceSession } from './session.js';
import { loadClassic, workspaceBootScripts } from './assets.js';

/** @typedef {import('./routes.js').WorkspaceView} WorkspaceView */
/** @typedef {import('./routes.js').WorkspaceRoute} WorkspaceRoute */
/** @typedef {import('./session.js').Session} Session */
/** @typedef {'home'|'admin'|'uploads'} ViewGroup */
/** @typedef {{activate?:(route:WorkspaceRoute,historyReplay?:boolean)=>void|Promise<void>,deactivate?:()=>void}} WorkspaceMount */
/** @typedef {{getRoute:()=>WorkspaceRoute,session:Session,href:typeof workspaceHref,navigate:(href:string)=>void}} MountContext */
/** @typedef {{mount:(host:HTMLElement,context:MountContext)=>Promise<WorkspaceMount>,prepare?:(session:Session)=>Promise<unknown>}} ViewModule */
/** @typedef {{local:boolean,status:string}} TransferSnapshot */
/** @typedef {{h:(tag:string|object, props?:object, children?:any)=>any, createApp:(arg:{render:()=>any})=>{mount:(node:HTMLElement)=>void}, shallowRef:<T>(v:T)=>{value:T},nextTick:()=>Promise<void>}} VueRuntime */

const win = /** @type {Window & {Vue?:VueRuntime, KVaultTransferCenter?:{subscribe:(fn:(rows:readonly TransferSnapshot[])=>void)=>()=>void}}} */ (window);
const entry = /** @type {HTMLElement} */ (document.getElementById('workspace-entry'));
const boot = /** @type {HTMLElement} */ (document.getElementById('workspace-bootstrap'));
const bootNote = /** @type {HTMLElement} */ (document.getElementById('workspace-bootstrap-note'));
const bootRetry = /** @type {HTMLButtonElement} */ (document.getElementById('workspace-bootstrap-retry'));
const bootLogin = /** @type {HTMLAnchorElement} */ (document.getElementById('workspace-bootstrap-login'));
/** @type {Record<WorkspaceView, string>} */
const viewLabels = { home: '首页', files: '文件', settings: '设置', uploads: '高级上传' };
/** @type {Record<WorkspaceView, ViewGroup>} */
const groups = { home: 'home', files: 'admin', settings: 'admin', uploads: 'uploads' };
/** @type {Partial<Record<ViewGroup,()=>Promise<ViewModule>>>} */
const mounts = {
  home: () => import('./home.js'),
  admin: () => import('./management.js'),
  uploads: () => import('./uploads.js'),
};

/** @param {Session} session @param {WorkspaceView} view @returns {boolean} */
function canEnter(session, view) {
  return view === 'home' || (session.mode !== 'guest-airdrop' && view === 'uploads') || session.role === 'admin';
}

/** @param {string} href @param {Session} session @returns {string} */
function promoHref(href, session) {
  const params = new URLSearchParams({ from: workspaceReturn(href, location.origin) });
  if (session.canPublicReceive) params.set('receive', '1');
  if (session.canPublicUpload) params.set('upload', session.auth.authRequired ? 'guest' : 'public');
  return '/promo.html?' + params;
}

/**
 * Vue is the one persistent workspace shell; existing classic home logic remains
 * owned by its home view. Route selection gates both DOM and data before mounts.
 * @param {HTMLElement} root
 * @param {Session} session
 * @param {WorkspaceRoute} initial
 */
function mountWorkspace(root, session, initial) {
  if (!win.Vue) throw new Error('VUE_UNAVAILABLE');
  const { createApp, h, shallowRef, nextTick } = win.Vue;
  const current = shallowRef(initial);
  const activeTransfers = shallowRef(0);
  const activeError = shallowRef(false);
  /** @type {Map<ViewGroup,Promise<WorkspaceMount>>} */
  const mounted = new Map();
  /** @type {WorkspaceMount|undefined} */
  let active;
  /** @type {ViewGroup|undefined} */
  let activeGroup;
  let revision = 0;

  /** @type {typeof workspaceHref} */
  function hrefForView(view, params, hash) {
    const query = new URLSearchParams(params);
    if (view === 'home' && (session.mode === 'guest-upload' || session.mode === 'open')) query.set('upload', '1');
    return workspaceHref(view, query, hash);
  }
  // Read-only local count: no controls/history sync or private names in shell.
  win.KVaultTransferCenter?.subscribe(rows => {
    activeTransfers.value = rows.filter(r => r.local &&
      (r.status === 'queued' || r.status === 'running' || r.status === 'paused')).length;
  });

  /** @param {string} href */
  function navigate(href) {
    const path = workspaceReturn(href, location.origin);
    history.pushState(null, '', path);
    void activate(readWorkspaceRoute(location.href));
  }

  /** @param {WorkspaceRoute} route @param {boolean} [historyReplay] */
  async function activate(route, historyReplay = false) {
    const request = ++revision;
    const group = groups[route.view];
    const allowed = canEnter(session, route.view);
    if ((!allowed || group !== activeGroup) && active) {
      active.deactivate?.();
      active = undefined;
      activeGroup = undefined;
    }
    current.value = route;
    activeError.value = false;
    await nextTick();
    if (!allowed || request !== revision || !mounts[group]) return;
    const host = root.querySelector(`[data-workspace-view="${group}"]`);
    if (!(host instanceof HTMLElement)) return;
    let task = mounted.get(group);
    if (!task) {
      task = mounts[group]().then(view => view.mount(host, {
        getRoute: () => current.value, session, href: hrefForView, navigate,
      }));
      mounted.set(group, task);
    }
    try {
      const implementation = await task;
      if (request !== revision) return;
      active = implementation;
      activeGroup = group;
      await implementation.activate?.(route, historyReplay);
    } catch {
      if (mounted.get(group) === task) mounted.delete(group);
      if (request === revision) activeError.value = true;
    }
  }

  /** @param {MouseEvent} event @param {string} href */
  function internalLink(event, href) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  }

  /** @typedef {{view:WorkspaceView,href:string,label:string}} NavEntry */
  const links = /** @type {WorkspaceView[]} */ (['home', 'files', 'settings', 'uploads'])
    .filter(view => canEnter(session, view)).map(view => ({view, href: hrefForView(view), label: viewLabels[view]}));
  // Presentational components receive a projection, not the session/transfer
  // registry. View hosts remain keyed siblings so routing cannot recreate them.
  const WorkspaceNavigation = {
    name: 'WorkspaceNavigation',
    props: ['selected', 'links', 'follow'],
    /** @param {{selected:WorkspaceView,links:NavEntry[],follow:typeof internalLink}} props */
    setup(props) {
      return () => h('nav', { class: 'workspace-shell__nav', 'aria-label': '工作台' },
        props.links.map(({view, href, label}) => h('a', {
          key: view, href, 'aria-current': props.selected === view ? 'page' : undefined,
          onClick: (/** @type {MouseEvent} */ event) => props.follow(event, href),
        }, label)));
    },
  };

  const WorkspaceTransferSummary = {
    name: 'WorkspaceTransferSummary',
    props: ['count'],
    /** @param {{count:number}} props */
    setup(props) {
      return () => h('output', { class: 'workspace-shell__transfers', 'aria-live': 'polite', hidden: !props.count },
        props.count ? '传输进行中 · ' + props.count : '');
    },
  };

  function render() {
    const route = current.value;
    const group = groups[route.view];
    const allowed = canEnter(session, route.view);
    const label = viewLabels[route.view];
    const regionNodes = /** @type {ViewGroup[]} */ (['home', 'admin', 'uploads'])
      .map(key => h('div', { key, class: 'workspace-shell__view', 'data-workspace-view': key,
        hidden: !allowed || key !== group || activeError.value }));
    return h('div', { class: 'workspace-shell', 'data-workspace-mode': session.mode }, [
      session.mode !== 'guest-airdrop' ? h(WorkspaceNavigation, { selected: route.view, links, follow: internalLink }) : null,
      ...regionNodes,
      !allowed || !mounts[group] || activeError.value ? h('main', { class: 'workspace-shell__message' }, [
        h('h1', {}, label),
        !allowed ? h('p', {}, session.mode === 'open'
          ? '当前站点未配置管理员认证，仅保留公开入口。' : '此分区仅管理员可用。') : null,
        activeError.value ? h('p', { role: 'alert' }, '分区暂时无法加载。') : null,
        !allowed && session.mode === 'open' ? null : !allowed ? h('a', { class: 'workspace-shell__link', href: workspaceLogin(location.origin,
          route.url.pathname + route.url.search + route.url.hash) }, '登录工作台')
          : activeError.value ? h('button', { class: 'workspace-shell__retry', type: 'button',
            onClick: () => activate(current.value) }, '重试')
          : h('a', { class: 'workspace-shell__link', href: legacyHref(route), 'data-workspace-legacy': '' },
            `打开现有${label}页面`),
      ]) : null,
      h(WorkspaceTransferSummary, { count: activeTransfers.value }),
    ]);
  }
  createApp({ render }).mount(root);
  // Existing internal links keep real hrefs for bookmarks, native new tabs and
  // standalone pages. Only plain self navigation between workspace regions uses
  // the retained document; the original URL is written to browser history.
  root.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(target instanceof HTMLAnchorElement) || (target.target && target.target !== '_self') || target.hasAttribute('download')) return;
    const url = new URL(target.href, location.href);
    if (url.origin !== location.origin || !legacyDocument(url.pathname)) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
  window.addEventListener('popstate', () => activate(readWorkspaceRoute(location.href), true));
  void activate(initial);
}

async function start() {
  bootRetry.hidden = true;
  bootNote.hidden = true;
  bootLogin.hidden = true;
  boot.setAttribute('role', 'status');
  try {
    const route = readWorkspaceRoute(location.href);
    const session = await loadWorkspaceSession(route);
    if (session.mode === 'promo') {
      location.replace(promoHref(location.pathname + location.search + location.hash, session));
      return;
    }
    if (route.view === 'home') {
      // Only after the scoped session has admitted a cold home visit.
      void mounts.home().then(view => view.prepare?.(session)).catch(() => {});
    }
    await Promise.all(workspaceBootScripts.map(loadClassic));
    mountWorkspace(entry, session, route);
  } catch {
    boot.setAttribute('role', 'alert');
    bootNote.hidden = false;
    bootRetry.hidden = false;
    bootLogin.hidden = false;
    bootLogin.href = workspaceLogin(location.origin, location.pathname + location.search + location.hash);
  }
}

bootRetry.addEventListener('click', start);
void start();
