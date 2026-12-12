// Source checks read actual documents. A historical component check may explicitly
// request one of two frozen pre-cutover inputs; nothing assembles a page from templates.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {historicDocumentBytes,historicNames} from './historic-document.mjs';
const root=resolve(import.meta.dirname,'..');
export const livePageNames=['index','index2','login','share','show','webdav','promo','gallery','collect','collect-admin','preview','vault','paste'].map(n=>n+'.html');
export const pageNames=[...livePageNames,...historicNames];
const read=name=>historicDocumentBytes(name)?.toString('utf8')??readFileSync(join(root,name),'utf8');
const workspacePages=new Set(['index.html',...historicNames]);
const assetPath=u=>new URL(u,'https://workspace.invalid').pathname;

export async function readPageSource(name){
  assert.ok(pageNames.includes(name),'unknown source page: '+name);
  return read(name);
}
export async function readWorkspaceTemplate(name){
  assert.ok(workspacePages.has(name),'not an owned workspace document: '+name);
  return read(name);
}
export async function readWorkspaceAssets(name){
  assert.ok(workspacePages.has(name),'not an owned workspace document: '+name);
  const html=read(name);
  const styles=[...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["']/gi)]
    .map(m=>m[1]).filter(path=>path.startsWith('/assets/'));
  const scripts=[...html.matchAll(/<script\b([^>]*)>/gi)].flatMap(([,attrs])=>{
    const src=/\bsrc=["'](\/assets\/[^"']+)["']/i.exec(attrs)?.[1];
    return src?[{src,module:/\btype=["']module["']/i.test(attrs)}]:[];
  });
  for(const url of styles){
    assert.match(url,/^\/assets\/[\w./-]+(?:\?[\w=&.-]+)?$/,'repo-only asset: '+url);
    const p=assetPath(url);
    assert.ok(p.startsWith('/assets/')&&p.endsWith('.css')&&statSync(join(root,'.'+p)).isFile(),'missing stylesheet: '+url);
  }
  for(const {src} of scripts)assert.ok(existsSync(join(root,'.'+assetPath(src))),'missing script: '+src);
  const classics=scripts.filter(x=>!x.module).map(x=>x.src);
  return {styles,viewClassicScripts:classics,classicScripts:classics,modules:scripts.filter(x=>x.module).map(x=>x.src)};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const names=process.argv.includes('--with-historic')?pageNames:livePageNames;
  process.stdout.write(JSON.stringify(Object.fromEntries(await Promise.all(names.map(async n=>[n,await readPageSource(n)])))));
}
