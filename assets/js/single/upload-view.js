// @ts-check
import { loadScript, loadStyle } from './workspace-assets.js';
import { uploadScripts, uploadStyles } from './upload-assets.js';
import { uploadTemplate } from './upload-template.js';

/**
 * Load the real workbench and its existing request scheduler on first use.
 * The workspace owns this child for the life of the document (including when hidden).
 * @returns {Promise<object>} Vue options, never a mounted Vue application.
 */
export async function loadUploadView() {
  const styles = Promise.all(uploadStyles.map(url => loadStyle(url, 'upload')));
  const scripts = (async () => { for (const url of uploadScripts) await loadScript(url); })();
  await Promise.all([styles, scripts]);
  const host = /** @type {Window & {KVaultUploadConsole?: object}} */ (window);
  if (!host.KVaultUploadConsole) throw new Error('上传模块未能加载，请重试。');
  return { ...host.KVaultUploadConsole, name: 'AdvancedUploadView', template: uploadTemplate };
}
