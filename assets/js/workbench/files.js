// @ts-check
import { esc, fileLink, icon, searchForm, uploadButton } from './ui.js';
import { files, findFile, folderName, types } from './model.js';

/** @param {URLSearchParams} params @param {boolean} tiles @returns {string} */
export function filePage(params,tiles) {
  const f = findFile(params.get('folder') || '');
  const folder = f?.kind==='folder' && !f.trash ? f.id : '';
  const section = params.get('mode');
  if (section==='shares'||section==='collect') return sharePage(section==='collect');
  const mode = section==='trash' ? 'trash' : '';
  const type = params.get('type') || '';
  const q = (params.get('q') || '').trim();
  const title = mode ? '回收站' : folderName(folder);
  const target = params.get('item');
  const query = {folder,type,q,mode};
  const results = files.filter(item => mode ? item.trash : !item.trash
    && (q || type ? !folder || item.parent===folder : item.parent===folder)
    && (!type || item.kind===type)
    && (!q || item.name.toLowerCase().includes(q.toLowerCase()))).slice()
    .sort((a,b)=>Number(a.kind!=='folder')-Number(b.kind!=='folder'));
  return `<div class="wb-section-head wb-title"><div>
    <p class="wb-eyebrow">文件</p><h1>${esc(title)}</h1></div>${mode?'':uploadButton('上传',folder)}</div>
    ${folder || mode ? `<a class="wb-back" href="${fileLink({folder:f?.parent || ''})}">← ${mode ? '返回全部文件' : esc(folderName(f?.parent||''))}</a>`:''}
    ${mode?'':searchForm(q)}
    <div class="wb-tools"><div class="wb-filters" aria-label="文件类型">
      ${mode?`<span>${results.length} 项</span>`:[['','全部'],...Object.entries(types)].map(([k,label])=>`<a class="wb-filter" href="${esc(fileLink({...query,type:k}))}" ${k===type?'aria-current="true"':''}>${label}</a>`).join('')}
      </div><div class="wb-tools-right"><a class="wb-btn wb-quiet wb-square" href="${fileLink({mode:'shares'})}" aria-label="分享与收件">${icon('shares')}</a><a class="wb-btn wb-quiet wb-square" href="${fileLink({mode:mode?'':'trash'})}" aria-label="${mode?'退出回收站':'回收站'}">${icon(mode?'folder':'trash')}</a>
      <button class="wb-btn wb-quiet wb-square" type="button" data-action="layout" aria-label="切换${tiles?'列表':'图标'}视图">${icon(tiles?'list':'grid')}</button></div>
    </div>
    ${results.length ? `<div class="${tiles?'wb-grid':'wb-surface'}">${results.map(item=>`<div class="wb-file ${item.id===target?'wb-highlight':''}">
      ${item.kind==='folder'&&!mode?`<a class="wb-row" href="${fileLink({folder:item.id})}">`:`<button class="wb-row" type="button" data-action="info" data-id="${item.id}">`}
      <span class="wb-icon wb-${item.kind}">${icon(item.kind)}</span><span class="wb-row-name"><strong>${esc(item.name)}</strong><small>${item.kind==='folder'?'文件夹':esc(item.size+' · '+item.storage)}</small></span>
      ${item.kind==='folder'&&!mode?'</a>':'</button>'}
      ${item.kind==='folder'?'':`<button type="button" class="wb-btn wb-quiet wb-square" data-action="${mode?'restore':'info'}" data-id="${item.id}" aria-label="${mode?'恢复':'更多：'}${esc(item.name)}">${icon(mode?'folder':'more')}</button>`}
    </div>`).join('')}</div>`:`<p class="wb-empty wb-surface">${mode?'回收站为空':q||type?'没找到符合条件的文件':'这个文件夹还没有文件'}</p>`}`;
}


/** @param {boolean} collect @returns {string} */
function sharePage(collect) {
  return `<div class="wb-title"><p class="wb-eyebrow">文件</p><h1>分享与收件</h1></div>
    <a class="wb-back" href="#/files">← 返回全部文件</a>
    <div class="wb-tools"><div class="wb-filters" aria-label="分享类型">
      <a class="wb-filter" href="#/files?mode=shares" ${collect?'':'aria-current="true"'}>分享</a>
      <a class="wb-filter" href="#/files?mode=collect" ${collect?'aria-current="true"':''}>收件</a>
    </div></div>
    <div class="wb-surface"><div class="wb-row"><span class="wb-icon">${icon(collect?'folder':'shares')}</span>
      <span class="wb-row-name"><strong>${collect?'设计素材收件':'项目资料分享'}</strong><small>演示样本 · 不生成访问链接</small></span>
    </div></div>`;
}
