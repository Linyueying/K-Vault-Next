// @ts-check
// Gate the public bundle URL before any provider, conditional/HEAD, thumbnail or shared-cache path.
import { parseBundleMember, resolveBundleMember } from '../bundle-member.js';
import { hasBundleVisitor, issueBundleVisitor, visitorPassword } from '../bundle-visitor.js';
import { readBundleVisitorKey } from '../bundle-visitor-key.js';
import { readBundle, isBundleExpired } from '../share-bundle.js';
import { checkFilePassword, checkBundlePassword } from '../public-share-password.js';
import { getThumb } from '../thumb-store.js';
import { errorResponse } from './responses.js';

/** @typedef {import('../file-record.js').FileLookup} Lookup */

/** @param {Response} response @returns {Response} Strip any provider location; all results (including 304) are private. */
function privateResponse(response) {
  if (response.status >= 300 && response.status < 400 && response.headers.has('Location')) {
    response.body?.cancel().catch(()=>{});
    response = errorResponse('File stream unavailable',502);
  }
  const headers = new Headers(response.headers);
  headers.delete('Content-Location');
  headers.delete('Link');
  headers.set('Cache-Control','private, no-store, no-transform, max-age=0');
  headers.set('CDN-Cache-Control','no-store');
  headers.set('Cloudflare-CDN-Cache-Control','no-store');
  headers.set('Referrer-Policy','no-referrer');
  headers.set('X-Content-Type-Options','nosniff');
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}

/** @param {import('../public-share-password.js').PasswordCheckResult} result @param {string} label */
function denied(result,label) {
  if(result.state === 'locked') return errorResponse('Too many password attempts',429,{'Retry-After':result.retryAfter});
  if(result.state === 'missing') return errorResponse(label + ' password required',401,{'X-KVault-Access-Required':label.toLowerCase()});
  if(result.state === 'invalid') return errorResponse(label + ' password invalid',403);
  return null;
}
const unavailable = () => errorResponse('Protected bundle access requires a configured or initialized signing key',503);

/** @param {Parameters<typeof readBundle>[0]} env @param {Request} request @param {string} path
 * @param {(hit:Lookup,request:Request)=>Promise<Response>} stream @returns {Promise<Response>} */
export async function serveBundleMember(env,request,path,stream) {
  const run = async () => {
    const target = parseBundleMember(path);
    if (!target) return errorResponse('Bundle member not found',404);
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{
      'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers':'Range, Content-Type, Accept, Origin, If-None-Match, If-Modified-Since, If-Range, X-Share-Password, X-File-Password, X-KVault-Share-Password, X-KVault-File-Password',
    }});
    if (!['GET','HEAD','POST'].includes(request.method)) return errorResponse('Method not allowed',405);

    const url = new URL(request.url);
    const unlock = request.method === 'POST' && url.searchParams.get('unlock') === '1';
    if(request.method === 'POST' && !unlock) return errorResponse('Method not allowed',405);
    const bundle = await readBundle(env,target.slug);
    if (!bundle) return errorResponse('Bundle not found',404);
    if (isBundleExpired(bundle)) return errorResponse('Bundle link has expired',410);
    const visitorKey=await readBundleVisitorKey(env);
    if (bundle.passwordHash) {
      if (visitorKey.kind==='public') return unavailable();
      if (!await hasBundleVisitor(request,visitorKey,bundle)) {
        // API clients may supply an explicit header. A copied member URL is not a password credential.
        const reject = denied(await checkBundlePassword(request,bundle,visitorPassword(request,'Share')),'Bundle');
        if (reject) return reject;
      }
    }

    const hit = await resolveBundleMember(env,bundle,target,visitorKey);
    const meta = hit?.record?.metadata;
    if (!meta) return errorResponse('Bundle member not found',404);
    if (Number(meta.shareExpiresAt || 0) > 0 && Date.now() > Number(meta.shareExpiresAt)) return errorResponse('File link has expired',410);
    const lock = meta.sharePasswordHash ? {key:hit.kvKey,hash:meta.sharePasswordHash,salt:meta.sharePasswordSalt || ''} : null;
    if (lock && (unlock || !await hasBundleVisitor(request,visitorKey,bundle,lock))) {
      const reject = denied(await checkFilePassword(request,hit.kvKey,meta,visitorPassword(request,'File')),'File');
      if (reject) return reject;
    }
    if (unlock) {
      if (!lock) return new Response(null,{status:204});
      if (visitorKey.kind==='public') return unavailable();
      return new Response(null,{status:204,headers:{'Set-Cookie':await issueBundleVisitor(request,visitorKey,bundle,lock)}});
    }

    if (url.searchParams.get('thumbnail') === '1') {
      const thumb = await getThumb(env,hit.kvKey);
      // Trusted bitmap types only. Preserve the original-file fallback inside the same authorized route.
      if (thumb && /^image\/(?:png|jpe?g|webp|avif|gif)$/i.test(thumb.contentType)) {
        if (request.method === 'HEAD' && 'cancel' in thumb.body) thumb.body.cancel().catch(()=>{});
        const headers = new Headers({'Content-Type':thumb.contentType,'X-Thumbnail':'1'});
        if (thumb.size > 0) headers.set('Content-Length',String(thumb.size));
        return new Response(request.method === 'HEAD' ? null : thumb.body,{headers});
      }
      if (thumb?.body && 'cancel' in thumb.body) thumb.body.cancel().catch(()=>{});
      if (url.searchParams.get('thumbOnly') === '1') return errorResponse('Thumbnail not found',404);
      url.searchParams.delete('thumbnail');
    }

    // Legacy records without display names must not disclose a provider ID in Content-Disposition.
    if (!meta.fileName) hit.record = {...hit.record,metadata:{...meta,fileName:'download'}};
    // The storage adapter has no reason to see a visitor/admin cookie or either credential.
    const providerHeaders = new Headers(request.headers);
    for (const name of ['Cookie','Authorization','X-Share-Password','X-File-Password','X-KVault-Share-Password','X-KVault-File-Password']) providerHeaders.delete(name);
    url.searchParams.delete('password');
    const result = await stream(hit,new Request(url,{method:request.method,headers:providerHeaders,signal:request.signal}));
    if (result.status >= 500) {
      // Upstream diagnostics may contain provider paths. Keep status/retry information but not the origin message.
      result.body?.cancel().catch(()=>{});
      const safe = errorResponse('File stream unavailable',result.status);
      for (const key of ['Retry-After','X-KVault-Download-Id','X-KVault-Download-Error']) {
        const value = result.headers.get(key);
        if (value) safe.headers.set(key,value);
      }
      return safe;
    }
    return result;
  };
  let result;
  try { result = privateResponse(await run()); }
  catch { result = privateResponse(errorResponse('Bundle member access temporarily unavailable',503)); }
  if (request.method === 'HEAD' && result.body) {
    result.body.cancel().catch(()=>{});
    return new Response(null,{status:result.status,headers:result.headers});
  }
  return result;
}
