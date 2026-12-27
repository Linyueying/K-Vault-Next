// @ts-check
// The shared registry is a status bus, not the queue or a source of permissions.
// Do not put source/return URLs, path, checkpoints, passwords or File handles here.
const settled=new Set(['done','unknown','failed','cancelled']);

/** Bridge admitted owner rows to the existing cross-document transfer registry.
 * Remote/old rows are display only. Other producers' local actions go back to their
 * original verified controller, never to the upload API.
 * @param {any} registry @param {{own:()=>boolean, view:(rows:any[])=>void, watch?:Function, admittedAt:number, scope:number}} context
 */
export function transferObserver(registry, {own,view,watch,admittedAt,scope}) {
  const local=new Map(), updates=new Map();
  let hidden=new Set();
  // A trimmed owner may still be echoed by shared history. Only the same
  // attempt is a duplicate; a later producer can reuse the same receipt ID.
  const bound=r=>local.has(r.id) && (local.get(r.id)===r.attempt || (r.local&&!local.get(r.id)));
  // A retry can reuse its receipt ID and even the same millisecond. Dismiss
  // this presentation only, never the producer, shared record or a new attempt.
  function key(r) {
    if(!r.attempt || r.stale || r.busy || r.canRetry || !['done','cancelled','handed-off'].includes(r.status))return '';
    return JSON.stringify([scope,r.id,r.attempt,r.kind,r.status,r.updatedAt,r.local]);
  }
  function present(rows,selected=null) {
    if(!own())return 0;
    const next=new Set(), shown=[];
    let count=0;
    for(const r of rows){
      // Old successful uploads belong in local History, not the live queue.
      if(bound(r)||(!r.local&&r.kind==='upload'&&r.status==='done'&&r.updatedAt<admittedAt))continue;
      const token=key(r);
      if(token&&hidden.has(token)){next.add(token);continue;}
      if(shown.length>=200)continue;
      if(token&&selected?.has(token)){next.add(token);count++;continue;}
      shown.push(r);
    }
    hidden=next; // bound tombstones to revisions still present in this registry
    view(shown);
    return count;
  }
  registry.setHistoryEnabled(true);
  const off=registry.subscribe(rows=>present(rows));
  function bind(row) {
    if(!own())return;
    updates.get(row.id)?.stop();
    local.set(row.id,null); // begin emits synchronously, before returning the attempt
    // A signed/sensitive URL must never become another tab's filename.
    const name=typeof row.name==='string' && !/[\\/:?#&=]/.test(row.name) ? row.name : '';
    const h=registry.begin({id:row.id,kind:'upload',status:'queued',name:name || (row.kind==='url'?'URL 转存':'上传文件')});
    if(h.id!==row.id)local.delete(row.id);
    local.set(h.id,h.attempt);
    let closed=false, unwatch=()=>{};
    const snapshot=()=>{
      const total=row.driver?.totalBytes ?? row.total, bytes=row.driver?.receivedBytes ?? row.bytes;
      const status=row.status==='cancelling'?'running':row.status;
      return {status,bytes:Math.max(0,Number(bytes)||0),total,progress:status==='done'?100:
        total>0?Math.min(99,Math.floor(100*bytes/total)):null};
    };
    const stop=()=>{closed=true;unwatch();updates.delete(row.id);};
    const update=()=>{
      if(closed || !own())return;
      const patch=snapshot();
      if(settled.has(patch.status)){h.finish(patch);stop();}else h.update(patch);
    };
    if(watch)unwatch=watch(snapshot,update,{flush:'post'});
    updates.set(row.id,{stop,update});
  }
  function action(row,verb) {
    if(!own() || !['pause','resume','cancel','retry'].includes(verb))return false;
    const checked=registry.list().find(r=>r.id===row.id && r.local && row.local && r.attempt===row.attempt && !bound(r));
    return checked?.['can'+verb[0].toUpperCase()+verb.slice(1)]===true ? registry[verb](row.id):false;
  }
  return {bind, update:row=>updates.get(row.id)?.update(),action,key,
    dismiss:selected=>own()?present(registry.list(),selected):0,
    close(){off();for(const h of Array.from(updates.values()))h.stop();local.clear();hidden.clear();
      // Existing registry marks active rows unverified in persisted observer snapshots
      // and detaches ALL controls on auth loss. It never replays someone else's task.
      registry.setHistoryEnabled(false);view([]);}};
}
