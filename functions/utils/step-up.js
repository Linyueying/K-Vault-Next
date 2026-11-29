import { apiError } from './api-v1.js';
import { checkAuthentication } from './auth.js';
import { hasSessionDatabase } from './auth-sessions.js';
import { consumePasskeyTransaction, passkeyDb, passkeySite, requirePasskeyOrigin } from './passkey-store.js';

export const STEP_UP_HEADER = 'X-KVault-Step-Up';
const targetPattern = /^(?:passkey:add|passkey:revoke:[A-Za-z0-9_-]{1,1366}|session:revoke:(?:others|[a-f0-9-]{36})|vault:(?:delete|recreate):[0-9]{1,16}|api-token:(?:create|(?:update|rotate|delete):[A-Za-z0-9_-]{1,128}))$/;

export function validStepUpTarget(target) {
  return typeof target === 'string' && targetPattern.test(target);
}

export async function hasStepUp(context, target) {
  const { request, env } = context;
  const auth = await checkAuthentication(context);
  if (auth.reason === 'basic-auth') return true;
  if (!auth.sessionId || !hasSessionDatabase(env)) return false;
  const site = passkeySite(request, env);
  if (!site || !request.headers.has(STEP_UP_HEADER)) return false;
  requirePasskeyOrigin(request, site.origin);
  return Boolean(await consumePasskeyTransaction(await passkeyDb(env), site, {
    token: request.headers.get(STEP_UP_HEADER), purpose: 'grant', sessionId: auth.sessionId, target,
  }));
}

export async function tokenStepUpError(context, target) {
  if (!hasSessionDatabase(context.env)) return null;
  try {
    if (await hasStepUp(context, target)) return null;
    return apiError('PASSKEY_REAUTH', '请先完成二次认证。', 403);
  } catch (error) {
    return apiError(error.code || 'PASSKEY_UNAVAILABLE', error.status ? error.message : '二次认证暂不可用。', error.status || 503);
  }
}
