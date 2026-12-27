// @ts-check
import '../transfer-records.js';
const recordId=/^[a-z0-9-]{12,64}$/, uploadId=/^[a-f0-9]{16,64}$/i, sample=/^sha256-sample-v1-[a-f0-9]{64}$/;
const nodes=new Set(['r2','telegram','s3','github','huggingface','discord']);

/** @param {unknown} value @returns {value is string} */
export const transferFolder=value=>typeof value==='string'&&value.length<=2048&&!/[\u0000-\u001f\u007f\\]/.test(value)&&(!value||value.split('/').every(t=>t&&t===t.trim()&&t!=='.'&&t!=='..'));

/** Parse old bookmarks without turning a malformed capability or folder into a
 * new root upload, including duplicate parameters. No network or side effects.
 * @param {URLSearchParams} p @returns {any} */
export function transferEntry(p) {
  const retry=p.getAll('retry'),folders=p.getAll('folder'),tabs=p.getAll('tab');
  if(retry.length)return retry.length===1&&recordId.test(retry[0])?{kind:'retry',id:retry[0]}:{kind:'blocked',text:'重试链接无效，未发起上传。'};
  if(folders.length>1 || folders.length&&!transferFolder(folders[0]))return {kind:'blocked',text:'链接的目标目录无效，未改投根目录。'};
  if(tabs.length>1||tabs.length&&!['queue','url','history'].includes(tabs[0]))return {kind:'blocked',text:'无法识别此传输面板。'};
  return {kind:folders.length?'folder':'panel',path:folders[0]||'',tab:tabs[0]||'queue'};
}

/** Extract only the fields actually used by the prior controller; do not put
 * arbitrary localStorage objects/errors/passwords into the component.
 * @param {any} v @returns {any} */
export function originalRecord(v) {
  if(!v || !recordId.test(v.id||'') || !['success','failed'].includes(v.status) || typeof v.name!=='string' || !v.name || v.name.length>512 ||
     /[\x00-\x1f\x7f]/.test(v.name) || !Number.isSafeInteger(v.size) || v.size<0 || !nodes.has(v.mode) || !transferFolder(v.folderPath))return null;
  const session=v.uploadId==null||v.uploadId===''?'':String(v.uploadId);
  const fileId=typeof v.fileId==='string'?v.fileId:'';
  return {id:v.id,name:v.name,size:v.size,lastModified:v.lastModified,mode:v.mode,folderPath:v.folderPath,status:v.status,
    outcomeUnknown:v.outcomeUnknown===true, shareRequested:typeof v.shareRequested==='boolean'?v.shareRequested:null,
    retryable:v.retryable!==false, uploadId:session,fileId,chunkSize:Number.isSafeInteger(v.chunkSize)?v.chunkSize:0,
    // An old, non-sampled multipart ID is not evidence that starting over is safe.
    matchable:Number.isSafeInteger(v.lastModified) && (!session||uploadId.test(session)&&sample.test(fileId)),
    updatedAt:Number.isFinite(v.updatedAt)?v.updatedAt:0};
}
const recordStamp=r=>JSON.stringify([r.id,r.name,r.size,r.lastModified,r.mode,r.folderPath,r.status,r.outcomeUnknown,r.uploadId,r.fileId,r.shareRequested,r.retryable,r.updatedAt]);

/** @param {any} a @param {any} b @returns {boolean} */
export function sameOriginal(a,b){return !!a&&!!b&&recordStamp(a)===recordStamp(b);}

/** Resolve a non-root folder against the authenticated tree (including empty
 * directories). Never create folders or trust the link/local receipt as proof.
 * @param {any} ws @param {string} path @param {AbortSignal} signal */
export async function existingDestination(ws,path,signal){
  if(!transferFolder(path))return false;if(!path)return true;
  const response=await ws.verifiedFetch('/api/manage/folders',{signal,headers:{Accept:'application/json'}});
  if(!response.ok)throw Error('无法确认原目录，请稍后重新打开此链接。');
  const data=await response.json();
  if(data.success===false||!Array.isArray(data.folders)||!data.folders.every(r=>typeof r?.path==='string'&&transferFolder(r.path)))throw Error('未收到可核对的目录清单。');
  return data.folders.some(r=>r.path===path);
}
