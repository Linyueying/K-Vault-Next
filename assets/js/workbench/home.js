// @ts-check
import { esc, fileLink, icon, searchForm, uploadButton } from './ui.js';
import { files, types } from './model.js';

const tools = [['send','隔空投送'],['shares','分享与收件'],['vault','密码库'],['connect','外部接入']];

/** @returns {string} */
export function home() {
  const recent = files.filter(f=>f.kind!=='folder'&&!f.trash).slice(0,3);
  return `<div class="wb-hero" data-smoothed-surface>
    <div class="wb-hero-head"><div><p class="wb-eyebrow">个人存储空间</p><h1>我的云盘</h1></div>${uploadButton('上传')}</div>
    ${searchForm()}
  </div>
  <section class="wb-shortcuts" aria-label="文件分类与常用工具">
    ${Object.entries(types).map(([kind,label])=>`<a class="wb-shortcut" href="${fileLink({type:kind})}"><span class="wb-icon wb-${kind}">${icon(kind)}</span>${label}</a>`).join('')}
    ${tools.map(([kind,label])=>{
      const inner=`<span class="wb-icon wb-${kind}">${icon(kind)}</span>${label}`;
      return kind==='shares'?`<a class="wb-shortcut" href="${fileLink({mode:'shares'})}">${inner}</a>`:
        `<button type="button" class="wb-shortcut" data-action="tool" data-id="${kind}">${inner}</button>`;
    }).join('')}
  </section>
  <section aria-labelledby="recent-title" class="wb-block">
    <div class="wb-section-head"><h2 id="recent-title">最近文件</h2><a href="#/files">查看全部 ${icon('arrow')}</a></div>
    <div class="wb-surface">${recent.map(f=>`<button type="button" class="wb-row" data-action="info" data-id="${f.id}">
      <span class="wb-icon wb-${f.kind}">${icon(f.kind)}</span><span class="wb-row-name"><strong>${esc(f.name)}</strong><small>${f.size} · ${f.storage}</small></span>${icon('arrow')}</button>`).join('')}</div>
  </section>`;
}
