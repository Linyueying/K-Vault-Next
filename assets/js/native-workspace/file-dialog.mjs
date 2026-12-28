// @ts-check
// Shared presentation only. Each caller owns showModal, focus return and writes.
const vue=()=>/** @type {any} */(globalThis).Vue;

// The software keyboard can shrink just the visual viewport, leaving dvh unchanged.
function fitDialog({el}){
  const view=window.visualViewport;
  if(!view)return;
  const fit=()=>{
    el.style.setProperty('--folder-top',view.offsetTop+'px');
    el.style.setProperty('--folder-height',view.height+'px');
    el.toggleAttribute('data-compact',view.height<360);
  };
  fit();
  view.addEventListener('resize',fit);
  view.addEventListener('scroll',fit);
  el.addEventListener('close',()=>{
    view.removeEventListener('resize',fit);
    view.removeEventListener('scroll',fit);
  },{once:true});
}

/** Render a native file operation dialog with its current subject.
 * @param {{dialog:any,heading:any,id:string,title:string,subject?:string,icon?:string,
 *   close:()=>void,showClose?:boolean,browsing?:boolean,danger?:boolean}} options
 * @param {any[]} children Body and actions.
 * @returns {any} Vue dialog node.
 */
export function fileDialog({dialog,heading,id,title,subject,icon,close,showClose,browsing,danger},children){
  const {h}=vue();
  return h('dialog',{ref:dialog,class:['nf3-dialog nf-folder-dialog kv-command-surface',browsing&&'is-browsing'],
    'aria-labelledby':id,'data-protected':'',onVnodeMounted:fitDialog,onCancel:e=>{e.preventDefault();close();}},[
    h('div',{class:'nf3-head'},[
      h('span',{class:['nf-folder-mark',danger?'is-danger':icon&&'is-file'],'aria-hidden':'true'},h('i',{class:icon||'kv-file-icon kv-file-icon--folder'})),
      h('div',[
        h('h3',{id,ref:heading,tabindex:-1},title),
        subject&&h('strong',{class:'nf-folder-source',title:subject},subject)
      ]),
      showClose&&h('button',{type:'button',onClick:close},'关闭')
    ]),
    ...children
  ]);
}

/** Pair a secondary action with the caller's submit, navigation or confirmation button.
 * @param {()=>void} cancel @param {any} primary @param {string} [label]
 * @returns {any} Vue action row.
 */
export function dialogActions(cancel,primary,label='取消'){
  const {h}=vue();
  return h('div',{class:'nf-folder-actions'},[h('button',{type:'button',class:'btn',onClick:cancel},label),primary]);
}

const homePath='M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z';

/** Render a scrollable folder breadcrumb list matching the Files browser.
 * @param {string} path Current folder path (empty string for root).
 * @param {(path:string)=>void} enter Callback when a breadcrumb segment is chosen.
 * @param {string} [title] Accessible label for the breadcrumb list.
 * @returns {any} Vue ordered-list node.
 */
export function folderCrumbs(path,enter,title='目标路径'){
  const {h}=vue();
  const parts=path?path.split('/').filter(Boolean):[];
  const home=h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.75','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',class:'nf-glyph'},[
    h('path',{d:homePath})
  ]);
  const root=h('button',{type:'button',onClick:()=>enter(''),'aria-label':'根目录','aria-current':!parts.length?'location':undefined},[home,h('span','根目录')]);
  return h('ol',{
    key:path,class:'nf-crumbs','aria-label':title,
    onVnodeMounted:({el})=>{if(parts.length)el.scrollLeft=el.scrollWidth;}
  },[
    h('li',{key:''},root),
    ...parts.map((part,i)=>{
      const next=parts.slice(0,i+1).join('/');
      return h('li',{key:next},h('button',{
        type:'button',onClick:()=>enter(next),title:part,'aria-current':i===parts.length-1?'location':undefined
      },[h('span',part)]));
    })
  ]);
}

/** Render the shared folder browser body and action row inside a browsing fileDialog.
 * @param {{ready:boolean, loading?:boolean, error?:string, here:string, term:string, limit:number,
 *   matches:Array<{path:string,name:string}>, hint?:string, crumbs?:any, confirmLabel:string,
 *   confirmDisabled?:boolean, onEnter:(path:string)=>void, onFilter:(value:string)=>void,
 *   onMore:()=>void, onReload:()=>void, onCancel:()=>void, onConfirm:()=>void}} options
 * @returns {any[]} Vue nodes for the folder browser body.
 */
export function folderPickerBody(options){
  const {h}=vue();
  const btn=(s,fn,extra={})=>h('button',{type:'button',onClick:fn,...extra},s);
  const msg=s=>h('p',{class:'nf-note',role:'status'},s);
  if(!options.ready){
    return [
      options.loading&&msg('正在读取目录…'),
      !options.loading&&options.error&&h('p',{role:'alert'},options.error),
      dialogActions(options.onCancel,btn(options.loading?'正在读取…':'重新读取目录',options.onReload,{
        class:'btn btn--primary',disabled:Boolean(options.loading)
      }))
    ];
  }
  const here=options.here,term=options.term,parent=here.slice(0,Math.max(0,here.lastIndexOf('/')));
  return [
    h('div',{class:'nf-folder-path'},[
      here&&btn(h('i',{class:'fas fa-chevron-left','aria-hidden':'true'}),()=>options.onEnter(parent),{'aria-label':'返回上级'}),
      options.crumbs||folderCrumbs(here,options.onEnter,'目标路径'),
      options.hint&&h('small',{role:'status'},options.hint)
    ]),
    h('label',{class:'nf-folder-search'},[
      h('i',{class:'fas fa-magnifying-glass','aria-hidden':'true'}),
      h('input',{type:'search','aria-label':'筛选目标目录',placeholder:'搜索当前目录下的文件夹',value:options.term,
        onInput:e=>options.onFilter(e.target.value)})
    ]),
    h('div',{class:'nf-folder-list',key:JSON.stringify([here,term]),role:'group','aria-label':'选择目标目录'},[
      ...options.matches.slice(0,options.limit).map(node=>btn([
        h('i',{class:'kv-file-icon kv-file-icon--folder','aria-hidden':'true'}),h('span',node.name),h('i',{class:'fas fa-chevron-right','aria-hidden':'true'})
      ],()=>options.onEnter(node.path),{key:node.path,class:'kv-command-item'})),
      options.matches.length>options.limit&&btn('显示更多目录',options.onMore,{class:'btn btn--ghost btn--block'}),
      !options.matches.length&&msg(term?'没有匹配的文件夹':'此处没有其他文件夹')
    ]),
    dialogActions(options.onCancel,btn(options.confirmLabel,options.onConfirm,{
      class:'btn btn--primary',disabled:Boolean(options.confirmDisabled)
    }))
  ];
}

