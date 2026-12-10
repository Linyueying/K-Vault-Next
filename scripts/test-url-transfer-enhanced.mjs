import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { onRequestPost as mirror } from '../functions/api/upload-from-url.js';
import { onRequestPost as initChunks } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as urlChunk } from '../functions/api/chunked-upload/url-chunk.js';
import { onRequestPost as completeChunks } from '../functions/api/chunked-upload/complete.js';
import { onRequestPost as prepareChunk } from '../functions/api/chunked-upload/prepare.js';
import { onRequestPost as directUpload } from '../functions/upload.js';
import { bufferRemoteFile, readRemoteChunks } from '../functions/utils/remote-upload-source.js';
import { withRangeReadTimeout } from '../functions/utils/range-upload-source.js';
import { isPrivateHost, validateRedirectLocation, validateRemoteUrl } from '../functions/utils/ssrf-guard.js';
import { clearTelegramCooldown } from '../functions/utils/telegram-cooldown.js';
import { makeMigratedEnv, installFixedLengthStream } from './test-utils.mjs';

installFixedLengthStream();

const MB = 1024 * 1024;
const GB = 1024 * MB;

const AUTH = { Authorization: 'Basic ' + btoa('test:test') };

function makeKv() {
  const entries = new Map();
  return {
    entries,
    async get(key, options) {
      const value = entries.get(key)?.value ?? null;
      return options?.type === 'json' && value ? JSON.parse(value) : value;
    },
    async getWithMetadata(key) {
      return entries.get(key) ?? { value: null, metadata: null };
    },
    async put(key, value, options) {
      entries.set(key, {
        value,
        metadata: options?.metadata,
        expiration: options?.expiration,
        expirationTtl: options?.expirationTtl,
      });
    },
    async delete(key) {
      entries.delete(key);
    },
    async list({ prefix }) {
      return {
        keys: [...entries.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      };
    },
  };
}

function postMirror(body, accept = 'application/json') {
  return new Request('https://example.test/api/upload-from-url', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json', Accept: accept },
    body: JSON.stringify(body),
  });
}

test('URL import host policy applies to absolute DNS names without rewriting allowed URLs', () => {
  for (const name of ['localhost.', 'APP.LOCALHOST.', 'worker.local.', 'worker.internal.', 'metadata.']) {
    assert.equal(isPrivateHost(name), true, name);
  }
  assert.equal(isPrivateHost('localhost.example.test.'), false);
  const allowed = 'https://source.example.test.:8443/file?signature=fixture';
  const validated = validateRemoteUrl(allowed);
  assert.equal(validated.ok, true);
  assert.equal(validated.url.href, allowed);
});

test('URL import literal policy covers the whole local IPv6 prefixes and IPv4 embeddings', () => {
  for (const host of [
    '[fe80::2]', '[fea0::2]', '[febf::2]', '[fec0::2]', '[feff::2]',
    '[fc00::2]', '[fdff::2]', '[ff02::2]', '[::]', '[::1]',
    '[::ffff:192.168.0.2]', '[::ffff:c0a8:2]', '[::192.168.0.2]', '[::c0a8:2]',
  ]) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ['[2001:db8::2]', '[::ffff:192.0.2.2]']) {
    assert.equal(isPrivateHost(host), false, host);
  }
});

test('redirect targets use the same host and port policy as initial import URLs', () => {
  const from = 'https://source.example.test/folder/index';
  for (const target of ['https://localhost./file', 'https://[febf::2]/file', 'https://next.example.test:81/file']) {
    const direct = validateRemoteUrl(target);
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'SSRF_BLOCKED');
    assert.deepEqual(validateRedirectLocation(target, from), direct);
  }
  assert.equal(validateRedirectLocation('../next', from).url.href, 'https://source.example.test/next');
});

test('URL probe: HEAD success, 405 Range GET fallback, Telegram chunked flag, oversize & SSRF guard', async (t) => {
  const kv = makeKv();
  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    img_url: kv,
    TG_BOT_TOKEN: '123456:token',
    TG_CHAT_ID: '-10012345',
  };

  // 1. HEAD returns 405 -> falls back to GET Range: bytes=0-0 and detects 30MB Telegram virtual chunking
  const seenMethods = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seenMethods.push(`${init.method}:${init.headers?.Range || ''}`);
    if (init.method === 'HEAD') {
      return new Response(null, { status: 405, statusText: 'Method Not Allowed' });
    }
    return new Response(new Uint8Array([0x25]), {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes 0-0/${30 * MB}`,
        'Content-Disposition': 'attachment; filename="demo-clip.mp4"',
      },
    });
  });

  const res = await mirror({
    request: postMirror({
      action: 'probe',
      url: 'https://cdn.example/video/stream?id=42',
      storageMode: 'telegram',
    }),
    env,
  });
  assert.equal(res.status, 200);
  const probe = await res.json();
  assert.equal(probe.ok, true);
  assert.equal(probe.fileName, 'demo-clip.mp4');
  assert.equal(probe.size, 30 * MB);
  assert.equal(probe.acceptRanges, true);
  assert.equal(probe.storage, 'telegram');
  assert.equal(probe.telegramChunked, true);
  assert.equal(probe.exceedsLimit, false);
  assert.deepEqual(seenMethods, ['HEAD:', 'GET:bytes=0-0']);

  // 2. Oversize file detected during probe (> 180MB for Telegram chunked)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 200,
    headers: {
      'Content-Length': String(220 * MB),
      'Content-Type': 'application/octet-stream',
    },
  }));
  const oversizeRes = await mirror({
    request: postMirror({
      action: 'probe',
      url: 'https://cdn.example/huge.iso',
      storageMode: 'telegram',
    }),
    env,
  });
  assert.equal(oversizeRes.status, 200);
  const oversize = await oversizeRes.json();
  assert.equal(oversize.exceedsLimit, true);
  assert.match(oversize.limitReason, /上限/);

  // 3. SSRF private address rejected
  const ssrfRes = await mirror({
    request: postMirror({
      action: 'probe',
      url: 'http://127.0.0.1/secret',
      storageMode: 'telegram',
    }),
    env,
  });
  assert.equal(ssrfRes.status, 400);
});

test('fetchRemote retries transient 503, auto-falls back to same-origin Referer on 403, and respects customFileName', async (t) => {
  let savedBytes = 0;
  let calls = 0;
  const referers = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls += 1;
    referers.push(init.headers?.Referer || '');
    if (calls === 1) {
      return new Response('temporary outage', { status: 503, statusText: 'Service Unavailable' });
    }
    if (calls === 2) {
      return new Response('hotlink denied', { status: 403, statusText: 'Forbidden' });
    }
    return new Response('hello-world', {
      status: 200,
      headers: {
        'Content-Length': '11',
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="original-name.pdf"',
      },
    });
  });

  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    R2_BUCKET: {
      async put(_key, body) {
        savedBytes = body.byteLength;
      },
    },
  };

  const res = await mirror({
    request: postMirror({
      url: 'https://img.example/protected/doc',
      storageMode: 'r2',
      customFileName: 'my-renamed-doc',
    }),
    env,
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data[0].fileName, 'my-renamed-doc.pdf');
  assert.equal(data[0].size, 11);
  assert.equal(savedBytes, 11);
  assert.equal(calls, 3);
  assert.deepEqual(referers, ['', '', 'https://img.example/']);

  // Invalid Referer rejected with 400
  const badRef = await mirror({
    request: postMirror({
      url: 'https://img.example/protected/doc',
      storageMode: 'r2',
      referer: 'javascript:alert(1)',
    }),
    env,
  });
  assert.equal(badRef.status, 400);
});

test('readRemoteChunks auto-resumes mid-stream drop via Range + If-Range without data corruption', async (t) => {
  const fullPayload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  let fetchCount = 0;
  let resumeRangeHeader = '';
  let resumeIfRangeHeader = '';
  let savedPayload = null;

  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    fetchCount += 1;
    if (fetchCount === 1) {
      let sent = false;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(fullPayload.subarray(0, 4));
            } else {
              controller.error(new Error('ECONNRESET mid-stream'));
            }
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Length': '10',
            'Accept-Ranges': 'bytes',
            ETag: '"etag-v1"',
            'Content-Type': 'application/octet-stream',
          },
        }
      );
    }
    resumeRangeHeader = init.headers?.Range || '';
    resumeIfRangeHeader = init.headers?.['If-Range'] || '';
    return new Response(fullPayload.subarray(4), {
      status: 206,
      headers: {
        'Content-Range': 'bytes 4-9/10',
        ETag: '"etag-v1"',
        'Content-Length': '6',
        'Content-Type': 'application/octet-stream',
      },
    });
  });

  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    R2_BUCKET: {
      async put(_key, body) {
        savedPayload = new Uint8Array(body);
      },
    },
  };

  const res = await mirror({
    request: postMirror({ url: 'https://origin.example/resume.bin', storageMode: 'r2' }, 'application/x-ndjson'),
    env,
  });
  const events = (await res.text()).trim().split('\n').map((line) => JSON.parse(line));

  assert.equal(fetchCount, 2);
  assert.equal(resumeRangeHeader, 'bytes=4-');
  assert.equal(resumeIfRangeHeader, '"etag-v1"');
  assert.ok(events.some((ev) => ev.phase === 'resuming' && ev.receivedBytes === 4));
  const final = events.at(-1);
  assert.equal(final.type, 'result');
  assert.equal(final.status, 200);
  assert.equal(final.data[0].size, 10);
  assert.deepEqual([...savedPayload], [...fullPayload]);
});

test('R2 URL mirrors bound each part buffer by the remaining validated identity length', async t => {
  const width = 8 * MB;
  for (const [size, length] of [
    [64 * 1024, 'identity'], [width, 'identity'], [width + 1, 'identity'], [20 * MB, 'identity'],
    [17, 'missing'], [17, 'encoded'], [17, 'invalid'],
  ]) {
    await t.test(size + ' / ' + length, async t => {
      const source = Buffer.alloc(size);
      for (let i = 0; i < size; i += 65537) source[i] = 1 + (i % 241);
      const headers = length === 'missing' ? {} : length === 'encoded'
        ? { 'Content-Encoding': 'gzip', 'Content-Length': '3' }
        : { 'Content-Length': length === 'invalid' ? 'not-a-length' : String(size) };
      // The second read can cross two part boundaries in the same source chunk.
      t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
        start(c) { c.enqueue(source.subarray(0, 3)); c.enqueue(source.subarray(3)); c.close(); },
      }), { headers }));
      const writes = [], receipts = [];
      const capture = (part, bytes) => {
        const start = (part - 1) * width;
        writes.push([part, bytes.byteLength, bytes.buffer.byteLength,
          Buffer.compare(bytes, source.subarray(start, start + width))]);
        return { partNumber: part, etag: String(part) };
      };
      const env = { BASIC_USER: 'test', BASIC_PASS: 'test', R2_BUCKET: {
        async put(_key, bytes) { assert.ok(size <= width); capture(1, bytes); },
        async createMultipartUpload() {
          assert.ok(size > width);
          return {
            async uploadPart(part, bytes) { return capture(part, bytes); },
            async complete(parts) { receipts.push(...parts.map(p => p.partNumber)); },
            async abort() { assert.fail('unexpected abort'); },
          };
        },
      } };
      const response = await mirror({ request: postMirror({ url: 'https://origin.example/file.bin', storageMode: 'r2' }), env });
      assert.equal(response.status, 200);
      assert.equal((await response.json())[0].size, size);
      const expected = [];
      for (let start = 0; start < size; start += width) {
        const n = Math.min(width, size - start);
        expected.push([expected.length + 1, n, length === 'identity' ? n : width, 0]);
      }
      assert.deepEqual(writes, expected);
      assert.deepEqual(receipts, size > width ? expected.map(([part]) => part) : []);
    });
  }
});

test('R2 URL mirrors abort an unpublished multipart on a length mismatch or cancellation', async t => {
  for (const mode of ['short', 'long', 'cancel']) await t.test(mode, async t => {
    const ctrl = new AbortController(), first = 8 * MB + 1;
    let upstreamCancelled = false;
    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(first));
        if (mode === 'long') c.enqueue(new Uint8Array(3));
        if (mode !== 'cancel') c.close();
      },
      cancel() { upstreamCancelled = true; },
    }), { headers: { 'Content-Length': String(first + 2) } }));
    const calls = [], kv = makeKv();
    const env = { BASIC_USER: 'test', BASIC_PASS: 'test', img_url: kv, R2_BUCKET: {
      async createMultipartUpload() { return {
        async uploadPart(part) {
          calls.push(part);
          if (mode === 'cancel') ctrl.abort();
          return { partNumber: part, etag: String(part) };
        },
        async abort() { calls.push('abort'); },
        async complete() { assert.fail('incomplete bytes must not be published'); },
      }; },
    } };
    const req = postMirror({ url: 'https://origin.example/file.bin', storageMode: 'r2' });
    const res = await mirror({ request: new Request(req, { signal: ctrl.signal }), env });
    assert.equal(res.status, mode === 'cancel' ? 408 : 502);
    assert.deepEqual(calls, [1, 'abort']);
    assert.equal([...kv.entries.keys()].some(k => k.startsWith('r2:')), false);
    if (mode === 'cancel') assert.equal(upstreamCancelled, true);
  });
});

test('R2 URL mirroring pipelines 8MB parts concurrently (concurrency=2) and completes in sorted part order', async (t) => {
  let remaining = 20; // 20MB -> 8MB + 8MB + 4MB (3 parts)
  t.mock.method(globalThis, 'fetch', async () => new Response(
    new ReadableStream({
      pull(controller) {
        if (remaining-- > 0) controller.enqueue(new Uint8Array(MB));
        else controller.close();
      },
    }),
    { headers: { 'Content-Length': String(20 * MB), 'Content-Type': 'application/octet-stream' } }
  ));

  let activeParts = 0;
  let maxConcurrentParts = 0;
  let completedOrder = null;

  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    R2_BUCKET: {
      async createMultipartUpload() {
        return {
          async uploadPart(partNumber, bytes) {
            activeParts += 1;
            maxConcurrentParts = Math.max(maxConcurrentParts, activeParts);
            // Make part 1 slower than part 2 so out-of-order completion is tested too
            await new Promise((r) => setTimeout(r, partNumber === 1 ? 60 : 15));
            activeParts -= 1;
            return { partNumber, etag: `etag-${partNumber}-${bytes.byteLength}` };
          },
          async complete(parts) {
            completedOrder = parts.map((p) => p.partNumber);
          },
          async abort() {
            assert.fail('should not abort successful pipelined upload');
          },
        };
      },
    },
  };

  const res = await mirror({
    request: postMirror({ url: 'https://origin.example/20mb.bin', storageMode: 'r2' }),
    env,
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data[0].size, 20 * MB);
  assert.equal(maxConcurrentParts, 2);
  assert.deepEqual(completedOrder, [1, 2, 3]);
});

test('Telegram URL mirroring without Content-Length sends exactly the populated bytes at the single-message boundary', async t => {
  const partSize = 18 * MB;
  const block = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i % 251);
  for (const size of [73, partSize, partSize + 1]) {
    await t.test(String(size), async t => {
      const expected = createHash('sha256'), received = createHash('sha256');
      const uploads = [], notices = [], background = [], kv = makeKv();
      let remaining = size;
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url) === 'https://origin.example/payload.bin') {
          return new Response(new ReadableStream({
            pull(controller) {
              if (!remaining) return controller.close();
              const part = block.subarray(0, Math.min(remaining, block.length));
              remaining -= part.length;
              expected.update(part);
              controller.enqueue(part);
            },
          }), { headers: { 'Content-Type': 'application/octet-stream' } });
        }
        if (String(url).endsWith('/sendMessage')) {
          notices.push(JSON.parse(init.body));
          return Response.json({ ok: true, result: { message_id: 100 } });
        }
        assert.ok(String(url).endsWith('/sendDocument'));
        assert.equal(init.method, 'POST');
        assert.equal(init.body.get('chat_id'), '-10012345');
        const file = init.body.get('document');
        received.update(new Uint8Array(await file.arrayBuffer()));
        uploads.push([file.name, file.size, file.type]);
        const i = uploads.length;
        return Response.json({ ok: true, result: { message_id: i, document: { file_id: 'fixture-id-' + i } } });
      });
      const res = await mirror({
        request: postMirror({ url: 'https://origin.example/payload.bin', storageMode: 'telegram' }),
        env: { BASIC_USER: 'test', BASIC_PASS: 'test', img_url: kv, TG_BOT_TOKEN: '123456:token',
          TG_CHAT_ID: '-10012345', TG_UPLOAD_NOTIFY: 'true' },
        waitUntil(promise) { background.push(promise); },
      });
      await Promise.all(background);
      assert.deepEqual(notices.map(n => [n.chat_id, n.reply_to_message_id]), [['-10012345', 1]]);
      assert.equal(res.status, 200);
      const [item] = await res.json();
      assert.equal(item.fileName, 'payload.bin');
      assert.equal(item.size, size);
      assert.equal(Boolean(item.telegramChunked), size > partSize);
      assert.deepEqual(uploads, (size > partSize ? [['payload.part001', partSize], ['payload.part002', 1]]
        : [['payload.bin', size]]).map(([name, n]) => [name, n, 'application/octet-stream']));
      assert.equal(received.digest('hex'), expected.digest('hex'));
    });
  }
});

test('Telegram virtual chunked URL mirroring streams >20MB in 18MB chunks, writes compact KV + full manifest, and rolls back on failure', async (t) => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv();
  const background = [];
  const uploadedChunkSizes = [];
  let noticeSent = false;

  // 1. Successful 22MB stream (18MB + 4MB = 2 Telegram chunks)
  let remaining1 = 22;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = String(url);
    if (target.startsWith('https://origin.example/')) {
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (remaining1-- > 0) controller.enqueue(new Uint8Array(MB));
            else controller.close();
          },
        }),
        { headers: { 'Content-Length': String(22 * MB), 'Content-Type': 'video/mp4' } }
      );
    }
    if (target.includes('/sendDocument')) {
      const doc = init.body.get('document');
      uploadedChunkSizes.push(doc.size);
      const idx = uploadedChunkSizes.length;
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 500 + idx,
          document: { file_id: `TG_CHUNK_FILE_${idx}` },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/sendMessage')) {
      noticeSent = true;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  });

  const env = {
    ...migrated,
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    img_url: kv,
    TG_BOT_TOKEN: '123456:token',
    TG_CHAT_ID: '-10012345',
    TG_UPLOAD_NOTICE: 'true',
  };

  const res = await mirror({
    request: postMirror({ url: 'https://origin.example/movie.mp4', storageMode: 'telegram' }),
    env,
    waitUntil(job) {
      background.push(job);
    },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data[0].size, 22 * MB);
  assert.equal(data[0].telegramChunked, true);
  assert.equal(data[0].totalChunks, 2);
  assert.deepEqual(uploadedChunkSizes, [18 * MB, 4 * MB]);

  const kvKey = data[0].src.replace(/^\/file\//, '');
  const stored = kv.entries.get(kvKey);
  assert.ok(stored, 'chunked record written to KV');
  assert.equal(stored.metadata.telegramChunked, true);
  assert.equal(stored.metadata.telegramChunks, undefined, 'telegramChunks omitted from compact KV metadata');
  assert.ok(new TextEncoder().encode(JSON.stringify(stored.metadata)).byteLength < 1024);
  const fullValue = JSON.parse(stored.value);
  assert.equal(fullValue.telegramChunks.length, 2);
  assert.equal(fullValue.telegramChunks[0].fileId, 'TG_CHUNK_FILE_1');
  assert.equal(fullValue.telegramChunks[1].size, 4 * MB);

  await Promise.all(background);
  assert.equal(noticeSent, true);

  // 2. Rollback test: chunk 2 fails with 400 -> chunk 1 message (id 701) is deleted via Telegram API
  let remaining2 = 22;
  let chunkCall = 0;
  const deletedMessageIds = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = String(url);
    if (target.startsWith('https://origin.example/')) {
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (remaining2-- > 0) controller.enqueue(new Uint8Array(MB));
            else controller.close();
          },
        }),
        { headers: { 'Content-Length': String(22 * MB), 'Content-Type': 'application/octet-stream' } }
      );
    }
    if (target.includes('/sendDocument')) {
      chunkCall += 1;
      if (chunkCall === 1) {
        return new Response(JSON.stringify({
          ok: true,
          result: { message_id: 701, document: { file_id: 'TG_ORPHAN_1' } },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: false, description: 'Bad Request: file error' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (target.includes('/deleteMessage')) {
      const payload = JSON.parse(init.body);
      if (Array.isArray(payload.message_ids)) deletedMessageIds.push(...payload.message_ids);
      else if (payload.message_id) deletedMessageIds.push(payload.message_id);
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected rollback fetch: ${target}`);
  });

  const failRes = await mirror({
    request: postMirror({ url: 'https://origin.example/fail.bin', storageMode: 'telegram' }),
    env,
  });
  assert.equal(failRes.status, 500);
  assert.deepEqual(deletedMessageIds, [701]);
});

test('URL probe advertises 2GB Telegram and 10GB R2 Range-chunked mode when Accept-Ranges: bytes is supported', async (t) => {
  const kv = makeKv();
  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    img_url: kv,
    TG_BOT_TOKEN: '123456:token',
    TG_CHAT_ID: '-10012345',
    R2_BUCKET: { put: async () => {} },
  };

  env.DB = { prepare() { throw Error('probe must use binding capabilities only'); } };

  // 1. 1.5GB file with Accept-Ranges: bytes -> eligible for 2GB Telegram Range-chunked (86 x 18MB)
  const size15G = Math.floor(1.5 * GB);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 200,
    headers: {
      'Content-Length': String(size15G),
      'Accept-Ranges': 'bytes',
      ETag: '"etag-15g"',
      'Content-Type': 'video/x-matroska',
    },
  }));

  const tgRes = await mirror({
    request: postMirror({
      action: 'probe',
      url: 'https://cdn.example/movie-4k.mkv',
      storageMode: 'telegram',
    }),
    env,
  });
  assert.equal(tgRes.status, 200);
  const tgProbe = await tgRes.json();
  assert.equal(tgProbe.ok, true);
  assert.equal(tgProbe.exceedsLimit, false);
  assert.equal(tgProbe.rangeChunked, true);
  assert.equal(tgProbe.telegramChunked, true);
  assert.equal(tgProbe.chunkSize, 18 * MB);
  assert.equal(tgProbe.totalChunks, Math.ceil(size15G / (18 * MB)));
  assert.equal(tgProbe.validator, '"etag-15g"');
  assert.equal(tgProbe.maxBytes, 2 * GB);

  const kvOnly = await (await mirror({
    request: postMirror({ action: 'probe', url: 'https://cdn.example/movie-4k.mkv', storageMode: 'telegram' }),
    env: { ...env, DB: undefined },
  })).json();
  assert.equal(kvOnly.rangeChunked, false);
  assert.equal(kvOnly.exceedsLimit, true);
  assert.equal(kvOnly.maxBytes, 180 * MB, 'KV can still hold a single-request virtual manifest, not a D1 task');

  // 2. 2.5GB file -> exceeds 2GB Telegram limit, but succeeds for R2 Range-chunked (52 x 50MB)
  const size25G = Math.floor(2.5 * GB);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 200,
    headers: {
      'Content-Length': String(size25G),
      ETag: '"huge-v1"',
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/octet-stream',
    },
  }));

  const tgOver = await (await mirror({
    request: postMirror({ action: 'probe', url: 'https://cdn.example/huge.iso', storageMode: 'telegram' }),
    env,
  })).json();
  assert.equal(tgOver.exceedsLimit, true);

  const r2Ok = await (await mirror({
    request: postMirror({ action: 'probe', url: 'https://cdn.example/huge.iso', storageMode: 'r2' }),
    env,
  })).json();
  assert.equal(r2Ok.exceedsLimit, false);
  assert.equal(r2Ok.rangeChunked, true);
  assert.equal(r2Ok.chunkSize, 50 * MB);
  assert.equal(r2Ok.totalChunks, Math.ceil(size25G / (50 * MB)));
});

test('GitHub Contents rejects >20 MiB at direct, init and URL admission; Releases retains 40 MiB', async t => {
  const env = { img_url: makeKv(), BASIC_USER: 'test', BASIC_PASS: 'test',
    GITHUB_TOKEN: 'fixture', GITHUB_REPO: 'fixture/data', GITHUB_MODE: 'contents' };
  const size = 20 * MB + 1;
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    fetched.push(init.method);
    return new Response(null, { headers: { 'Content-Length': String(size) } });
  });
  const form = new FormData();
  form.set('storageMode', 'github');
  form.set('file', new Blob([new Uint8Array(size)]), 'over.bin');
  const direct = await directUpload({
    env, request: new Request('https://example.test/upload', { method: 'POST', headers: AUTH, body: form }),
  });
  assert.equal(direct.status, 413);
  const staged = await initChunks({ env, request: postMirror({
    fileName: 'over.bin', fileSize: size, totalChunks: 2, storageMode: 'github', uploadProtocol: 2,
  }) });
  assert.equal(staged.status, 413);
  assert.equal((await staged.json()).code, 'GITHUB_FILE_TOO_LARGE');
  assert.equal(env.img_url.entries.size, 0, 'no task is created for an inadmissible size');
  const probe = async () => (await mirror({ env, request: postMirror({
    action: 'probe', url: 'https://cdn.example/over.bin', storageMode: 'github',
  }) })).json();
  const contents = await probe();
  assert.equal(contents.maxBytes, 20 * MB);
  assert.equal(contents.exceedsLimit, true);
  env.GITHUB_MODE = 'releases';
  const releases = await probe();
  assert.equal(releases.maxBytes, 40 * MB);
  assert.equal(releases.exceedsLimit, false);
  assert.deepEqual(fetched, ['HEAD', 'HEAD'], 'no GitHub calls or body reads are needed');
});

test('R2 streaming Range idle clock pauses under consumer backpressure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  let cancelled = 0;
  const origin = new ReadableStream({
    pull(controller) { if (++reads === 1) controller.enqueue(new Uint8Array([7])); else controller.close(); },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  await withRangeReadTimeout(origin, async body => {
    t.mock.timers.tick(120_000);
    assert.equal(reads, 0);
    const reader = body.getReader();
    assert.deepEqual((await reader.read()).value, new Uint8Array([7]));
    t.mock.timers.tick(120_000);
    assert.equal(reads, 1);
    assert.ok((await reader.read()).done);
  });
  assert.equal(cancelled, 0);
});

test('Telegram Range-chunked multi-request URL transfer E2E: init -> url-chunk -> idempotent reuse -> shared 429 cooldown -> complete', async (t) => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv();
  const env = {
    ...migrated,
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    img_url: kv,
    TG_BOT_TOKEN: '123456:token',
    TG_CHAT_ID: '-100777888',
  };
  await clearTelegramCooldown(env);
  t.after(async () => { await clearTelegramCooldown(env); });

  // 通道对发送做 3.2s 间隔节流；测试里推进虚拟时钟，避免真的 sleep。
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const advance = (ms) => { clock += ms; };

  const fileSize = 5 * MB;
  const chunkSize = 2 * MB; // 2MB + 2MB + 1MB = 3 chunks
  const totalChunks = 3;
  const source = { url: 'https://origin.example/archive.tar', validator: '"v-tar"' };

  const postJson = (path, payload, extraHeaders = {}) => new Request(`https://example.test/api/chunked-upload/${path}`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(payload),
  });

  // 1. Initialize Telegram chunked upload task
  const initRes = await initChunks({
    request: postJson('init', {
      fileName: 'archive.tar',
      fileSize,
      fileType: 'application/x-tar',
      totalChunks,
      chunkSize,
      storageMode: 'telegram',
      fileId: '11223344556677889900aabbccddeeff',
      uploadProtocol: 2,
      rangeSource: source,
    }),
    env,
  });
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();
  assert.equal(initData.telegramChunked, true);
  const uploadId = initData.uploadId;

  // 分片发送协议 v2：每个分片先向 prepare 申请发送许可（X-Upload-Permit），
  // 再带着票据调用 url-chunk；prepare 同时承担冷却与通道串行化。
  const preparePart = async (chunkIndex, size) => {
    const res = await prepareChunk({
      request: postJson('prepare', { uploadId, chunkIndex, size, attemptId: crypto.randomUUID() }),
      env,
    });
    return { status: res.status, body: await res.json() };
  };
  const prepareSend = async (chunkIndex, size) => {
    for (let i = 0; i < 5; i += 1) {
      const attempt = await preparePart(chunkIndex, size);
      if (attempt.body.state === 'send') return attempt;
      if (attempt.body.state === 'wait' && attempt.body.reason === 'channel') {
        advance(4000);
        continue;
      }
      return attempt;
    }
    throw new Error(`prepare 始终未下发发送许可（chunk ${chunkIndex}）`);
  };
  const chunkWithPermit = (chunkIndex, ticket) => urlChunk({
    request: postJson('url-chunk', {
      uploadId, chunkIndex, url: 'https://origin.example/archive.tar', validator: '"v-tar"',
    }, { 'X-Upload-Permit': ticket }),
    env,
  });

  let remoteFetchCount = 0;
  let tgSendCount = 0;
  let failNextTgWith429 = false;
  let originValidator = source.validator;
  const seenRanges = [];

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = String(url);
    if (target.startsWith('https://origin.example/')) {
      remoteFetchCount += 1;
      const range = init.headers?.Range || '';
      seenRanges.push(range);
      const m = range.match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(m, `expected Range header, got ${range}`);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const len = end - start + 1;
      assert.equal(init.headers?.['If-Range'], '"v-tar"');
      return new Response(new Uint8Array(len).fill(start & 0xff), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Content-Length': String(len),
          ETag: originValidator,
        },
      });
    }
    if (target.includes('/sendDocument')) {
      tgSendCount += 1;
      // 真实 fetch 会把请求体（FixedLengthStream）读干；替身必须同样消费，
      // 否则 pipeTo 永远等不到完成。
      const sentBytes = init.body ? (await new Response(init.body).arrayBuffer()).byteLength : 0;
      assert.ok(sentBytes > 0, 'sendDocument 必须收到分片正文');
      if (failNextTgWith429) {
        failNextTgWith429 = false;
        return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 9 } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 800 + tgSendCount,
          document: { file_id: `TG_RANGE_FILE_${tgSendCount}` },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  });

  // 2. Transfer chunk 0 through prepare -> url-chunk
  const permit0 = await prepareSend(0, 2 * MB);
  assert.equal(permit0.status, 200);
  assert.equal(permit0.body.state, 'send');
  assert.ok(permit0.body.ticket, 'prepare 必须下发发送票据');
  const c0Res = await chunkWithPermit(0, permit0.body.ticket);
  assert.equal(c0Res.status, 200);
  const c0 = await c0Res.json();
  assert.equal(c0.success, true);
  assert.equal(c0.chunkIndex, 0);
  assert.equal(c0.size, 2 * MB);
  assert.equal(remoteFetchCount, 1);
  assert.equal(tgSendCount, 1);

  // 3. Re-requesting chunk 0 is answered by prepare as `confirmed` with 0 remote
  //    fetches and 0 Telegram calls (v2 协议里幂等复用发生在 prepare 阶段)
  const permit0Again = await preparePart(0, 2 * MB);
  assert.equal(permit0Again.status, 200);
  assert.equal(permit0Again.body.state, 'confirmed');
  assert.equal(permit0Again.body.etag, c0.etag);
  assert.equal(remoteFetchCount, 1);
  assert.equal(tgSendCount, 1);

  // A changed request binding cannot reuse an existing part.
  const rebound = await urlChunk({
    request: postJson('url-chunk', { uploadId, chunkIndex: 0, ...source, validator: '"different"' }),
    env,
  });
  assert.equal((await rebound.json()).code, 'SOURCE_CHANGED');
  assert.equal(remoteFetchCount, 1);

  // Even an origin returning 206 is rejected if its validator has changed.
  // Telegram 路径必须先拿到发送许可才会去取源站，因此这里先 prepare 再发。
  originValidator = '"different"';
  const permitChanged = await prepareSend(1, 2 * MB);
  assert.equal(permitChanged.body.state, 'send');
  const changed = await chunkWithPermit(1, permitChanged.body.ticket);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).code, 'SOURCE_CHANGED');
  assert.equal(tgSendCount, 1);
  originValidator = source.validator;

  // 4. Chunk 1 hits Telegram 429 -> records the shared cooldown -> the next prepare
  //    reports `wait/cooldown` BEFORE any origin fetch happens.
  failNextTgWith429 = true;
  const permit1 = await prepareSend(1, 2 * MB);
  assert.equal(permit1.body.state, 'send');
  const c1RateLimited = await chunkWithPermit(1, permit1.body.ticket);
  assert.equal(c1RateLimited.status, 429);
  assert.equal(remoteFetchCount, 3);

  const permit1Wait = await preparePart(1, 2 * MB);
  assert.equal(permit1Wait.status, 200);
  assert.equal(permit1Wait.body.state, 'wait');
  assert.equal(permit1Wait.body.reason, 'cooldown');
  assert.equal(remoteFetchCount, 3, 'shared 429 cooldown must short-circuit BEFORE remote origin fetch');

  // 5. Clear cooldown and finish chunks 1 & 2, then complete zero-copy manifest.
  //    429 是分片链路直接用 SQL 落的冷却行（不经过进程内缓存），
  //    所以清理时必须显式给出 chatId，否则只会清缓存不会清库。
  await clearTelegramCooldown(env, env.TG_CHAT_ID);
  const permit1b = await prepareSend(1, 2 * MB);
  assert.equal(permit1b.body.state, 'send');
  const c1 = await (await chunkWithPermit(1, permit1b.body.ticket)).json();
  const permit2 = await prepareSend(2, 1 * MB);
  assert.equal(permit2.body.state, 'send');
  const c2 = await (await chunkWithPermit(2, permit2.body.ticket)).json();
  assert.equal(c1.success, true);
  assert.equal(c2.success, true);
  assert.equal(c2.size, 1 * MB);

  const completeRes = await completeChunks({
    request: postJson('complete', {
      uploadId,
      parts: [
        { partNumber: c0.partNumber, etag: c0.etag, size: c0.size },
        { partNumber: c1.partNumber, etag: c1.etag, size: c1.size },
        { partNumber: c2.partNumber, etag: c2.etag, size: c2.size },
      ],
    }),
    env,
  });
  assert.equal(completeRes.status, 200);
  const completed = await completeRes.json();
  assert.match(completed.src, /^\/file\/telegram:tg_/);
  assert.equal(completed.fileSize, fileSize);
  assert.equal(seenRanges[0], `bytes=0-${2 * MB - 1}`);
  assert.equal(seenRanges.at(-1), `bytes=${4 * MB}-${5 * MB - 1}`);
});

test('R2 Range-chunked url-chunk streams parts and rejects ignored Range (200) or changed source (Content-Range mismatch)', async (t) => {
  const kv = makeKv();
  const uploadedParts = [];
  let completedParts = null;
  const receipt = new Map();
  let failReceipt = true;
  let completedCount = 0;
  const source = { url: 'https://origin.example/backup.bin', validator: '"backup-v1"' };

  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    img_url: kv,
    R2_BUCKET: {
      async put(key, value, opts) {
        if (opts?.onlyIf?.etagDoesNotMatch === '*') {
          if (receipt.has(key)) return null;
        } else if (failReceipt) throw new Error('Simulated durable receipt failure');
        receipt.set(key, value);
        return { key, etag: 'receipt-etag' };
      },
      async get(key) { return receipt.has(key) ? { json: () => JSON.parse(receipt.get(key)) } : null; },
      async createMultipartUpload(key) {
        return { uploadId: 'r2-mp-url-1', key };
      },
      resumeMultipartUpload() {
        return {
          async uploadPart(partNumber, data) {
            // 流式路径传进来的是 ReadableStream；替身必须读干，否则 pipeTo 挂住。
            const bytes = typeof data?.getReader === 'function'
              ? await new Response(data).arrayBuffer()
              : data;
            const len = bytes?.byteLength ?? 0;
            uploadedParts.push({ partNumber, len });
            return { partNumber, etag: `r2-etag-${partNumber}` };
          },
          async complete(parts) {
            completedCount++;
            completedParts = parts;
          },
          async abort() {},
        };
      },
      async head(key) {
        return completedCount ? { key, size: 7 * MB, etag: 'complete-etag' } : null;
      },
    },
  };

  const postJson = (path, payload) => new Request(`https://example.test/api/chunked-upload/${path}`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const fileSize = 7 * MB;
  const chunkSize = 5 * MB; // 5MB + 2MB
  const initData = await (await initChunks({
    request: postJson('init', {
      fileName: 'backup.bin',
      fileSize,
      fileType: 'application/octet-stream',
      totalChunks: 2,
      chunkSize,
      storageMode: 'r2',
      uploadProtocol: 2,
      rangeSource: source,
    }),
    env,
  })).json();
  const uploadId = initData.uploadId;

  // 1. Origin ignores Range and returns 200 -> 422 RANGE_NOT_SUPPORTED
  t.mock.method(globalThis, 'fetch', async () => new Response('full-body', { status: 200 }));
  const ignoredRes = await urlChunk({
    request: postJson('url-chunk', { uploadId, chunkIndex: 0, ...source }),
    env,
  });
  assert.equal(ignoredRes.status, 422);
  assert.equal((await ignoredRes.json()).code, 'RANGE_NOT_SUPPORTED');

  // 2. Origin returns mismatched Content-Range total -> 409 SOURCE_CHANGED
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(5 * MB), {
    status: 206,
    headers: { ETag: source.validator, 'Content-Range': `bytes 0-${5 * MB - 1}/${9 * MB}` },
  }));
  const changedRes = await urlChunk({
    request: postJson('url-chunk', { uploadId, chunkIndex: 0, ...source }),
    env,
  });
  assert.equal(changedRes.status, 409);
  assert.equal((await changedRes.json()).code, 'SOURCE_CHANGED');

  // A valid 206 that stops sending must release the source, return no receipt
  // and keep the same part retryable. Drive only the source clock; no real delay.
  let cancelled = 0;
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull() { started(); },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 }), { status: 206, headers: {
    ETag: source.validator, 'Content-Range': `bytes 0-${5 * MB - 1}/${fileSize}`,
  } }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = urlChunk({ request: postJson('url-chunk', { uploadId, chunkIndex: 0, ...source }), env });
  await reading;
  t.mock.timers.tick(40_000);
  const failure = await stalled;
  t.mock.timers.reset();
  assert.equal(failure.status, 408);
  assert.deepEqual(await failure.json(), { error: '源站分片读取超时', code: 'RANGE_READ_TIMEOUT', retryable: true, timedOut: true });
  assert.equal(cancelled, 1);
  assert.equal(uploadedParts.length, 0);
  assert.ok(await kv.get(`upload:${uploadId}`));

  // 3. Valid 206 responses complete both R2 parts and finalize multipart
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const [, s, e] = init.headers.Range.match(/^bytes=(\d+)-(\d+)$/);
    const start = Number(s);
    const end = Number(e);
    return new Response(new Uint8Array(end - start + 1), {
      status: 206,
      headers: { ETag: source.validator, 'Content-Range': `bytes ${start}-${end}/${fileSize}` },
    });
  });

  const p0 = await (await urlChunk({
    request: postJson('url-chunk', { uploadId, chunkIndex: 0, ...source }),
    env,
  })).json();
  const p1 = await (await urlChunk({
    request: postJson('url-chunk', { uploadId, chunkIndex: 1, ...source }),
    env,
  })).json();
  assert.equal(p0.success, true);
  assert.equal(p1.success, true);

  const complete = () => completeChunks({
    request: postJson('complete', {
      uploadId,
      parts: [
        { partNumber: p0.partNumber, etag: p0.etag },
        { partNumber: p1.partNumber, etag: p1.etag },
      ],
    }),
    env,
  });
  assert.equal((await complete()).status, 503);
  assert.ok(await kv.get(`upload:${uploadId}`));
  failReceipt = false;
  const compRes = await complete();
  assert.equal(compRes.status, 200);
  const completed = await compRes.json();
  await kv.delete(`upload-done:${uploadId}`);
  assert.deepEqual(await (await complete()).json(), completed);
  assert.equal(completedCount, 1);
  assert.deepEqual(uploadedParts, [
    { partNumber: 1, len: 5 * MB },
    { partNumber: 2, len: 2 * MB },
  ]);
  assert.equal(completedParts.length, 2);
});


test('URL mirror does not replay a buffered provider write without a receipt', async (t) => {
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (rawUrl, init) => {
    const { hostname } = new URL(rawUrl);
    if (hostname === 'source.example') return new Response('synthetic bytes', {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '15' },
    });
    assert.equal(hostname, 'dav.example');
    if (init.method === 'MKCOL') return new Response(null, { status: 201 });
    assert.equal(init.method, 'PUT');
    writes++;
    throw new Error('provider response lost: private upstream detail');
  });
  const env = { BASIC_USER: 'test', BASIC_PASS: 'test', img_url: makeKv(),
    WEBDAV_BASE_URL: 'https://dav.example/', WEBDAV_USERNAME: 'test', WEBDAV_PASSWORD: 'test' };
  const reply = await mirror({ request: postMirror({ url: 'https://source.example/file.bin', storageMode: 'webdav' }), env });
  assert.equal(reply.status, 500);
  const body = await reply.json();
  assert.equal(writes, 1);
  assert.equal(body.code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal(body.retryable, undefined);
  assert.doesNotMatch(body.error, /private upstream detail/);
});

test('S3 mirror preserves fragmented unknown-length bytes and submits one fixed, signed PUT', async t => {
  const env = { BASIC_USER: 'test', BASIC_PASS: 'test', img_url: makeKv(),
    S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'fixture-id', S3_SECRET_ACCESS_KEY: 'fixture-secret' };
  const expected = Uint8Array.from({length:131073}, (_, i) => (i * 17 ^ (i >>> 10)) & 255);
  const sha = createHash('sha256').update(expected).digest('hex');
  const shape = [511, 8192, 1, 32000]; let puts;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (new URL(url).hostname === 'origin.example') {
      let off = 0, i = 0;
      return new Response(new ReadableStream({pull(c) {
        if (off === expected.byteLength) return c.close();
        const next = Math.min(expected.byteLength, off + shape[i++ % shape.length]);
        c.enqueue(expected.subarray(off, next)); off = next;
      }}));
    }
    assert.equal(new URL(url).hostname, 's3.example');
    assert.equal(init.method, 'PUT');
    assert.ok(init.body instanceof ArrayBuffer);
    assert.notEqual(init.body.resizable, true);
    assert.deepEqual(new Uint8Array(init.body), expected);
    assert.equal(init.headers['content-length'], String(expected.byteLength));
    assert.equal(init.headers['x-amz-content-sha256'], sha);
    assert.match(init.headers.Authorization, /^AWS4-HMAC-SHA256 /);
    ++puts;
    return new Response(null, {status:puts === 1 ? 503 : 200, headers:{'x-amz-version-id':'fixture-v1'}});
  });
  puts = 0;
  const result = () => mirror({request:postMirror({url:'https://origin.example/file.bin', storageMode:'s3'}),env});
  const unknown = await result();
  assert.equal(unknown.status, 500); assert.equal((await unknown.json()).code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal(puts, 1); assert.equal([...env.img_url.entries.keys()].filter(k=>k.startsWith('s3:')).length, 0);
  const success = await result(); assert.equal(success.status, 200);
  const [file] = await success.json();
  assert.equal(puts, 2); assert.equal(file.size, expected.length);
  const metadata = env.img_url.entries.get(decodeURIComponent(file.src.slice('/file/'.length))).metadata;
  assert.equal(metadata.fileSize, expected.length); assert.equal(metadata.s3VersionId, 'fixture-v1');
});

test('S3 unknown-length buffer bounds explicit prefix copies and never keeps a mutable source view', async t => {
  // The same view is changed before each yield, so retaining source chunks until EOF would corrupt the result.
  const chunk = new Uint8Array(4096), count = 16, cap = count * chunk.length;
  const expected = Uint8Array.from({length: cap}, (_, i) => Math.floor(i / chunk.length));
  async function* chunks() {
    for (let i = 0; i < count; i++) { chunk.fill(i); yield chunk; }
  }
  const set = Uint8Array.prototype.set;
  let prefix = 0;
  t.mock.method(Uint8Array.prototype, 'set', function (value, offset) {
    if (value !== chunk) prefix += value.byteLength;
    return set.call(this, value, offset);
  });
  const growable = typeof ArrayBuffer.prototype.resize === 'function' && typeof ArrayBuffer.prototype.transferToFixedLength === 'function';
  for (const growInPlace of [false, true]) {
    prefix = 0;
    const result = await bufferRemoteFile(chunks(), cap, null, { growInPlace });
    assert.ok(result instanceof ArrayBuffer);
    assert.notEqual(result.resizable, true);
    assert.equal(result.byteLength, cap);
    assert.deepEqual(new Uint8Array(result), expected);
    if (growInPlace && growable) assert.ok(prefix <= chunk.byteLength, 'no repeated copies of the accumulated prefix');
  }
});

test('S3 buffer stays fixed for small fragmented files and tolerates refused native growth', async t => {
  const chunks = [Uint8Array.of(7), Uint8Array.of(11, 13), Uint8Array.of(17), Uint8Array.of(19, 23, 29, 31)];
  const growable = typeof ArrayBuffer.prototype.resize === 'function' && typeof ArrayBuffer.prototype.transferToFixedLength === 'function';
  let refusals = 0;
  if (growable) t.mock.method(ArrayBuffer.prototype, 'resize', () => { refusals++; throw new RangeError('fixture'); });
  for (const cap of [MB, 8]) {
    const result = await bufferRemoteFile(chunks, cap, null, { growInPlace: true });
    assert.notEqual(result.resizable, true);
    assert.deepEqual([...new Uint8Array(result)], [7, 11, 13, 17, 19, 23, 29, 31]);
    assert.equal(refusals, cap === 8 && growable ? 1 : 0);
  }
});

test('WebDAV URL mirror grows only unknown-length input, then PUTs exact fixed bytes and publishes its receipt', async t => {
  const env = {
    BASIC_USER: 'test', BASIC_PASS: 'test', img_url: makeKv(),
    WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'test', WEBDAV_PASSWORD: 'test',
  };
  const bytes = Buffer.alloc(5 * MB + 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 ^ (i >>> 13)) & 255;
  const digest = input => createHash('sha256').update(input).digest('hex');
  const expected = digest(bytes);
  const transfers = [];
  const transfer = ArrayBuffer.prototype.transferToFixedLength;
  const nativeGrowth = typeof ArrayBuffer.prototype.resize === 'function' && typeof transfer === 'function';
  if (nativeGrowth) t.mock.method(ArrayBuffer.prototype, 'transferToFixedLength', function (length) {
    if (this.resizable) transfers.push(length);
    return transfer.call(this, length);
  });
  let declared, puts = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'source.example') {
      let offset = 0;
      const headers = { 'Content-Type': 'application/x-webdav-fixture' };
      if (declared) headers['Content-Length'] = String(bytes.length);
      return new Response(new ReadableStream({ pull(controller) {
        if (offset === bytes.length) return controller.close();
        const end = Math.min(bytes.length, offset + 64 * 1024);
        controller.enqueue(bytes.subarray(offset, end)); offset = end;
      } }), { headers });
    }
    assert.equal(url.hostname, 'dav.example');
    assert.equal(init.headers.Authorization, AUTH.Authorization);
    if (init.method === 'MKCOL') {
      assert.equal(url.pathname, '/folder');
      return new Response(null, { status: 201 });
    }
    assert.equal(init.method, 'PUT'); puts++;
    assert.match(url.pathname, /^\/folder\/wd_[^/]+\.bin$/);
    assert.ok(init.body instanceof ArrayBuffer);
    assert.notEqual(init.body.resizable, true);
    assert.equal(init.body.byteLength, bytes.length);
    assert.equal(init.headers['Content-Length'], String(bytes.length));
    assert.equal(init.headers['Content-Type'], 'application/x-webdav-fixture');
    assert.equal(digest(new Uint8Array(init.body)), expected);
    return new Response(null, { status: 201, headers: { ETag: '"dav-receipt"' } });
  });
  for (declared of [true, false]) {
    const response = await mirror({ env, request: postMirror({
      url: 'https://source.example/file.bin', storageMode: 'webdav', folderPath: 'folder',
    }) });
    assert.equal(response.status, 200);
    const [item] = await response.json();
    assert.equal(item.size, bytes.length);
    const key = item.src.slice('/file/'.length);
    const { metadata } = env.img_url.entries.get(key);
    assert.equal(metadata.fileSize, bytes.length);
    assert.equal(metadata.webdavPath, 'folder/' + key.slice('webdav:'.length));
    assert.equal(metadata.webdavEtag, '"dav-receipt"');
    assert.deepEqual(transfers, !declared && nativeGrowth ? [bytes.length] : []);
  }
  assert.equal(puts, 2);
});

test('known R2 URL source can fill one backing and only hands it off after EOF', async t => {
  // The stock workerd capability gate is absent from Node. Native Node BYOB
  // still exercises the transferable-buffer semantics and end-to-end wiring.
  const proto = globalThis.ReadableStreamBYOBReader.prototype;
  const existing = Object.getOwnPropertyDescriptor(proto, 'readAtLeast');
  Object.defineProperty(proto, 'readAtLeast', { configurable: true, value: function () {} });
  t.after(() => {
    if (existing) Object.defineProperty(proto, 'readAtLeast', existing);
    else delete proto.readAtLeast;
  });
  const attempts = [
    { name: 'exact', reads: [[10, 11], [12], [13]], expected: [10, 11, 12, 13] },
    { name: 'short', reads: [[10, 11], [12]], error: /实际大小/ },
    { name: 'over', reads: [[10, 11], [12, 13], [14]], error: /实际大小/ },
  ];
  for (const { name, reads, expected, error } of attempts) {
    const phases = [], wholeBody = {};
    let at = 0;
    const stream = new ReadableStream({ type: "bytes", pull(c) {
      if (at < reads.length) c.enqueue(Uint8Array.from(reads[at++]));
      if (at < reads.length) return;
      c.close();
    } });
    const chunks = readRemoteChunks({ body: stream }, { totalBytes: 4, maxBytes: 8, guestLimit: 8,
      signal: AbortSignal.timeout(500), withinIdleLimit: op => op(), wholeBody,
      onProgress: n => phases.push(['progress', n]),
      onEnd: n => { assert.equal(wholeBody.bytes, undefined, name); phases.push(['end', n]); },
    });
    const collect = async () => { const yielded = []; for await (const part of chunks) yielded.push(part); return yielded; };
    if (error) {
      await assert.rejects(collect(), error, name);
      assert.equal(wholeBody.bytes, undefined, name);
      assert.ok(!phases.some(([phase]) => phase === 'end'), name);
    } else {
      assert.deepEqual(await collect(), []);
      assert.deepEqual([...wholeBody.bytes], expected);
      assert.deepEqual(phases, [['progress', 2], ['progress', 3], ['progress', 4], ['end', 4]]);
    }
  }
  const wholeBody = {};
  const body = new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(1, 2)); c.close(); } });
  const chunks = readRemoteChunks({ body }, { totalBytes: 2, maxBytes: 4, guestLimit: 4, wholeBody,
    signal: new AbortController().signal, withinIdleLimit: op => op(), onProgress() {}, onEnd() {},
  });
  const original = [];
  for await (const part of chunks) original.push(...part);
  assert.deepEqual(original, [1, 2]);
  assert.equal(wholeBody.bytes, undefined);
});

test('known sequential WebDAV URL mirror passes direct native bytes to the replayable PUT', async t => {
  const proto = globalThis.ReadableStreamBYOBReader.prototype;
  const capability = Object.getOwnPropertyDescriptor(proto, 'readAtLeast');
  Object.defineProperty(proto, 'readAtLeast', { configurable: true, value() {} });
  t.after(() => {
    if (capability) Object.defineProperty(proto, 'readAtLeast', capability);
    else delete proto.readAtLeast;
  });
  const env = {
    BASIC_USER: 'test', BASIC_PASS: 'test', img_url: makeKv(),
    WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'test', WEBDAV_PASSWORD: 'test',
  };
  let scenario, readers = [], bodies = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'source.example') {
      const values = [[10, 11], [12], ...(scenario === 'short' ? [] : [[13]])];
      const source = new ReadableStream({ type: 'bytes', pull(controller) {
        controller.enqueue(Uint8Array.from(values.shift()));
        if (!values.length) controller.close();
      } });
      const getReader = source.getReader.bind(source);
      source.getReader = options => { readers.push(options?.mode || 'default'); return getReader(options); };
      const headers = { 'Content-Type': 'application/x-webdav-fixture' };
      if (scenario !== 'unknown') headers['Content-Length'] = '4';
      if (scenario === 'range') headers['Accept-Ranges'] = 'bytes';
      return new Response(source, { headers });
    }
    assert.equal(url.hostname, 'dav.example');
    if (init.method === 'MKCOL') return new Response(null, { status: 201 });
    assert.equal(init.method, 'PUT');
    assert.equal(init.headers['Content-Type'], 'application/x-webdav-fixture');
    assert.equal(init.headers['Content-Length'], '4');
    assert.ok(init.body instanceof ArrayBuffer);
    assert.notEqual(init.body.resizable, true);
    assert.deepEqual([...new Uint8Array(init.body)], [10, 11, 12, 13]);
    bodies.push(init.body);
    return new Response(null, { status: 201 });
  });
  for (scenario of ['known', 'short', 'range', 'unknown']) {
    readers = [];
    bodies = [];
    const response = await mirror({ env, request: postMirror({
      url: 'https://source.example/file.bin', storageMode: 'webdav', folderPath: 'folder',
    }) });
    assert.equal(response.status, scenario === 'short' ? 502 : 200);
    assert.deepEqual(readers, [scenario === 'known' || scenario === 'short' ? 'byob' : 'default']);
    assert.equal(bodies.length, scenario === 'short' ? 0 : 1);
  }
});
