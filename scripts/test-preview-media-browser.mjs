import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readMediaBlock } from '../assets/js/preview-media.js';

// Synthetic four-second red clip, no metadata from user files or ffmpeg dependency in CI.
// ffmpeg -f lavfi -i color=red:s=64x48:r=8:d=4 -threads 1 -c:v mpeg4 -g 4 -an red.avi
const avi = gunzipSync(Buffer.from('H4sIAAAAAAACAwvydHOrkmVgcAzzVPDxDA6xEGJgyEgpykksy8ywYGBg8HjByLAikQEMBDgZGBQgTAZGiAiDA5A0YMAEILMeCDAwFJcU5QAx2KyyzJRiN98AE2R1IHM4oGyQ2SCr/gMBTN4BaDpQf5oGkK0B5kPsY2SQYACbpYJpt1eon7cE0G4WKN/AICWZYRSMglEwCkbBKBgFo2AUjIJRMApGwSgYBSMKlBUUFbgg8UHjDw4MkHEFZgYWpDEGCO2ARKMD0FgDC1BhfkpuDhBl/BjB4Qoa85EC0p5+bv6ewW4hvCCxxLI0M0M9cz1DA2NIaP1gHk2Bo2AUjNQSgoWVgSE3vywTNCoLGVhm3AAsQBm3dgpDilxGBYYjvR0MrkwsbCLJQO4mYBmSDCxDDC2BhYghUGAzgwA7kNom2OgmIp2wib0ld/vHbfeP3a6Xzv2DyawDj/9yQmzaFnyg//9+FJHQBnSRcLgaytwnSYb7ojHcF4vhvnjK3ec+yMPPfZCHX/sgD7/2QR5+xwd5+B2nffhlplQYMjBBZqcEGCCzVSD3wmar8oCYE4nfgMafhMQH6V+Cpp+PEVW9AhrfiBFVvwsjqv51aOoPoPEvoel/gqbfjwlVfQIav4gJVX8LE6r+d2jqgU1zFL4QM6p+FWZU/X1o6heg8Teh6T+Cpl+PBVW9Axo/iAVVfwoLqv5zaOofoPE/QfkAmWsh5IIdAAA=', 'base64'));
const root = new URL('../', import.meta.url);
const origin = 'http://localhost:18731';
const vendor = '/assets/vendor/movi-0.4.0/';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };

test('media range reader rejects ignored, truncated and inconsistent large-file ranges', async () => {
  for (const [status, range, length] of [[200, '', 90], [206, 'bytes 0-2/90', 3],
    [206, 'bytes 5-7/100', 3], [206, 'bytes 5-7/90', 2]]) {
    const response = new Response(new Uint8Array(length), { status, headers: { 'Content-Range': range } });
    await assert.rejects(readMediaBlock(response, 5, 3, 90));
  }
  const response = new Response(Uint8Array.of(4, 5), { status: 206, headers: { 'Content-Range': 'bytes 88-89/90' } });
  assert.deepEqual(await readMediaBlock(response, 88, 3, 90), { bytes: Uint8Array.of(4, 5), size: 90 });
});

test('real narrow preview: private gate, range-only AVI decode, seek and teardown in an opaque frame', {
  skip: !process.env.KVAULT_PLAYWRIGHT_MODULE && !process.env.KVAULT_PREVIEW_BROWSER,
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  const errors = [], ranges = [], modules = [];
  const headersText = await readFile(new URL('_headers', root), 'utf8');
  const csp = headersText.split('\n/preview.html\n')[1].match(/  Content-Security-Policy: (.+)/)[1];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin: target, pathname, searchParams } = new URL(request.url());
    if (target !== origin) { errors.push('unexpected external request'); return route.abort(); }
    if (pathname.startsWith('/file/')) {
      if (searchParams.get('password') !== 'fixture') return route.fulfill({ status: 401, body: '' });
      const bytes = avi;
      const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) };
      if (request.method() === 'HEAD') return route.fulfill({ headers, body: '' });
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers().range || '');
      if (!range || +range[2] - +range[1] >= 524288) { errors.push('unbounded GET'); return route.abort(); }
      const start = +range[1], end = Math.min(bytes.length, +range[2] + 1);
      ranges.push([start, end]);
      return route.fulfill({ status: 206, headers: { ...headers, 'Content-Length': String(end - start),
        'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + bytes.length }, body: bytes.subarray(start, end) });
    }
    if (pathname !== '/preview.html' && !pathname.startsWith('/assets/')) return route.abort();
    const headers = { 'Content-Security-Policy': csp };
    if (pathname.startsWith(vendor)) {
      modules.push(pathname);
      const rule = headersText.split('\n' + pathname + '\n')[1]?.split('\n\n')[0];
      assert.match(rule || '', /^  Access-Control-Allow-Origin: \*$/m, pathname);
      assert.doesNotMatch(rule, /Access-Control-Allow-Credentials/i);
      headers['Access-Control-Allow-Origin'] = '*';
      if (request.headers().referer || request.headers().cookie) errors.push('credentials in player request');
    }
    return route.fulfill({ headers, contentType: types[extname(pathname)], body: await readFile(new URL('.' + pathname, root)) });
  });
  await page.goto(origin + '/preview.html?file=private.avi&title=private.avi');
  await page.locator('.password-gate').waitFor();
  assert.deepEqual(modules, []);
  assert.deepEqual(ranges, []);
  await page.locator('input[type=password]').fill('fixture');
  await page.locator('.password-gate button').click();
  await page.getByText('兼容播放 · 本机解码').waitFor();
  const frame = page.frames().find(f => f.url() === 'about:srcdoc');
  assert.ok(frame);
  assert.equal(await frame.evaluate(() => self.origin), 'null');
  const player = frame.locator('movi-player');
  await player.evaluate(async v => { v.muted = true; await v.play(); });
  await frame.waitForFunction(() => document.querySelector('movi-player')?.currentTime > 0.1);
  assert.equal(await player.evaluate(v => v.videoWidth), 64);
  await player.evaluate(v => { v.currentTime = 2; });
  await frame.waitForFunction(() => document.querySelector('movi-player')?.currentTime > 2.1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(ranges, [[0, avi.length]]);
  assert.deepEqual(modules, [vendor + 'element.slim.js', vendor + 'movi.wasm']);
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await page.locator('iframe').count(), 0);
  assert.deepEqual(errors, []);
});
