import assert from 'node:assert/strict';
import test from 'node:test';
import {createFileReceipts,receiptCopyLink} from '../assets/js/native-workspace/files3-receipts.mjs';
const origin='https://local.invalid';
const make=(key,overrides={})=>({key,epoch:1,url:origin+'/file/'+encodeURIComponent(key),fileName:'周末.jpg',folderPath:'相册',storageMode:'telegram',
  nameKnown:true,fileType:'image/jpeg',size:17,uploadTime:Date.now(),...overrides});
const route=(patch={})=>({section:'files',path:'相册',q:'',scope:'folder',category:'',...patch});
function lane() { const ws={auth:{status:'admin',epoch:1}}; let rows=[]; const io=createFileReceipts(ws,origin,v=>{rows=v;}); return {ws,io,rows:()=>rows}; }

test('only a same-principal committed local delivery may appear, and only as a non-indexed receipt in its folder',()=>{
  const {ws,io,rows}=lane(); const receipt=make('opaque:signed/?%#',{password:'not retained',sourceUrl:'https://example.test/source'});
  for (const patch of [{epoch:9},{folderPath:null},{folderPath:'a/..'},{url:'https://elsewhere.invalid/file/x'},{key:'another-id'},{url:receipt.url+'?x=1'}])
    assert.equal(io.add({...receipt,...patch},[]),false);
  assert.equal(io.add(receipt,[]),true); assert.equal(io.add(receipt,[]),false);
  const [entry]=rows(); assert.equal(entry.name,receipt.key); assert.equal(entry.metadata.fileName,'周末.jpg'); assert.equal(entry.metadata.TimeStamp,undefined);
  assert.equal(JSON.stringify(entry).includes('not retained'),false); assert.equal(JSON.stringify(entry).includes('sourceUrl'),false);
  for (const patch of [{section:'home'},{path:''},{scope:'all',q:'周末'},{category:'image'},{q:'else'}]) assert.equal(io.matches(entry,route(patch)),false);
  assert.equal(io.matches(entry,route({q:'周末'})),true); ws.auth.epoch++; assert.equal(io.matches(entry,route()),false);
  ws.auth.status='guest'; io.clear(); assert.deepEqual(rows(),[]); assert.equal(io.add(make('k',{epoch:2}),[]),false);
});

test('exact server identities replace receipts; lookalike names, guessed Telegram markers and timestamps never do',()=>{
  const {io,rows}=lane(); io.add(make('signed-id'),[]); const [entry]=rows();
  io.reconcile([{name:'tg-different-key',metadata:{...entry.metadata}}]); assert.equal(rows().length,1);
  io.reconcile([{name:'signed-id',metadata:{fileName:'new-server-name'}}]); assert.deepEqual(rows(),[]);
  const paths=[];
  assert.equal(io.add(make('signed-id'),[{name:'signed-id',metadata:{}}],path=>paths.push(path)),false);
  assert.equal(io.add(make('wrong-session',{epoch:2}),[],path=>paths.push(path)),false);
  assert.deepEqual(paths,['相册'],'only a validated receipt invalidates the query, even for an existing key');
  io.add(make('new-id',{nameKnown:false,fileName:'URL fallback.jpg'}),[]); assert.equal(rows()[0].metadata.fileName,'刚上传的文件');
  assert.equal(io.matches(rows()[0],route({q:'jpg'})),false); assert.equal(io.matches(rows()[0],route({})),true);
  io.forget(rows()[0]); assert.deepEqual(rows(),[]);
});

test('the session shelf is bounded and releasing an old handle cannot drop a different entry',()=>{
  const {io,rows}=lane(); for(let i=0;i<132;i++) io.add(make('k'+i),[]);
  assert.equal(rows().length,100); assert.equal(rows().at(-1).name,'k32'); assert.equal(rows()[0].name,'k131');
  const old=rows()[0]; io.forget(old); io.add(make('k131'),[]); io.forget(old); assert.equal(rows().length,100);
});

test('a missing requested or protected share is never replaced with the raw Telegram/download link',()=>{
  const raw=make('signed delivery');
  assert.equal(receiptCopyLink(raw,origin),raw.url);
  for (const fields of [{shareProtected:true},{shareRequested:true},{shareExpiresAt:12345},{sharePath:'https://elsewhere.test/s/x'},
    {sharePath:'/s/%2e%2e'},{sharePath:'/s/good?extra'},{sharePath:'/s/bad#secret'}]) assert.equal(receiptCopyLink({...raw,...fields},origin),'');
  assert.equal(receiptCopyLink({...raw,shareProtected:true,sharePath:'/s/key%3Aopaque%3Fkey'},origin),origin+'/s/key%3Aopaque%3Fkey');
});
