// @ts-check
import { loadClassic, loadStyle } from './assets.js';
import { readWorkspaceRoute } from './routes.js';

/** @typedef {import('./workspace.js').MountContext} MountContext */
/** @typedef {import('./routes.js').WorkspaceRoute} Route */
const adminStyles = [
  '/assets/vendor/glassfx/glass.css', '/assets/css/passkey.css',
  '/assets/css/quick-look.css', '/assets/css/admin.css',
];
export const styleOrder = [
  '/assets/vendor/fontawesome/css/all.min.css', '/assets/vendor/glassfx/glass.css',
  '/assets/css/design-system.css', '/assets/css/theme.css', '/assets/css/transfer-console.css',
  '/assets/css/passkey.css', '/assets/css/quick-look.css', '/assets/css/admin.css',
  '/assets/css/product-controls.css',
];
export const adminScripts = [
  '/assets/js/theme.js', '/assets/js/app-core.js', '/assets/js/download-engine.js',
  '/assets/js/preview-gestures.js', '/assets/js/quick-look.js',
  '/assets/vendor/webauthn/browser.js', '/assets/js/passkey.js',
  '/assets/js/transfer-center.js', '/assets/js/transfer-records.js', '/assets/js/collect-admin.js',
  '/assets/js/upload-metrics.js', '/assets/js/upload-engine.js', '/assets/js/admin-upload-ui.js',
  '/assets/js/device-preferences.js', '/assets/js/product-controls.js', '/assets/vendor/qrcode.js',
  '/assets/js/admin-format.js', '/assets/js/admin-settings-access.js', '/assets/js/admin-consistency.js', '/assets/js/admin-settings-storage.js',
  '/assets/js/admin-settings-brand.js', '/assets/js/admin-airdrop.js', '/assets/js/admin-settings-groups.js',
  '/assets/js/admin-shares.js', '/assets/js/admin-folder-node.js', '/assets/js/admin-files.js',
  '/assets/js/admin.js',
];

export function loadTemplate() { return import('./management-template.js'); }

/** @param {Route} route @returns {string} */
function sectionOf(route) {
  const {view, params, url} = route;
  if (view === 'settings') return 'system';
  const target = params.get('section') || url.pathname.split('/').filter(Boolean).pop();
  return target && ['shares','trash','transfers'].includes(target) ? target : 'files';
}

/** Enable page-level compatibility styles only in their original view.
 * Existing teleported dialogs still need their own styling while admin is visible.
 * @param {boolean} active */
function toggleStyles(active) {
  for (const node of document.querySelectorAll('link[rel="stylesheet"]')) {
    if (node instanceof HTMLLinkElement && adminStyles.includes(new URL(node.href).pathname)) {
      node.disabled = !active;
    }
  }
}

/** @param {HTMLElement} host @param {MountContext} context */
export async function mount(host, context) {
  if (context.session.role !== 'admin' || context.session.auth.authenticated !== true || context.session.auth.authRequired !== true) {
    throw Error('管理员权限未确认');
  }
  // Static, repository-owned template only. No personalized remote document or scripts are parsed.
  const {default: template} = await loadTemplate();
  const styles = Promise.all(styleOrder.map(loadStyle));
  try {
    // async=false preserves evaluation order while fetching all static assets together.
    await Promise.all([styles, ...adminScripts.map(loadClassic), import('../product-corner-path.js')]);
    if (!['files','settings'].includes(context.getRoute().view)) toggleStyles(false);
    const create = /** @type {any} */ (window).KVaultAdminWorkspace;
    if (!create?.mount) throw Error('管理界面未能加载');
    /** @param {string} section @param {string} [source] */
    const adminHref = (section, source) => {
      const link = source ? new URL(source, location.origin) : null;
      const params = link ? new URLSearchParams(link.search) : new URLSearchParams();
      params.delete('view');
      params.delete('section');
      const hash = link?.hash || '';
      if (section === 'system') return context.href('settings',params,hash);
      if (section !== 'files') params.set('section',section);
      return context.href('files',params,hash);
    };
    const root = document.createElement('div');
    root.id = 'admin-app';
    root.className = 'workspace-admin';
    root.setAttribute('v-cloak','');
    // The template is extracted from admin.html, compiled by the existing vendored Vue.
    root.innerHTML = template;
    try {
      host.replaceChildren(root);
      const app = create.mount(root, {
        session: context.session.auth, sectionOf, adminHref,
        getRoute: () => readWorkspaceRoute(location.href),
        navigate: context.navigate,
        goHome: () => context.navigate(context.href('home')),
      });
      const follow = (/** @type {MouseEvent} */ event) => {
        if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const link = event.target instanceof Element && event.target.closest('a[href]');
        if (!(link instanceof HTMLAnchorElement) || link.origin !== location.origin || link.target || link.hasAttribute('download')) return;
        const route = new URL(link.href);
        const clean = route.pathname.replace(/\/$/,'');
        let path;
        if (clean === '/upload' || clean === '/upload.html') path = context.href('uploads',route.searchParams,route.hash);
        else if (clean === '/' || clean === '') path = route.pathname + route.search + route.hash;
        else if (clean === '/admin/files') path = adminHref('files',link.href);
        else return; // Keep public independent documents and unsupported external links native.
        event.preventDefault();
        context.navigate(path);
      };
      root.addEventListener('click',follow);
      return {
        async activate(/** @type {Route} */ route, historyReplay = false) {
          toggleStyles(true);
          await app.activateWorkspaceAdmin(route, historyReplay);
        },
        deactivate() {
          app.deactivateWorkspaceAdmin();
          toggleStyles(false);
        },
      };
    } catch (error) {
      root.remove();
      throw error;
    }
  } catch (error) {
    await styles.catch(() => undefined);
    toggleStyles(false);
    throw error;
  }
}
