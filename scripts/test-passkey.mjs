import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { test } from 'node:test';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequestGet as list, onRequestPost as passkey } from '../functions/api/auth/passkey.js';
import { onRequest as tokens } from '../functions/api/admin/tokens.js';
import { onRequestDelete as vaultDelete } from '../functions/api/manage/vault.js';
import { checkAuthentication, createSession } from '../functions/utils/auth.js';
import { hasStepUp } from '../functions/utils/step-up.js';

const origin = 'https://passkey.test';
const username = 'admin';
const password = 'synthetic account password';
const path = '/api/auth/passkey';
const rpHash = rp => createHash('sha256').update(rp).digest();
const base64url = value => Buffer.from(value).toString('base64url');

function rawClient(type, challenge, overrides) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...overrides }));
}

function counterBytes(counter) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(counter);
  return bytes;
}

function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const id = randomBytes(32);
  const encodedId = base64url(id);
  const cose = Buffer.concat([
    Buffer.from([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32]), Buffer.from(x, 'base64url'),
    Buffer.from([0x22, 0x58, 32]), Buffer.from(y, 'base64url'),
  ]);
  const envelope = response => ({ id: encodedId, rawId: encodedId, type: 'public-key', response, clientExtensionResults: {} });
  let userHandle;
  return {
    id: encodedId,
    register(options, { uv = true, client } = {}) {
      userHandle = options.user.id;
      const data = Buffer.concat([
        rpHash(options.rp.id), Buffer.from([uv ? 0x45 : 0x41]), counterBytes(0),
        Buffer.alloc(16), Buffer.from([0, id.length]), id, cose,
      ]);
      // CBOR {fmt: "none", attStmt: {}, authData: data}.
      const attestation = Buffer.concat([
        Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'), Buffer.from([data.length]), data,
      ]);
      return envelope({
        clientDataJSON: base64url(rawClient('webauthn.create', options.challenge, client)),
        attestationObject: base64url(attestation), transports: ['internal'],
      });
    },
    assert(options, { counter = 1, client, rpID = options.rpId, uv = true, up = true, handle = userHandle } = {}) {
      const clientData = rawClient('webauthn.get', options.challenge, client);
      const data = Buffer.concat([rpHash(rpID), Buffer.from([(up ? 1 : 0) | (uv ? 4 : 0)]), counterBytes(counter)]);
      const signed = Buffer.concat([data, createHash('sha256').update(clientData).digest()]);
      return envelope({
        clientDataJSON: base64url(clientData), authenticatorData: base64url(data),
        signature: base64url(sign('sha256', signed, privateKey)), userHandle: handle,
      });
    },
  };
}

test('Passkey ceremonies enforce origin, RP ID, UP/UV, user ownership, counters, expiry and one-time challenges', async t => {
  const env = { ...makeMigratedEnv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true',
    img_url: { async get() { return null; }, async put() {}, async delete() {} } };
  t.after(() => env._db.close());
  const primary = 'k_vault_session=' + await createSession(username, env);
  const secondary = 'k_vault_session=' + await createSession(username, env);

  function request({ body, cookie, grant, source = origin, site = origin, route = path, method = 'POST' } = {}) {
    return { env, request: new Request(site + route, {
      method, headers: {
        ...(cookie && { Cookie: cookie }),
        ...(source && { Origin: source }),
        ...(grant && { 'X-KVault-Step-Up': grant }),
        ...(body && { 'Content-Type': 'application/json' }),
      }, body: body && JSON.stringify(body),
    }) };
  }
  function post(action, data = {}, extra = {}) {
    return passkey(request({ body: { action, ...data }, ...extra }));
  }
  async function ok(response, status = 200) {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  }
  async function grant(target, cookie = primary) {
    return (await ok(await post('step-password', { target, password }, { cookie }))).grant;
  }
  async function register(key, label) {
    const reg = await ok(await post('register-options', {}, { cookie: primary, grant: await grant('passkey:add') }));
    assert.equal(reg.options.authenticatorSelection.userVerification, 'required');
    await ok(await post('register-verify', {
      transaction: reg.transaction, response: key.register(reg.options), label,
    }, { cookie: primary }), 201);
  }
  async function options() {
    const result = await post('login-options');
    const cookie = result.headers.get('Set-Cookie').split(';')[0];
    assert.match(result.headers.get('Set-Cookie'), /^__Host-.*Path=\/; HttpOnly; Secure; SameSite=Strict/);
    return { ...(await ok(result)), cookie };
  }
  function verify(ceremony, response, extra = {}) {
    return post('login-verify', { response }, { cookie: ceremony.cookie, ...extra });
  }

  assert.equal((await post('login-options', {}, { source: null })).status, 403);
  assert.equal((await post('login-options', {}, { source: 'https://evil.test' })).status, 403);
  assert.equal((await post('login-options', {}, { site: 'http://passkey.test', source: 'http://passkey.test' })).status, 503);
  assert.equal((await post('register-options', {}, { cookie: primary })).status, 403);
  assert.equal((await post('step-password', { target: 'passkey:add', password: 'wrong' }, { cookie: primary })).status, 403);
  const noUV = await ok(await post('register-options', {}, { cookie: primary, grant: await grant('passkey:add') }));
  const key = authenticator();
  assert.equal((await post('register-verify', {
    transaction: noUV.transaction, response: key.register(noUV.options, { uv: false }), label: 'One',
  }, { cookie: primary })).status, 403);
  assert.equal((await post('register-verify', {
    transaction: noUV.transaction, response: key.register(noUV.options), label: 'One',
  }, { cookie: primary })).status, 403);

  const key2 = authenticator();
  await register(key, 'One');
  await register(key2, 'Two');
  const listed = await ok(await list(request({ method: 'GET', cookie: primary })));
  assert.deepEqual(new Set(listed.credentials.map(item => item.label)), new Set(['One', 'Two']));
  assert.ok(listed.credentials.every(item => !('publicKey' in item) && !('counter' in item)));

  for (const override of [
    { client: { origin: 'https://evil.test' } }, { client: { crossOrigin: true } },
    { client: { challenge: 'wrong' } }, { rpID: 'evil.test' }, { uv: false },
    { up: false }, { handle: 'wrong' },
  ]) {
    const ceremony = await options();
    assert.equal((await verify(ceremony, key.assert(ceremony.options, override))).status, 403);
  }

  const expired = await options();
  env._db.prepare("UPDATE auth_passkey_transactions SET expires_at = 0 WHERE purpose = 'login'").run();
  assert.equal((await verify(expired, key.assert(expired.options))).status, 403);

  const ceremony = await options();
  const signed = key.assert(ceremony.options);
  assert.equal((await verify(ceremony, signed, { cookie: null })).status, 403);
  const outcomes = await Promise.all([verify(ceremony, signed), verify(ceremony, signed)]);
  assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 403]);
  const sessionCookie = outcomes.find(result => result.ok).headers.getSetCookie()
    .find(value => value.startsWith('k_vault_session=')).split(';')[0];
  assert.equal((await checkAuthentication(request({ method: 'GET', cookie: sessionCookie }))).method, 'passkey');
  const staleCounter = await options();
  assert.equal((await verify(staleCounter, key.assert(staleCounter.options))).status, 403);

  const addGrant = await grant('passkey:add');
  assert.equal((await post('register-options', {}, { cookie: secondary, grant: addGrant })).status, 403);
  assert.equal((await post('register-options', {}, { cookie: primary, grant: addGrant,
    site: 'https://alias.passkey.test', source: 'https://alias.passkey.test' })).status, 403);
  assert.equal((await post('register-options', {}, { cookie: primary, grant: addGrant })).status, 200);
  assert.equal((await post('register-options', {}, { cookie: primary, grant: addGrant })).status, 403);

  const target = 'api-token:create';
  const step = await ok(await post('step-options', { target }, { cookie: primary }));
  const stepResponse = key.assert(step.options, { counter: 2 });
  assert.equal((await post('step-verify', {
    target, transaction: step.transaction, response: stepResponse,
  }, { cookie: secondary })).status, 403);
  const stepGrant = (await ok(await post('step-verify', {
    target, transaction: step.transaction, response: stepResponse,
  }, { cookie: primary }))).grant;
  assert.equal((await post('step-verify', {
    target, transaction: step.transaction, response: stepResponse,
  }, { cookie: primary })).status, 403);
  assert.equal(await hasStepUp(request({ cookie: primary, grant: stepGrant }), 'passkey:add'), false);

  const tokenRequest = grantValue => tokens(request({
    route: '/api/admin/tokens', cookie: primary, grant: grantValue, body: { name: 'test', scopes: ['read'] },
  }));
  const deleteRequest = () => vaultDelete(request({
    route: '/api/manage/vault', method: 'DELETE', cookie: primary, body: { confirm: 'delete', expectedRevision: 0 },
  }));
  assert.equal((await tokenRequest()).status, 403);
  assert.equal((await deleteRequest()).status, 403);
  assert.equal((await tokenRequest(stepGrant)).status, 201);
  assert.equal((await tokenRequest(stepGrant)).status, 403);

  const pending = await ok(await post('step-options', { target }, { cookie: primary }));
  const pendingGrant = (await ok(await post('step-verify', {
    target, transaction: pending.transaction, response: key.assert(pending.options, { counter: 3 }),
  }, { cookie: primary }))).grant;
  const revokeGrant = await grant('passkey:revoke:' + key.id);
  assert.equal((await post('revoke', { id: key2.id }, { cookie: primary, grant: revokeGrant })).status, 403);
  await ok(await post('revoke', { id: key.id }, { cookie: primary, grant: revokeGrant }));
  assert.equal((await checkAuthentication(request({ method: 'GET', cookie: sessionCookie }))).authenticated, false);
  assert.equal((await tokenRequest(pendingGrant)).status, 403);
  const revoked = await options();
  assert.equal((await verify(revoked, key.assert(revoked.options, { counter: 4 }))).status, 403);
  const remaining = await options();
  assert.equal((await verify(remaining, key2.assert(remaining.options))).status, 200);
});
