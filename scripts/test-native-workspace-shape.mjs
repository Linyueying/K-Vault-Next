import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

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
  const nav=[...page.matchAll(/<nav\b[^>]*>([\s\S]*?)<\/nav>/gi)];assert.equal(nav.length,1);
  const names=[...nav[0][1].matchAll(/<a\b[^>]*data-section="([^"]+)"[^>]*>/g)];
  assert.deepEqual(names.map(x=>x[1]),['home','files','shares','transfers','settings']);
  for(const [tag,k] of names)assert.ok(tag.includes(`:aria-current="current('${k}')"`));
  assert.equal([...page.matchAll(/<transfer-view\b/g)].length,1);assert.equal([...page.matchAll(/<workspace-airdrop-panel\b/g)].length,1);
  assert.doesNotMatch(page,/<transfer-panel\b/);assert.ok(page.includes('data-global-upload')&&page.includes('data-global-airdrop'));
  assert.ok(!nav[0][1].includes('data-global-'),'global actions are not additional primary links');
  for (const name of ['home','files','shares','transfer','settings','airdrop','bookmark-target']) {
    const path=prefix+name+'.mjs';
    assert.ok(sources.has(path), name+' is part of the synchronous graph');
    assert.ok(fromHead.has(path), name+' starts loading from the HTML head');
  }
  for (const path of sources.keys()) {
    if (path!==prefix+'app.mjs') assert.ok(fromHead.has(path),path+' must start from HTML, not wait for its importing module');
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

test('the shipped Vue compiler accepts the first-paint root including all five links and both global actions',()=>{
  const match=page.match(/<div id="workspace-entry"[^>]*>([\s\S]*)<\/div>\s*<\/body>/);
  assert.ok(match,'actual Vue root');
  const decode=v=>String(v).replaceAll('&amp;','&').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"');
  const decoder={textContent:'',_html:'',get innerHTML(){return this._html;},set innerHTML(v){this._html=v;this.textContent=decode(v);},
    get children(){return [{getAttribute:()=>decode(/foo="([\s\S]*?)"/.exec(this._html)?.[1]||'')}];}};
  const sandbox={console,document:{createElement:()=>decoder}};sandbox.window=sandbox;sandbox.globalThis=sandbox;
  vm.runInNewContext(read('assets/vendor/vue.global.prod.min.js'),sandbox);
  const issues=[],render=sandbox.Vue.compile(match[1],{onError:e=>issues.push(e),onWarn:e=>issues.push(e)});
  assert.deepEqual(issues,[]);assert.equal(typeof render,'function');
});

test('paint styles and deferred Vue get a head start without serializing the module graph',()=>{
  const modules=head.indexOf('<link rel="modulepreload"');
  const styles=head.lastIndexOf('<link rel="stylesheet"');
  const runtime=head.match(/<script\b[^>]*src="\/assets\/vendor\/vue\.global\.prod\.min\.js"[^>]*>/);
  assert.ok(runtime&&styles>=0&&styles<modules&&runtime.index<modules);
  assert.match(runtime[0],/\bdefer\b/);
  assert.match(runtime[0],/\bfetchpriority="high"/);
  assert.ok(head.indexOf('KVaultInitialAdmission')<head.indexOf('<link rel="stylesheet"'));
});

test('the shared size formatter initializes only for actual file sizes and is reused',()=>{
  let created=0;
  const sandbox={window:{},Intl:{NumberFormat:class extends Intl.NumberFormat {
    constructor(...args){super(...args);created++;}
  }}};
  vm.runInNewContext(read('assets/js/app-core.js'),sandbox);
  const {formatBytes,formatSize}=sandbox.window.KVault;
  assert.equal(formatBytes(0,{zero:'未知大小'}),'未知大小');
  assert.equal(created,0);
  assert.equal(formatBytes(1536),'1.5 KB');
  assert.equal(formatSize(4*1024**2),'4 MB');
  assert.equal(created,1);
});
