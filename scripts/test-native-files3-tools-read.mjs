import assert from 'node:assert/strict';
import test from 'node:test';
import {fileToolState,createFileToolsReader} from '../assets/js/native-workspace/files3-tools-read.mjs';
const id='f'.repeat(32), id2='a'.repeat(32);
function harness() { const calls=[]; const ws={auth:{status:'admin',epoch:1},route:{section:'files'},verifiedFetch(url,init){return new Promise(resolve=>calls.push({url,init,reply:(data,status=200)=>resolve(Response.json(data,{status}))}));}};
  const state=fileToolState(),io=createFileToolsReader(ws,state);return {calls,ws,state,io}; }
test('no private prefetch; only the actively chosen panel is read and a withheld/failed response is not rendered as empty',async()=>{
  const {calls,ws,state,io}=harness();for(const role of ['pending','guest','anonymous','open','error']){ws.auth.status=role;await io.open('shares');assert.equal(calls.length,0);}
  ws.auth.status='admin';ws.route.section='home';await io.open('links');assert.equal(calls.length,0);ws.route.section='files';
  await io.open('inbox','not-a-link');assert.equal(calls.length,0);
  const late=io.open('shares');const next=io.open('links');assert.equal(calls[0].init.signal.aborted,true);assert.equal(calls.length,2);
  calls[0].reply({shares:[{kvKey:'private'}]});calls[1].reply({});await Promise.all([late,next]);assert.equal(state.ready,false);assert.ok(state.error);assert.deepEqual(state.rows,[]);
  const retry=io.retry();calls[2].reply({links:[{id,title:'现场资料',secret:'not displayed',url:'not retained'}],hasMore:true,defaultStorage:'r2',storages:{telegram:false,r2:true}});await retry;
  assert.deepEqual(state.rows,[{id,title:'现场资料'}]);assert.deepEqual(state.backends,{telegram:false,r2:true});assert.equal(state.next,1);
  const more=io.next();calls[3].reply({links:[{id2,id:id2,title:'新'}],hasMore:false});await more;assert.equal(state.rows.length,2);assert.equal(state.next,null);
});
test('share destinations use safe keys; Collect lists never keep capabilities; soft-deletion and provider cleanup are not implicit mutations',async()=>{
  const {calls,state,io}=harness();let pending=io.open('shares');assert.match(calls.at(-1).url,/includeStats=1/);calls.at(-1).reply({success:true,shares:[{kvKey:'r2:a?b/#',sharePath:'https://other.test',password:'never',sharePasswordHash:'never'}]});await pending;
  assert.deepEqual(state.rows,[{kvKey:'r2:a?b/#',sharePath:'/s/r2%3Aa%3Fb%2F%23'}]);
  pending=io.open('inbox',id);assert.deepEqual(JSON.parse(calls.at(-1).init.body),{action:'submissions',id,offset:0});calls.at(-1).reply({entries:[{id:id2,state:'tg_discard',storage:'telegram',locators:['never']}],hasMore:false});await pending;
  assert.deepEqual(state.rows,[{id:id2,state:'tg_discard',storage:'telegram'}]);
  pending=io.open('trash');calls.at(-1).reply({success:true,entries:[{id:'foo.png',kind:'file',trashedAt:100},{id:'foo.png',kind:'folder',trashedAt:101}],next:null});await pending;
  assert.equal(state.rows.length,2);assert.equal(state.next,null);assert.equal(calls.filter(c=>c.init.method==='POST').length,1);
});
test('panel close and auth epoch invalidation discard delayed private results and malformed pagination',async()=>{
  const {calls,ws,state,io}=harness();let pending=io.open('bundles');io.close();calls.at(-1).reply({bundles:[{slug:'private'}]});await pending;assert.deepEqual(state.rows,[]);
  pending=io.open('trash');calls.at(-1).reply({success:true,entries:[],next:0});await pending;assert.ok(state.error);assert.equal(state.next,null);
  pending=io.open('links');ws.auth.epoch++;calls.at(-1).reply({links:[{id,title:'old'}],hasMore:false});await pending;assert.deepEqual(state.rows,[]);
});
