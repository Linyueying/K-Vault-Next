// @ts-check
import { esc, fileLink, icon } from './ui.js';
import { files, findFile, folderName, stage, transfers } from './model.js';
import { home } from './home.js';
import { filePage } from './files.js';
import { applyTheme, prefs, setting, settings } from './settings.js';

const page = document.getElementById('page');
const dock = document.getElementById('dock');
const sheet = /** @type {HTMLDialogElement} */(document.getElementById('sheet'));
const picker = /** @type {HTMLInputElement} */(document.getElementById('picker'));
const sheetBody = document.getElementById('sheet-body');
const notice = document.getElementById('status');
const queued = document.getElementById('transfers-count');
const tabs = [['home','首页','home'],['files','文件','folder'],['settings','设置','settings']];
const toolSheets = {
  send:['隔空投送','发送与接收仍使用同一个投送入口。演示不会向其他设备传输文件。','发送文件 · 接收文件 · 6 位取件码'],
  vault:['密码库','密码库保留独立的解锁和加密边界。此处不读取或创建密码。','这里只展示入口'],
  connect:['外部接入','WebDAV 与 MCP 配置归「设置 → 访问与服务」。','WebDAV /dav · MCP /mcp']
};
let tiles=false, mode='', target='', timer=0;

/** @returns {{view:string, params:URLSearchParams}} */
function route() {
  const [name,search] = location.hash.slice(2).split('?');
  return {view:tabs.some(([id])=>id===name)?name:'home',params:new URLSearchParams(search)};
}
/** @param {boolean} [focus] */
function render(focus=false) {
  const {view,params}=route();
  const editing = !focus && document.activeElement instanceof HTMLInputElement && page.contains(document.activeElement) && document.activeElement.name==='q' ? document.activeElement : null;
  page.innerHTML=view==='files'?filePage(params,tiles):view==='settings'?settings():home();
  for (const a of dock.querySelectorAll('a')) {
    if (a.hash==='#/'+view) a.setAttribute('aria-current','page');
    else a.removeAttribute('aria-current');
  }
  if (focus) {window.scrollTo(0,0);page.focus({preventScroll:true});}
  else if(editing) {
    const search=page.querySelector('input[name="q"]');
    if(search instanceof HTMLInputElement) {
      search.value=editing.value;search.focus({preventScroll:true});
      search.setSelectionRange(editing.selectionStart,editing.selectionEnd);
    }
  }
}
/** @param {string} message */
function toast(message) {
  window.clearTimeout(timer);
  notice.textContent=message;notice.hidden=false;
  timer=window.setTimeout(()=>{notice.hidden=true;},2600);
}
/** @param {string} title @param {string} body @param {string} [kind] */
function open(title,body,kind='') {
  mode=kind;
  document.getElementById('sheet-title').textContent=title;
  sheetBody.innerHTML=body;
  if (!sheet.open) sheet.showModal();
}
/** @param {string} folder */
function upload(folder) {
  target=folder;
  open('上传文件',`<p class="wb-note">目标：${esc(folderName(target))} · 默认存到 ${prefs.storage}。演示只读取文件名、类型和大小。</p>
    <button class="wb-pick wb-btn" type="button" data-action="choose">${icon('upload')}选择文件（可多选）</button>
    <form data-form="url" class="wb-url"><label>URL 转存（模拟）<input type="url" name="url" placeholder="https://example.com/file.pdf" required></label>
    <button class="wb-btn wb-quiet">添加到队列</button></form>`);
}
function queueRows() {
  const rows=transfers.map(t=>{
    const state=t.cancelled?'已取消':t.value===100?'已完成':t.value+'%';
    return `<div class="wb-task" data-task="${t.id}"><strong>${esc(t.item.name)}</strong><small>${esc(folderName(t.item.parent))} · ${esc(t.item.storage)} · ${state}</small>
      ${t.cancelled?'':t.value===100?`<a data-action="locate" href="${esc(fileLink({folder:t.item.parent,item:t.item.id}))}">在文件中查看</a>`:`<progress max="100" value="${t.value}" aria-label="上传进度"></progress><button type="button" data-action="cancel" data-id="${t.id}" class="wb-btn wb-quiet">取消</button>`}</div>`;
  });
  return rows.join('') || '<p class="wb-empty">没有传输任务</p>';
}
function syncQueue() {
  const count=transfers.filter(t=>!t.cancelled&&t.value<100).length;
  queued.hidden=!count;
  queued.textContent=String(count);
  if(sheet.open&&mode==='queue'){
    for (const row of sheetBody.querySelectorAll('.wb-task')) {
      const task=transfers.find(t=>t.id===/** @type {HTMLElement} */(row).dataset.task);
      if (task&&!task.cancelled&&task.value<100) {
        row.querySelector('progress').value=task.value;
        row.querySelector('small').textContent=folderName(task.item.parent)+' · '+task.item.storage+' · '+task.value+'%';
      } else if(row.querySelector('progress')) { sheetBody.innerHTML=queueRows();break; }
    }
  }
}
/** @param {File[]} selected */
function enqueue(selected) {
  for (const f of selected) {
    const row=stage(f,target,prefs.storage);
    const tick=window.setInterval(()=>{
      if (row.cancelled) {window.clearInterval(tick);return;}
      row.value=Math.min(100,row.value+10);
      if(row.value===100){window.clearInterval(tick);files.unshift(row.item);render();}
      syncQueue();
    },240);
  }
  open('传输任务',queueRows(),'queue');syncQueue();
}
/** @param {string} id */
function info(id) {
  const f=findFile(id);
  if(!f)return;
  open(f.name,`<p class="wb-note">${esc(f.size)} · ${esc(f.storage)} · ${esc(folderName(f.parent))}</p>
    <p class="wb-note">${prefs.preview?'演示样本，不提供实际预览、外链或下载。':'演示中的在线预览已关闭。'}</p>
    ${f.trash?'':`<button type="button" class="wb-btn wb-quiet" data-action="trash" data-id="${f.id}">移到回收站</button>`}`);
}

dock.innerHTML=tabs.map(([id,label,glyph])=>`<a href="#/${id}">${icon(glyph)}<span>${label}</span></a>`).join('');
window.addEventListener('hashchange',()=>{if(sheet.open)sheet.close();render(true);});
picker.addEventListener('change',()=>{if(picker.files.length)enqueue([...picker.files]);picker.value='';});
document.addEventListener('click',event=>{
  const targetEl=/** @type {Element} */(event.target);
  const el=/** @type {HTMLElement|null} */(targetEl.closest('[data-action]'));
  if(!el)return;
  const id=el.dataset.id||'';
  switch(el.dataset.action){
    case 'pick': upload(el.dataset.folder||'');break;
    case 'choose': picker.click();break;
    case 'queue': open('传输任务',queueRows(),'queue');break;
    case 'locate': sheet.close();break;
    case 'cancel': {
      const row=transfers.find(t=>t.id===id);
      if(row&&row.value<100){row.cancelled=true;syncQueue();}break;
    }
    case 'layout': tiles=!tiles;render();/** @type {HTMLElement|null} */(page.querySelector('[data-action="layout"]'))?.focus();break;
    case 'info': info(id);break;
    case 'restore':
    case 'trash': {
      const f=findFile(id);
      if(f){f.trash=el.dataset.action==='trash';if(sheet.open)sheet.close();render();toast(f.trash?'已移到演示回收站':'已恢复演示文件');}break;
    }
    case 'tool': {
      const items=toolSheets[id];
      if(items)open(items[0],`<p class="wb-note">${items[1]}</p><p class="wb-empty wb-surface">${items[2]}</p>`);
      break;
    }
    case 'setting': {const group=setting(id);if(group)open(group.title,group.body);break;}
  }
});
document.addEventListener('submit',event=>{
  const form=/** @type {HTMLFormElement} */(event.target);
  if (form.matches('.wb-search')) {
    event.preventDefault();const q=String(new FormData(form).get('q')||'').trim();
    location.hash=fileLink({q});return;
  }
  if (form.dataset.form==='prefs'){
    event.preventDefault();const data=new FormData(form);
    if(data.has('storage'))prefs.storage=String(data.get('storage'));
    if(data.has('theme'))prefs.theme=String(data.get('theme'));
    if(form.elements.namedItem('preview'))prefs.preview=data.has('preview');
    applyTheme();sheet.close();toast('已应用到演示');return;
  }
  if(form.dataset.form==='url'){
    event.preventDefault();
    const url = new URL(String(new FormData(form).get('url')));
    if(!['http:','https:'].includes(url.protocol)){toast('请输入 HTTP 或 HTTPS 地址');return;}
    const name=url.pathname.split('/').pop() || 'URL 转存示例';
    enqueue([new File([],name)]);
  }
});
render();
