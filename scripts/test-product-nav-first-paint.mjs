import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function section(html, opener, closer) {
  const start = html.indexOf(opener);
  assert.notEqual(start, -1, opener);
  const end = html.indexOf(closer, start + opener.length);
  assert.notEqual(end, -1, closer);
  return html.slice(start, end);
}

test('boot-only header styles require the existing product marker and do not match promo', () => {
  const css = read('assets/css/design-system.css');
  assert.match(css, /html\[data-product-corners\] \.kv-header\s*\{\s*animation: none/);
  assert.match(css, /html\[data-product-corners\] \.kv-nav:not\(\.is-pill-interacting\) \.kv-nav__pill\s*\{\s*transition: none/);
  assert.doesNotMatch(read('promo.html'), /<html[^>]*data-product-corners/);
  for (const name of ['index', 'upload', 'admin', 'vault', 'share', 'show', 'webdav']) {
    assert.match(read(name + '.html'), /<html[^>]*data-product-corners/);
  }
});

test('upload, portal and preview navigation use inline glyphs, not the font', () => {
  const uploadDock = section(read('upload.html'), '<nav v-if="!transferRetryId" class="dock', '</nav>');
  const portalDock = section(read('index2.html'), '<nav class="dock"', '</nav>');
  const reader = section(read('preview.html'), '<header class="ql-reader-bar">', '</header>');
  for (const [markup, count] of [[uploadDock, 4], [portalDock, 6], [reader, 4]]) {
    assert.doesNotMatch(markup, /\bfa-|<i\b/);
    assert.equal([...markup.matchAll(/<svg\b[^>]*aria-hidden="true"[^>]*focusable="false"/g)].length, count);
  }
  assert.doesNotMatch(read('assets/css/index.css'), /#app:not\(\.is-booted\)\s+\.dock\s*\{/);
  assert.match(read('assets/css/index.css'), /\.dock__btn:hover \.lucide-ico\s*\{\s*transform:/);
});

test('the portal keeps all three command glyphs ready without replacing them with font markup', () => {
  const html = read('index2.html');
  for (const name of ['search', 'airdrop', 'url']) assert.match(html, new RegExp('data-omni-icon="' + name + '"'));
  assert.match(html, /\.dataset\.omniIcon !== det\.kind/);
  assert.doesNotMatch(html, /ico\.innerHTML\s*=/);
});
