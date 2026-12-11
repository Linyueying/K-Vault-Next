// @ts-check
// Build a disposable exact-lock toolchain with public registry URLs; this step does not use the network.
import assert from 'node:assert/strict';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const root = await realpath(resolve(import.meta.dirname, '../..'));
assert.equal(process.argv.length, 3, 'usage: node scripts/verify/prepare-navigation-tools.mjs <empty temp directory>');
const dir = await realpath(resolve(process.argv[2]));
const within = relative(root, dir);
assert.ok(within.startsWith('..' + sep) || within === '..' || isAbsolute(within), 'tools must be outside the repository');
assert.deepEqual(await readdir(dir), [], 'expected a newly created empty tools directory');
const manifest = await readFile(join(root,'package.json'), 'utf8');
const lock = JSON.parse(await readFile(join(root,'package-lock.json'), 'utf8'));
assert.equal(lock.lockfileVersion, 3, 'unsupported lockfile format');
for (const [key, value] of Object.entries(lock.packages)) {
  if (!key) continue;
  const entry = /** @type {{integrity:string,version:string,resolved:string}} */ (value);
  const name = key.split('node_modules/').at(-1);
  assert.ok(name && /^(@[a-z\d._-]+\/)?[a-z\d._-]+$/.test(name), 'unsupported locked package name');
  assert.match(entry.version, /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/, 'unsupported locked package version');
  assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/, 'missing SHA-512 integrity');
  entry.resolved = 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + entry.version + '.tgz';
}
await writeFile(join(dir,'package.json'), manifest, {flag:'wx'});
await writeFile(join(dir,'package-lock.json'), JSON.stringify(lock) + '\n', {flag:'wx'});
