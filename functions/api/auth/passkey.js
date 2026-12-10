// @ts-check

import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '../../vendor/webauthn/server.js';
import { checkAuthentication, createClearSessionCookieHeader, createLegacyClearSessionCookieHeader,
  createSession, createSessionCookieHeader, resolveSessionPolicy, safeStringEqual } from '../../utils/auth.js';
import { apiError, apiSuccess } from '../../utils/api-v1.js';
import { applyFailure, fixedWindowRateLimit, getAccountLockState, getClientIp, resetFailures } from '../../utils/ratelimit.js';
import { hasStepUp, validStepUpTarget } from '../../utils/step-up.js';
import {
  activePasskeys, consumePasskeyTransaction, credentialIdPattern, findPasskey, fromBase64url,
  issuePasskeyTransaction, passkeyDb, passkeyError, passkeySite, passkeyUserHandle, recordPasskeyUse,
  requirePasskeyOrigin, revokePasskey, savePasskey, toBase64url,
} from '../../utils/passkey-store.js';

/** @typedef {import('../../utils/passkey-store.js').PasskeySite} PasskeySite */
/** @typedef {import('../../utils/passkey-store.js').AuthDatabase} AuthDatabase */
/** @typedef {import('../../utils/passkey-store.js').PasskeyStoreErrorCode} PasskeyStoreErrorCode */
/** @typedef {import('../../utils/auth.js').AuthenticationResult} AuthenticationResult */

/**
 * WebAuthn 客户端响应（vendor 库未注解，按原始 JSON 透传）。
 * @typedef {any} WebAuthnClientResponse
 */

const LOGIN_COOKIE = '__Host-k_vault_passkey_login';
const LOGIN_LOCK = { maxFails: 5, windowMs: 900_000, lockMs: 900_000 };
const MAX_BODY = 32_768;

/**
 * @param {string} token
 * @param {number} seconds
 * @returns {string}
 */
function cookie(token, seconds) {
  return `${LOGIN_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`;
}

/**
 * @param {Request} request
 * @returns {string|undefined}
 */
function loginTransaction(request) {
  const match = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-k_vault_passkey_login=([a-f0-9]{64})(?:;|$)/);
  return match?.[1];
}

/**
 * @returns {Error & {status: number, code: PasskeyStoreErrorCode}}
 */
function denied() {
  return passkeyError(403, 'PASSKEY_VERIFICATION', 'Passkey 验证失败或已过期，请重试。');
}

/**
 * @param {Request} request
 * @returns {Promise<any>} 解析后的 JSON 对象
 */
async function readBody(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw passkeyError(415, 'PASSKEY_MEDIA_TYPE', '请求须使用 JSON。');
  }
  const reader = request.body?.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY) throw passkeyError(413, 'PASSKEY_BODY_LIMIT', '请求体超出上限。');
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch (error) {
    await reader?.cancel().catch(() => {});
    throw error.status ? error : passkeyError(400, 'PASSKEY_JSON', '请求体必须是 JSON 对象。');
  }
}

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<AuthenticationResult>}
 */
async function session(context) {
  const auth = await checkAuthentication(context);
  if (auth.reason === 'session-unavailable') throw passkeyError(503, 'PASSKEY_UNAVAILABLE', '暂时无法校验会话。');
  if (!auth.sessionId) throw passkeyError(401, 'SESSION_REQUIRED', '请登录后继续。');
  return auth;
}

/**
 * @param {any} context - Pages Function 上下文
 * @param {string} namespace
 * @param {number} max
 * @returns {Promise<void>}
 */
async function rateLimit(context, namespace, max) {
  const result = await fixedWindowRateLimit({
    env: context.env, key: getClientIp(context.request), namespace,
    windowMs: 60_000, max, localFallback: true,
  });
  if (!result.allowed) throw passkeyError(429, 'PASSKEY_RATE_LIMIT', '操作过于频繁，请稍后重试。');
}

/**
 * @param {PasskeySite} site
 * @param {string} challenge
 * @param {WebAuthnClientResponse} response
 * @returns {{response: WebAuthnClientResponse, expectedChallenge: string, expectedOrigin: string, expectedRPID: string, requireUserVerification: boolean}}
 */
function verification(site, challenge, response) {
  // Reject cross-origin embedding even when the clientData origin matches.
  const data = JSON.parse(new TextDecoder().decode(fromBase64url(response.response.clientDataJSON)));
  if ((data.crossOrigin !== undefined && data.crossOrigin !== false) || data.topOrigin !== undefined) throw denied();
  return {
    response, expectedChallenge: challenge, expectedOrigin: site.origin,
    expectedRPID: site.rpID, requireUserVerification: true,
  };
}

/**
 * @param {AuthDatabase} db
 * @param {PasskeySite} site
 * @param {string} challenge
 * @param {WebAuthnClientResponse} response
 * @param {boolean} requireHandle
 * @returns {Promise<string>} 校验通过的 Passkey id
 */
async function assertion(db, site, challenge, response, requireHandle) {
  if (typeof response?.id !== 'string' || !credentialIdPattern.test(response.id)) throw denied();
  const stored = await findPasskey(db, site, response.id);
  if (!stored) throw denied();
  let result;
  try {
    const handle = response.response.userHandle;
    if ((requireHandle || handle != null) && handle !== toBase64url(await passkeyUserHandle(site))) throw denied();
    result = await verifyAuthenticationResponse({
      ...verification(site, challenge, response),
      credential: { id: response.id, publicKey: fromBase64url(stored.publicKey), counter: stored.counter },
    });
  } catch {
    throw denied();
  }
  if (!result.verified || !await recordPasskeyUse(db, response.id, stored.counter, result.authenticationInfo.newCounter)) {
    throw denied();
  }
  return response.id;
}

/**
 * @param {any} context - Pages Function 上下文
 * @param {string} user
 * @param {unknown} password
 * @returns {Promise<void>}
 */
async function confirmPassword(context, user, password) {
  await rateLimit(context, 'step-up-password-ip', 10);
  const lock = await getAccountLockState(context.env, user, 'login-account', LOGIN_LOCK);
  if (lock.locked) throw passkeyError(429, 'PASSKEY_RATE_LIMIT', '操作过于频繁，请稍后重试。');
  if (typeof password !== 'string' || !safeStringEqual(password, context.env.BASIC_PASS)) {
    await applyFailure(context.env, lock._internal, LOGIN_LOCK);
    throw passkeyError(403, 'PASSKEY_PASSWORD', '站点密码不正确。');
  }
  await resetFailures(context.env, user, 'login-account');
}

/**
 * @param {any} context - Pages Function 上下文
 * @param {PasskeySite} site
 * @param {any} body - 已解析的请求体
 * @returns {Promise<Response>}
 */
async function post(context, site, body) {
  const { request, env } = context;
  const action = body.action;
  if (action === 'login-options' || action === 'login-verify') {
    await rateLimit(context, 'passkey-login-ip', 30);
    const db = await passkeyDb(env);
    if (action === 'login-options') {
      const options = await generateAuthenticationOptions({ rpID: site.rpID, timeout: 120_000, userVerification: 'required' });
      const token = await issuePasskeyTransaction(db, site, { purpose: 'login', challenge: options.challenge });
      return apiSuccess({ options }, 200, { 'Set-Cookie': cookie(token, 300) });
    }
    const tx = await consumePasskeyTransaction(db, site, { token: loginTransaction(request), purpose: 'login' });
    if (!tx) throw denied();
    const passkeyId = await assertion(db, site, tx.challenge, body.response, true);
    const remember = body?.remember !== false;
    const { durationMs, maxAge } = await resolveSessionPolicy(env, { remember });
    const token = await createSession(site.user, env, request, { method: 'passkey', passkeyId, remember, durationMs });
    if (!token) throw denied();
    const headers = new Headers(apiSuccess().headers);
    headers.append('Set-Cookie', createSessionCookieHeader(token, maxAge));
    headers.append('Set-Cookie', cookie('', 0));
    return Response.json({ success: true }, { headers });
  }

  const auth = await session(context);
  const { sessionId } = auth;
  await rateLimit(context, 'passkey-management-ip', 40);
  const db = await passkeyDb(env);
  if (action === 'register-options') {
    if (!await hasStepUp(context, 'passkey:add')) throw passkeyError(403, 'PASSKEY_REAUTH', '请先完成二次认证。');
    const { results } = await activePasskeys(db, site);
    if (results.length >= 20) throw passkeyError(409, 'PASSKEY_LIMIT', '最多可保存 20 枚 Passkey。');
    const options = await generateRegistrationOptions({
      rpName: 'K-Vault-Next', rpID: site.rpID, userName: site.user, userID: await passkeyUserHandle(site),
      timeout: 120_000, attestationType: 'none', supportedAlgorithmIDs: [-7, -257],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: results.map(({ id }) => ({ id })),
    });
    const transaction = await issuePasskeyTransaction(db, site, { purpose: 'register', sessionId, challenge: options.challenge });
    return apiSuccess({ options, transaction });
  }
  if (action === 'register-verify') {
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!label || label.length > 60) throw passkeyError(400, 'PASSKEY_LABEL', '请输入 1–60 字的凭据名称。');
    const tx = await consumePasskeyTransaction(db, site, { token: body.transaction, purpose: 'register', sessionId });
    if (!tx) throw denied();
    let result;
    try {
      result = await verifyRegistrationResponse({
        ...verification(site, tx.challenge, body.response), supportedAlgorithmIDs: [-7, -257], requireUserPresence: true,
      });
    } catch {
      throw denied();
    }
    const credential = result.registrationInfo?.credential;
    if (!result.verified || !credential || !credentialIdPattern.test(credential.id)) throw denied();
    if (!await savePasskey(db, site, sessionId, credential, label)) {
      throw passkeyError(409, 'PASSKEY_REGISTER_CONFLICT', '此凭据已登记、会话已失效或已达凭据数量上限。');
    }
    return apiSuccess({}, 201);
  }
  if (action === 'revoke') {
    const id = body.id;
    if (typeof id !== 'string' || !credentialIdPattern.test(id)) throw denied();
    if (!await hasStepUp(context, 'passkey:revoke:' + id)) throw passkeyError(403, 'PASSKEY_REAUTH', '请先完成二次认证。');
    if (!await revokePasskey(db, site, sessionId, id)) throw passkeyError(404, 'PASSKEY_NOT_FOUND', '该凭据已不可用。');
    // session() 已保证这里是 SessionAuthentication（带 passkeyId）：其余
    // AuthenticationResult 成员都没有 sessionId，会在 session() 里先抛错。
    if (/** @type {any} */ (auth).passkeyId !== id) return apiSuccess({ signedOut: false });
    const result = apiSuccess({ signedOut: true });
    result.headers.append('Set-Cookie', createClearSessionCookieHeader());
    result.headers.append('Set-Cookie', createLegacyClearSessionCookieHeader());
    return result;
  }

  const { target } = body;
  if (!validStepUpTarget(target)) throw passkeyError(400, 'PASSKEY_TARGET', '二次认证目标无效。');
  let passkeyId = null;
  if (action === 'step-options') {
    const { results } = await activePasskeys(db, site);
    if (!results.length) throw passkeyError(409, 'PASSKEY_NONE', '本站域名没有已登记的 Passkey。');
    const options = await generateAuthenticationOptions({
      rpID: site.rpID, timeout: 120_000, userVerification: 'required',
      allowCredentials: results.map(({ id }) => ({ id })),
    });
    const transaction = await issuePasskeyTransaction(db, site, { purpose: 'step', sessionId, target, challenge: options.challenge });
    return apiSuccess({ options, transaction });
  }
  if (action === 'step-verify') {
    const tx = await consumePasskeyTransaction(db, site, { token: body.transaction, purpose: 'step', sessionId, target });
    if (!tx) throw denied();
    passkeyId = await assertion(db, site, tx.challenge, body.response, false);
  } else if (action === 'step-password') {
    await confirmPassword(context, site.user, body.password);
  } else {
    throw passkeyError(400, 'PASSKEY_ACTION', '操作无效。');
  }
  const grant = await issuePasskeyTransaction(db, site, { purpose: 'grant', sessionId, target, passkeyId });
  return apiSuccess({ grant });
}

/**
 * @param {any} error - passkeyError 抛出的错误（带 status / code）或未知异常
 * @returns {Response}
 */
function failure(error) {
  if (error.status) return apiError(error.code, error.message, error.status);
  console.error('Passkey operation failed:', error?.name);
  return apiError('PASSKEY_UNAVAILABLE', 'Passkey 服务暂不可用。', 503);
}

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  try {
    const site = passkeySite(context.request, context.env);
    if (!site) throw passkeyError(503, 'PASSKEY_UNAVAILABLE', 'Passkey 需要安全站点地址、站点登录和 D1。');
    requirePasskeyOrigin(context.request, site.origin);
    return await post(context, site, await readBody(context.request));
  } catch (error) {
    return failure(error);
  }
}

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet(context) {
  try {
    const site = passkeySite(context.request, context.env);
    if (!site) throw passkeyError(503, 'PASSKEY_UNAVAILABLE', 'Passkey 需要安全站点地址、站点登录和 D1。');
    await session(context);
    const { results } = await activePasskeys(await passkeyDb(context.env), site);
    return apiSuccess({ credentials: results, rpID: site.rpID });
  } catch (error) {
    return failure(error);
  }
}
