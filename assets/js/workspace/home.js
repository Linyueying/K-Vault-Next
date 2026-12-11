// @ts-check
import { loadClassic, loadStyle } from './assets.js';
import { homeTemplate } from './home-template.js';

/** @typedef {import('./workspace.js').MountContext} MountContext */
/** @typedef {import('./workspace.js').WorkspaceMount} WorkspaceMount */
/** @typedef {import('./session.js').Session} Session */
/** @typedef {import('./routes.js').WorkspaceRoute} WorkspaceRoute */
/** @typedef {{ok:boolean,status:number,data:object|null}} HomeStatus */
export { homeTemplate };
export const styles = [
  '/assets/vendor/fontawesome/css/all.min.css',
  '/assets/css/design-system.css',
  '/assets/css/theme.css',
  '/assets/css/transfer-console.css',
  '/assets/css/product-controls.css',
  '/assets/css/home-workbench.css',
];
// Dynamic classic script elements with async=false execute in append order
// but fetch concurrently. Keep the exact core/engine/helper dependency order.
export const classicScripts = [
  '/assets/js/app-core.js',
  '/assets/js/download-engine.js',
  '/assets/js/upload-engine.js?v=4',
  '/assets/vendor/qrcode.js',
  '/assets/js/airdrop-wire.js',
  '/assets/js/home-workbench.js',
];
export const brandingScript = '/assets/js/branding.js';
/** @type {Promise<HomeStatus>|undefined} */
let firstStatus;

/**
 * Home-only work, already role/route-gated by the shell. On a cold home start,
 * network and stylesheet loading can overlap Vue startup. Imports alone do not
 * fetch status or add view resources.
 * @param {Session} session
 * @returns {Promise<unknown>}
 */
export function prepare(session) {
  if (!firstStatus && session.mode !== 'guest-airdrop') {
    firstStatus = fetch('/api/status', { credentials: 'same-origin', cache: 'no-store' })
      .then(async r => ({ok:r.ok,status:r.status,data:await r.json().catch(() => null)}))
      .catch(() => ({ok:false,status:0,data:null}));
  }
  return Promise.all([...styles.map(loadStyle), ...classicScripts.map(loadClassic),
    import('../product-corner-path.js').catch(() => {})]);
}

/**
 * Mount HTML before classic home behavior/branding bind their controls. No
 * home asset or read is started by a cold settings or promo visit.
 * @param {HTMLElement} host
 * @param {MountContext} context
 * @returns {Promise<WorkspaceMount>}
 */
export async function mount(host, context) {
  host.innerHTML = homeTemplate;
  const win = /** @type {Window & {
    KVaultHomeWorkbench?: (session:Session, active:()=>boolean,status:Promise<HomeStatus>|undefined,goUploads:()=>void) => {onRoute:(route:WorkspaceRoute)=>void,deactivate:()=>void},
    KVault?: {initNavbar?:(host:HTMLElement)=>void}, ThemeManager?:{refreshToggles?:()=>void}
  }} */ (window);
  try {
    await Promise.all([prepare(context.session), loadClassic(brandingScript)]);
  } catch (error) {
    host.replaceChildren();
    firstStatus = undefined;
    throw error;
  }
  win.KVault?.initNavbar?.(host);
  win.ThemeManager?.refreshToggles?.();

  /** @type {ReturnType<NonNullable<typeof win.KVaultHomeWorkbench>>|undefined} */
  let view;
  return {
    activate(route) {
      document.body.classList.add('home-body');
      view ||= win.KVaultHomeWorkbench(context.session, () => context.getRoute().view === 'home', firstStatus,
        () => context.navigate(context.href('uploads')));
      view.onRoute(route);
    },
    deactivate() {
      document.body.classList.remove('home-body');
      view?.deactivate();
    },
  };
}
