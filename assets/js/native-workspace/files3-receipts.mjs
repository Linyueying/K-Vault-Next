// @ts-check
import {isFolderPath} from './files2-controller.mjs';
/** @typedef {import('./files2-controller.mjs').FileEntry} FileEntry */
/** @typedef {import('./files2-controller.mjs').FilesRoute} FilesRoute */
/** @typedef {{auth:{status:string,epoch:number}}} Principal */
const limit = 100;

/** Keep verified upload receipts even before Files is first opened.
 * @param {Principal} ws @param {string} origin
 * @param {Pick<ClassicVue,'shallowRef'>} vue
 * @returns {{received:{value:FileEntry[]},receipts:ReturnType<typeof createFileReceipts>}} */
export function createReceiptShelf(ws,origin,vue) {
  const received=vue.shallowRef(/** @type {FileEntry[]} */([]));
  const receipts=createFileReceipts(ws,origin,rows=>{received.value=rows;});
  return {received,receipts};
}

/** Preserve a requested or protected share; an unconfirmed share link has no safe direct-link fallback.
 * Input is the transfer controller's bounded receipt, never arbitrary link metadata from a DOM event.
 * @param {any} receipt @param {string} origin @returns {string} */
export function receiptCopyLink(receipt,origin) {
  if (typeof receipt.sharePath==='string' && /^\/s\/[^/\\?#\x00-\x1f\x7f]+$/u.test(receipt.sharePath)) {
    try { const url=new URL(receipt.sharePath,origin),id=decodeURIComponent(receipt.sharePath.slice(3));
      if (url.origin===origin && url.pathname.startsWith('/s/') && id && id!=='.' && id!=='..') return url.href;
    } catch { /* Invalid short link is unavailable, not a reason to copy a private delivery URL. */ }
  }
  if (receipt.shareProtected || receipt.shareRequested || receipt.shareExpiresAt || receipt.sharePath || receipt.shareSlug) return '';
  return receipt.url;
}

/** Delivery keys are not management record IDs. A signed Telegram locator may *never* have
 * an index row. Keep only an in-memory, bounded receipt shelf for this authenticated session.
 * No public event, URL state, persistent cache, share password or provider payload is read here.
 * @param {Principal} ws @param {string} origin @param {(entries:FileEntry[])=>void} changed */
export function createFileReceipts(ws,origin,changed) {
  /** @type {Map<string,FileEntry>} */ const shelf=new Map();
  let epoch=ws.auth.epoch;
  const clear=()=>{shelf.clear(); epoch=ws.auth.epoch; changed([]);};
  const snapshot=()=>{changed([...shelf.values()].reverse());};
  const current=()=>ws.auth.status==='admin' && ws.auth.epoch===epoch;
  /** @param {any} receipt @param {FileEntry[]} known
   * @param {(path:string)=>void} [confirmed] A verified write can replace an already indexed key. */
  function add(receipt,known,confirmed) {
    if (!current() || receipt?.epoch!==epoch || !isFolderPath(receipt.folderPath)) return false;
    const key=receipt.key;
    if (typeof key!=='string' || !key || key.length>8192 || key==='.' || key==='..' || /[\x00-\x1f\x7f]/u.test(key)) return false;
    try { if (receipt.url!==origin+'/file/'+encodeURIComponent(key)) return false; } catch { return false; }
    confirmed?.(receipt.folderPath);
    if (known.some(row=>row.name===key) || shelf.has(key)) return false;
    const name=receipt.nameKnown===true && typeof receipt.fileName==='string' && receipt.fileName.trim() ? receipt.fileName : '';
    const storage=['r2','s3','telegram','discord','huggingface','github','webdav'].includes(receipt.storageMode) ? receipt.storageMode : '';
    const size=Number.isSafeInteger(receipt.size) && receipt.size>=0 ? receipt.size : undefined;
    const mime=typeof receipt.fileType==='string' && /^[\w.+-]+\/[\w.+-]+$/u.test(receipt.fileType) ? receipt.fileType : '';
    shelf.set(key,{name:key,metadata:{fileName:name||'刚上传的文件',folderPath:receipt.folderPath,fileSize:size,
      storageType:storage,mimeType:mime,receiptCopy:receiptCopyLink(receipt,origin),nameKnown:Boolean(name)}});
    if (shelf.size>limit) shelf.delete(shelf.keys().next().value);
    snapshot(); return true;
  }
  /** Retire on exact server identity only. Never match display name + byte length or decode a Telegram signature.
   * @param {FileEntry[]} authoritative */
  function reconcile(authoritative) {
    let edit=false;
    for (const row of authoritative) if (shelf.delete(row.name)) edit=true;
    if (edit) snapshot();
  }
  /** Only a physical, matching directory. Cross-library classification/search requires authoritative metadata.
   * @param {FileEntry} row @param {FilesRoute} route @returns {boolean} */
  function matches(row,route) {
    if (!current() || shelf.get(row.name)!==row || route.section!=='files' || !isFolderPath(route.path) ||
        route.storage || route.favorite===true || route.category || (route.scope==='all' && route.q.trim()) || row.metadata.folderPath!==route.path) return false;
    const term=route.q.trim().toLowerCase();
    return !term || (row.metadata.nameKnown && row.metadata.fileName.toLowerCase().includes(term));
  }
  /** @param {FileEntry} row */
  function forget(row) { if (current() && shelf.get(row.name)===row) { shelf.delete(row.name); snapshot(); } }
  return {add,reconcile,matches,forget,clear};
}
