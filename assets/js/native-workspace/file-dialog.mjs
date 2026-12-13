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
