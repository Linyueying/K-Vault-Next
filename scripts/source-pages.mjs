// @ts-check
// Build a *source inspection* view from the actual modules loaded by the single entry.
// Never serve this flattened text to a browser: use the real index + its loader there.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(import.meta.dirname, '..');
const load = createRequire(import.meta.url);
/** Kept independent of the production allowlist: a dropped bookmark must fail CI. */
export const pageNames = ['index','admin','upload','index2','login','share','show','webdav','promo','gallery','collect','collect-admin','preview','vault','paste'].map(n => n + '.html');
// During this tranche the other twelve bookmarks are still *real HTML*.
const workspaceNames = ['index.html','admin.html','upload.html'];
const rootPath = root => root instanceof URL ? fileURLToPath(root) : resolve(root);
const escape = s => String(s).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const attrs = object => Object.entries(object || {}).filter(([,v]) => v !== false && v != null)
  .map(([k,v]) => v === '' || v === true ? ' ' + k : ' ' + k + '="' + escape(v) + '"').join('');
const script = ({src,type,defer,async,attributes={}}) => '<script' + attrs({src,type,defer,async,...attributes}) + '></script>';

/**
 * Return the effective template, ordered resource tags and DOM attributes of a named
 * logical page for static assertions. Descriptors are the product's own modules. For
 * Vault only, inspect the verified source of the separately precompiled render function.
 * @param {string} name Original root HTML name; not an arbitrary pathname.
 * @param {string|URL} [root] Candidate worktree.
 * @returns {string} Inspection markup, never an alternative browser entry point.
 */
export function readPageSource(name, root = rootDir) {
  assert.ok(pageNames.includes(name), 'unknown logical page: ' + name);
  const base = rootPath(root);
  if (!workspaceNames.includes(name)) return readFileSync(join(base,name),'utf8');
  const mod = id => load(join(base, 'assets/js/single', id + '.js'));
  const page = name.slice(0,-5);
  let view;
  {
    const res = mod('workspace-resources');
    const upload = page === 'upload';
    const id = page === 'index' ? 'home' : page;
    const local = upload ? mod('upload-assets') : res;
    const rank = mod('workspace-assets').styleRank;
    const styles = [...new Set([...res.commonStyles,...local[id+'Styles']])].sort((a,b) => rank(a)-rank(b));
    const scripts = [...new Set([...res.commonScripts,...local[id+'Scripts']])].map(src => ({src}));
    scripts.push({src:res.productCornerModule,type:'module'});
    const own = upload ? mod('upload-template').uploadTemplate : mod(id+'-template').default;
    assert.ok(own?.trim(), name + ' has its real template');
    assert.ok(res.workspaceHtmlAttrs?.[id], 'read the actual workspace document flags');
    view = { htmlAttrs: res.workspaceHtmlAttrs[id], head: styles.map(href => '<link rel="stylesheet" href="' + escape(href) + '">').join('\n'),
      body: own + (upload ? '' : '\n' + mod('dock-template').default), scripts };
  }
  assert.equal(typeof view.head,'string', name + ' descriptor head');
  assert.ok(view.body?.trim(), name + ' descriptor body');
  const body = view.body;
  const scripts = view.scripts;
  assert.ok(Array.isArray(scripts), name + ' ordered scripts');
  return '<html' + attrs(view.htmlAttrs) + '><head>' + view.head + '\n' +
    scripts.filter(s => s.position === 'head').map(script).join('\n') + '</head><body' + attrs(view.bodyAttrs) + '>' +
    body + '\n' + scripts.filter(s => s.position !== 'head').map(script).join('\n') + '</body></html>';
}

/**
 * Map a fixture's already-allowlisted logical HTML name to the real publication shell,
 * or leave an actual local asset unchanged. Unknown .html files are never rewritten.
 * @param {string} file Path already admitted by the fixture.
 * @returns {string} Relative file name usable by its existing disk reader.
 */
export function fixtureAsset(file) {
  const name = file.replace(/^\/+/, '');
  return workspaceNames.includes(name) ? 'index.html' : name;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.stdout.write(JSON.stringify(Object.fromEntries(pageNames.map(name => [name,readPageSource(name)]))));
}
