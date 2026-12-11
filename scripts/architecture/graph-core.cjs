const path = require('node:path').posix;

const CORE_CONFIG = 'tsconfig.core.json';
const CORE_OWNERS = [
  'functions/utils/core-contracts.js',
  'functions/utils/auth.js',
  'functions/utils/auth-sessions.js',
  'functions/utils/passkey-store.js',
];
const STRICT_OPTIONS = [
  'alwaysStrict',
  'noImplicitAny',
  'noImplicitThis',
  'strictBindCallApply',
  'strictBuiltinIteratorReturn',
  'strictFunctionTypes',
  'strictNullChecks',
  'strictPropertyInitialization',
  'useUnknownInCatchVariables',
];

function repoPath(name) {
  return path.normalize(name).replace(/^\/+/, '');
}

function isRuntimeModule(name) {
  return /^(?:assets|functions)\//.test(name) && /\.[cm]?js$/.test(name) &&
    !name.split('/').some(part => part === 'vendor' || part === 'generated') &&
    name !== 'assets/js/vault-render.js';
}

function loadConfig(ts, read, name) {
  const content = read(name);
  if (typeof content !== 'string') return null;
  const parsed = ts.parseConfigFileTextToJson(name, content);
  return parsed.error ? null : parsed.config;
}

function localModuleResolver(ts, files, read) {
  const options = loadConfig(ts, read, 'tsconfig.json')?.compilerOptions;
  const aliases = Object.entries(options?.paths || {}).sort(([a], [b]) =>
    Number(a.includes('*')) - Number(b.includes('*')) || b.split('*')[0].length - a.split('*')[0].length);
  const base = typeof options?.baseUrl === 'string' ? options.baseUrl : '.';

  function runtimePath(target) {
    const name = repoPath(target);
    if (files.has(name) && isRuntimeModule(name)) return name;
    if (path.extname(name)) return null;
    for (const ext of ['.js', '.mjs', '.cjs']) {
      for (const candidate of [name + ext, path.join(name, 'index' + ext)]) {
        if (files.has(candidate) && isRuntimeModule(candidate)) return candidate;
      }
    }
    return null;
  }

  return function resolve(from, specifier) {
    if (!specifier || /^[\w+.-]+:/.test(specifier) || specifier.startsWith('//')) return null;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      return runtimePath(path.join(path.dirname(from), specifier));
    }

    for (const [pattern, mapped] of aliases) {
      const [prefix, suffix, ...extra] = pattern.split('*');
      if (extra.length || (suffix === undefined ? prefix !== specifier :
        !specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length)) continue;
      const capture = suffix === undefined ? '' : specifier.slice(prefix.length, specifier.length - suffix.length);
      if (!Array.isArray(mapped)) continue;
      for (const target of mapped) {
        if (typeof target !== 'string') continue;
        const result = runtimePath(path.join(base, target.replace('*', () => capture)));
        if (result) return result;
      }
      // Match TypeScript's exact/longest prefix alias selection.
      break;
    }
    if (specifier.startsWith('/')) return runtimePath(specifier);
    return typeof options?.baseUrl === 'string' ? runtimePath(path.join(base, specifier)) : null;
  };
}

function importSpecifiers(ts, from, source) {
  const specifiers = new Set();
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (from.endsWith('.cjs') && ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.add(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

function checkGraph(ts, files, read, add) {
  const resolve = localModuleResolver(ts, files, read);
  const graph = new Map();
  for (const [from, source] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!isRuntimeModule(from)) continue;
    graph.set(from, new Set(
      [...importSpecifiers(ts, from, source)].map(specifier => resolve(from, specifier)).filter(Boolean)));
  }

  // Tarjan's SCC algorithm; report participating edges, not the component
  // name, so a new edge is visible even in a pre-existing cycle.
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const pending = new Set();
  const component = new Map();
  function visit(from) {
    indices.set(from, indices.size);
    low.set(from, indices.get(from));
    stack.push(from);
    pending.add(from);
    for (const next of graph.get(from)) {
      if (!indices.has(next)) {
        visit(next);
        low.set(from, Math.min(low.get(from), low.get(next)));
      } else if (pending.has(next)) {
        low.set(from, Math.min(low.get(from), indices.get(next)));
      }
    }
    if (low.get(from) !== indices.get(from)) return;
    let member;
    do {
      member = stack.pop();
      pending.delete(member);
      component.set(member, from);
    } while (member !== from);
  }
  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
  for (const [node, dependencies] of graph) {
    for (const dependency of [...dependencies].sort()) {
      if (component.get(node) === component.get(dependency)) add('dependency-cycle', node, dependency);
    }
  }
}

function checkStrict(ts, files, read, add) {
  const config = loadConfig(ts, read, CORE_CONFIG);
  const report = detail => add('core-strict-bypass', CORE_CONFIG, detail);
  if (!config) {
    report('missing or invalid strict configuration');
  } else {
    // Let the pinned compiler resolve JSONC and inherited settings. The
    // architecture scanner only needs config files and explicit JS roots.
    const readFile = location => read(repoPath(location)) ?? undefined;
    const host = {
      useCaseSensitiveFileNames: true,
      fileExists: location => files.has(repoPath(location)) || readFile(location) !== undefined,
      readFile,
      readDirectory: () => [],
    };
    const parsed = ts.parseJsonConfigFileContent(config, host, '/', undefined, '/' + CORE_CONFIG);
    for (const code of new Set(parsed.errors.map(error => error.code))) report(`invalid strict configuration TS${code}`);
    const roots = new Set(Array.isArray(config.files) ?
      config.files.filter(item => typeof item === 'string').map(repoPath) : []);
    if (!Array.isArray(config.include) || config.include.length !== 0) report('strict files must remain an explicit list');
    const effectiveRoots = new Set(parsed.fileNames.map(repoPath));
    for (const owner of CORE_OWNERS) {
      if (!roots.has(owner) || !effectiveRoots.has(owner)) report(`missing explicit strict owner: ${owner}`);
    }
    for (const key of ['strict', 'checkJs', 'noEmit', 'allowJs']) {
      if (parsed.options[key] !== true) report(`effective compiler option must be true: ${key}`);
    }
    if (parsed.options.noCheck === true) report('effective compiler option disables checks: noCheck');
    for (const key of STRICT_OPTIONS) {
      if (parsed.options[key] === false) report(`strict sub-option disabled: ${key}`);
    }
  }

  for (const owner of CORE_OWNERS) {
    const source = files.get(owner);
    if (!source) {
      add('core-strict-bypass', owner, 'strict owner source missing');
      continue;
    }
    if (source.checkJsDirective?.enabled === false) add('core-strict-bypass', owner, '@ts-nocheck');
    const counts = new Map();
    for (const directive of source.commentDirectives || []) {
      const label = directive.type === ts.CommentDirectiveType.ExpectError ? '@ts-expect-error' :
        directive.type === ts.CommentDirectiveType.Ignore ? '@ts-ignore' : null;
      if (!label) continue;
      let detail = label;
      if (directive.type === ts.CommentDirectiveType.ExpectError) {
        // AGENTS.md permits an expect-error with a concrete same-line
        // reason. It is checked by TypeScript again if no error exists.
        const comment = source.text.slice(directive.range.pos, directive.range.end);
        const explanation = comment.slice(comment.indexOf(label) + label.length).replace(/\*\/$/, '');
        if (/\p{L}/u.test(explanation)) continue;
        detail += ' without justification';
      }
      const occurrence = (counts.get(detail) || 0) + 1;
      counts.set(detail, occurrence);
      add('core-strict-bypass', owner, `${detail} #${occurrence}`);
    }
  }
}

exports.scan = ({ ts, files, read, add }) => {
  checkGraph(ts, files, read, add);
  checkStrict(ts, files, read, add);
};
