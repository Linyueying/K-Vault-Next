import assert from 'node:assert/strict';
import test from 'node:test';
import { probeTelegramConsistency as probe } from '../functions/utils/data-consistency-telegram.js';

const env = {
  TG_BOT_TOKEN: '123456:fixture_bot_token_long_enough',
  TG_CHAT_ID: '-100123456789',
  DB: { prepare() { assert.fail('Telegram consistency checks must not access D1'); } },
  img_url: { get() { assert.fail('Telegram consistency checks must not access KV'); } },
};
const row = (extra, size = 8, storage = 'telegram') => ({
  id: 'not-an-upstream-id',
  kv_key: 'synthetic-looking-id.txt',
  storage, storage_extra: JSON.stringify(extra), file_size: size,
});
const single = { telegramFileId: 'registered_file-0' };
const parts = size => ({
  telegramChunked: true,
  telegramChunks: Array.from({ length: size }, (_, i) => ({ i, size: 8, fileId: 'registered_file-' + i })),
});
const fixturePath = 'documents/file_43.bin';
const unknown = reason => ({ state: 'unknown', reason });
const result = (fileId, size = 8, path = fixturePath) =>
  Response.json({ ok: true, result: { file_id: fileId, file_size: size, file_path: path } });

function intercept(t, reply, token = env.TG_BOT_TOKEN) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    assert.equal(url.origin, 'https://api.telegram.org');
    assert.equal(url.pathname, '/bot' + token + '/getFile');
    assert.deepEqual([...url.searchParams.keys()], ['file_id']);
    assert.equal(req.redirect, 'manual');
    assert.equal(req.cache, 'no-store');
    assert.equal(req.method, 'GET');
    assert.equal(req.body, null);
    assert.ok(init.signal);
    assert.equal(req.headers.get('Cache-Control'), 'no-store');
    const id = url.searchParams.get('file_id');
    calls.push(id);
    return reply(id, calls.length, init);
  });
  return calls;
}

test('fresh one-ID lookup on official API for an ordinary record, legacy included, without exposing path', async t => {
  const calls = intercept(t, id => result(id));
  assert.deepEqual(await probe({ env, row: row(single) }), { state: 'present' });
  assert.deepEqual(await probe({ env, row: row(single, 8, 'kv') }), { state: 'present' });
  assert.deepEqual(calls, ['registered_file-0', 'registered_file-0'], 'metadata must not be reused from cache');
});

test('custom Bot APIs are not queried or silently bypassed; canonical official base remains supported', async t => {
  const calls = intercept(t, id => result(id));
  for (const key of ['CUSTOM_BOT_API_URL', 'TG_API_BASE']) {
    assert.deepEqual(await probe({ env: { ...env, [key]: 'https://custom.test/fixture' }, row: row(single) }),
      unknown('provider_configuration_unverified'));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await probe({ env: { ...env, CUSTOM_BOT_API_URL: 'https://api.telegram.org/' }, row: row(single) }),
    { state: 'present' });
  assert.deepEqual(calls, ['registered_file-0']);
});

test('first and last canonical manifest entries only: 1/2 complete, 3+ sampled, shuffled order canonicalized', async t => {
  const calls = intercept(t, id => result(id));
  for (const [count, expected, queried] of [
    [1, { state: 'present' }, [0]],
    [2, { state: 'present' }, [0, 1]],
    [4, { state: 'sampled', reason: 'telegram_manifest_sampled' }, [0, 3]],
  ]) {
    const data = parts(count);
    data.telegramChunks.reverse();
    calls.length = 0;
    assert.deepEqual(await probe({ env, row: row(data, count * 8) }), expected);
    assert.deepEqual(calls, queried.map(i => 'registered_file-' + i));
  }
});

test('both selected entries must verify; never treat missing metadata, wrong size or rejected ID as object loss', async t => {
  let second;
  const calls = intercept(t, (id, count) => count === 1 ? result(id) : second(id));
  const input = row(parts(4), 32);
  for (const [reply, reason] of [
    [id => result(id, 9), 'provider_metadata_unverified'],
    [id => result('other-id'), 'provider_metadata_unverified'],
    [id => Response.json({ ok: true, result: { file_id: id } }), 'provider_metadata_unverified'],
    [() => Response.json({ ok: false }, { status: 400 }), 'provider_status_unverified'],
    [() => Response.json({ ok: false }, { status: 404 }), 'provider_status_unverified'],
    [() => new Response(null, { status: 403 }), 'provider_access_denied'],
    [() => new Response(null, { status: 503 }), 'provider_unavailable'],
    [() => new Response(null, { status: 307, headers: { Location: 'https://unexpected.test/next' } }), 'provider_redirect'],
  ]) {
    second = reply;
    calls.length = 0;
    assert.deepEqual(await probe({ env, row: input }), unknown(reason));
    assert.deepEqual(calls, ['registered_file-0', 'registered_file-3']);
  }
});

test('flagged corrupt manifest is a specific index issue; ambiguous record and locator are never sent', async t => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('must not perform I/O'));
  for (const [data, size] of [
    [{ telegramChunked: true }, 8],
    [{ telegramChunked: true, telegramChunks: [] }, 8],
    [parts(2), 17],
    [{ telegramChunked: true, telegramChunks: [{ i: 1, fileId: 'registered', size: 8 }] }, 8],
    [{ telegramChunked: true, telegramChunks: [{ i: 0, fileId: 123456, size: 8 }] }, 8],
    [{ telegramChunked: true, telegramChunks: [{ i: false, fileId: 'registered', size: 8 }] }, 8],
  ]) {
    assert.deepEqual(await probe({ env, row: row(data, size) }), {
      state: 'index_issue', reason: 'telegram_manifest_invalid',
    });
  }
  assert.deepEqual(await probe({ env, row: row(parts(2), 0) }), unknown('provider_metadata_unverified'));
  assert.deepEqual(await probe({ env, row: row({}) }), unknown('locator_unverified'));
  assert.deepEqual(await probe({ env, row: row({ telegramFileId: 'https://unexpected.test/x' }) }), unknown('locator_unverified'));
  assert.deepEqual(await probe({ env, row: row({ telegramChunks: parts(1).telegramChunks, ...single }) }), unknown('locator_unverified'));
  assert.deepEqual(await probe({ env, row: { ...row(single), storage_extra: '{invalid' } }), unknown('locator_unverified'));
  assert.deepEqual(await probe({ env, row: row(single, 8, 'r2') }), unknown('provider_unsupported'));
  assert.equal(fetchSpy.mock.callCount(), 0);
});

test('respect recorded Bot identity and pinned Collect chat; no calls on mismatched or malformed provenance', async t => {
  const calls = intercept(t, id => result(id));
  const pinned = { botId: '123456', chatId: '-100123456789' };
  for (const data of [
    { ...single, telegramBotId: '654321' },
    { ...single, telegramBotId: ['123456'] },
    { ...single, collectTelegram: { ...pinned, botId: '654321' } },
    { ...single, collectTelegram: { ...pinned, chatId: '42' } },
    { ...single, collectTelegram: pinned, telegramChatId: '-100000' },
    { ...single, collectTelegram: null },
    { ...single, collectTelegram: { ...pinned, botId: ['123456'] } },
    { ...single, collectTelegram: { chatId: pinned.chatId } },
  ]) assert.deepEqual(await probe({ env, row: row(data) }), unknown('provider_node_unverified'));
  assert.deepEqual(await probe({ env: { ...env, TG_BOT_TOKEN: 'not-a-token' }, row: row(single) }), unknown('provider_not_configured'));
  assert.equal(calls.length, 0);
  assert.deepEqual(await probe({ env, row: row({ ...single, collectTelegram: pinned }) }), { state: 'present' });
  assert.deepEqual(await probe({ env, row: row({ ...single, telegramBotId: pinned.botId, telegramChatId: pinned.chatId }) }),
    { state: 'present' });
  assert.equal(calls.length, 2);
});

test('ordinary cross-chat files depend on fresh getFile evidence, not an upload chat or current webhook allowlist', async t => {
  const alternateChat = -100123456999;
  const input = row({ ...single, telegramChatId: alternateChat });
  const calls = intercept(t, (id, count) => count === 1 ? result(id) : new Response(null, { status: 404 }));
  assert.deepEqual(await probe({ env: { ...env, TG_WEBHOOK_CHAT_IDS: '-100123456789' }, row: input }),
    { state: 'present' });
  assert.deepEqual(await probe({ env: { ...env, TG_CHAT_ID: '' }, row: input }), unknown('provider_status_unverified'));
  assert.deepEqual(calls, ['registered_file-0', 'registered_file-0']);
});

test('429 honors longer shared cooldown without a second call; cooldown key survives credential rotation', async t => {
  let now = 1730000000000;
  t.mock.method(Date, 'now', () => now);
  const token = '987654:fixture_bot_for_cooldown_only';
  const rotated = '987654:rotated_bot_for_cooldown_only';
  const environment = { ...env, TG_BOT_TOKEN: token };
  const calls = intercept(t, (id, count) => count === 1
    ? Response.json({ ok: false, parameters: { retry_after: 7 } }, { status: 429, headers: { 'Retry-After': '2' } })
    : result(id), token);
  assert.deepEqual(await probe({ env: environment, row: row(parts(3), 24) }), { state: 'unknown', reason: 'provider_throttled', retryAfter: 7 });
  now += 4000;
  assert.deepEqual(await probe({ env: { ...env, TG_BOT_TOKEN: rotated }, row: row(single) }), { state: 'unknown', reason: 'provider_throttled', retryAfter: 3 });
  assert.equal(calls.length, 1);
  now += 4000;
  assert.deepEqual(await probe({ env: environment, row: row(single) }), { state: 'present' });
  assert.equal(calls.length, 2);
});

test('Telegram cooldown exposed in the report is bounded to one second through one hour', async t => {
  t.mock.method(Date,'now',()=>1730000000000);
  const token='777777:fixture_bot_for_cooldown_only';
  const calls=intercept(t,()=>Response.json({ok:false,parameters:{retry_after:0.25}},
    {status:429,headers:{'Retry-After':'0.1'}}),token);
  assert.deepEqual(await probe({env:{...env,TG_BOT_TOKEN:token},row:row(single)}),{state:'unknown',reason:'provider_throttled',retryAfter:1});
  assert.equal(calls.length,1);
});
test('Telegram cooldown clamps an overlarge or wrapped retry hint', async t => {
  t.mock.method(Date,'now',()=>1730000000000);
  const token='888888:fixture_bot_for_cooldown_only';
  const calls=intercept(t,()=>Response.json({ok:false,error_code:429,parameters:{retry_after:1e12}}),token);
  assert.deepEqual(await probe({env:{...env,TG_BOT_TOKEN:token},row:row(single)}),
    {state:'unknown',reason:'provider_throttled',retryAfter:3600});
  assert.equal(calls.length,1);
});

test('an observed 429 keeps its retry hint even if the check budget aborts while reading the body', async t => {
  t.mock.method(Date,'now',()=>1730000000000);
  const token='999999:fixture_bot_for_cooldown_only';
  const controller=new AbortController();
  let body;
  const calls=intercept(t,()=>new Response(new ReadableStream({
    start(stream) { body=stream; },
    pull() { controller.abort(); },
  }),{status:429,headers:{'Retry-After':'3'}}),token);
  assert.deepEqual(await probe({env:{...env,TG_BOT_TOKEN:token},row:row(single),signal:controller.signal}),
    {state:'unknown',reason:'provider_throttled',retryAfter:3});
  body.close();
  assert.equal(calls.length,1);
});

test('oversized response is cancelled and provider paths never become media requests', async t => {
  let cancelled = 0;
  let second = false;
  const calls = intercept(t, id => {
    if (second) return result(id, 8, 'https://unexpected.test/sensitive-media');
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(8193)); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 }));
  });
  assert.deepEqual(await probe({ env, row: row(single) }), unknown('provider_metadata_unverified'));
  assert.equal(cancelled, 1);
  second = true;
  assert.deepEqual(await probe({ env, row: row(single) }), unknown('provider_metadata_unverified'));
  assert.equal(calls.length, 2);
});

test('aborted caller and default deadline never move on to the last part or leak error detail', async t => {
  const controller = new AbortController();
  const keepActive = setTimeout(() => {}, 4000);
  const calls = intercept(t, (_id, count) => {
    if (count === 1) controller.abort();
    return new Promise(() => {}); // Intentionally ignores signal in the synthetic transport.
  });
  try {
    assert.deepEqual(await probe({ env, row: row(parts(3), 24), signal: controller.signal }), unknown('probe_aborted'));
    assert.deepEqual(await probe({ env, row: row(parts(3), 24) }), unknown('probe_timeout'));
    assert.deepEqual(calls, ['registered_file-0', 'registered_file-0']);
  } finally {
    clearTimeout(keepActive);
  }
});

const legacyFileId = 'BQACAgUAAxkBBAAJS2fDkURaj5_Fixture00-Ordinary';
const legacyKey = legacyFileId + '.bin';
const legacy = (extra = null) => ({
  ...row(extra),
  kv_key: legacyKey,
  storage_key: legacyKey,
  storage_extra: extra === null ? null : JSON.stringify(extra),
});

test('historical ordinary bare key may resolve when both D1 locators agree; rejection still never indicates loss', async t => {
  const calls = intercept(t, (id, count) => count < 3 ? result(id) : new Response(null, { status: 404 }));
  assert.deepEqual(await probe({ env, row: legacy() }), { state: 'present' });
  assert.deepEqual(await probe({ env, row: legacy({ telegramChatId: '-1000' }) }), { state: 'present' });
  assert.deepEqual(await probe({ env, row: legacy() }), unknown('provider_status_unverified'));
  assert.deepEqual(calls, Array(3).fill(legacyFileId), 'use only the original bare identifier, once per check');
});

test('legacy fallback rejects prefix/path aliases, disagreeing identity and explicit or ambiguous record metadata', async t => {
  const transport = t.mock.method(globalThis, 'fetch', () => assert.fail('must not probe ambiguous legacy records'));
  for (const key of [
    'telegram:' + legacyKey, 'folder/' + legacyKey, 'folder\\' + legacyKey,
    'https://unexpected.test/' + legacyKey, legacyFileId + '.tar.gz', legacyFileId + '.abcdefghijk',
    'short-id.bin', 'tgs_' + legacyKey, 'tg_' + legacyKey, 'collect-' + legacyKey,
    legacyFileId + '%2fabc.bin', legacyFileId + '.bin?tail', legacyKey + '\n',
  ]) assert.deepEqual(await probe({ env, row: { ...legacy(), kv_key: key, storage_key: key } }),
    unknown('locator_unverified'));

  for (const input of [
    { ...legacy(), storage_key: 'disagreeing-' + legacyKey }, { ...legacy(), kv_key: null },
    { ...legacy(), storage: 'kv' }, { ...legacy(), storage_extra: undefined },
    legacy({ telegramFileId: null }), legacy({ telegramFileId: '' }), legacy({ telegramFileId: 123 }),
    legacy({ telegramChunked: false }), legacy({ telegramChunkSize: 8 }), legacy({ telegramChunks: null }),
    legacy({ collectTelegram: null }),
    legacy({ collectTelegram: { botId: '123456', chatId: env.TG_CHAT_ID } }),
    legacy({ movedFromTelegram: true }), legacy({ webdavEtag: '"fixture-etag"' }),
  ]) assert.deepEqual(await probe({ env, row: input }), unknown('locator_unverified'));

  assert.deepEqual(await probe({ env, row: legacy({ telegramBotId: '654321' }) }), unknown('provider_node_unverified'));
  assert.equal(transport.mock.callCount(), 0);
});
