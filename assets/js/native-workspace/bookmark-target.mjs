// @ts-check
import {legacyDocument} from '../workspace/routes.js';

/** @typedef {'home'|'files'|'shares'|'transfers'|'settings'} Primary */
/** @typedef {'files'|'bundles'|'collect'} ShareTab */
/** @typedef {import('../workspace/routes.js').WorkspaceRoute} PreviousRoute */
/** @typedef {{section:Primary, shareTab:ShareTab|null, fileTool:''|'trash', transferTab:'queue'|'url'|'history'|null,
 * transferEntry:'upload'|'admin'|null, transferParams:URLSearchParams|null, group:string, path:string, locate:string,
 * collectDraft:boolean, admission:PreviousRoute}} BookmarkTarget */
const indexes=new Set(['/','/index','/index.html']);
const groups=new Set(['device','storage','security','services','site','maintenance']);
const own=(/** @type {URLSearchParams} */ p,/** @type {string} */ name)=>p.getAll(name).length===1?p.get(name)||'':'';
const clean=(/** @type {unknown} */ s,/** @type {number} */ n)=>typeof s==='string'&&s.length<=n&&!/[\x00-\x1f\x7f]/u.test(s)?s:'';
const pathOK=(/** @type {string} */ s)=>s===''||(Boolean(clean(s,2048))&&!s.includes('\\')&&s.split('/').every(x=>x&&x.trim()===x&&x!=='.'&&x!=='..'));

/** Only compatibility URLs come through here. A null return means the native
 * canonical URL parser (or the independent document) owns it. This is deliberately
 * a pure interpretation, NOT a redirect. Never push/replace a URL to consume it.
 * In particular retain the public/privileged intent from the old session contract
 * even where the displayed primary section is now identical.
 * @param {URL|PreviousRoute} input @param {unknown} [oldFolder] @returns {BookmarkTarget|null} */
export function resolveNativeBookmark(input,oldFolder) {
  const url=input instanceof URL?input:input.url, pathName=url.pathname.replace(/\/+$/,'')||'/';
  const raw=url.searchParams, legacy=legacyDocument(url.pathname);
  if(!legacy&&!indexes.has(pathName))return null;
  const view=own(raw,'view'),sectionHint=own(raw,'section'),tab=own(raw,'tab');
  const clearHints=raw.getAll('section').length<=1&&raw.getAll('tool').length<=1;
  const tool=clearHints?own(raw,'tool'):'';
  const anchor=/^#([a-z]+)-settings$/.exec(url.hash)?.[1]||'';
  const named=own(raw,'group')||own(raw,'settings');
  const group=pathName==='/admin/storage'?'storage':pathName==='/admin/access'?'services':
    groups.has(named)?named:groups.has(anchor)?anchor:'';
  let source=legacy?.view;
  /** @type {string} */let kind=legacy?.section||'';
  if(!legacy){
    if(view==='uploads')source='uploads';
    else if(view==='files' && clearHints && (['shares','trash','transfers'].includes(sectionHint) ||
      ((!sectionHint || sectionHint==='files')&&['shares','bundles','links','trash'].includes(tool)))) {
      source='files';kind=sectionHint;
    }else if(view==='settings' && (!!(groups.has(anchor)&&!own(raw,'group')) || (!own(raw,'group')&&groups.has(own(raw,'settings'))))) source='settings';
    else return null;
  }else if(source==='files' && (!kind||kind==='files') && ['/admin','/admin.html'].includes(pathName)) {
    if(group)source='settings';
    else if(['files','shares','trash','transfers'].includes(sectionHint))kind=sectionHint;
  }
  // Use previous-session view names exclusively. Administrator bookmarks cannot
  // turn into guest-upload access by appending ?upload=1. The root device-pref
  // exception in the native admission code is not applied to arbitrary old paths.
  const gate=source==='uploads'?'uploads':source==='settings'?'settings':'files';
  const params=new URLSearchParams(raw);params.delete('view');if(kind)params.set('section',kind);
  /** @type {PreviousRoute} */const admission={view:gate,url,params};
  const rawLocate=own(raw,'locate'),badLocator=raw.has('locate')&&(!clean(rawLocate,2048)||['.','..'].includes(rawLocate));
  const locate=badLocator?'':rawLocate;
  const dirs=raw.getAll('folder');
  const dir=dirs.length?dirs[0]:raw.has('path')?own(raw,'path'):
    source==='files'&&!locate&&!raw.has('scope')&&typeof oldFolder==='string'?oldFolder:'';
  // '/' is never a valid stored folder. It is the explicit invalid/closed sentinel,
  // not the root (which is ''). No unverified destination may become a root upload.
  const path=dirs.length>1||(!dirs.length&&raw.getAll('path').length>1)||!pathOK(dir)||badLocator?'/':dir;
  /** @type {BookmarkTarget} */
  const target={section:'files',shareTab:null,fileTool:'',transferTab:null,transferEntry:null,transferParams:null,
    group:'',path,locate,collectDraft:false,admission};
  if(source==='uploads'||kind==='transfers'){
    target.section='transfers';target.transferEntry=source==='uploads'?'upload':'admin';
    const arg=target.transferParams=new URLSearchParams(raw);
    if(!arg.has('tab') && ['#history','#url','#queue'].includes(url.hash))arg.set('tab',url.hash.slice(1));
    target.transferTab=own(arg,'tab')==='history'?'history':own(arg,'tab')==='url'?'url':'queue';
    return target;
  }
  if(source==='settings'){target.section='settings';target.group=group;return target;}
  // The path is authoritative. /admin/trash?tool=links is still the recycle bin.
  if(kind==='trash'||((!kind||kind==='files')&&tool==='trash')){target.fileTool='trash';return target;}
  if(kind==='shares'||((!kind||kind==='files')&&['shares','bundles','links'].includes(tool))){
    target.section='shares';
    target.shareTab=kind==='shares'?(tab==='collect'?'collect':tab==='bundles'?'bundles':'files'):
      tool==='links'?'collect':tool==='bundles'?'bundles':'files';
    // The old collect deep link opened a form with a folder hint only. No permission,
    // recipient, reusable secret, backend choice, or approved write comes from it.
    target.collectDraft=target.shareTab==='collect' && dirs.length===1 && path!=='/';
  }
  return target;
}
