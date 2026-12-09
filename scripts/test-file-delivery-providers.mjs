import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest } from '../functions/file/[[path]].js';

// Exercise the public entry and the real adapter. Only KV and the provider's
// network transport are synthetic. R2 and Telegram have dedicated range suites.
const file = 'report.txt';
const bytes = '0123456789';
const updatedAt = Date.UTC(2025, 1, 3);
const cases = [
  {
    store: 's3', key: 's3:' + file, fields: { s3Key: file },
    env: { S3_ENDPOINT: 'https://s3.test', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'local', S3_SECRET_ACCESS_KEY: 'local' },
    objectUrl: 'https://s3.test/fixture/' + file,
  },
  {
    store: 'discord', key: 'discord:' + file,
    fields: { discordChannelId: '10', discordMessageId: '20' }, env: { DISCORD_BOT_TOKEN: 'fixture' },
    metadataUrl: 'https://discord.com/api/v10/channels/10/messages/20',
    objectUrl: 'https://attachments.test/' + file,
  },
  {
    store: 'huggingface', key: 'hf:' + file, fields: { hfPath: file }, env: { HF_REPO: 'local/fixture' },
    objectUrl: 'https://huggingface.co/datasets/local/fixture/resolve/main/' + file,
  },
  {
    store: 'webdav', key: 'webdav:' + file, fields: { webdavPath: file },
    env: { WEBDAV_BASE_URL: 'https://dav.test/files', WEBDAV_BEARER_TOKEN: 'fixture' },
    objectUrl: 'https://dav.test/files/' + file,
  },
  {
    store: 'github', key: 'github:' + file, fields: { githubPath: file, githubMode: 'contents' },
    env: { GITHUB_API_BASE: 'https://git.test', GITHUB_REPO: 'local/fixture', GITHUB_TOKEN: 'fixture' },
    objectUrl: 'https://git.test/repos/local/fixture/contents/' + file,
  },
];

for (const c of cases) {
  test(c.store + ': public route serves named bytes, metadata, and a bounded Range', async t => {
    const metadata = { storageType: c.store, fileName: file, fileSize: bytes.length, updatedAt, ...c.fields };
    const env = { ...c.env, img_url: {
      async getWithMetadata(key) { return key === c.key ? { value: '', metadata } : { value: null, metadata: null }; },
    } };
    const serve = (method = 'GET', headers = {}, query = '') => onRequest({
      request: new Request('https://vault.test/file/' + c.key + query, { method, headers }),
      params: { path: c.key }, env,
    });

    const reads = [];
    const fetchMock = t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
      const req = new Request(input, init);
      if (c.metadataUrl && req.url === c.metadataUrl) {
        return Response.json({ attachments: [{ url: c.objectUrl, filename: file, size: bytes.length }] });
      }
      assert.equal(req.url, c.objectUrl);
      const range = req.headers.get('Range');
      reads.push([req.method, range]);
      assert.ok(range === null || range === 'bytes=2-5');
      const body = range ? bytes.slice(2, 6) : bytes;
      return new Response(req.method === 'HEAD' ? null : body, { status: range ? 206 : 200, headers: {
        'Content-Length': String(body.length), ...(range ? { 'Content-Range': 'bytes 2-5/10' } : {}),
      } });
    });

    const full = await serve('GET', {}, '?dl=1');
    assert.equal(full.status, 200);
    assert.match(full.headers.get('Content-Disposition'), /^attachment; filename="report\.txt"/);
    assert.equal(full.headers.get('Content-Length'), '10');
    assert.equal(full.headers.get('Content-Type'), 'text/plain');
    assert.equal(full.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(full.headers.get('Last-Modified'), new Date(updatedAt).toUTCString());
    const tag = full.headers.get('ETag');
    assert.match(tag, /^"[0-9a-f]{16}"$/);
    assert.equal(await full.text(), bytes);
    assert.deepEqual(reads, [['GET', null]]);

    const partial = await serve('GET', { Range: 'bytes=2-5', 'If-Range': tag });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 2-5/10');
    assert.equal(partial.headers.get('Content-Length'), '4');
    assert.match(partial.headers.get('Content-Disposition'), /^inline;/);
    assert.equal(await partial.text(), '2345');
    assert.deepEqual(reads.at(-1), ['GET', 'bytes=2-5']);

    const head = await serve('HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('Content-Length'), '10');
    assert.equal(head.headers.get('ETag'), tag);
    // GitHub Contents provides a GET body; the outer route still strips it for HEAD.
    if (c.store !== 'github') assert.deepEqual(reads.at(-1), ['HEAD', null]);

    const before = fetchMock.mock.callCount();
    const unchanged = await serve('GET', { 'If-None-Match': tag });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body, null);
    assert.equal(unchanged.headers.get('ETag'), tag);
    assert.equal(fetchMock.mock.callCount(), before, '304 makes no provider request');
  });
}
