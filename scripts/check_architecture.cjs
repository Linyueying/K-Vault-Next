// Offline architecture rules for Pages Functions and first-party frontend modules.
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { lstatSync, readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const ts = require('typescript');
const scans = [
  require('./architecture/graph-core.cjs').scan,
  require('./architecture/secure-boundaries.cjs').scan,
  require('./architecture/runtime-boundaries.cjs').scan,
];
const BASELINE = 'scripts/architecture/baseline.json';
const ROOT = resolve(__dirname, '..');
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sourceExtension = /\.[cm]?js$/;
const safeRule = /^[a-z][a-z0-9_-]{0,63}$/;
function safePath(file) {
  return typeof file === 'string' && /^[a-zA-Z0-9_.\/[\]-]+$/.test(file) &&
    !file.startsWith('/') && !file.split('/').some(part => !part || part === '.' || part === '..');
}

function sourceTexts(root) {
  const results = new Map();
  for (const start of ['functions', 'assets/js']) {
    visit(start);
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.name.endsWith('.html')) continue;
    if (entry.isSymbolicLink()) throw new Error('Source symlink is not scanned: ' + entry.name);
    if (!entry.isFile()) continue;
    const inline = inlineScripts(readFileSync(join(root, entry.name), 'utf8'));
    if (inline.trim()) results.set(entry.name, inline);
  }
  return results;
  function visit(dir) {
    if (!lstatSync(join(root, dir)).isDirectory()) throw new Error('Expected source directory: ' + dir);
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir + '/' + entry.name;
      if (entry.name === 'vendor' || entry.name === 'vault-render.js') continue;
      if (entry.isSymbolicLink()) throw new Error('Source symlink is not scanned: ' + path);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && sourceExtension.test(path)) results.set(path, readFileSync(join(root, path), 'utf8'));
    }
  }
}

function inlineScripts(html) {
  // Only executable inline <script> bodies. Do not parse comments, importmaps,
  // JSON metadata, or external tags as JavaScript.
  const blocks = /<!--[\s\S]*?-->|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
  const scripts = [];
  for (const [, attrs, code] of html.matchAll(blocks)) {
    if (attrs === undefined || !code) continue;
    const attributes = new Map();
    const attr = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g;
    for (const [, name, a, b, c] of attrs.matchAll(attr)) {
      if (!attributes.has(name.toLowerCase())) attributes.set(name.toLowerCase(), a ?? b ?? c ?? '');
    }
    const type = (attributes.get('type') ?? '').trim().toLowerCase().split(';')[0];
    if (!attributes.has('src') && ['', 'module', 'text/javascript', 'application/javascript',
      'text/ecmascript', 'application/ecmascript'].includes(type)) scripts.push(code);
  }
  return scripts.join('\n;\n');
}

function collect(sources, read, rules = scans) {
  const files = new Map();
  const found = new Map();
  for (const [path, source] of sources) {
    if (!safePath(path)) throw new Error('Invalid source path');
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (ast.parseDiagnostics.length) throw new Error('Cannot parse source: ' + path);
    files.set(path, ast);
  }
  function add(rule, path, detail, node) {
    if (!safeRule.test(rule) || !safePath(path) || typeof detail !== 'string' || !detail) {
      throw new Error('Invalid architecture finding');
    }
    // Never serialize source excerpts, credential values or log arguments.
    const hash = createHash('sha256').update(detail);
    if (node) fingerprint(node, hash);
    const key = hash.digest('hex').slice(0, 24);
    const id = [rule, path, key].join(':');
    const row = found.get(id) || { rule, path, key, count: 0 };
    row.count++;
    found.set(id, row);
  }
  for (const scan of rules) scan({ ts, files, read, add });
  return [...found.values()].sort((a, b) =>
    compareText(a.rule, b.rule) || compareText(a.path, b.path) || compareText(a.key, b.key));
}

function fingerprint(node, hash) {
  // Distinguish different call sites in the same file without using positions,
  // comments, formatting or literal values. Only the digest is reported.
  for (let parent = node.parent; parent; parent = parent.parent) {
    if ((ts.isFunctionLike(parent) || ts.isVariableDeclaration(parent)) && parent.name &&
        ts.isIdentifier(parent.name)) hash.update(':owner:' + parent.name.text);
  }
  function visit(part) {
    hash.update(':' + part.kind);
    if (ts.isIdentifier(part)) hash.update(':' + part.text);
    ts.forEachChild(part, visit);
  }
  visit(node);
}

function indexed(rows) {
  return new Map(rows.map(row => [[row.rule, row.path, row.key].join(':'), row]));
}

function parseBaseline(input) {
  let data;
  try { data = JSON.parse(input); }
  catch { throw new Error('Invalid architecture baseline'); }
  if (data?.version !== 1 || Object.keys(data).length !== 2 || !Array.isArray(data.entries) ||
      data.entries.some(row => !row || Object.keys(row).length !== 4 ||
        !safeRule.test(row.rule ?? '') || !safePath(row.path) ||
        !/^[a-f0-9]{24}$/.test(row?.key ?? '') || !Number.isSafeInteger(row?.count) || row.count < 1) ||
      indexed(data.entries).size !== data.entries.length) {
    throw new Error('Invalid architecture baseline');
  }
  return data.entries;
}

function excess(current, ceiling) {
  const cap = indexed(ceiling);
  return current.flatMap(row => {
    const allowed = cap.get([row.rule, row.path, row.key].join(':'))?.count ?? 0;
    return row.count > allowed ? [{ ...row, count: row.count - allowed }] : [];
  });
}

function verify(actual, baseline, previous = null) {
  return {
    added: excess(actual, baseline),
    stale: excess(baseline, actual),
    inflated: previous === null ? [] : excess(baseline, previous),
  };
}

function trustedPrevious(base, root = ROOT) {
  if (!/^[a-f0-9]{40}$/.test(base) || /^0+$/.test(base)) throw new Error('Invalid base commit');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // A missing commit or unreadable tree is an error, not permission to reset a baseline.
  git('cat-file', '-e', base + '^{commit}');
  const present = git('ls-tree', '--name-only', base, '--', BASELINE).trim();
  if (!present) return null; // Bootstrap only when the target branch predates this guard.
  return parseBaseline(git('show', base + ':' + BASELINE));
}

function print(kind, rows) {
  for (const { rule, path, key, count } of rows) {
    process.stderr.write(`${kind} ${rule} ${path} [${key}] ×${count}\n`);
  }
}

function main() {
  const { values } = parseArgs({ options: { inventory: { type: 'boolean' }, base: { type: 'string' } } });
  const read = path => {
    if (!safePath(path)) throw new Error('Invalid repository path');
    try { return readFileSync(join(ROOT, path), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const actual = collect(sourceTexts(ROOT), read);
  if (values.inventory) {
    if (values.base) throw new Error('--inventory does not accept --base');
    process.stdout.write('{\n  "version": 1,\n  "entries": [\n' +
      actual.map(entry => '    ' + JSON.stringify(entry)).join(',\n') + '\n  ]\n}\n');
    return;
  }
  const previous = values.base ? trustedPrevious(values.base) : null;
  const { added, stale, inflated } = verify(actual, parseBaseline(read(BASELINE)), previous);
  print('NEW', added);
  print('REMOVE-LEGACY-ENTRY', stale);
  print('BASELINE-INCREASE', inflated);
  if (added.length || stale.length || inflated.length) process.exitCode = 1;
  else console.log(`Architecture guard passed (${actual.reduce((n, row) => n + row.count, 0)} matched legacy findings).`);
}

if (require.main === module) {
  try { main(); }
  catch (error) { console.error('Architecture guard failed:', error.message); process.exitCode = 1; }
}
module.exports = { collect, inlineScripts, parseBaseline, verify, trustedPrevious };
