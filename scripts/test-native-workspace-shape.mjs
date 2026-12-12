import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root=resolve(import.meta.dirname,'..');
const read=path=>readFileSync(join(root,path),'utf8');
const prefix='/assets/js/native-workspace/';
const assets='https://native-workspace.invalid';
const page=read('index.html');
const head=page.split('</head>')[0];
const fromHead=new Set([...head.matchAll(/<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi)].map(x=>new URL(x[1],assets).pathname));
const sources=new Map();

function readGraph(path) {
  if (sources.has(path)) return;
  const code=read('.'+path);
  sources.set(path,code);
  for (const [,specifier] of code.matchAll(/(?:^|\n)\s*(?:import\s*(?:[^\n;]+?\sfrom\s*)?|export\s+[^\n;]+?\sfrom\s*)["']([^"']+)["']/g)) {
    const url=new URL(specifier,assets+path);
    assert.equal(url.origin,assets,'must not fetch third-party runtime code');
    assert.ok(url.pathname.startsWith('/assets/js/'),'native runtime imports a non-JavaScript asset');
    readGraph(url.pathname);
  }
}

test('HTML directly paints a workbench skeleton and has one eagerly prepared native entry',()=>{
  assert.match(page,/<header\b/i);
  assert.match(page,/<main\b/i);
  assert.match(page,/<nav\b/i);
  assert.doesNotMatch(page,/正在加载工作台|<iframe\b|\/assets\/js\/workspace\/workspace\.js/);
  const entries=[...head.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/gi)].map(m=>m[1]);
  assert.deepEqual(entries.filter(url=>url.startsWith(prefix)),[prefix+'app.mjs']);
  readGraph(prefix+'app.mjs');
  for (const name of ['home','files','settings']) {
    const path=prefix+name+'.mjs';
    assert.ok(sources.has(path), name+' is part of the synchronous graph');
    assert.ok(fromHead.has(path), name+' starts loading from the HTML head');
  }
  assert.match(head,/src=["']\/assets\/vendor\/vue\.global\.prod\.min\.js["']/);
});

test('the reachable native module graph mounts one Vue app and cannot load old UI wrappers',()=>{
  readGraph(prefix+'app.mjs');
  const runtimeSource=code=>code.replace(/\/\*[\s\S]*?\*\//g,'');
  const all=[...sources.values()].map(runtimeSource).join('\n');
  for (const [path,code] of sources) {
    assert.doesNotMatch(path,/\/workspace\/(?:workspace|home(?:-template)?|management(?:-template)?|admin(?:-template)?|uploads?|upload-template)\.js$/);
    assert.doesNotMatch(runtimeSource(code),/\bimport\s*\(|\bdefineAsyncComponent\s*\(|\bloadClassic\s*\(|\bloadTemplate\s*\(/,path);
  }
  assert.equal([...all.matchAll(/\bcreateApp\s*\(/g)].length,1,'one workbench root');
});
