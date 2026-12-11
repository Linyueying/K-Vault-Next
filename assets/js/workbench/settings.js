// @ts-check
import { esc, icon } from './ui.js';

export const prefs = { theme:'system', storage:'R2', preview:true };
/** @type {[string,string,string,string,string[]][]} */
const groups = [
  ['storage','folder','存储与上传','R2、Telegram 与上传偏好',['默认存储','上传限制','图片缩略图']],
  ['display','sun','网站与外观','站点信息、主题与公开展示',['站点名称','主题','Show 展示设置']],
  ['delivery','upload','下载与预览','下载、在线预览与直链防护',['下载设置','在线预览','直链防盗链']],
  ['access','vault','访问与服务','登录态、Passkey、WebDAV 与 MCP',['登录态','Passkey','WebDAV / MCP']],
  ['system','settings','数据与维护','数据库、一致性检查与版本',['数据库状态','全局检查','版本更新']]
];

/** @returns {string} */
export function settings() {
  return `<div class="wb-title"><p class="wb-eyebrow">偏好与系统</p><h1>设置</h1></div>
    <p class="wb-note">演示设置只在此页面会话中生效，不连接真实服务。</p>
    <div class="wb-surface wb-settings" data-smoothed-surface>${groups.map(([id,glyph,label,note])=>`<button class="wb-row" type="button" data-action="setting" data-id="${id}"><span class="wb-icon wb-${glyph}">${icon(glyph)}</span>
      <span class="wb-row-name"><strong>${label}</strong><small>${note}</small></span>${icon('arrow')}</button>`).join('')}</div>`;
}

/** @param {string} id @returns {{title:string,body:string}|null} */
export function setting(id) {
  const group=groups.find(g=>g[0]===id);
  if (!group) return null;
  const rows=group[4];
  const select=(key,choices)=>`<select name="${key}">${Object.entries(choices).map(([value,label])=>`<option value="${value}" ${prefs[key]===value?'selected':''}>${label}</option>`).join('')}</select>`;
  const controls = {
    '默认存储':select('storage',{R2:'R2', Telegram:'Telegram'}),
    '主题':select('theme',{system:'跟随系统',light:'浅色',dark:'深色'}),
    '在线预览':`<input name="preview" type="checkbox" ${prefs.preview?'checked':''}>`
  };
  return {title:String(group[2]),body:`<form data-form="prefs"><p class="wb-note">可修改带控件的示例项；其余只展示设置归属。</p>
    ${rows.map(label=>`<label class="wb-field"><span>${esc(label)}</span>${controls[label] || '<small>仅演示入口</small>'}</label>`).join('')}
    <button class="wb-btn wb-primary" type="submit">应用到演示</button></form>`};
}

export function applyTheme() {
  if (prefs.theme==='system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme=prefs.theme;
}
