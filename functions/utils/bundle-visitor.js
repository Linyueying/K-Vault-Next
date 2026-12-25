// @ts-check
// Browser grants are host-only, HttpOnly cookies. The source password and verifier never appear in a URL or cookie.
import { envValue } from './env-config.js';

/** @typedef {import('./bundle-store.js').BundleRecord} Bundle */
/** @typedef {{key:string, hash:string, salt:string}} MemberLock */
export const BUNDLE_MEMBER_PREFIX = '__kvault_internal/bundle/';
const TTL_SECONDS = 12 * 60 * 60;
const encoder = new TextEncoder();

/** @param {ArrayBuffer} bytes */
function hex(bytes) {
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

/** @param {Record<string,unknown>} env */
export function hasBundleVisitorKey(env) {
  return Boolean(envValue(env, 'FILE_URL_SECRET'));
}

/** Only key import is memoized. No member, authorization or revocation result is cached.
 * @type {WeakMap<object,{secret:string,key:Promise<CryptoKey>}>} */
const signingKeys = new WeakMap();

/** @param {Record<string,unknown>} env @returns {Promise<CryptoKey>} */
export async function bundleSigningKey(env) {
  const secret = envValue(env, 'FILE_URL_SECRET');
  if (!secret) throw new Error('Bundle visitor signing key unavailable');
  const cached = signingKeys.get(env);
  if (cached?.secret === secret) return cached.key;
  const key = crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign','verify']);
  signingKeys.set(env,{secret,key});
  return key;
}

/** Fetch header values are ByteStrings; the scoped UI encodes UTF-8 passwords without putting them in a URL.
 * Explicit API clients can continue sending the existing plain ASCII header.
 * @param {Request} request @param {'Share'|'File'} kind @returns {string} */
export function visitorPassword(request,kind) {
  const encoded = request.headers.get('X-KVault-' + kind + '-Password');
  if (encoded === null) return request.headers.get('X-' + kind + '-Password') || '';
  try { return decodeURIComponent(encoded); } catch { return ''; }
}

/** @param {Request} request @param {Bundle} bundle @param {string} expiry @param {MemberLock|null} member */
function signedFields(request, bundle, expiry, member) {
  // Bind to the current object generation and current password fields; live expiry/membership are checked separately.
  return encoder.encode(JSON.stringify(['k-vault:bundle-visitor:v1', new URL(request.url).origin,
    bundle.slug, bundle.createdAt, bundle.passwordSalt, bundle.passwordHash,
    member ? ['member',member.key,member.salt,member.hash] : ['list'], expiry]));
}

/** @param {Request} request @param {Record<string,unknown>} env @param {Bundle} bundle
 * @param {MemberLock|null} [member] @returns {Promise<string>} Set-Cookie value after the relevant password check. */
export async function issueBundleVisitor(request, env, bundle, member = null) {
  const now = Math.floor(Date.now() / 1000);
  const end = Math.min(now + TTL_SECONDS, bundle.expiresAt > 0 ? Math.ceil(bundle.expiresAt / 1000) : Infinity);
  const expiry = String(end);
  const sig = hex(await crypto.subtle.sign('HMAC', await bundleSigningKey(env), signedFields(request,bundle,expiry,member)));
  const path = member ? new URL(request.url).pathname : '/file/' + BUNDLE_MEMBER_PREFIX + bundle.slug + '/';
  return (member ? 'kv_bundle_file' : 'kv_bundle_visit') + '=' + expiry + '.' + sig +
    '; Path=' + path + '; Max-Age=' + Math.max(0,end-now) + '; HttpOnly; Secure; SameSite=Strict';
}

/** @param {Request} request @param {Record<string,unknown>} env @param {Bundle} bundle
 * @param {MemberLock|null} [member] @returns {Promise<boolean>} A cookie never substitutes for fresh record checks. */
export async function hasBundleVisitor(request, env, bundle, member = null) {
  const name = member ? 'kv_bundle_file=' : 'kv_bundle_visit=';
  const value = (request.headers.get('Cookie') || '').split(';').map(item => item.trim())
    .find(item => item.startsWith(name))?.slice(name.length);
  const match = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(value || '');
  const now = Math.floor(Date.now() / 1000);
  if (!match || Number(match[1]) <= now || Number(match[1]) > now + TTL_SECONDS || !hasBundleVisitorKey(env)) return false;
  const signature = Uint8Array.from(match[2].match(/../g), pair => parseInt(pair,16));
  return crypto.subtle.verify('HMAC', await bundleSigningKey(env), signature, signedFields(request,bundle,match[1],member));
}
