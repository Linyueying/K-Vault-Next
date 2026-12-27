import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {airdropAccess,airdropIntent,createWorkspaceAirdrop,WorkspaceAirdropPanel} from '../assets/js/native-workspace/airdrop.mjs';

const caps={enabled:true,guestAllowed:true,guestReceiveAllowed:true,nodes:[]};
const adminSession={mode:'workspace',role:'admin',auth:{authRequired:true,authenticated:true,airdrop:caps}};
const guestSession={mode:'guest-airdrop',role:'guest',auth:{authRequired:true,authenticated:false,airdrop:caps}};
const auth=(status,session)=>({status,session,epoch:1,covered:false,checking:false});

function fixture(seed=auth('admin',adminSession),search=''){
  const watches=[],listen=new Map(),dispose=[],reads=[],counts={reset:0,receive:0};
  const ref=value=>({value}),computed=fn=>({get value(){return fn();}});
  const win={AirdropPanel:{},location:{search},addEventListener:(name,fn)=>listen.set(name,fn),
    removeEventListener:name=>listen.delete(name),Vue:{ref,computed,nextTick:()=>Promise.resolve(),
      watch(source,fn,options){const current=source();watches.push({source,fn,prior:current});if(options.immediate)fn(current);},
      onBeforeUnmount:fn=>dispose.push(fn)}};
  const w={auth:seed,route:{section:'files',airdrop:'',receive:false},verifiedFetch:(path,init)=>{reads.push([path,init]);return Promise.resolve(Response.json({}));}};
  const panel={phase:'choose',code:'',token:'',busy:false,inFlight:false,pendingCode:'',leaving:false,
    chooseRecv(){counts.receive++;this.phase='joining';},
    reset(){counts.reset++;Object.assign(this,{phase:'choose',code:'',token:'',inFlight:false,busy:false,pendingCode:''});}};
  const bridge=createWorkspaceAirdrop(w,win);bridge.setPanel(panel);
  function changed(){for(const item of watches){const next=item.source(),previous=item.prior;
    if(Array.isArray(next)?next.some((v,i)=>v!==previous[i]):next!==previous){item.prior=next;item.fn(next,previous);}}}
  const flush=()=>new Promise(r=>setImmediate(r));
  return {w,win,panel,counts,bridge,reads,changed,flush,listen,dispose};
}
test('airdrop URL replay supports genuine room links, rejects ambiguous input, and leaves fragments alone',()=>{
  assert.deepEqual(airdropIntent('?view=shares&airdrop=123456'),{code:'123456',receive:false});
  assert.deepEqual(airdropIntent('?receive=1&airdrop=123-456'),{code:'123456',receive:true});
  assert.deepEqual(airdropIntent('?airdrop=123456&airdrop=654321&receive=1&receive=1'),{code:'',receive:false});
  assert.deepEqual(airdropIntent('?airdrop=123x456&receive=0'),{code:'',receive:false});
});
test('only verified admin gains the cloud picker, and guest receive permission never grants sending',()=>{
  assert.deepEqual(airdropAccess(auth('admin',adminSession)),{admin:true,send:true,receive:true,
    capability:{...caps,guestAllowed:false,guestReceiveAllowed:false}});
  const receive=airdropAccess(auth('guest',guestSession));
  assert.equal(receive.admin,false);assert.equal(receive.send,false);assert.equal(receive.receive,true);
  assert.equal(receive.capability.guestAllowed,false);
  assert.equal(airdropAccess(auth('admin',guestSession)).admin,false);
  const disabled=airdropAccess(auth('guest',{...guestSession,auth:{...guestSession.auth,airdrop:{...caps,guestReceiveAllowed:false}}}));
  assert.equal(disabled.receive,false);assert.equal(disabled.send,false);
  const sendOnly=airdropAccess(auth('guest',{...guestSession,mode:'guest-upload',auth:{...guestSession.auth,airdrop:{...caps,guestReceiveAllowed:false}}}));
  assert.equal(sendOnly.send,true);assert.equal(sendOnly.receive,false);
});
test('root controls preserve exactly one active room across all five sections and ignore another replay',async()=>{
  const f=fixture();assert.equal(f.bridge.mounted.value,false);assert.equal(f.bridge.available.value,true);
  assert.equal(await f.bridge.open(),true);assert.equal(f.bridge.opened.value,true);
  f.panel.phase='linked';f.panel.code='123456';f.panel.token='memory-only';f.panel.inFlight=true;
  const key=f.bridge.generation.value;
  for(const section of ['home','files','shares','transfers','settings']){
    f.w.route.section=section;f.changed();await f.flush();
    assert.equal(f.bridge.opened.value,true);assert.equal(f.bridge.generation.value,key);
  }
  f.win.location.search='?airdrop=963852';f.listen.get('popstate')();await f.flush();
  assert.equal(f.panel.code,'123456');assert.equal(f.panel.token,'memory-only');
  assert.equal(f.panel.pendingCode,'');assert.equal(f.counts.reset,0);
  assert.equal(f.bridge.minimize(),true);
  f.w.route.section='files';f.changed();await f.flush();assert.equal(f.bridge.opened.value,false);
  assert.equal(await f.bridge.open(),true);
  assert.equal(f.bridge.generation.value,key);assert.equal(f.panel.code,'123456');assert.equal(f.counts.reset,0);
  f.panel.phase='review';assert.equal(f.bridge.minimize(),false);
  assert.match(WorkspaceAirdropPanel.template,/data-native-airdrop data-protected :inert="covered"/);
});
test('guest global action opens receive only and cannot invoke verified cloud reads',async()=>{
  const f=fixture(auth('guest',guestSession));
  assert.equal(await f.bridge.open(),true);assert.equal(f.counts.receive,1);
  assert.throws(()=>f.bridge.fetchCloud('/api/manage/list'),/Cloud Picker Not Admitted/);
  assert.deepEqual(f.reads,[]);
});
test('one checkable URL replay per epoch; old hash does not change the selected code',async()=>{
  const f=fixture(auth('guest',guestSession),'?airdrop=246810');
  await f.flush();assert.equal(f.bridge.opened.value,true);assert.equal(f.panel.pendingCode,'246810');
  f.panel.pendingCode='';f.bridge.close();f.listen.get('hashchange')();await f.flush();
  assert.equal(f.bridge.opened.value,false);assert.equal(f.panel.pendingCode,'');
  f.listen.get('popstate')();await f.flush();assert.equal(f.bridge.opened.value,false);
});
test('transient verification covers the existing room; epoch loss revokes local ownership without network replay',async()=>{
  const f=fixture();await f.bridge.open();f.panel.code='123456';f.panel.token='not-stored';
  f.w.auth.covered=true;f.changed();assert.equal(f.bridge.canOpen.value,false);
  assert.throws(()=>f.bridge.fetchCloud('/api/manage/list'),/Cloud Picker Not Admitted/);
  assert.equal(f.bridge.opened.value,true);assert.equal(f.counts.reset,0);
  f.w.auth.covered=false;f.changed();assert.equal(f.bridge.opened.value,true);
  f.w.auth.status='pending';f.w.auth.epoch++;f.changed();
  assert.equal(f.panel.leaving,true);assert.equal(f.panel.token,'');assert.equal(f.bridge.mounted.value,false);
  assert.equal(f.counts.reset,1);assert.deepEqual(f.reads,[]);
  f.dispose[0]();assert.equal(f.listen.size,0);
});
test('a pending open cannot claim a room after revocation or join a superseded deep link',async()=>{
  const f=fixture(auth('guest',guestSession),'?airdrop=111111');
  f.w.auth.status='pending';f.w.auth.epoch++;f.changed();
  await f.flush();
  assert.equal(f.bridge.mounted.value,false);
  assert.equal(f.bridge.opened.value,false);
  assert.equal(f.panel.pendingCode,'');
  assert.deepEqual(f.reads,[]);

  const next=fixture(auth('guest',guestSession),'?airdrop=222222');
  next.win.location.search='?airdrop=333333';next.listen.get('popstate')();
  await next.flush();
  assert.equal(next.bridge.opened.value,true);
  assert.equal(next.panel.pendingCode,'333333');
});
test('legacy component retains address ownership by default; native flags disable it and canonicalize room URL',()=>{
  const code='789012';
  const window={location:{href:'https://fixture.test/admin/settings?view=settings#opaque',origin:'https://fixture.test',search:'?airdrop='+code}};
  const document={addEventListener(){}};
  runInNewContext(readFileSync(new URL('../assets/js/airdrop.js',import.meta.url),'utf8'),{window,document,URL,URLSearchParams,console});
  const panel=window.AirdropPanel;
  const emits=[];
  const owner={mayReceive:true,pendingCode:'',$emit:name=>emits.push(name)};
  panel.mounted.call({...owner,readAddress:false});
  assert.deepEqual(emits,[]);
  panel.mounted.call(owner);
  assert.deepEqual(emits,['request-open']);assert.equal(owner.pendingCode,code);
  assert.equal(panel.computed.shareUrl.call({code,rootShareLink:true}),'https://fixture.test/?airdrop='+code);
  assert.equal(panel.computed.shareUrl.call({code}),'https://fixture.test/admin/settings?airdrop='+code);
  const calls=[];
  const room={code,token:'fixture-only',inFlight:true,startTicket:0,stopScan:()=>calls.push('scan'),
    stopPolling:()=>calls.push('poll'),cancelRoom:()=>calls.push('cancel')};
  panel.methods.onClose.call({...room,preserveSession:true});
  assert.deepEqual(calls,['scan']);
  panel.methods.onClose.call(room);
  assert.deepEqual(calls,['scan','poll','scan','cancel']);
});
