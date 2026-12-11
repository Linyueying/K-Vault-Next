// @ts-check
// Path lists are also the input for our no-build template/asset checks.
export const commonStyles = [
  '/assets/vendor/fontawesome/css/all.min.css', '/assets/css/design-system.css',
  '/assets/css/theme.css', '/assets/css/transfer-console.css', '/assets/css/product-controls.css',
  '/assets/css/workspace.css',
];
export const commonScripts = [
  '/assets/js/device-preferences.js', '/assets/js/theme.js?v=20260305', '/assets/js/app-core.js',
  '/assets/js/transfer-navigation.js', '/assets/js/product-controls.js', '/assets/vendor/vue.global.prod.min.js',
];
export const homeStyles = ['/assets/css/home.css'];
export const homeScripts = [
  '/assets/js/download-engine.js', '/assets/js/upload-engine.js?v=4', '/assets/js/branding.js', '/assets/vendor/qrcode.js',
];
export const adminStyles = [
  '/assets/vendor/glassfx/glass.css', '/assets/css/passkey.css', '/assets/css/quick-look.css', '/assets/css/admin.css',
];
export const adminScripts = [
  '/assets/js/transfer-center.js', '/assets/js/download-engine.js', '/assets/js/preview-gestures.js',
  '/assets/js/quick-look.js', '/assets/vendor/webauthn/browser.js', '/assets/js/passkey.js',
  '/assets/js/transfer-records.js', '/assets/js/collect-admin.js', '/assets/js/upload-metrics.js',
  '/assets/js/upload-engine.js', '/assets/js/admin-upload-ui.js', '/assets/vendor/qrcode.js',
  '/assets/js/admin-format.js', '/assets/js/admin-settings-groups.js', '/assets/js/admin-settings-access.js',
  '/assets/js/admin-settings-storage.js', '/assets/js/admin-settings-brand.js', '/assets/js/admin-airdrop.js',
  '/assets/js/admin-shares.js', '/assets/js/admin-folder-node.js', '/assets/js/admin-files.js', '/assets/js/admin.js',
];
export const productCornerModule = '/assets/js/product-corner-path.js';
export const workspaceHtmlAttrs = {
  home:{lang:'zh-CN','data-own-theme-toggle':'','data-product-corners':''},
  admin:{lang:'zh-CN','data-own-theme-toggle':'','data-product-corners':'','data-default-system-theme':''},
  upload:{lang:'zh-CN','data-own-theme-toggle':'','data-product-corners':''},
};
