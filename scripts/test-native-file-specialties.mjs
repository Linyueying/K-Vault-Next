import assert from 'node:assert/strict';
import test from 'node:test';
import {createFileSpecialties,mayMoveTelegram,planMixedSelection,specialtyState} from '../assets/js/native-workspace/files4-specialties.mjs';

const row=(name='object-key',folderPath='',storageType='telegram',id='indexed-file')=>({name,id,r2MoveSource:storageType==='telegram',metadata:{fileName:name,folderPath,storageType,fileSize:15}});
const file=(...args)=>({kind:'file',row:row(...args)});
const folder=path=>({kind:'folder',path});
const ok=body=>Response.json(body);
function fixture(handler=()=>{throw Error('unexpected request');}){
  const calls=[],notes=[],tasks=[];
  const ws={auth:{status:'admin',epoch:1},route:{section:'files',path:'',q:'',category:'',scope:'folder',favorite:false},
    verifiedFetch(url,options){const arg=[url,options.method||'GET',options.body?JSON.parse(options.body):null];calls.push(arg);return handler(...arg);}};
  const authority={mayFile:()=>true,mayFolder:()=>true,refresh:()=>{notes.push('refresh');}};
  const transfer={begin(options){tasks.push(options);return {update(o){tasks.push(o);},finish(o){tasks.push(o);}};}};
  const s=specialtyState();return {ws,authority,calls,notes,tasks,s,service:createFileSpecialties(ws,authority,s,transfer)};
}
test('mixed selection collapses descendants, never treats sibling prefix as child, and limits selected input',()=>{
  const input=[file('one','drafts/a'),folder('drafts/a'),folder('drafts'),folder('drafts'),file('two','drafts-old'),file('two','drafts-old')];
  assert.deepEqual(planMixedSelection(input),[folder('drafts'),file('two','drafts-old')]);
  assert.throws(()=>planMixedSelection([folder('')]));
  assert.throws(()=>planMixedSelection(Array.from({length:101},()=>file())));
});
test('favorite uses a verified POST once and trusts only exact acknowledged index key and boolean',async()=>{
  const f=fixture(()=>ok({success:true,key:'object-key',liked:true}));
  assert.equal(await f.service.favorite(row()),true);
  assert.deepEqual(f.calls,[['/api/manage/toggleLike/object-key','POST',{}]]);
  assert.equal(f.s.confirmed,1);assert.equal(f.s.message,'已加入收藏。');
  const bad=fixture(()=>ok({success:true,key:'other',liked:true}));
  assert.equal(await bad.service.favorite(row()),false);
  assert.equal(bad.s.status,'unknown');
  assert.equal(await bad.service.favorite(row()),false);
  assert.equal(bad.calls.length,1);
});
test('R2 verifies indexed Telegram and advertised binding; reads then writes distinct confirmed steps',async()=>{
  assert.equal(mayMoveTelegram({...row(),id:undefined}),false);
  assert.equal(mayMoveTelegram(row('object','', 'r2')),false);
  assert.equal(mayMoveTelegram(row('object','', 'kv')),false);
  assert.equal(mayMoveTelegram({...row(),r2MoveSource:undefined}),false);
  assert.equal(mayMoveTelegram({...row('object','', 'kv'),r2MoveSource:true}),true);
  const no=fixture(()=>ok({options:[{id:'telegram'}]}));
  assert.equal(await no.service.moveR2(row()),false);
  assert.deepEqual(no.calls,[['/api/manage/upload/options','GET',null]]);assert.deepEqual(no.tasks,[]);
  const f=fixture((url,_method,b)=>url.endsWith('options')?ok({options:[{id:'r2'}]}):
    ok({success:true,done:!b.start,bytes:b.start?5:15,total:15,warning:b.start?'':'archive unknown'}));
  assert.equal(await f.service.moveR2(row()),true);
  assert.deepEqual(f.calls,[['/api/manage/upload/options','GET',null],['/api/manage/files/move-r2','POST',{id:'object-key',start:true}],
    ['/api/manage/files/move-r2','POST',{id:'object-key',start:false}]]);
  assert.match(f.s.message,/回收有警告/);assert.equal(f.tasks.at(-1).status,'done');
});
test('lost receipt and nonprogress stop R2; changing current Files route stops unsubmitted steps',async()=>{
  const f=fixture((url)=>url.endsWith('options')?ok({options:[{id:'r2'}]}):ok({success:true,done:false,bytes:5,total:15}));
  assert.equal(await f.service.moveR2(row()),false);
  assert.equal(f.calls.length,3);assert.equal(f.s.status,'unknown');
  assert.equal(await f.service.moveR2(row()),false);assert.equal(f.calls.length,3);
  const switched=fixture(url=>{
    if(url.endsWith('options'))return ok({options:[{id:'r2'}]});
    switched.ws.route.favorite=true;return ok({success:true,done:false,bytes:5,total:15});
  });
  assert.equal(await switched.service.moveR2(row()),false);
  assert.equal(switched.calls.length,2);assert.equal(switched.s.status,'paused');
  const returned=fixture(url=>{
    if(url.endsWith('options')) return ok({options:[{id:'r2'}]});
    returned.service.interrupt(); // Visibility/route changes then returns to the exact same route.
    return ok({success:true,done:false,bytes:5,total:15});
  });
  assert.equal(await returned.service.moveR2(row()),false);
  assert.equal(returned.calls.length,2);assert.equal(returned.s.status,'paused');
});
test('logout while write is in flight never repaints authenticated state or sends next request',async()=>{
  let resolve;
  const f=fixture(url=>url.endsWith('options')?ok({options:[{id:'r2'}]}):new Promise(r=>{resolve=r;}));
  const p=f.service.moveR2(row());
  while(!resolve)await new Promise(r=>setImmediate(r));
  f.ws.auth.status='anonymous';f.ws.auth.epoch++;f.service.forget();resolve(ok({success:true,done:false,bytes:5,total:15}));
  assert.equal(await p,false);assert.equal(f.calls.length,2);
  assert.deepEqual(f.s,specialtyState());assert.deepEqual(f.notes,[]);
});
test('mixed trash keeps exact confirmations and stops after pending or unknown result',async()=>{
  const f=fixture((_url,_method,b)=>ok({success:true,entry:{kind:b.kind,id:b.operation||b.id,folderPath:b.id,trashedAt:235}}));
  const input=[folder('docs'),file('child','docs/path'),file('other','else')];
  assert.equal(await f.service.trashBatch(input),true);assert.equal(f.s.confirmed,2);
  assert.deepEqual(f.calls.map(([, ,b])=>[b.kind,b.id]),[['folder','docs'],['file','other']]);
  assert.equal(f.s.undo.length,2);
  const pending=fixture((_url,_method,b)=>ok({success:true,pending:true,entry:{kind:'folder',id:b.operation,processing:true,folderPath:'docs',trashedAt:235}}));
  assert.equal(await pending.service.trashBatch(input),false);
  assert.equal(pending.s.status,'pending');assert.equal(pending.calls.length,1);
  assert.equal(pending.s.continuation.id,pending.calls[0][2].operation);
  const mismatch=fixture((_url,_method,b)=>ok({success:true,pending:true,entry:{kind:'folder',id:'tree:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',processing:true,folderPath:b.id,trashedAt:235}}));
  assert.equal(await mismatch.service.trashBatch(input),false);
  assert.equal(mismatch.s.status,'unknown');assert.equal(mismatch.calls.length,1);
});

test('one external file selection serves share and mixed tools; internal state adds only directories',async t=>{
  const {useFileSpecialties}=await import('../assets/js/native-workspace/files4-specialty-view.mjs');
  const old=globalThis.Vue;const ref=value=>({value});
  globalThis.Vue={h:(tag,props,children)=>({tag,props,children}),ref,shallowRef:ref,shallowReactive:value=>value,
    watch(){},onBeforeUnmount(){},nextTick(){}};
  t.after(()=>{if(old===undefined)delete globalThis.Vue;else globalThis.Vue=old;});
  const picked=new Map(),changed=[];
  const setup=fixture(),candidate=row();
  const spec=useFileSpecialties(setup.ws,{...setup.authority,readReady:()=>true,fileSelected:()=>[...picked.values()],
    toggleFile:r=>{changed.push(r.name);if(picked.has(r.name))picked.delete(r.name);else picked.set(r.name,r);},clearFiles:()=>picked.clear()});
  picked.set(candidate.name,candidate); // Legacy menu selected the file for a share.
  assert.equal(spec.selection(candidate,'file').children[0].props.checked,true);
  spec.selection(candidate,'file').children[0].props.onChange();
  assert.deepEqual(changed,[candidate.name]);assert.equal(picked.size,0);
  spec.toggle(candidate,'file');spec.toggle('folder','folder');
  assert.equal(picked.size,1);assert.deepEqual(spec.selected(),[folder('folder'),file()]);
});

test('batch trash projects only planned files until a receipt and rolls back the unacknowledged suffix before refresh',async()=>{
  const input=[folder('docs'),file('covered','docs/nested'),file('first'),file('second'),file('last')];
  const gate=Promise.withResolvers();
  const f=fixture((_url,_method,b)=>{
    if(b.kind==='folder')return gate.promise.then(()=>ok({success:true,entry:{kind:'folder',id:b.operation,folderPath:b.id,trashedAt:123}}));
    return ok({success:true,entry:{kind:'file',id:b.id==='first'?b.id:'wrong',trashedAt:456}});
  });
  let atRefresh;
  f.authority.refresh=()=>{atRefresh=f.s.preview;};
  const pending=f.service.trashBatch(input);
  assert.deepEqual(f.s.preview,input.slice(2));
  assert.equal(f.s.confirmed,0);assert.equal(f.s.status,'running');
  assert.equal(await f.service.trashBatch(input),false);
  assert.equal(f.calls.length,1);
  gate.resolve();
  assert.equal(await pending,false);
  assert.equal(f.s.status,'unknown');assert.equal(f.s.confirmed,2);
  assert.deepEqual(atRefresh,[input[0],input[2]]);
  assert.deepEqual(f.s.preview,[]);
  assert.deepEqual(f.calls.map(([, ,body])=>body.id),['docs','first','second']);
  assert.equal(await f.service.trashBatch(input),false);
});
test('batch trash cannot project a stale selection or retain it across a round trip or principal change',async()=>{
  const input=[file('first'),file('second')];
  const stale=fixture();stale.authority.mayFile=r=>r!==input[1].row;
  assert.equal(await stale.service.trashBatch(input),false);
  assert.equal(stale.calls.length,0);assert.deepEqual(stale.s.preview,[]);
  for(const logout of [false,true]){
    const gate=Promise.withResolvers(), f=fixture(()=>gate.promise);
    const task=f.service.trashBatch(input);
    assert.deepEqual(f.s.preview,input);
    if(logout){f.ws.auth.epoch++;f.service.forget();}else f.service.interrupt();
    assert.deepEqual(f.s.preview,[]);
    gate.resolve(ok({success:true,entry:{kind:'file',id:'first',trashedAt:1}}));
    assert.equal(await task,false);
    assert.deepEqual(f.s.preview,[]);assert.equal(f.calls.length,1);assert.deepEqual(f.notes,[]);
    if(logout)assert.deepEqual(f.s,specialtyState());
  }
});

test('batch deletion result surfaces in the top capsule on success and failure',async()=>{
  const capsules=[];
  const withCapsule=f=>{f.ws.feedback=(text,tone='success')=>{capsules.push([text,tone]);return '';};return f;};
  const okCase=withCapsule(fixture((_url,_method,b)=>ok({success:true,entry:{kind:b.kind,id:b.operation||b.id,folderPath:b.id,trashedAt:235}})));
  assert.equal(await okCase.service.trashBatch([file('one'),file('two')]),true);
  assert.deepEqual(capsules.at(-1),['已确认将 2 项移入回收站。','success']);assert.equal(okCase.s.message,'');
  const failCase=withCapsule(fixture(()=>Response.json({success:false},{status:409})));
  assert.equal(await failCase.service.trashBatch([file('one')]),false);
  assert.equal(capsules.at(-1)[1],'error');assert.match(capsules.at(-1)[0],/服务器拒绝/);assert.equal(failCase.s.message,'');
});

test('waiting-for-receipt status lives in a progress capsule, not the inline message',async()=>{
  const events=[];
  const f=fixture((_url,_method,b)=>ok({success:true,entry:{kind:b.kind,id:b.operation||b.id,folderPath:b.id,trashedAt:235}}));
  f.ws.feedback=(text,tone='success',opts)=>{events.push(['capsule',text,tone]);
    opts?.onProgressReady?.({update:t=>events.push(['update',t]),dismiss:()=>events.push(['dismiss'])});return '';};
  assert.equal(await f.service.trashBatch([file('one'),file('two')]),true);
  assert.deepEqual(events[0],['capsule','等待服务器回执…','info']);
  assert.ok(events.some(e=>e[0]==='update'&&/已确认 1 项/.test(e[1])),'confirmed count updates the capsule');
  const dismissAt=events.findIndex(e=>e[0]==='dismiss');
  const successAt=events.findIndex(e=>e[0]==='capsule'&&e[2]==='success');
  assert.ok(dismissAt>-1&&successAt>dismissAt,'progress capsule dismissed before the result capsule');
  assert.equal(f.s.message,'');
});
