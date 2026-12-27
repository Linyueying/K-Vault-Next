// @ts-check
// Keep the retired file-action dialog's glyphs, not its page, permission model or command handlers.
const icons = {
  refresh:'M21 4v6h-6M3 20v-6h6M3.5 9A9 9 0 0 1 19 6l2 4M3 14l2 4a9 9 0 0 0 15.5-3',
  create:'M3 5h7l2 3h9v12H3z M9 14h6m-3-3v6',
  download:'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  check:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z M9 12l2 2 4-4',
  link:'M9 17H7A5 5 0 0 1 7 7h2 M15 7h2a5 5 0 1 1 0 10h-2 M8 12h8',
  show:'M18 22H4a2 2 0 0 1-2-2V6 M22 13l-3-3-8 8 M12 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z M8 2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z',
  rename:'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z',
  favorite:'M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z',
  move:'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z M12 10v6 M15 13l-3-3-3 3',
  cloud:'M12 13v8 M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242 M8 17l4-4 4 4',
  trash:'M3 6h18 M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6 M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2',
  share:'M12 3v12m0-12L8.5 6.5M12 3l3.5 3.5M5 13v7h14v-7',
  select:'M4 12h.01m3 0 4 4 8-9M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z',
  filter:'M3 4h7m4 0h7M3 12h5m4 0h9M3 20h9m4 0h5M14 2v4M8 10v4m8 4v4',
  hide:'M6 6l12 12 M18 6 6 18'
};

/** @param {HTMLDialogElement} dialog @param {HTMLElement} trigger */
function place(dialog,trigger) {
  const rect=trigger.getBoundingClientRect(), view=window.visualViewport;
  const x=view?.offsetLeft||0, y=view?.offsetTop||0;
  const width=view?.width||document.documentElement.clientWidth, height=view?.height||document.documentElement.clientHeight;
  const dock=document.querySelector('.nv-dock'), bar=document.querySelector('.nv-bar')?.getBoundingClientRect();
  const top=Math.max(y+12,(bar?.bottom||0)+8);
  const batch=trigger.closest('.nf-selection-bar');
  const bottom=Math.min(y+height-12,
    dock?.getClientRects().length&&getComputedStyle(dock).position==='fixed'?dock.getBoundingClientRect().top-10:Infinity,
    batch?batch.getBoundingClientRect().top-8:Infinity);
  dialog.style.setProperty('--actions-width',Math.max(1,width-24)+'px');
  dialog.style.maxHeight=Math.max(1,Math.min(520,bottom-top))+'px';
  const w=dialog.offsetWidth, h=dialog.offsetHeight;
  const left=Math.max(x+12,Math.min(rect.right-w,x+width-w-12));
  const up=h>bottom-rect.top&&rect.bottom-top>bottom-rect.top;
  // Directory commands open below the title so the user retains the folder context.
  const anchor=trigger.closest('.nf-pathline')?rect.bottom+4:rect.top;
  dialog.style.left=Math.round(left)+'px';
  dialog.style.top=Math.round(Math.max(top,Math.min(up?rect.bottom-h:anchor,bottom-h)))+'px';
  dialog.style.transformOrigin=Math.round(Math.max(0,Math.min(w,rect.left+rect.width/2-left)))+'px '+(up?'bottom':'top');
}

function navigate(event) {
  if(event.defaultPrevented||!['ArrowDown','ArrowUp','End','Home'].includes(event.key))return;
  // A native sort select (when popover enhancement is unavailable) owns these keys.
  if(event.target?.closest?.('select'))return;
  event.preventDefault();
  const buttons=Array.from(event.currentTarget.querySelectorAll('button:enabled'));
  const i=buttons.indexOf(event.target), n=buttons.length;
  const target=event.key==='End'?n-1:event.key==='Home'?0:(i+n+(event.key==='ArrowDown'?1:-1))%n;
  buttons[target]?.focus();
}

// A single live owner. The dialog stays under its row for Vue teardown, but showModal puts it
// in the top layer, outside all grids, scrolling lists and transformed tab transitions.
export function useFileCommandMenu({h,shallowRef,onBeforeUnmount},admitted) {
  const active=shallowRef(null);
  function close(restore=false) {
    const owner=active.value;
    if(!owner)return;
    active.value=null;
    owner.stop?.();
    if(owner.dialog?.open)owner.dialog.close();
    if(restore&&admitted())owner.trigger?.focus({preventScroll:true});
  }
  onBeforeUnmount(()=>close());
  /** @param {string} key @param {string} label @param {()=>boolean} allowed
   * @param {()=>object[]} commands @param {any} [content] Optional trigger glyph.
   * @param {boolean} [disabled] Whether the trigger can open.
   * @param {()=>any} [controls] Optional in-menu display controls; command rows still own dismissal.
   * @returns {any[]} Trigger followed by its open dialog, if any. */
  function render(key,label,allowed,commands,content='···',disabled=false,controls) {
    const owner=active.value, expanded=owner?.key===key;
    const trigger=h('button',{key,type:'button',class:'nf-more','aria-label':label,'aria-haspopup':'dialog',
      disabled,'aria-expanded':String(expanded),'aria-controls':expanded?'nf-file-commands':undefined,
      onClick:event=>{
        if(!admitted()||!allowed())return;
        close();
        if(!expanded||owner.closing)active.value={key,trigger:event?.currentTarget,instance:Symbol(key)};
      }},content);
    if(!expanded)return [trigger];
    const current=()=>active.value===owner;
    function open({el}) {
      if(!current()||!owner.trigger?.isConnected||!el.isConnected)return;
      owner.dialog=el;
      const reposition=()=>place(el,owner.trigger);
      const resize=()=>{
        reposition();
        // Rotation can clip an already-focused command. Scroll only the command list,
        // not the file page behind the modal, and leave touch scrolling alone.
        const focused=el.querySelector('button:focus-visible'), body=el.firstElementChild;
        if(focused)body.scrollTop=Math.min(focused.offsetTop,
          Math.max(body.scrollTop,focused.offsetTop+focused.offsetHeight-body.clientHeight));
      };
      el.showModal();
      reposition();
      const listeners=new AbortController(), options={signal:listeners.signal};
      owner.stop=()=>listeners.abort();
      window.addEventListener('resize',resize,options);
      window.addEventListener('scroll',reposition,options);
      window.visualViewport?.addEventListener('resize',resize,options);
      window.visualViewport?.addEventListener('scroll',reposition,options);
    }
    function dismiss(event) {
      event.preventDefault();
      if(!current()||owner.closing)return;
      owner.closing=true;
      const el=event.currentTarget;
      // Release native modality now. The top-layer exit is purely visual,
      // and a second tap may already belong to another menu or dialog.
      owner.stop?.();
      el.inert=true;
      el.classList.add('is-closing');
      el.close();
      if(admitted())owner.trigger?.focus({preventScroll:true});
      const exit=el.getAnimations?.().find(a=>a.animationName==='menuOut');
      const done=()=>{if(current())close();};
      if(exit)exit.finished.then(done,done);else done();
    }
    const groups=commands().map(group=>{
      const rows=Object.entries(group).filter(([,item])=>item).map(([icon,item])=>{
        const {onClick,...props}=item.props;
        return h('button',{...props,key:icon,class:['file-action-opt kv-command-item',props.class],
          'aria-label':item.children,onClick:()=>{
            if(!current()||owner.closing||props.disabled||!admitted()||!allowed())return;
            // The command button disappears. Nested editors must restore focus to the original dots.
            close(true);
            onClick({currentTarget:owner.trigger});
          }},[h('span',item.children),h('svg',{class:'file-action-opt__ico',viewBox:'0 0 24 24','aria-hidden':'true'},
            [icons[icon]?h('path',{d:icons[icon]}):h('use',{href:'#nv-'+icon})])]);
      });
      return rows.length?h('div',{class:'file-action-group',role:'group'},rows):null;
    });
    return [trigger,h('dialog',{key:owner.instance,class:'file-action-dialog kv-command-surface',id:'nf-file-commands','aria-label':label,
      onVnodeMounted:open,onVnodeBeforeUnmount:()=>{if(current())close();},onClose:()=>{if(current()&&!owner.closing)close(true);},
      onKeydown:navigate,onCancel:dismiss,onClick:e=>{if(e.target===e.currentTarget)dismiss(e);}},
      [h('div',{class:'file-action-body'},[controls?.(),...groups])])];
  }
  return {render,close};
}
