// @ts-check
import {isFolderPath} from './files2-controller.mjs';

/** Resolve a legacy /admin/files?locate= bookmark against the actual active index, never
 * an upload receipt, filename match, old folder hint or KV prefix. Four bounded pages per
 * action; sparse pages advance explicitly and an unscanned remainder is not "missing".
 * No new endpoint or schema, no writes. View/identity changes cancel the old reader.
 * @param {any} ws @param {any} state */
export function createBookmarkLocator(ws,state) {
  let key='',epoch=-1,after='',controller=null;
  const seen=new Set();
  const current=()=>!!key && ws.auth.status==='admin' && !ws.auth.checking && !ws.auth.covered &&
    ws.auth.epoch===epoch && ws.route.section==='files' && !ws.route.tool && ws.route.locate===key && ws.route.path!=='/';
  const reset=()=>{
    controller?.abort();controller=null;key='';epoch=-1;after='';seen.clear();
    Object.assign(state,{phase:'idle',row:null});
  };
  async function more() {
    if (!current() || controller || ['found','missing'].includes(state.phase)) return;
    const job=controller=new AbortController(), live=()=>controller===job && current();
    state.phase='loading';
    try {
      for(let i=0;i<4 && live();i++) {
        const p=new URLSearchParams({view:'browser',scope:'all'});
        if([...key.toLowerCase()].length<=240) p.set('q',key);
        if(after) p.set('after',after);
        const r=await ws.verifiedFetch('/api/manage/list?'+p,{signal:job.signal});
        if(!live()) return;
        if(!r.ok) throw Error();
        const b=await r.json();if(!live()) return;
        if(!Array.isArray(b?.keys)||b.keys.length>200 || b.success===false ||
          (b.after!==null && (typeof b.after!=='string' || !/^[dk]:.+$/u.test(b.after) || b.after.length>4096 || seen.has(b.after)))) throw Error();
        const exact=b.keys.find(x=>x?.name===key);
        if(exact) {
          if(!isFolderPath(exact.metadata?.folderPath) || exact.metadata.folderPath.length>2048) throw Error();
          if(ws.applyLocatedFolder(key,exact.metadata.folderPath)) {state.row=exact;state.phase='found';}
          return;
        }
        if(b.after===null) {state.phase='missing';return;}
        seen.add(b.after);after=b.after;
      }
      if(live())state.phase='more';
    } catch { if(live())state.phase='error'; }
    finally {if(controller===job) controller=null;}
  }
  function sync() {
    const k=ws.route.locate;
    if(ws.auth.status!=='admin'||ws.route.section!=='files'||ws.route.tool||!k||ws.route.path==='/'||
      ws.auth.checking||ws.auth.covered) {reset();return;}
    if(k===key && epoch===ws.auth.epoch) return;
    reset();key=k;epoch=ws.auth.epoch;void more();
  }
  const has=(/** @type {any} */ row)=>current() && state.phase==='found' && state.row===row &&
    row?.name===key && row.metadata?.folderPath===ws.route.path;
  return {sync,more,reset,has};
}
