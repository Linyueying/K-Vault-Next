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
import { onRequest as rootMiddleware } from '../functions/_middleware.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { recordTelegramCooldown } from '../functions/utils/telegram-cooldown.js';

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

// Ordinary paired rooms through the real root gate. Only a confirmed rejected
// Telegram send may keep the same file pending for an explicit later retry.
{
  const failures = [];
  for (const [mode, ip] of [['shared', '192.0.2.40'], ['provider', '192.0.2.42']]) {
    const tg = makeMigratedEnv();
    const chat = '-100123456789';
    const localDb = 'airdrop-cooldown-fixture';
    const kv = new Map([['config:d1-authority', { databaseId: localDb }]]);
    tg._db.prepare(`INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at)
                    VALUES(1,?,'{}',1)`).run(localDb);
    Object.assign(tg, {
      AIRDROP_ENABLED: 'true', AIRDROP_GUEST_ALLOWED: 'true', AIRDROP_GUEST_RECEIVE_ALLOWED: 'true',
      AIRDROP_TTL_MINUTES: '15', AIRDROP_DAILY_LIMIT: '30',
      TG_BOT_TOKEN: '123456:LOCAL_FIXTURE_ONLY', TG_CHAT_ID: chat,
      CUSTOM_BOT_API_URL: 'https://airdrop-fixture.invalid',
      img_url: {
        async get(key) { return kv.get(key) ?? null; },
        async put(key, value) { kv.set(key, value); },
        async getWithMetadata() { return null; },
        async delete(key) { kv.delete(key); },
        async list() { return { keys: [], list_complete: true }; },
      },
    });
    invalidateRuntimeConfigCache();
    await requireOperationalD1(tg);
    const nativeFetch = globalThis.fetch;
    const nativeNow = Date.now;
    let clock = Date.now(), rejectSend = false, sends = 0, deletes = 0, cancelledSource = 0;
    const accepted = [];
    const base = 'https://airdrop-fixture.invalid';
    const route = (handler, path, body, sender = ip) => {
      const headers = { 'CF-Connecting-IP': sender };
      if (!(body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(body);
      }
      const request = new Request(base + path, { method: 'POST', body, headers });
      return rootMiddleware({ request, env: tg, params: {}, waitUntil() {},
        next: () => handler({ request, env: tg, params: {}, waitUntil() {} }) });
    };
    try {
      Date.now = () => clock;
      globalThis.fetch = async (url, init) => {
        const target = new URL(String(url));
        assert.equal(target.origin, base);
        if (target.pathname === '/file/ordinary.txt') {
          return new Response(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode('two')); },
            pull(controller) { controller.close(); },
            cancel() { cancelledSource++; },
          }), { headers: { 'Content-Length': '3', 'Content-Type': 'text/plain' } });
        }
        if (/\/deleteMessages?$/.test(target.pathname)) {
          ++deletes;
          return Response.json({ ok: true, result: true });
        }
        assert.ok(target.pathname.endsWith('/sendDocument'));
        assert.equal(init.body.get('chat_id'), chat);
        const file = init.body.get('document');
        ++sends;
        if (rejectSend) {
          return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 37 } }, { status: 429 });
        }
        accepted.push([file.name, await file.text()]);
        return Response.json({ ok: true, result: { message_id: sends, document: { file_id: 'receipt-' + sends } } });
      };
      const created = await route(create, '/api/airdrop/create', {});
      assert.equal(created.status, 200, await created.clone().text());
      const { code, senderToken } = await created.json();
      const paired = await route(join, '/api/airdrop/join', { code }, '192.0.2.90');
      assert.equal(paired.status, 200, await paired.clone().text());
      const send = (name, text, final = false, cloud = false) => {
        const params = new URLSearchParams({ code, token: senderToken, node: 'telegram', final: final ? '1' : '0' });
        const form = new FormData();
        form.set('file', new File([text], name, { type: 'text/plain' }));
        return route(upload, '/api/airdrop/upload?' + params,
          cloud ? { source: 'cloud', url: '/file/ordinary.txt', fileName: name } : form);
      };
      const room = () => tg._db.prepare('SELECT * FROM airdrop_sessions WHERE code = ?').get(code);
      const stats = () => tg._db.prepare('SELECT COUNT(*) n FROM airdrop_stats WHERE code = ?').get(code).n;
      const cleanup = () => tg._db.prepare('SELECT COUNT(*) n FROM airdrop_temp_cleanup WHERE code = ?').get(code).n;
      const counts = () => tg._db.prepare('SELECT quota_day,subject,legacy_floor,created FROM airdrop_room_daily ORDER BY quota_day,subject').all();
      const legacyCounts = () => [...kv].filter(([key]) => key.startsWith('airdrop:count:'));
      const initialCounts = counts();
      assert.equal(initialCounts.length, 1);
      assert.equal(initialCounts[0].quota_day, new Date(clock).toISOString().slice(0, 10));
      assert.equal(initialCounts[0].legacy_floor, 0);
      assert.equal(initialCounts[0].created, 1);
      assert.deepEqual(legacyCounts(), [], 'the room creation debit lives in D1, not legacy KV');
      const limited = async (pending, seconds, shared) => {
        const response = await pending;
        assert.equal(response.status, 429, mode + ' response ' + await response.clone().text());
        const json = await response.json();
        assert.equal(json.code, 'TG_RATE_LIMITED');
        assert.equal(json.retryable, true);
        assert.equal(json.retryAfter, seconds);
        assert.equal(response.headers.get('Retry-After'), String(seconds));
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.equal(json.cooldownSource, shared ? 'shared' : undefined);
      };
      if (mode === 'shared') {
        const linked = room();
        await recordTelegramCooldown(tg, chat, 60);
        await limited(send('first.txt', 'one'), 60, true);
        assert.deepEqual(room(), linked);
        assert.equal(sends, 0);
        assert.equal(stats(), 0);
        clock += 60_001;
      }
      assert.equal((await send('first.txt', 'one')).status, 200);
      const original = room();
      assert.equal(original.status, 'uploading');
      assert.equal(original.file_count, 1);
      assert.equal(stats(), 0);
      if (mode === 'shared') {
        await recordTelegramCooldown(tg, chat, 45);
        await limited(send('second.txt', 'two', true, true), 45, true);
        assert.equal(cancelledSource, 1, 'unused cloud source must be cancelled');
        assert.equal(sends, 1);
        clock += 45_001;
      } else {
        rejectSend = true;
        await limited(send('second.txt', 'two', true), 37, false);
        assert.equal(tg._db.prepare('SELECT until_ms FROM telegram_upload_cooldowns WHERE chat_id = ?').get(chat).until_ms, clock + 37_000);
        rejectSend = false;
        await limited(send('second.txt', 'two', true), 37, true);
        assert.equal(sends, 2, 'known cooldown rejects without another send');
        clock += 37_001;
      }
      assert.deepEqual(room(), original, 'previous file receipt and status survive cooldown');
      assert.deepEqual(counts(), initialCounts, 'room creation charge is not persisted again');
      assert.deepEqual(legacyCounts(), [], 'cooldown must not write the legacy counter');
      assert.equal(deletes, 0);
      assert.equal(cleanup(), 0);
      assert.equal(stats(), 0);
      const final = await send('second.txt', 'two', true, mode === 'shared');
      assert.equal(final.status, 200, await final.clone().text());
      assert.deepEqual(accepted, [['first.txt', 'one'], ['second.txt', 'two']]);
      const completed = room();
      assert.equal(completed.status, 'uploaded');
      assert.equal(completed.file_count, 2);
      assert.equal(completed.total_size, 6);
      assert.equal(JSON.parse(completed.files_json)[0].key, JSON.parse(original.files_json)[0].key);
      assert.equal(stats(), 1);
      assert.deepEqual(counts(), initialCounts);
      assert.deepEqual(legacyCounts(), [], 'successful explicit recovery must not write the legacy counter');
      assert.equal(deletes, 0);
      assert.equal(cleanup(), 0);
      console.log('✅ AirDrop Telegram ' + mode + ': 429/Retry-After, unchanged room/first receipt, explicit retry complete');
    } catch (error) {
      failures.push(error);
      console.error('AirDrop Telegram ' + mode + ' failed; sends=' + sends + ', deleted=' + deletes, error.message);
    } finally {
      globalThis.fetch = nativeFetch;
      Date.now = nativeNow;
      invalidateRuntimeConfigCache();
      tg._db.close();
    }
  }
  if (failures.length) throw new AggregateError(failures, 'AirDrop cooldown regressions failed');
}
