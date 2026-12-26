// @ts-check
// Browser grants are host-only, HttpOnly cookies. The source password and verifier never appear in a URL or cookie.
import { bundleKeyHex, bundleVisitorKeyUnavailable } from './bundle-visitor-key.js';

/** @typedef {import('./bundle-store.js').BundleRecord} Bundle */
/** @typedef {{key:string, hash:string, salt:string}} MemberLock */
export const BUNDLE_MEMBER_PREFIX = '__kvault_internal/bundle/';
const TTL_SECONDS = 12 * 60 * 60;
const encoder = new TextEncoder();

/** @typedef {import('./bundle-visitor-key.js').BundleVisitorKey} VisitorKey */

/** Fetch header values are ByteStrings; the scoped UI encodes UTF-8 passwords without putting them in a URL.
 * Explicit API clients can continue sending the existing plain ASCII header.
 * @param {Request} request @param {'Share'|'File'} kind @returns {string} */
export function visitorPassword(request,kind) {
  const encoded = request.headers.get('X-KVault-' + kind + '-Password');
  if (encoded === null) return request.headers.get('X-' + kind + '-Password') || '';
  try { return decodeURIComponent(encoded); } catch { return ''; }
}

/** @param {Request} request @param {Bundle} bundle @param {string} expiry @param {MemberLock|null} member
 * @param {Exclude<VisitorKey,{kind:'public'}>} visitorKey */
function signedFields(request, bundle, expiry, member, visitorKey) {
  // Keep the explicit-secret v1 format byte-for-byte compatible. The dedicated
  // D1 key uses its own version and generation without changing scope checks.
  const prefix=visitorKey.kind==='d1' ? ['k-vault:bundle-visitor:v2',visitorKey.id] : ['k-vault:bundle-visitor:v1'];
  return encoder.encode(JSON.stringify([...prefix, new URL(request.url).origin,
    bundle.slug, bundle.createdAt, bundle.passwordSalt, bundle.passwordHash,
    member ? ['member',member.key,member.salt,member.hash] : ['list'], expiry]));
}

/** @param {Request} request @param {VisitorKey} visitorKey @param {Bundle} bundle
 * @param {MemberLock|null} [member] @returns {Promise<string>} Set-Cookie value after the relevant password check. */
export async function issueBundleVisitor(request, visitorKey, bundle, member = null) {
  if(visitorKey.kind==='public') throw bundleVisitorKeyUnavailable();
  const now = Math.floor(Date.now() / 1000);
  const end = Math.min(now + TTL_SECONDS, bundle.expiresAt > 0 ? Math.ceil(bundle.expiresAt / 1000) : Infinity);
  const expiry = String(end);
  const sig = bundleKeyHex(await crypto.subtle.sign('HMAC',visitorKey.key,signedFields(request,bundle,expiry,member,visitorKey)));
  const path = member ? new URL(request.url).pathname : '/file/' + BUNDLE_MEMBER_PREFIX + bundle.slug + '/';
  const version = visitorKey.kind==='d1' ? 'v2.'+visitorKey.id+'.' : '';
  return (member ? 'kv_bundle_file' : 'kv_bundle_visit') + '=' + version + expiry + '.' + sig +
    '; Path=' + path + '; Max-Age=' + Math.max(0,end-now) + '; HttpOnly; Secure; SameSite=Strict';
}

/** @param {Request} request @param {VisitorKey} visitorKey @param {Bundle} bundle
 * @param {MemberLock|null} [member] @returns {Promise<boolean>} A cookie never substitutes for fresh record checks. */
export async function hasBundleVisitor(request, visitorKey, bundle, member = null) {
  if(visitorKey.kind==='public') return false;
  const name = member ? 'kv_bundle_file=' : 'kv_bundle_visit=';
  const value = (request.headers.get('Cookie') || '').split(';').map(item => item.trim())
    .find(item => item.startsWith(name))?.slice(name.length);
  const version = visitorKey.kind==='d1' ? 'v2.'+visitorKey.id+'.' : '';
  if(version && !value?.startsWith(version)) return false;
  const match = /^(\d{1,12})\.([0-9a-f]{64})$/.exec((value || '').slice(version.length));
  const now = Math.floor(Date.now() / 1000);
  if (!match || Number(match[1]) <= now || Number(match[1]) > now + TTL_SECONDS) return false;
  const signature = Uint8Array.from(match[2].match(/../g), pair => parseInt(pair,16));
  return crypto.subtle.verify('HMAC', visitorKey.key, signature, signedFields(request,bundle,match[1],member,visitorKey));
}
