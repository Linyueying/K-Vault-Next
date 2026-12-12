// Source checks use actual independent documents and the native index.
// Reconstruct the old shell only when verifying a historical candidate.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const workspace = 'assets/js/workspace/';
// The logical group key is also a stable DOM route; it is not a filename.
const views = new Map([['index.html','home'],['admin.html','admin'],['upload.html','uploads']]);
const adapters = { home:'home', admin:'management', uploads:'uploads' };
// Keep the coverage explicit: deleting an independent page must not silently skip it.
export const pageNames = ['index','admin','upload','index2','login','share','show','webdav','promo','gallery','collect','collect-admin','preview','vault','paste'].map(n => n + '.html');
const read = path => readFileSync(join(root,path),'utf8');
const mod = name => import(pathToFileURL(join(root,workspace + name + '.js')).href);
const escape = s => s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const assetPath = url => new URL(url, 'https://workspace.invalid').pathname;

function hasDirectDocument(name) {
  if (!existsSync(join(root,name))) return false;
  return name !== 'index.html' || read(name).includes('/assets/js/native-workspace/');
}

function directAssets(name) {
  const html = read(name);
  const styles = [...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["']/gi)]
    .map(m => m[1]).filter(path => path.startsWith('/assets/'));
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].flatMap(([,attrs]) => {
    const src = /\bsrc=["'](\/assets\/[^"']+)["']/i.exec(attrs)?.[1];
    return src ? [{src,module:/\btype=["']module["']/i.test(attrs)}] : [];
  });
  const classics = scripts.filter(x => !x.module).map(x => x.src);
  for (const {src} of scripts) assert.ok(existsSync(join(root,'.'+assetPath(src))), 'missing script: '+src);
  return {styles:requireAssets(styles,'.css'),viewClassicScripts:classics,classicScripts:classics,
    modules:scripts.filter(x=>x.module).map(x=>x.src)};
}


function requireAssets(urls, ext) {
  assert.ok(Array.isArray(urls), 'use the real declared workspace assets');
  for (const url of urls) {
    assert.match(url, /^\/assets\/[\w./-]+(?:\?[\w=&.-]+)?$/, 'repo-only asset: ' + url);
    const path = assetPath(url);
    assert.ok(path.startsWith('/assets/') && path.endsWith(ext) && statSync(join(root,'.'+path)).isFile(), 'missing asset: ' + url);
  }
  return urls;
}

function firstByPath(urls) {
  const seen = new Set();
  return urls.filter(url => {
    const key = assetPath(url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Actual template passed into Vue, including the component's outer node if any. */
export async function readWorkspaceTemplate(name) {
  const view = views.get(name);
  assert.ok(view, 'not a workspace view: ' + name);
  if (hasDirectDocument(name)) return read(name);
  const adapter = await mod(adapters[view]);
  const template = view === 'admin' ? (await adapter.loadTemplate()).default :
    view === 'home' ? adapter.homeTemplate : adapter.uploadTemplate;
  assert.ok(typeof template === 'string' && template.trim(), 'missing ' + view + ' template');
  return template;
}

/** Runtime declarations in cold-load order (per-document pathname dedupe). */
export async function readWorkspaceAssets(name) {
  const view = views.get(name);
  assert.ok(view, 'not a workspace view: ' + name);
  if (hasDirectDocument(name)) return directAssets(name);
  const source = read(workspace + adapters[view] + '.js');
  const adapter = await mod(adapters[view]);
  const boot = (await mod('assets')).workspaceBootScripts;
  const styles = requireAssets(view === 'admin' ? adapter.styleOrder : adapter.styles,'.css');
  assert.match(source, view === 'admin' ? /styleOrder\.map\(loadStyle\)/ : /styles\.map\(loadStyle\)/,
    'view must consume its declared styles: ' + view);
  if (view === 'admin') assert.match(source,/adminScripts\.map\(loadClassic\)/,'admin must load checked scripts');
  if (view === 'uploads') assert.match(source,/for\s*\(const url of scripts\) await loadClassic\(url\)/,'upload must load checked scripts in order');
  if (view === 'home') {
    assert.match(source,/classicScripts\.map\(loadClassic\)/,'home must load checked scripts in order');
    assert.match(source,/loadClassic\(brandingScript\)/,'home must load its brand asset');
  }
  const classics = requireAssets(view === 'admin' ? adapter.adminScripts :
    view === 'home' ? [...adapter.classicScripts, adapter.brandingScript] : adapter.scripts,'.js');
  assert.equal(firstByPath(classics).length, classics.length, view + ' duplicates a classic script');
  assert.equal(firstByPath(styles).length, styles.length, view + ' duplicates a stylesheet');
  // Dynamic module imports in the view currently include the shared corner enhancer.
  // Read them from the actual adapter without inventing a module that a view forgot.
  const modules = requireAssets([...source.matchAll(/\bimport\(['"](\.\.\/[\w./-]+\.js)['"]\)/g)]
    .map(match => new URL(match[1],'https://workspace.invalid/'+workspace).pathname),'.js');
  return { styles, viewClassicScripts:classics, classicScripts:firstByPath([...requireAssets(boot,'.js'),...classics]), modules };
}

export async function readPageSource(name) {
  assert.ok(pageNames.includes(name), 'unknown source page: ' + name);
  const view = views.get(name);
  if (!view || hasDirectDocument(name)) return read(name);

  const shell = read('index.html');
  const entry = '<script type="module" src="/assets/js/workspace/workspace.js"></script>';
  assert.equal(shell.split('</head>')[0].split(entry).length,2,'index.html must load the workspace shell exactly once');
  const shellCode = read(workspace+'workspace.js');
  assert.match(shellCode,/workspaceBootScripts\.map\(loadClassic\)/,'workspace must load checked bootstrap scripts');
  assert.ok(new RegExp(`\\b${view}:\\s*\\(\\)\\s*=>\\s*import\\(['"]\\./${adapters[view]}\\.js['"]\\)`).test(shellCode), 'workspace must load ' + view + ' by route');

  const {styles,classicScripts,modules} = await readWorkspaceAssets(name);
  const resources = styles.map(href => '<link rel="stylesheet" href="' + escape(href) + '">')
    .concat(classicScripts
      .map(src => '<script src="' + escape(src) + '"></script>'))
    .concat(modules.map(src => '<script type="module" src="' + escape(src) + '"></script>'));
  const template = await readWorkspaceTemplate(name);
  assert.ok(shell.includes('</body>') && shell.includes('</head>'), 'malformed workspace shell');
  return shell.replace('</head>', () => resources.join('\n') + '\n</head>')
    .replace('</body>', () => '\n' + template + '\n</body>');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const pages = await Promise.all(pageNames.map(async name => [name, await readPageSource(name)]));
  process.stdout.write(JSON.stringify(Object.fromEntries(pages)));
}
