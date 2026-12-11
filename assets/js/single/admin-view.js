// @ts-check
import template from './admin-template.js';
import {adminStyles,adminScripts} from './workspace-resources.js';
import {loadStyle,loadScript} from './workspace-assets.js';
/** Load only after the first approved admin visit; the workspace keeps the instance and its upload queue. @returns {Promise<object>} */
export async function loadAdminView() {
  await Promise.all([...adminStyles.map(url => loadStyle(url,'admin')), ...adminScripts.map(loadScript)]);
  const view = /** @type {any} */ (window).KVaultAdminView;
  if (!view) throw Error('管理工作区未能加载');
  return {...view, name:'FileAndSettingsWorkspace', template};
}
