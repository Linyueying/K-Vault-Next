// @ts-check
import {useNativeFileTools} from './files3-tools-view.mjs';
import {isFolderPath} from './files2-controller.mjs';

const tabs={files:'文件分享',bundles:'合集分享',collect:'收文件'};
const safePath=p=>isFolderPath(p)&&p.length<=512;
/** Primary Shares content. It uses the established share/Collect reader, command confirmations and local QR encoder.
 * No new app, nested page chrome or mounted legacy template. The only automatic reads belong to the selected tab. */
export const SharesView={name:'SharesView',props:{workspace:{type:Object,required:true}},setup({workspace:ws}){
  const {h,ref,shallowRef,computed,watch,onBeforeUnmount}=/** @type {any} */(globalThis).Vue;
  const active=()=>ws.auth.status==='admin'&&ws.route.section==='shares'&&!ws.auth.covered&&!ws.auth.checking;
  const tab=()=>Object.hasOwn(tabs,ws.route.shareTab)?ws.route.shareTab:'files';
  // Never normalize a missing/malformed explicit destination into a writable root.
  const folder=()=>typeof ws.route.path==='string'?ws.route.path:ws.route.path==null?'':'/';
  const paths=shallowRef(new Set()),status=ref('idle'),pick=ref(false),term=ref(''),cap=ref(40);
  let job=null,alive=true;const abort=()=>{job?.abort();job=null;paths.value=new Set();status.value='idle';};
  const folderKnown=p=>active()&&status.value==='ready'&&p===folder()&&paths.value.has(p);
  const needsTree=()=>active()&&(tab()==='collect'||(tab()==='bundles'&&(pick.value||folder()!=='')));
  async function loadFolders(){
    if(!needsTree()||job)return;const own=job=new AbortController(),epoch=ws.auth.epoch;
    const same=()=>alive&&active()&&job===own&&epoch===ws.auth.epoch&&needsTree();status.value='loading';
    try{const r=await ws.verifiedFetch('/api/manage/folders',{signal:own.signal,headers:{Accept:'application/json'}});
      if(!r.ok)throw Error();const b=await r.json();if(!same())return;if(b.success!==true||!Array.isArray(b.folders))throw Error();
      // Render only a bounded slice even when the existing folder catalog is large.
      const set=new Set(['']);for(const f of b.folders)if(typeof f?.path==='string'&&f.path&&safePath(f.path))set.add(f.path);
      paths.value=set;status.value='ready';
    }catch{if(same()){paths.value=new Set();status.value='error';}}finally{if(job===own)job=null;}
  }
  watch(()=>[ws.route.section,ws.route.shareTab,ws.auth.epoch,ws.auth.status,ws.auth.checking,ws.auth.covered],()=>{
    abort();pick.value=false;term.value='';cap.value=40;
  },{flush:'sync'});
  watch(()=>[needsTree(),ws.auth.epoch,tab()],()=>{if(needsTree()&&status.value==='idle')void loadFolders();},{immediate:true,flush:'post'});
  const list=computed(()=>{const q=term.value.toLowerCase(),out=[];for(const p of paths.value){if(!q||p.toLowerCase().includes(q)){out.push(p);if(out.length>cap.value)break;}}return out;});
  const tools=useNativeFileTools(ws,{mayFile:()=>false,selected:()=>[],folder,mayFolder:folderKnown,
    refresh:async()=>{},committed:()=>{}},'shares');
  onBeforeUnmount(()=>{alive=false;abort();});
  const btn=(label,click,extra={})=>h('button',{type:'button',onClick:click,...extra},label);
  const go=(section,patch)=>{if(active())ws.navigate(section,patch);};
  const jump=(label,section,patch,other={})=>h('a',{...other,href:ws.href(section,patch),onClick:e=>{
    if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();go(section,patch);
  }},label);
  const picked=p=>{if(!active()||status.value!=='ready'||!paths.value.has(p))return;pick.value=false;term.value='';cap.value=40;go('shares',{shareTab:tab(),path:p,collectDraft:false});};
  function folders(){const p=folder();return h('section',{class:'nshare-destination','aria-label':tab()==='collect'?'收件目标目录':'实时分享目录'},[
    h('div',{class:'nf3-actions'},[h('strong',tab()==='collect'?'收件目标目录':'实时分享目录'),h('span',p||'根目录'),btn(pick.value?'收起目录':'选择目录',()=>{pick.value=!pick.value;},{'aria-expanded':String(pick.value)})]),
    status.value==='error'&&h('p',{role:'status'},['目录未能读取。不会改为写入根目录。 ',btn('重读目录',loadFolders)]),
    status.value==='ready'&&!paths.value.has(p)&&h('p',{role:'status'},'此目录不存在或无法核实，请重新选择。'),
    pick.value&&h('div',{class:'nshare-picker'},[h('input',{type:'search','aria-label':'筛选目标目录',placeholder:'输入目录名',value:term.value,onInput:e=>{term.value=e.target.value;cap.value=40;}}),
      status.value==='loading'&&h('p',{role:'status'},'正在读取目录…'),h('div',{class:'nf3-actions'},list.value.slice(0,cap.value).map(x=>btn(x||'根目录',()=>picked(x),{key:x,'aria-pressed':String(x===p)}))),
      list.value.length>cap.value&&btn('显示更多目录',()=>{cap.value+=40;})])]);}
  return ()=>{
    if(!active())return h('section',{class:'nshare','aria-label':'分享'},[h('h2','分享'),h('p','请先验证管理员身份。')]);
    const k=tab();return h('article',{class:'nshare','aria-labelledby':'nshare-title'},[
      h('div',{class:'nv-page-title'},[h('div',[h('p',{class:'nv-kicker'},'我的云盘'),h('h1',{id:'nshare-title'},'分享')])]),
      h('div',{class:'nshare-tabs',role:'group','aria-label':'分享类型'},Object.entries(tabs).map(([key,title])=>jump(title,'shares',
        {shareTab:key,path:k===key?folder():'',collectDraft:false},{key,'aria-current':k===key?'true':undefined}))),
      k==='collect'||k==='bundles'?folders():null,
      k!=='collect'&&h('p',{class:'nf-note'},[k==='files'?'要创建单文件分享，先选择文件。 ':'要创建文件合集，先选择要分享的文件。 ',jump('去文件选择','files',{path:'',q:'',category:'',scope:'folder',favorite:false,storage:'',tool:''})]),
      tools.render(),
    ]);
  };
}};
export const ShareView=SharesView;
