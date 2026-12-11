// @ts-check
import { icon } from './ui.js';
import { createHome } from './home.js';
import { activate, getPane, mountPanel } from './loader.js';
import { localRoute, readRoute } from './routes.js';

const globals=/** @type {any} */(window);
const status=document.getElementById('workbench-status');
const dock=document.getElementById('workbench-dock');
const panels=document.getElementById('workbench-panels');
const home=createHome();
panels.before(home);
const tabs=[['/','首页','home'],['/?view=files','文件','folder'],['/admin/system','设置','settings']];
dock.innerHTML=tabs.map(([href,label,name])=>`<a href="${href}">${icon(name)}<span>${label}</span></a>`).join('');
/** @type {Promise<HTMLElement>|null} */
let pending=null;
let epoch=0;
globals.KVaultWorkbench={
  active:()=>readRoute().files&&getPane('admin')?.hidden===false,
  navigate,
  filesReady:tryOpenUpload
};

/** @param {string} url */
function navigate(url) {
  const target=localRoute(url);
  if(!target)return;
  if(target!==location.pathname+location.search+location.hash)history.pushState(null,'',target);
  void render();
}

function tryOpenUpload() {
  if(!globals.KVaultWorkbench.active()||!readRoute().upload)return;
  const app=globals.kvApp;
  if(!app||app.fileWorkspaceAuth!=='ready'||!app.folderListReady||!app.fileListReady)return;
  const url=new URL(location.href);
  url.searchParams.delete('upload');
  history.replaceState(history.state,'',url);
  app.openAdminUpload();
}

/** @param {string} text @param {boolean} [login] */
function explain(text,login=false) {
  status.hidden=false;status.replaceChildren(document.createTextNode(text+' '));
  const link=document.createElement('a');
  link.href=login?'/login.html?redirect='+encodeURIComponent(location.pathname+location.search+location.hash):location.href;
  link.textContent=login?'登录':'重试';
  link.dataset.wbNavigation='external';
  status.append(link);
  if(login){
    const old=document.createElement('a');
    old.href='/upload.html';old.textContent='前往原上传台';
    status.append(document.createTextNode(' · '),old);
  }
}

async function render() {
  const run=++epoch,route=readRoute(),old=getPane('admin'),wasVisible=old?.hidden===false;
  home.hidden=route.files;
  dock.querySelectorAll('a').forEach((a,i)=>{
    if(i===(route.files?1:0))a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');
  });
  if(!route.files){
    globals.KVaultQuickLook?.close();
    for(const dialog of old?.querySelectorAll('dialog[open]')||[])if(dialog instanceof HTMLDialogElement)dialog.close();
    activate('');status.hidden=true;window.scrollTo(0,0);return;
  }
  try {
    if(!wasVisible) {
      status.hidden=false;status.textContent='正在打开文件…';
      const response=await fetch('/api/auth/check',{credentials:'same-origin',cache:'no-store'});
      if(run!==epoch)return;
      if(response.status===401){activate('');globals.KVaultTransferCenter?.setHistoryEnabled(false);explain('请登录后使用文件管理。',true);return;}
      if(!response.ok)throw new Error('无法确认登录状态');
      const access=await response.json();
      if(run!==epoch)return;
      if(typeof access?.authenticated!=='boolean'||typeof access.authRequired!=='boolean')throw new Error('无法确认登录状态');
      if(access.authRequired&&!access.authenticated){activate('');globals.KVaultTransferCenter?.setHistoryEnabled(false);explain('请登录后使用文件管理。',true);return;}
    }
    if(!pending)pending=mountPanel('admin',()=>{},()=>{if(readRoute().files)activate('admin');});
    await pending;
    if(run!==epoch)return;
    activate('admin');status.hidden=true;
    if(old)globals.kvApp?._popHandler?.({state:history.state});
    tryOpenUpload();
    globals.applySiteBranding?.();
    if(!wasVisible)window.scrollTo(0,0);
  } catch(error) {
    if(run!==epoch)return;
    activate('');explain(error instanceof Error?error.message:'文件视图暂时无法打开。');
  }
}

document.addEventListener('click',event=>{
  if(event.defaultPrevented||event.button!==0||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
  const target=event.target instanceof Element?event.target.closest('a[href]'):null;
  if(!(target instanceof HTMLAnchorElement)||target.hasAttribute('download')||target.dataset.wbNavigation==='external'
    ||(target.target&&target.target!=='_self'))return;
  const href=target.getAttribute('href');
  if(!localRoute(href))return;
  event.preventDefault();navigate(href);
});
window.addEventListener('popstate',()=>void render());
void render();
