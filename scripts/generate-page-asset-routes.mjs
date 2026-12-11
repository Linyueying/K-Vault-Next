// @ts-check
// The committed result supports direct Pages publishing without a build.
import {execFileSync} from 'node:child_process';
import {lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const assets = execFileSync('git',['ls-files','-z','--','assets'],{cwd:root,encoding:'utf8'})
  .split('\0').filter(Boolean)
  .filter(path => path.length < 100 && /^assets\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(path))
  .filter(path => lstatSync(join(root,path),{throwIfNoEntry:false})?.isFile())
  .map(path => '/' + path);

/**
 * Reserve the 99 exact Pages exemptions for the shared shell, active workspaces
 * and common assets first. Less frequently used assets still use ASSETS.fetch.
 * Never use a wildcard exemption: a missing resource would return HTML + 200.
 * @param {string} path
 */
function rank(path) {
  if (/\/single\/(?:entry|routes|workspace|document)\.js$/.test(path)) return 0;
  if (/-standalone\.js$/.test(path)) return 6; // legacy mount adapters, not an active workspace dependency
  if (/\/single\/(?:workspace|home|admin|upload|dock-template|public-head)/.test(path)) return 1;
  if (/\/vendor\/(?:vue\.global|fontawesome\/)|\/js\/(?:app-core|theme|device-preferences|product-|transfer-|upload-engine|download-engine)|\/css\/(?:theme|home|admin|design-system|product-|transfer-)|\/img\/(?:favicon|logo|home\/)/.test(path)) return 2;
  if (/\/js\/(?:admin|index|airdrop|branding|quick-look)|\/css\/|\/vendor\/(?:qrcode|webauthn)/.test(path)) return 3;
  if (/\/single\/pages\/(?:login|share|collect|preview|vault)\.js/.test(path)) return 4;
  return 5;
}
assets.sort((a,b) => rank(a)-rank(b) || (a<b?-1:a>b?1:0));
const expected = JSON.stringify({version:1,include:['/*'],exclude:assets.slice(0,99)},null,2) + '\n';
const dest = new URL('../_routes.json',import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(dest,'utf8') !== expected) throw new Error('Regenerate _routes.json: node scripts/generate-page-asset-routes.mjs');
} else writeFileSync(dest,expected);
