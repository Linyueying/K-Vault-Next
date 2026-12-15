// @ts-check
/** @typedef {import('./routes.js').WorkspaceRoute} WorkspaceRoute */
/** @typedef {{enabled?:boolean, guestAllowed?:boolean, guestReceiveAllowed?:boolean, nodes?:object[]}} AirdropCapability */
/** @typedef {{authenticated:boolean, authRequired:boolean, viewerTag?:string, guestUpload?:{enabled?:boolean}, airdrop?:AirdropCapability, uploadBootstrap?:{version?:number,status?:number,storage?:{guestUpload?:{enabled?:boolean}}}}} Auth */
/** @typedef {'workspace'|'open'|'guest-upload'|'guest-airdrop'|'promo'} Mode */
/** @typedef {{mode:Mode,role:'admin'|'public'|'guest',auth:Auth, canPublicUpload:boolean, canPublicReceive:boolean}} Session */

/**
 * Fail closed on a malformed or contradictory auth response. Open instances keep
 * their existing public upload workflow, not administrator access.
 * @param {unknown} value
 * @param {WorkspaceRoute} route
 * @returns {Session}
 */
export function deriveWorkspaceSession(value, route) {
  const auth = /** @type {Auth} */ (value);
  if (typeof auth?.authenticated !== 'boolean' || typeof auth?.authRequired !== 'boolean' ||
      (!auth.authenticated && !auth.authRequired)) throw new Error('INVALID_SESSION');
  if (auth.authRequired && auth.authenticated) return {
    mode: 'workspace', role: 'admin', auth, canPublicUpload: false, canPublicReceive: false,
  };
  // upload=1 is an existing scoped bootstrap; do not grant access merely on an
  // incidental guestUpload field from an unscoped anonymous response.
  const upload = auth.uploadBootstrap;
  const guestUpload = upload?.version === 1 && upload.status === 200 &&
    upload.storage?.guestUpload?.enabled === true;
  const canPublicUpload = !auth.authRequired || guestUpload;
  const canPublicReceive = auth.airdrop?.enabled === true &&
    (!auth.authRequired || auth.airdrop.guestReceiveAllowed === true);
  const caps = { auth, canPublicUpload, canPublicReceive };
  const explicitUpload = route.view === 'uploads' || (route.view === 'home' && route.params.get('upload') === '1');
  if (explicitUpload && canPublicUpload) return {
    mode: auth.authRequired ? 'guest-upload' : 'open', role: auth.authRequired ? 'guest' : 'public', ...caps,
  };
  // Receiving is an existing public capability, not access to other workbench sections.
  if (route.view === 'home' && ((route.params.get('airdrop') || '').replace(/\D/g, '').length >= 6 ||
      route.params.get('receive') === '1') && canPublicReceive) {
    return { mode: 'guest-airdrop', role: 'guest', ...caps };
  }
  return { mode: 'promo', role: 'public', ...caps };
}

/** @param {WorkspaceRoute} route @param {{signal?:AbortSignal,continuity?:boolean}} [options] @returns {Promise<Session>} */
export async function loadWorkspaceSession(route, {signal,continuity=false} = {}) {
  const response = await fetch('/api/auth/check?upload=1', { signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { Accept: 'application/json', ...(continuity ? {'X-KVault-Continuity':'1'} : {}) } });
  if (!response.ok) throw new Error('SESSION_UNAVAILABLE');
  return deriveWorkspaceSession(await response.json(), route);
}
