// @ts-check

export const NOW = "(unixepoch() * 1000)";
export const TARGET = "(l.folder_path='' OR EXISTS (SELECT 1 FROM files f WHERE f.id='folder:'||l.folder_path AND f.folder_path=l.folder_path AND f.is_folder=1 AND f.trashed_at IS NULL))";
export const LIVE = "l.revoked=0 AND l.target_lost=0 AND l.expires_at>" + NOW + " AND " + TARGET;

/** @typedef {import('./upload-body.js').ByobReaderWithReadAtLeast} ByobReaderWithReadAtLeast */

export class CollectError extends Error {
  /** @type {number} */
  status;
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) { super(message); this.status=status; }
}
/**
 * @param {number} status
 * @param {string} message
 * @returns {never}
 */
export function fail(status, message) { throw new CollectError(status, message); }
/**
 * @param {unknown} data
 * @param {number} [status]
 * @returns {Response}
 */
export function json(data, status=200) {
  return Response.json(data,{status, headers:{'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});
}
/**
 * @param {unknown} err
 * @returns {Response}
 */
export function errorResponse(err) {
  return err instanceof CollectError ? json({error:err.message},err.status)
    : json({error:'收件服务暂不可用，请确认 D1 与所选收件存储正常后重试。'},503);
}
/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanName(value) {
  if (typeof value!=='string') fail(400,'文件名无效。');
  const name=value.normalize('NFC');
  if (!name || name!==name.trim() || /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      name[0]==='.' || name.endsWith('.') || new TextEncoder().encode(name).length>160 ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) fail(400,'文件名无效，请重命名后再试。');
  return name;
}
/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function hex(bytes) { return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join(''); }
/**
 * @param {number} n
 * @returns {string}
 */
export function random(n) { return hex(crypto.getRandomValues(new Uint8Array(n))); }
/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} sql
 * @param {...unknown} args
 * @returns {any}
 */
export function statement(env,sql,...args) { return env.DB.prepare(sql).bind(...args); }

/**
 * R2 对象中 matchesOwner 实际读取的字段。
 * @typedef {object} StoredObject
 * @property {Record<string, string>} [customMetadata]
 * @property {number} size
 * @property {string} etag
 */

/**
 * collect_entries 行中 matchesOwner 实际读取的列。
 * @typedef {object} CollectEntryRow
 * @property {string} id
 * @property {number} bytes
 * @property {string | null} [r2_etag]
 */

/**
 * @param {StoredObject | null | undefined} object
 * @param {CollectEntryRow} row
 * @returns {boolean}
 */
export function matchesOwner(object,row) {
  return object?.customMetadata?.entry===row.id && Number(object.size)===row.bytes && (!row.r2_etag || object.etag===row.r2_etag);
}
/**
 * @param {ReadableStream<Uint8Array<ArrayBuffer>>} body
 * @returns {ByobReaderWithReadAtLeast | null}
 */
function nativeExactReader(body) {
  /** @type {ByobReaderWithReadAtLeast} */
  let reader;
  try { reader=body.getReader({mode:'byob'}); }
  catch (error) { if (!(error instanceof TypeError)) throw error; return null; }
  if (typeof reader.readAtLeast==='function') return reader;
  reader.releaseLock(); // Fallback is only safe before any read.
  return null;
}
const WRONG_LENGTH='实际字节数与声明不一致。', TOO_LARGE='请求超出大小限制。';
/**
 * @param {Request} request
 * @param {number} limit
 * @param {boolean} [exact]
 * @param {number} [timeoutMs]
 * @param {{ preferNativeExact?: boolean }} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer>>} Both readers return a view over the locally allocated, transferable destination.
 */
export async function boundedBody(request,limit,exact=false,timeoutMs=45000,{preferNativeExact=false}={}) {
  const body=request.body;
  if (!body) fail(400,'缺少请求内容。');
  const native=preferNativeExact && exact && limit>0 && nativeExactReader(body);
  const reader=native || body.getReader();
  const dst=new Uint8Array(limit); let received=0, timer;
  const stopped=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new CollectError(408,'上传超时，请重试。')),timeoutMs);});
  try {
    if (native) {
      // workerd fills and transfers dst. Keep its returned view; use a separate
      // byte for EOF so a second read cannot detach the payload before hashing.
      const {value}=await Promise.race([native.readAtLeast(limit,dst),stopped]);
      if (value?.byteLength!==limit) fail(400,WRONG_LENGTH);
      if (!(await Promise.race([native.read(new Uint8Array(1)),stopped])).done) fail(413,TOO_LARGE);
      return value;
    }
    for (;;) {
      // native 分支已提前返回，到这里 reader 一定是默认 reader。
      const {done,value}=await Promise.race([/** @type {ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>} */ (reader).read(),stopped]);
      if (done) break;
      if (value.byteLength>limit-received) fail(413,TOO_LARGE);
      dst.set(value,received); received+=value.byteLength;
    }
    if (exact && received!==limit) fail(400,WRONG_LENGTH);
    return dst.subarray(0,received);
  } catch (error) { reader.cancel().catch(()=>{}); throw error; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}
/**
 * @param {Request} request
 * @returns {string}
 */
export function submissionKey(request) {
  const key=(request.headers.get('X-Submission-Key')||'').toLowerCase();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key)) fail(400,'提交编号无效。');
  return key;
}
/**
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {{ name: string, key: string, size: number }}
 */
export function submissionHeaders(request, maxBytes) {
  let decoded; try { decoded=decodeURIComponent(request.headers.get('X-File-Name')||''); } catch { fail(400,'文件名编码无效。'); }
  const name=cleanName(decoded), key=submissionKey(request);
  const raw=request.headers.get('X-File-Size')||'', size=Number(raw);
  if (!/^[1-9][0-9]{0,9}$/.test(raw) || size>maxBytes) fail(413,'文件为空或超出单文件上限。');
  return {name,key,size};
}
/**
 * @param {any} env - Pages 运行时绑定
 * @param {{ entry: string, key: string, name: string, size: number, objectKey: string, link: string, state: string }} options
 * @returns {any}
 */
export function reserveSubmission(env,{entry,key,name,size,objectKey,link,state}) {
  return statement(env,
    "INSERT INTO collect_entries(id,link_id,retry_key,name,bytes,object_key,created_at,state) SELECT ?,l.id,?,?,?,?,"+NOW+",? FROM collect_links l WHERE l.id=? AND "+LIVE+
    " AND ?<=l.max_file_bytes AND (SELECT count(*) FROM collect_entries WHERE link_id=l.id AND state NOT IN ('failed','collision'))<l.max_files"+
    " AND (SELECT coalesce(sum(bytes),0) FROM collect_entries WHERE link_id=l.id AND state NOT IN ('failed','collision'))+?<=l.max_total_bytes"+
    " AND (SELECT count(*) FROM collect_entries WHERE link_id=l.id)<l.max_files*6+30 ON CONFLICT(link_id,retry_key) DO NOTHING",
    entry,key,name,size,objectKey,state,link,size,size);
}
