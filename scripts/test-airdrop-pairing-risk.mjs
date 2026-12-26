import assert from 'node:assert/strict';
import { onRequestPost as create } from '../functions/api/airdrop/create.js';
import { onRequestPost as join } from '../functions/api/airdrop/join.js';
import { onRequestGet as status } from '../functions/api/airdrop/status.js';
import { onRequestPost as upload } from '../functions/api/airdrop/upload.js';
import { onRequestGet as download } from '../functions/api/airdrop/download.js';
import { onRequestPost as cancel } from '../functions/api/airdrop/cancel.js';
import { assessAirdropFiles } from '../functions/utils/airdrop-risk.js';
import { cleanupExpired, writeTempFile } from '../functions/utils/airdrop.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { seedExplicitDedupAuthority } from './fixtures/explicit-dedup-authority.mjs';

let reads = 0;
const deleted = [];
const stored = [];
const kv=new Map();
const env = {
  ...makeMigratedEnv(),
  img_url:{async get(key,opts){const value=kv.get(key)??null;return value!==null&&(opts==='json'||opts?.type==='json')?JSON.parse(value):value;},
    async put(key,value){kv.set(key,value);},async delete(key){kv.delete(key);}},
  AIRDROP_ENABLED: 'true',
  AIRDROP_GUEST_ALLOWED: 'true',
  AIRDROP_GUEST_RECEIVE_ALLOWED: 'true',
  AIRDROP_TTL_MINUTES: '15',
  R2_BUCKET: {
    async put(key) { stored.push(key); },
    async get() {
      reads += 1;
      return { body: new Response('hello').body, size: 5 };
    },
    async delete(key) { deleted.push(key); }
  }
};

await seedExplicitDedupAuthority(env._db,env.img_url,'airdrop-pairing-fixture');

function call(handler, params = {}, body, ip = '203.0.113.12', headers = {}) {
  const url = new URL('https://example.com/api/airdrop/test');
  url.search = new URLSearchParams(params);
  const options = { headers: { 'CF-Connecting-IP': ip, ...headers } };
  if (body) {
    options.method = 'POST';
    if (body instanceof FormData) {
      options.body = body;
    } else {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
  }
  return handler({ request: new Request(url, options), env });
}

const created = await call(create, {}, {});
assert.equal(created.status, 200);
const room = await created.json();
assert.match(room.code, /^[0-9]{6}$/);
assert.ok(room.pairingExpiresAt < room.expiresAt);

// Keep a known leading zero through the endpoints and SQLite primary key.
const code = '012345';
const token = room.senderToken;
env._db.prepare('UPDATE airdrop_sessions SET code = ? WHERE code = ?').run(code, room.code);
const uploadParams = { code, token, node: 'r2' };
const uploadBlocked = await call(upload, uploadParams, {});
assert.equal((await uploadBlocked.json()).code, 'PAIRING_REQUIRED');
assert.equal((await call(join, {}, { code: 12345 })).status, 400);
assert.equal((await call(join, {}, { code: 'ABCDEF' })).status, 400);
const candidates = await Promise.all([call(join, {}, { code }), call(join, {}, { code })]);
assert.deepEqual(candidates.map(response => response.status).sort(), [200, 409]);
const receiver = await candidates.find(response => response.ok).json();
assert.equal(receiver.code, code);
assert.equal(Object.hasOwn(receiver, 'checkCode'), false);
const sendView = (await (await call(status, { code, token })).json()).session;
assert.equal(sendView.status, 'linked');
const receiverParams = { code, token: receiver.receiverToken };
const view = (await (await call(status, receiverParams)).json()).session;
assert.equal(view.status, 'linked');
assert.equal(view.files, undefined);
assert.equal((await call(upload, { ...uploadParams, token: receiver.receiverToken }, {})).status, 403);

const files = [
  { name: 'readme.txt', type: 'text/plain' },
  { name: 'invoice.pdf.exe', type: 'text/plain' },
  { name: 'notes.txt', type: 'application/zip' },
  { name: 'preview\u202E.png', type: 'image/png' }
];
const risks = [
  { name: 'invoice.pdf.exe', reasons: ['active'] },
  { name: 'notes.txt', reasons: ['archive'] },
  { name: 'preview�.png', reasons: ['filename'] }
];
assert.deepEqual(assessAirdropFiles(files), risks);
for (const [index, { name, type }] of files.entries()) {
  const form = new FormData();
  form.set('file', new File(['hello'], name, { type }));
  const response = await call(upload, { ...uploadParams, final: Number(index === files.length - 1) }, form);
  assert.equal(response.status, 200, await response.text());
}
assert.equal(stored.length, files.length);
const now = Date.now();
env._db.prepare('UPDATE airdrop_sessions SET expires_at = ? WHERE code = ?').run(now - 1000, code);
await cleanupExpired(env, now);
assert.deepEqual(deleted, []);
const exposed = (await (await call(status, receiverParams)).json()).session;
assert.deepEqual(exposed.risks, risks);
assert.equal(Object.hasOwn(exposed.files[1], 'key'), false);
assert.ok(exposed.expiresAt > now);
const firstFile = { ...receiverParams, idx: 0 };
const refused = await call(download, firstFile);
assert.equal(refused.status, 409);
assert.equal((await refused.json()).code, 'RISK_CONFIRMATION_REQUIRED');
assert.equal(reads, 0);
const accepted = await call(download, firstFile, undefined, undefined, { 'X-KVault-Accept-Risk': '1' });
assert.equal(accepted.status, 200);
assert.equal(accepted.headers.get('X-Content-Type-Options'), 'nosniff');
assert.equal(await accepted.text(), 'hello');
assert.equal(reads, 1);
const deleteObject = env.R2_BUCKET.delete;
env.R2_BUCKET.delete = async key => {
  if (key === stored[0]) throw new Error('temporarily unavailable');
  return deleteObject(key);
};
assert.equal((await call(cancel, {}, receiverParams)).status, 200);
assert.deepEqual(deleted, stored.slice(1));
assert.equal(env._db.prepare('SELECT COUNT(*) n FROM airdrop_temp_cleanup').get().n, 1);
env.R2_BUCKET.delete = deleteObject;
env._db.exec('UPDATE airdrop_temp_cleanup SET retry_at = 0');
await cleanupExpired(env, Date.now());
assert.deepEqual(deleted, [...stored.slice(1), stored[0]]);
assert.equal(env._db.prepare('SELECT COUNT(*) n FROM airdrop_temp_cleanup').get().n, 0);
assert.equal((await call(download, firstFile, undefined, undefined, { 'X-KVault-Accept-Risk': '1' })).status, 409);

env._db.prepare("INSERT INTO airdrop_sessions (code, status, sender_token, created_at, expires_at) VALUES ('654321', 'waiting', ?, ?, ?)")
  .run(token, now - 301000, now + 300000);
assert.equal((await call(join, {}, { code: '654321' })).status, 404);
const guesses = await Promise.all(Array.from({ length: 7 }, () => call(join, {}, { code: '000000' }, '203.0.113.13')));
assert.equal(guesses.filter(response => response.status === 429).length, 1);
assert.ok(Number(guesses.find(response => response.status === 429).headers.get('Retry-After')) > 0);
const pendingCode = '543210';
env._db.prepare("INSERT INTO airdrop_sessions (code, status, sender_token, receiver_token, created_at, expires_at) VALUES (?, 'pairing', ?, ?, ?, ?)")
  .run(pendingCode, token, receiver.receiverToken, now, now + 300000);
const pending = await call(status, { code: pendingCode, token });
assert.equal((await pending.json()).session.status, 'linked');
console.log('✅ 6 位连接码直接配对、单收端、配对限流、交付宽限、风险下载门禁与取消');

// Local multipart files and cloud streams share the same Telegram receipt contract.
{
  const tg = { TG_BOT_TOKEN: 'fixture', TG_CHAT_ID: 'test-chat', CUSTOM_BOT_API_URL: 'https://bot.invalid' };
  const write = (name, body, size) => writeTempFile(tg, code, 'telegram', name, body, size, 0);
  const calls = [];
  const nativeFetch = globalThis.fetch;
  const nativeRead = Response.prototype.arrayBuffer;
  let explicitReads = 0;
  try {
    Response.prototype.arrayBuffer = function () {
      explicitReads++;
      return nativeRead.call(this);
    };
    globalThis.fetch = async (url, { method, body }) => {
      const [[chatKey, chat], [field, part]] = [...body];
      calls.push([String(url).split('/').pop(), method, chatKey, chat, field, part.name, part.type, await part.text()]);
      return Response.json({ ok: true, result: { [field]: { file_id: 'receipt' }, message_id: 42 } });
    };
    const receipt = { key: 'receipt', meta: { messageId: 42, chatId: 'test-chat' } };
    const local = new File(['music'], 'incoming.bin', { type: 'application/octet-stream' });
    assert.deepEqual(await write('clip.mp3', local, local.size), receipt);
    assert.deepEqual(await write('empty.txt', new Blob([], { type: 'text/plain' }), 0), receipt);
    assert.equal(explicitReads, 0, 'local files must not be reread into an application ArrayBuffer');

    assert.deepEqual(await write('cloud.mp4', new Response('video').body, 0), receipt);
    assert.deepEqual(calls, [
      ['sendAudio', 'POST', 'chat_id', 'test-chat', 'audio', 'clip.mp3', 'audio/mpeg', 'music'],
      ['sendDocument', 'POST', 'chat_id', 'test-chat', 'document', 'empty.txt', 'text/plain', ''],
      ['sendVideo', 'POST', 'chat_id', 'test-chat', 'video', 'cloud.mp4', 'video/mp4', 'video']
    ]);
    const oversized = new Blob([new Uint8Array(20 * 1024 * 1024 + 1)]);
    await assert.rejects(write('too-big.bin', oversized, 1), /超出 Telegram 节点上限/);
    await assert.rejects(write('unknown-size.bin', oversized.stream(), 0), /超出 Telegram 节点上限/);
    assert.equal(calls.length, 3, 'oversized local and cloud payloads must never reach Telegram');
  } finally {
    Response.prototype.arrayBuffer = nativeRead;
    globalThis.fetch = nativeFetch;
  }
  // Only the cloud selection route opts into the MIME-typed native Blob.
  {
    const source = new Response('selected bytes', { headers: { 'Content-Type': 'text/plain' } });
    const responses = [];
    const realBlob = Response.prototype.blob;
    const realBuffer = Response.prototype.arrayBuffer;
    try {
      Response.prototype.blob = function () {
        responses.push(this.headers.get('content-type'));
        return realBlob.call(this);
      };
      Response.prototype.arrayBuffer = function () {
        throw new Error('cloud selection must not create an application ArrayBuffer');
      };
      globalThis.fetch = async (url, { body }) => {
        assert.match(String(url), /\/sendVideo$/);
        const video = body.get('video');
        assert.equal(video.name, 'from-cloud.mp4');
        assert.equal(video.type, 'video/mp4');
        assert.equal(await video.text(), 'selected bytes');
        return Response.json({ ok: true, result: { video: { file_id: 'cloud-receipt' }, message_id: 43 } });
      };
      const result = await writeTempFile(tg, code, 'telegram', 'from-cloud.mp4', source.body, 0, 0, { cloudSource: true });
      assert.deepEqual(responses, ['video/mp4']);
      assert.deepEqual(result, { key: 'cloud-receipt', meta: { messageId: 43, chatId: 'test-chat' } });
    } finally {
      Response.prototype.blob = realBlob;
      Response.prototype.arrayBuffer = realBuffer;
      globalThis.fetch = nativeFetch;
    }
  }
  console.log('✅ Telegram 本地投送不重读整文件，保持音视频路由、类型、空文件、实际大小上限及消息回执');
}
