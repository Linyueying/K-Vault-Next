// @ts-check
// Vue owns the nodes. This module only owns their temporary presentation.
const ease='cubic-bezier(.16,1,.3,1)';
const maxEffects=64;
const maxBlurEffects=16;
const press='cubic-bezier(.4,0,.2,1)';
/** Measure one viewport in document order. Both layouts have monotonically
 * increasing row bottoms. Skip the offscreen prefix even after "show more".
 * @param {HTMLElement} list @param {boolean} detail @returns {Map<Element,any>} */
function positions(list,detail) {
  const result=new Map(), rows=list.children;
  const base=list.getBoundingClientRect();
  let low=0,high=rows.length;
  while(low<high){
    const mid=(low+high)>>>1;
    if(rows[mid].getBoundingClientRect().bottom<0)low=mid+1;
    else high=mid;
  }
  for(let i=low;i<rows.length&&result.size<maxEffects;i++){
    const row=rows[i], box=row.getBoundingClientRect();
    if(box.top>innerHeight)break;
    if(!box.height||row.hasAttribute('data-nf-exit'))continue;
    const rect=selector=>row.querySelector(selector)?.getBoundingClientRect();
    result.set(row,{index:i,box,background:getComputedStyle(row).backgroundColor,x:box.left-base.left,y:box.top-base.top,
      icon:detail&&rect('.nf-icon'),label:detail&&rect('.nf-identity'),
      name:row.querySelector('strong')?.textContent,info:row.textContent,
      liked:row.hasAttribute('data-liked')});
  }
  return result;
}

/** One animation owner per file browser. All departures are inert and are
 * finished synchronously on identity changes, navigation or interrupted reads.
 * @param {any} Vue @param {any} workspace @param {any} inputs
 * @returns {object & Record<string,any>} Vue refs and transition hooks */
export function useFilesMotion(Vue,workspace,{mode,route,cap,presentation,received,state,preview}) {
  const {pending,loading,visible}=presentation;
  const stage=Vue.shallowRef(null),sheet=Vue.shallowRef(null),list=Vue.shallowRef(null);
  // The first usable page releases input. Only the height lock needs to
  // survive automatic continuation; explicit pagination never replaces rows.
  const reading=()=>pending.value||(state.busy&&!state.paging);
  const active=()=>workspace.route.section==='files'&&!workspace.route.tool&&
    workspace.auth.status==='admin'&&!workspace.auth.checking&&!workspace.auth.covered;
  const media=globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  const enabled=()=>active()&&media&&!media.matches&&document.documentElement.dataset.perf!=='low'&&
    !document.documentElement.hasAttribute('data-native-covered')&&typeof HTMLElement.prototype.animate==='function';
  const running=new Map();
  function stop(){
    for(const [animation,finish] of running){animation.cancel();finish();}
  }
  function play(node,frames,duration,id,done=()=>{},easing=ease){
    if(running.size>=maxEffects||!node?.isConnected||!enabled()){done();return;}
    const animation=node.animate(frames,{duration,easing,id});
    const finish=()=>{if(running.delete(animation))done();};
    running.set(animation,finish);
    animation.finished.then(finish,finish);
  }
  media?.addEventListener?.('change',stop);
  const perf=typeof MutationObserver!=='undefined'?new MutationObserver(stop):null;
  perf?.observe(document.documentElement,{attributes:true,attributeFilter:['data-perf']});
  Vue.watch([active,()=>workspace.auth.epoch],stop,{flush:'sync'});
  Vue.onBeforeUnmount(()=>{stop();perf?.disconnect();media?.removeEventListener?.('change',stop);});

  let before=new Map(),kind='',direction=0,arriving=0;
  let additions=new Set(),priorOrder=new WeakMap(),replacing=false;
  // A single pre-patch read followed by a single post-patch read. In-flight
  // positions are sampled before cancellation, so reversal starts where seen.
  Vue.watch([active,route,mode,visible,cap,pending,loading,received,preview],
    ([on,r,view,rows,count,busy,waiting,uploads,masked],[wasOn,prior,old,items,limit,,wasWaiting,oldUploads,priorMask])=>{
      kind='';before=new Map();
      if(!on||!wasOn||!enabled()||!sheet.value){
        arriving=0;replacing=false;stop();
        if(on&&!wasOn&&enabled()&&!waiting&&sheet.value&&r===prior)kind='return';
        return;
      }
      const changed=r.path!==prior.path;
      // Query changes replace a result set. Never animate the removed rows
      // on top of matches, including when an inert slice spans several ticks.
      if(r!==prior){replacing=!changed;if(replacing)stop();}
      if(replacing){
        arriving=0;
        if(!busy){kind='reveal';replacing=false;}
        return;
      }
      if(changed){
        const back=r.path===''||prior.path.startsWith(r.path+'/');
        direction=back?-1:1;
        arriving=direction;
        void Vue.nextTick(()=>{
          if(enabled()&&route.value===r){
            const trail=stage.value?.closest('.nf-view')?.querySelector('.nf-crumbs');
            play(trail,[{opacity:.35,translate:(6*direction)+'px 0'},{opacity:1,translate:'none'}],180,'nf-path');
          }
        });
      }
      // A fast receipt may replace the retained slice with new objects
      // before the exit ends. Do not restart the same keyed movement.
      if(r===prior&&view===old&&(masked.length||priorMask.length)&&running.size&&
          [...running.keys()].some(a=>a.id==='nf-remove')&&Math.min(count,rows.length)===Math.min(limit,items.length)&&
          rows.slice(0,count).every((row,i)=>'metadata' in row?'metadata' in items[i]&&row.name===items[i].name:row.path===items[i].path))return;
      if(changed||waiting||wasWaiting){
        if(changed||waiting)stop();
        if(!waiting)kind=arriving?'folder':'reveal';
        return;
      }
      if(view!==old)kind='layout';
      else if(!busy&&(items!==rows||count!==limit||uploads!==oldUploads))kind='diff';
      if(!kind||!list.value)return;
      before=positions(list.value,kind==='layout');
      priorOrder=new WeakMap();
      if(kind==='diff')Array.from(list.value.children).forEach((row,index)=>priorOrder.set(row,index));
      stop();
      additions=new Set(uploads.filter(row=>!oldUploads.includes(row)).map(row=>row.name));
    });

  function leaveFolder(el,done){
    if(!enabled()||!el.querySelector('.nf-entry')){done();return;}
    el.inert=true;
    el.setAttribute('aria-hidden','true');
    el.dataset.nfExit='';
    play(el,[{opacity:1},{opacity:0,transform:'translateX('+(-8*direction)+'px)'}],120,'nf-directory-out',done,press);
  }
  function leaveRow(el,done){
    const old=before.get(el);
    if(kind!=='diff'||!old||!enabled()){done();return;}
    // Only an explicit recycle gesture owns the dissolve, not an index diff.
    const recycling=preview().some(t=>t.kind==='file'&&t.row.name===el.dataset.qlKey);
    if(state.busy&&!recycling){done();return;}
    el.inert=true;
    el.setAttribute('aria-hidden','true');
    el.dataset.nfExit=recycling?'trash':'';
    Object.assign(el.style,{top:old.y+'px',left:old.x+'px',width:old.box.width+'px',height:old.box.height+'px'});
    if(!recycling){
      play(el,[{opacity:1,transform:'none'},{opacity:0,transform:'scale(.96)'}],160,'nf-remove',done,press);
      return;
    }
    old.exit=el;
    // Fade all visible targets together. Cap only the extra filter cost on
    // very large grids; never blur the underlying list, its text or the dock.
    play(el,{opacity:[1,.68,0],transform:['none',mode.value==='grid'?'scale(.93)':'scale(.98)'],
      ...(running.size<maxBlurEffects&&{filter:['blur(0px)','blur(2px)','blur(5px)']})
    },200,'nf-remove',done,press);
  }
  function move(row,from,to,layout,detail){
    const dx=from.box.left-to.box.left,dy=from.box.top-to.box.top;
    const offset=(x,y)=>'translate3d('+x+'px,'+y+'px,0)';
    if(Math.abs(dx)+Math.abs(dy)>.5){
      // Let the departing labels soften before their neighbours cross them.
      play(row,[{transform:offset(dx,dy)},{transform:'none'}],layout?320:280,'nf-move',undefined,detail.recycling?press:ease);
    }
    if(layout){
      if(!detail.parts)return;
      // Invert the child's displacement relative to the moving card. Scale
      // only the icon; text and focus outlines keep their natural proportions.
      for(const part of ['icon','label']){
        const a=from[part],b=to[part];
        if(!a?.width||!b?.width)continue;
        const node=row.querySelector(part==='icon'?'.nf-icon':'.nf-identity');
        const pos=offset(a.left-b.left-dx,a.top-b.top-dy);
        const scale=part==='icon'?' scale('+a.width/b.width+','+a.height/b.height+')':'';
        play(node,[{transformOrigin:'0 0',transform:pos+scale},{transformOrigin:'0 0',transform:'none'}],320,'nf-'+part);
      }
      if(!detail.columns)return;
      for(const col of row.querySelectorAll('.nf-col,.nf-more,.nf-caption'))
        play(col,[{opacity:0},{opacity:0,offset:.28},{opacity:1}],300,'nf-detail');
      play(row,[{backgroundColor:from.background},{backgroundColor:to.background}],260,'nf-card');
    } else {
      if(from.name!==to.name)play(row.querySelector('strong'),[{opacity:.2},{opacity:1}],200,'nf-rename');
      else if(from.info!==to.info)for(const el of row.querySelectorAll('.nf-col,small'))
        play(el,[{opacity:.35},{opacity:1}],180,'nf-metadata');
      if(from.liked!==to.liked)play(row.querySelector('.nf-favorite-mark')||row.querySelector('.nf-icon'),
        [{scale:'.76'},{scale:'1.14',offset:.55},{scale:'1'}],240,'nf-favorite');
    }
  }
  Vue.onUpdated(()=>{
    if(!kind)return;
    const action=kind;
    kind='';
    const previous=before;
    before=new Map();
    if(!enabled()||!list.value)return;
    if(action==='return'){
      play(list.value.parentElement,[{opacity:.6},{opacity:1}],160,'nf-return');
      return;
    }
    if(action==='folder'||action==='reveal'){
      const horizontal=action==='folder',back=arriving<0;
      arriving=0;
      if(sheet.value.closest('[data-nv-enter]')||!list.value.childElementCount)return;
      const transform=horizontal?'translateX('+(back?-16:16)+'px)':'translateY(6px)';
      play(list.value.parentElement,[{opacity:0,transform},{opacity:1,transform:'none'}],
        horizontal&&!back?260:240,horizontal?'nf-directory-in':'nf-reveal');
      return;
    }
    const layout=action==='layout';
    const after=positions(list.value,layout);
    const exits=[...previous.values()].filter(item=>item.exit);
    if(exits.length){
      // The selection tools may give way to a differently sized status line.
      // Keep the old viewport position, accounting for the list border once.
      const box=list.value.getBoundingClientRect();
      const x=box.left+list.value.clientLeft,y=box.top+list.value.clientTop;
      for(const item of exits){
        item.exit.style.left=(item.box.left-x)+'px';
        item.exit.style.top=(item.box.top-y)+'px';
      }
    }
    // Reserve movement for every visible card before spending the budget on
    // icon, label, column and surface effects on very tall screens.
    const detail={parts:after.size*3<=maxEffects,columns:after.size*10<=maxEffects,recycling:exits.length>0};
    for(const [row,to] of after){
      const from=previous.get(row);
      if(from)move(row,from,to,layout,detail);
      else if(!layout&&priorOrder.has(row)){
        // A reverse sort can bring an entirely different viewport into view.
        // Convey its direction without flying distant rows across the screen.
        const y=priorOrder.get(row)>to.index?20:-20;
        play(row,[{transform:'translateY('+y+'px)'},{transform:'none'}],280,'nf-move');
      } else play(row,[{opacity:0,transform:'translateY(6px)'},{opacity:1,transform:'none'}],240,'nf-add');
      if(additions.has(row.getAttribute('data-ql-key')))
        play(row,[{backgroundColor:'var(--primary-surface)'},{backgroundColor:'var(--primary-surface)',offset:.25},
          {backgroundColor:to.background}],1200,'nf-upload');
    }
  });
  // After the new slice mounts, reserve space for an uncached return before
  // scrolling once. Later network responses may release height but never scroll.
  Vue.watch(route,()=>{
    const top=presentation.scrollTarget(),el=stage.value;
    if(top===null||!active()||!el||workspace.route.locate)return;
    if(top>0&&reading()&&sheet.value){
      const surface=sheet.value;
      const required=innerHeight+top-(surface.getBoundingClientRect().top+scrollY);
      if(required>surface.offsetHeight){
        el.style.transition=surface.style.transition='none';
        surface.style.minHeight=Math.ceil(required)+'px';
      }
    }
    globalThis.scrollTo?.({top,behavior:'instant'});
  },{flush:'post'});
  // Keep the stage stable during a read and let the browser clamp a short result.
  let folderChange=false;
  Vue.watch([active,reading,mode,()=>route.value.path],([visible,pending,view,path],[wasVisible,,oldView,oldPath])=>{
    const el=stage.value,surface=sheet.value;
    if(!el)return;
    if(visible&&wasVisible&&(pending||view!==oldView)){
      if(path!==oldPath){
        folderChange=!workspace.route.locate;
        // Keep the toolbar's space through the read so the viewport cannot clamp early.
        const view=el.closest('.nf-browser');
        if(folderChange)view.style.minHeight=view.offsetHeight+'px';
        else view.style.minHeight='';
      }
      const height=el.offsetHeight;
      if(surface){surface.style.transition='none';surface.style.minHeight=surface.offsetHeight+'px';}
      el.style.transition='none';
      el.style.minHeight=height+'px';
    }
    if(!visible||!pending)void Vue.nextTick(()=>{
      if(el.style.transition!=='none'||!el.isConnected||(active()&&reading()))return;
      // Commit the lock before releasing it, including synchronous mode changes.
      void el.offsetHeight;
      if(folderChange)el.closest('.nf-browser').style.minHeight='';
      let floor='';
      if(folderChange&&active()&&!workspace.route.locate&&window.scrollY>0){
        const bar=document.querySelector('.nv-bar')?.getBoundingClientRect().bottom||0;
        // In short landscape windows the bar scrolls out of view.
        const top=Math.max(el.getBoundingClientRect().top,Math.max(0,bar)+8);
        const bottom=parseFloat(getComputedStyle(el.closest('.nv-main')).paddingBottom)||0;
        floor=`max(0px, calc(100dvh - ${Math.round(top+bottom)}px))`;
      }
      folderChange=false;
      if(surface){surface.style.transition='';surface.style.minHeight='';}
      el.style.transition='';
      el.style.minHeight=floor;
    });
  });
  // Native close() immediately releases modality and restores focus. Browsers
  // supporting discrete overlay transitions can keep just the inert exit visible.
  function leaveDialog(el,done){
    el.inert=true;
    const exit=enabled()&&el.getAnimations().find(a=>a.transitionProperty==='overlay'||a.transitionProperty==='opacity');
    if(!exit){done();return;}
    const finish=()=>{if(running.delete(exit))done();};
    running.set(exit,finish);
    exit.finished.then(finish,finish);
  }
  function copied(el){
    if(!enabled())return;
    el.classList.add('nf-copied');
    play(el,[{scale:'.86'},{scale:'1.08',offset:.12},{scale:'1',offset:.2},{scale:'1'}],
      1150,'nf-copied',()=>el.classList.remove('nf-copied'));
  }
  // Read the running CSS turn before Vue clears aria-busy. Decelerate to
  // the resting angle without holding up the new file data or disabling refresh.
  function finishSpin({el,props},previous){
    if(!enabled()||props['aria-busy']||!previous.props['aria-busy'])return;
    const icon=el.querySelector('.nf-glyph');
    const spin=icon?.getAnimations().find(a=>a.animationName==='nf-refresh');
    const progress=spin?.effect.getComputedTiming().progress;
    if(progress>0)play(icon,[{rotate:progress+'turn'},{rotate:'1turn'}],180,'nf-settle');
  }
  return {stage,sheet,leaveFolder,leaveDialog,copied,finishSpin,group:()=>({
    tag:'ul',css:false,moveClass:'nf-item-still',onLeave:leaveRow,
    onVnodeMounted:({el})=>{list.value=el;},
    onVnodeBeforeUnmount:({el})=>{if(list.value===el)list.value=null;},
    class:['nf-list','nf-list--'+mode.value], 'aria-label':'文件与文件夹'
  })};
}
