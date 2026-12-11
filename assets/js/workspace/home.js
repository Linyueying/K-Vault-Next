// @ts-check
import { loadClassic, loadStyle } from './assets.js';
import { homeTemplate } from './home-template.js';

/** @typedef {import('./workspace.js').MountContext} MountContext */
/** @typedef {import('./workspace.js').WorkspaceMount} WorkspaceMount */
/** @typedef {import('./session.js').Session} Session */
/** @typedef {import('./routes.js').WorkspaceRoute} WorkspaceRoute */

/**
 * Mount HTML before any classic behavior binds its controls. The old graph
 * remains ordered; nothing on this list is fetched for cold settings or promo.
 * @param {HTMLElement} host
 * @param {MountContext} context
 * @returns {Promise<WorkspaceMount>}
 */
export async function mount(host, context) {
  const styles = [
    '/assets/vendor/fontawesome/css/all.min.css',
    '/assets/css/design-system.css',
    '/assets/css/theme.css',
    '/assets/css/transfer-console.css',
    '/assets/css/product-controls.css',
    '/assets/css/home-workbench.css',
  ];
  const styled = Promise.all(styles.map(loadStyle));
  host.innerHTML = homeTemplate;
  const win = /** @type {Window & {
    KVaultHomeWorkbench?: (session:Session, active:()=>boolean) => {onRoute:(route:WorkspaceRoute)=>void,deactivate:()=>void},
    KVault?: {initNavbar?:(host:HTMLElement)=>void}, ThemeManager?:{refreshToggles?:()=>void}
  }} */ (window);
  try {
    // Statically ordered core/engines; branding and QR have no dependency on each other.
    const scripts = (async () => {
      await loadClassic('/assets/js/app-core.js');
      await loadClassic('/assets/js/download-engine.js');
      await loadClassic('/assets/js/upload-engine.js?v=4');
      await Promise.all([
        loadClassic('/assets/js/branding.js'),
        loadClassic('/assets/vendor/qrcode.js'),
        import('../product-corner-path.js').catch(() => {}),
      ]);
      await loadClassic('/assets/js/home-workbench.js');
    })();
    await Promise.all([styled, scripts]);
  } catch (error) {
    host.replaceChildren();
    throw error;
  }
  win.KVault?.initNavbar?.(host);
  win.ThemeManager?.refreshToggles?.();

  /** @type {ReturnType<NonNullable<typeof win.KVaultHomeWorkbench>>|undefined} */
  let view;
  return {
    activate(route) {
      document.body.classList.add('home-body');
      view ||= win.KVaultHomeWorkbench(context.session, () => context.getRoute().view === 'home');
      view.onRoute(route);
    },
    deactivate() {
      document.body.classList.remove('home-body');
      view?.deactivate();
    },
  };
}
