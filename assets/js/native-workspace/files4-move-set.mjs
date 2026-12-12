// @ts-check
import {isFolderPath} from './files2-controller.mjs';
/** @typedef {import('./files2-controller.mjs').FileEntry} FileEntry */
/** @typedef {{kind:'file',row:FileEntry}|{kind:'folder',path:string}} Selected */
/** @typedef {import('./files3-actions.mjs').Command} Command */
/** @typedef {{label:string,command:Command|null,check:()=>boolean}} Item */
/** @typedef {{dest:string,items:Item[],covered:number}} Plan */
const within=(p,root)=>p===root||p.startsWith(root+'/');
const parent=p=>p.slice(0,Math.max(0,p.lastIndexOf('/')));
const leaf=p=>p.slice(p.lastIndexOf('/')+1);
const join=(p,n)=>p?p+'/'+n:n;
const refuse=(msg='所选项目已变化，请刷新后重新选择。')=>{throw Error(msg);};

/** Preflight all members (also those covered by a selected parent); no filtering away stale inputs.
 * Authenticated Files or the specialty selection owns row membership.
 * @param {Selected[]} source @param {string} dest @param {{valid:(i:Selected)=>boolean,has:(s:string)=>boolean,command:(i:Selected,d:string)=>Command}} ops @returns {Plan} */
export function planOrganizerMove(source,dest,ops){
  if(!Array.isArray(source)||!source.length||source.length>100)refuse('请选择 1 至 100 个真实条目。');
  if(!isFolderPath(dest)||!ops.has(dest))refuse('请选择已核对的目标目录。');
  const folders=new Set(),files=new Set();
  for(const i of source){
    if(!i||!ops.valid(i))refuse();
    if(i.kind==='folder'){
      if(!i.path||!isFolderPath(i.path)||folders.has(i.path))refuse();
      folders.add(i.path);
    }else if(i.kind==='file'&&i.row?.name&&isFolderPath(i.row.metadata?.folderPath)&&!files.has(i.row.name))files.add(i.row.name);else refuse();
  }
  if([...folders].some(f=>within(dest,f)))refuse('不能把目录移动到自身或子目录。');
  const names=new Set(),items=[];let covered=0;
  for(const i of source){
    const folder=i.kind==='folder',src=folder?i.path:i.row.metadata.folderPath;
    if([...folders].some(f=>(!folder||f!==src)&&within(src,f))){covered++;continue;}
    const title=folder?'目录：'+src:'文件：'+join(src,i.row.metadata.fileName||i.row.name);
    if(folder&&names.has(leaf(src)))refuse('所选目录在目标位置将同名，请分开处理。');
    if(folder)names.add(leaf(src));
    const noChange=(folder?parent(src):src)===dest;
    const c=noChange?null:ops.command(i,dest);
    const check=()=>{if(!ops.valid(i)||!ops.has(dest))return false;
      if(!c)return true;
      try{const newCmd=ops.command(i,dest);return newCmd.url===c.url&&newCmd.method===c.method&&JSON.stringify(newCmd.body)===JSON.stringify(c.body);}
      catch{return false;}};
    items.push({label:title,command:c,check});
  }
  if(!items.some(i=>i.command))refuse('所选项目已经都在目标目录，没有要移动的内容。');
  return {dest,items,covered};
}

/** A serial, one-shot execution. Never sends the next request after a lost acknowledgement, rejected target, canceled group or invalidated identity.
 * @param {Plan} plan @param {{active:()=>boolean,fetch:(url:string,init:RequestInit)=>Promise<Response>,observe:(states:string[])=>void}} io */
export async function runOrganizerMove(plan,io){
  /** @type {string[]} */ const out=plan.items.map(i=>i.command?'未提交':'已在目标，不移动');
  const publish=()=>io.observe(out.slice());publish();
  if(!io.active()||!plan.items.every(i=>i.check()))return out; // All-or-nothing preflight; individual writes are not an all-or-nothing transaction.
  for(let n=0;n<plan.items.length;n++){
    const i=plan.items[n],c=i.command;if(!c)continue;
    if(!io.active()||!i.check())break;
    out[n]='等待回执';publish();
    try{
      const r=await io.fetch(c.url,{method:c.method||'POST',cache:'no-store',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(c.body)});
      if(!r.ok){
        out[n]=[400,401,403,404,409,415,429].includes(r.status)?'服务器拒绝（'+r.status+'）':'回执不明';
        if(r.status===422&&c.kind==='move-file'){
          const b=await r.json().catch(()=>null);
          if(b?.code==='FOLDER_TARGET_UNVERIFIED'&&b.success===false&&b.submitted===false)out[n]='未能确认目标目录，本项未移动';
        }
        publish();break;
      }
      c.success(await r.json(),''); // Only exact file / folder receipts qualify.
      out[n]='已确认';publish();
    }catch{out[n]='回执不明';publish();break;}
  }
  return out;
}
