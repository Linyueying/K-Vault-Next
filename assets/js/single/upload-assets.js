// @ts-check
/** The upload view requests only these assets in addition to the workspace shell. */
export const uploadStyles = Object.freeze([
  '/assets/vendor/glassfx/glass.css',
  '/assets/css/transfer-console.css',
  '/assets/css/index.css',
  '/assets/css/airdrop.css',
  '/assets/css/quick-look.css',
]);

/** Preserve the dependency order of the original classic scripts; never reinitialize a shared engine. */
export const uploadScripts = Object.freeze([
  '/assets/js/download-engine.js',
  '/assets/js/preview-gestures.js',
  '/assets/js/quick-look.js',
  '/assets/vendor/qrcode.js',
  '/assets/js/upload-engine.js',
  '/assets/js/airdrop.js',
  '/assets/js/transfer-records.js',
  '/assets/js/transfer-center.js',
  '/assets/js/upload-metrics.js',
  '/assets/js/index-folder-node.js',
  '/assets/js/index-dialog.js',
  '/assets/js/index-history.js',
  '/assets/js/index-share.js',
  '/assets/js/index-thumb.js',
  '/assets/js/index-url-transfer.js',
  '/assets/js/index-queue-view.js',
  '/assets/js/index.js',
]);
