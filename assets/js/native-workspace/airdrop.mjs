// @ts-check
/** @typedef {import('./state.mjs').NativeVue} Vue */
/** @typedef {import('../workspace/session.js').Session} Session */
/** @typedef {{auth:{status:string,epoch:number,session:Session|null,checking:boolean,covered:boolean},route:{section:string,airdrop?:string,receive?:boolean},verifiedFetch:(url:string,init?:RequestInit)=>Promise<Response>}} Workspace */
/** @typedef {{phase:string,code:string,token:string,busy:boolean,inFlight:boolean,pendingCode:string,leaving:boolean,chooseRecv:()=>void,reset:()=>void}} AirHandle */
/** @typedef {{Vue?:Vue,AirdropPanel?:object,location:{search:string},addEventListener:(name:string,fn:()=>void)=>void,removeEventListener:(name:string,fn:()=>void)=>void,KVault?:{showToast?:(message:string,tone?:string)=>void}}} AirWindow */
const codePattern=/^[0-9]{6}$/u;

/** Only same-document URL query state; fragments stay opaque for the legacy route owner.
 * @param {string} search @returns {{code:string,receive:boolean}}
 */
export function airdropIntent(search){
  const q=new URLSearchParams(search), codes=q.getAll('airdrop'), receives=q.getAll('receive');
  const candidate=codes.length===1?codes[0].trim().replace(/[ -]/g,''):'';
  const code=codePattern.test(candidate)?candidate:'';
  return {code,receive:receives.length===1&&receives[0]==='1'};
}

/** Opening this panel never grants workspace admission. Guest receive mode can only receive.
 * @param {Workspace['auth']} auth
 */
export function airdropAccess(auth){
  const s=auth.session,a=s?.auth?.airdrop;
  const admin=auth.status==='admin'&&s?.role==='admin'&&s.mode==='workspace'&&
    s.auth.authRequired===true&&s.auth.authenticated===true;
  const guest=auth.status==='guest'&&s?.role==='guest'&&['guest-upload','guest-airdrop'].includes(s.mode)&&
    s.auth.authRequired===true&&s.auth.authenticated===false;
  const open=auth.status==='open'&&s?.role==='public'&&s.mode==='open'&&
    s.auth.authRequired===false&&s.auth.authenticated===true;
  const enabled=a?.enabled===true&&(admin||guest||open);
  const send=enabled&&(admin||open||(guest&&s.mode!=='guest-airdrop'&&a.guestAllowed===true));
  const receive=enabled&&(admin||open||(guest&&a.guestReceiveAllowed===true));
  return {admin,send,receive,capability:enabled?{...a,guestAllowed:!admin&&send,guestReceiveAllowed:!admin&&receive}:
    {enabled:false,guestAllowed:false,guestReceiveAllowed:false,nodes:[]}};
}

/** One controller in the root Vue setup, never mounted in a routed region.
 * @param {Workspace} w @param {AirWindow} win
 */
export function createWorkspaceAirdrop(w,win){
  if(!win.Vue)throw new Error('VUE_UNAVAILABLE');
  const {ref,computed,watch,nextTick,onBeforeUnmount}=win.Vue;
  const mounted=ref(false),opened=ref(false),generation=ref(0);
  const panel=ref(/** @type {AirHandle|null} */(null));
  const access=computed(()=>airdropAccess(w.auth));
  const available=computed(()=>!!win.AirdropPanel&&(access.value.send||access.value.receive));
  const covered=computed(()=>w.auth.covered||w.auth.checking);
  const canOpen=computed(()=>available.value&&!covered.value);
  /** @type {Set<string>} */ const attempted=new Set();
  let alive=true,opening=false,revision=0;
  const reset=()=>{
    if(!mounted.value&&!opened.value&&!opening)return;
    revision++;opening=false;
    // End local ownership before Vue flush. Never try to use tokens from a revoked epoch to send a cancel request.
    const handle=panel.value;
    if(handle){handle.reset();handle.pendingCode='';handle.leaving=true;}
    generation.value++;opened.value=false;mounted.value=false;
  };
  const close=()=>{revision++;opening=false;opened.value=false;};
  const setPanel=value=>{panel.value=value;};
  function minimize(){
    const handle=panel.value;
    if(!canOpen.value||!opened.value||!handle?.inFlight||!handle.code||!handle.token||handle.phase==='review')return false;
    close(); // Only the visible modal closes; the same panel and verified room remain.
    return true;
  }
  /** @param {boolean} [receive] @param {string} [code] @param {string} [intent] */
  async function open(receive=false,code='',intent=''){
    if(!alive||!canOpen.value||((receive||code)&&!access.value.receive))return false;
    const receiveOnly=receive||(!access.value.send&&access.value.receive);
    if(opened.value)return !intent; // Opening another route must never replace an active pairing.
    if(opening||(intent&&attempted.has(intent)))return false;
    const ticket=++revision,epoch=w.auth.epoch;opening=true;mounted.value=true;
    try{
      await nextTick();
      const handle=panel.value;
      if(!alive||ticket!==revision||w.auth.epoch!==epoch||!canOpen.value||!handle||
        (intent&&attempted.has(intent))||((receiveOnly||code)&&!access.value.receive))return false;
      if(handle.leaving)return false;
      if(handle.inFlight&&handle.code&&handle.token){if(intent)return false;opened.value=true;return true;}
      if(handle.inFlight||handle.busy||(intent&&(handle.code||handle.token||handle.phase!=='choose')))return false;
      if(intent){
        if(attempted.size>=32)return false;
        attempted.add(intent);
      }
      if(codePattern.test(code))handle.pendingCode=code;
      opened.value=true;
      await nextTick();
      if(receiveOnly&&!code&&ticket===revision&&canOpen.value&&panel.value===handle&&handle.phase==='choose')handle.chooseRecv();
      return true;
    }finally{if(ticket===revision)opening=false;}
  }
  function replay(){
    if(!canOpen.value||!access.value.receive||opened.value||opening)return;
    const {code,receive}=airdropIntent(win.location.search);
    const intent=code?'code:'+code:receive?'receive':'';
    if(intent&&!attempted.has(intent))void open(true,code,intent);
  }
  watch(()=>w.auth.epoch,()=>{attempted.clear();reset();},{flush:'sync'});
  watch(()=>[access.value.admin,access.value.send,access.value.receive],(next,/** @type {any} */prev=undefined)=>{
    if(prev&&prev.some((allowed,i)=>allowed&&!next[i]))reset();
  },{flush:'sync'});
  watch(()=>[w.route.section,w.route.airdrop,w.route.receive,canOpen.value],replay,{immediate:true,flush:'post'});
  // Keep direct links and browser traversal compatible without mutating location or routing guests.
  win.addEventListener('popstate',replay);
  win.addEventListener('hashchange',replay);
  onBeforeUnmount(()=>{alive=false;attempted.clear();reset();win.removeEventListener('popstate',replay);win.removeEventListener('hashchange',replay);});
  /** @param {string} target @param {RequestInit} [init] */
  function fetchCloud(target,init){
    if(!access.value.admin||!canOpen.value)throw new DOMException('Cloud Picker Not Admitted','AbortError');
    return w.verifiedFetch(target,init);
  }
  /** @param {string} message @param {string} [tone] */
  const toast=(message,tone='info')=>{if(canOpen.value)win.KVault?.showToast?.(message,tone);};
  return {mounted,opened,generation,available,covered,canOpen,canStart:()=>canOpen.value&&opened.value,access,open,close,minimize,setPanel,fetchCloud,toast};
}

export const WorkspaceAirdropPanel={
  name:'WorkspaceAirdropPanel',props:{controller:{type:Object,required:true}},
  setup({controller}){return controller;},
  template:`
    <div v-if="mounted" data-native-airdrop data-protected :inert="covered">
      <airdrop-panel :key="generation" :ref="setPanel" :visible="opened" :is-guest="!access.admin"
        :capability="access.capability" :allow-cloud-picker="access.admin" :fetch-cloud="fetchCloud"
        :read-address="false" :can-start="canStart" root-share-link preserve-session base-url="" @close="close" @minimize="minimize" @toast="toast"></airdrop-panel>
    </div>`,
};
