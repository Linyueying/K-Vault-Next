'use strict';

// Structural sentinels, not proofs: inferred interprocedural cancellation,
// dynamic helpers, pagination and arbitrary termination are outside this rule.
const TRANSFER_PATH = /^(?:assets\/js\/(?:upload-engine|download-engine|index-url-transfer|direct-download|telegram-live-session)\.js|functions\/(?:upload\.js|api\/(?:chunked-upload\/[^/]+|airdrop\/(?:upload|download)|upload-from-url|v1\/(?:upload|import)|manage\/upload\/[^/]+)\.js|utils\/(?:(?:file-delivery|upload-completion)\/[^/]+|remote-upload-source|range-upload-source|telegram-transfer|s3client|s3-native-upload|telegram|discord|huggingface|github|webdav)\.js))$/;
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self', 'scope']);
const MUTATORS = new Set(['push', 'pop', 'unshift', 'shift', 'splice', 'sort', 'reverse',
  'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
const OBJECT_MUTATORS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf', 'freeze',
  'seal', 'preventExtensions']);
const REFLECT_MUTATORS = new Set(['set', 'deleteProperty', 'defineProperty', 'setPrototypeOf', 'preventExtensions']);
// Only exact centralized requests within the guarded domains; these entry
// points already own a deadline, propagated signal, or bounded handoff.
const CENTRAL_CALLS = new Set(['fetchRemote', 'fetchRemoteRange', 'fetchDav', 'fetchDavWithAuthMode',
  'fetchJson', 'UploadEngine.fetchJson', 'ctx.fetchControl']);

exports.scan = function scan({ ts, files, add }) {
  function walk(node, fn) {
    fn(node);
    ts.forEachChild(node, child => walk(child, fn));
  }
  function unwrap(node) {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) {
      node = node.expression;
    }
    return node;
  }
  function member(node) {
    node = unwrap(node);
    if (!node) return null;
    if (ts.isPropertyAccessExpression(node)) return { base: node.expression, key: node.name.text };
    if (ts.isElementAccessExpression(node)) {
      const key = unwrap(node.argumentExpression);
      return { base: node.expression, key: key && ts.isStringLiteralLike(key) ? key.text : '*' };
    }
    return null;
  }
  function flat(node) {
    node = unwrap(node);
    if (!node) return '';
    if (ts.isIdentifier(node)) return node.text;
    const part = member(node);
    return part && part.key !== '*' ? [flat(part.base), part.key].join('.') : '';
  }
  function name(node) {
    return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : '';
  }
  function ownerSymbol(node) {
    const part = member(node);
    return part && GLOBAL_OBJECTS.has(flat(part.base)) && /^KVault[A-Za-z0-9]+$/.test(part.key) ? part.key : '';
  }
  const owners = new Map();
  for (const [path, source] of files) {
    if (!path.startsWith('assets/js/') && !/^[^/]+\.html$/.test(path)) continue;
    walk(source, node => {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
          !ts.isExpressionStatement(node.parent)) return;
      const symbol = ownerSymbol(node.left);
      if (!symbol) return;
      // Standalone publishers and IIFEs are owners; a write inside a method
      // or named callback is not a declaration and cannot acquire ownership.
      let ancestor = node.parent;
      while (ancestor && !ts.isSourceFile(ancestor)) {
        if (ts.isFunctionLike(ancestor)) {
          const wrapper = ancestor.parent;
          const invoked = ts.isParenthesizedExpression(wrapper) ? wrapper.parent : wrapper;
          if (!(ts.isFunctionExpression(ancestor) || ts.isArrowFunction(ancestor)) ||
              !ts.isCallExpression(invoked) || unwrap(invoked.expression) !== ancestor) return;
        } else if (!ts.isBlock(ancestor) && !ts.isExpressionStatement(ancestor) &&
            !ts.isParenthesizedExpression(ancestor) && !ts.isCallExpression(ancestor) &&
            !ts.isPrefixUnaryExpression(ancestor)) return;
        ancestor = ancestor.parent;
      }
      if (!owners.has(symbol)) owners.set(symbol, new Set());
      owners.get(symbol).add(path);
    });
  }

  for (const [path, source] of files) {
    const bindings = new Map();
    const transfer = TRANSFER_PATH.test(path);
    function bind(scope, identifier, value) {
      if (!identifier || !ts.isIdentifier(identifier)) return;
      if (!bindings.has(scope)) bindings.set(scope, new Map());
      bindings.get(scope).set(identifier.text, value);
    }
    function enclosing(node, predicate) {
      for (let at = node.parent; at; at = at.parent) if (predicate(at)) return at;
      return source;
    }
    function shadow(scope, pattern) {
      if (ts.isIdentifier(pattern)) bind(scope, pattern, null);
      else for (const child of pattern.elements || []) if (child.name) shadow(scope, child.name);
    }
    walk(source, node => {
      if (ts.isVariableDeclaration(node)) {
        const scope = (node.parent.flags & ts.NodeFlags.BlockScoped)
          ? enclosing(node, n => ts.isBlock(n) || ts.isFunctionLike(n) || ts.isForStatement(n) ||
              ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isCaseBlock(n) || ts.isSourceFile(n))
          : enclosing(node, n => ts.isFunctionLike(n) || ts.isSourceFile(n));
        if (ts.isIdentifier(node.name)) bind(scope, node.name, {
          init: node.initializer, constant: Boolean(node.parent.flags & ts.NodeFlags.Const),
        });
        else shadow(scope, node.name);
      } else if (ts.isParameter(node)) {
        shadow(node.parent, node.name);
      } else if (ts.isFunctionDeclaration(node)) {
        bind(enclosing(node, n => ts.isBlock(n) || ts.isSourceFile(n)), node.name, null);
      } else if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
        const { name: local, namedBindings } = node.importClause;
        const from = node.moduleSpecifier.text;
        bind(source, local, { from });
        if (namedBindings && ts.isNamespaceImport(namedBindings)) bind(source, namedBindings.name, { from });
        else for (const item of namedBindings?.elements || []) if (!item.isTypeOnly) bind(source, item.name, { from });
      }
    });
    function lookup(node) {
      for (let at = node.parent; at; at = at.parent) {
        if (bindings.get(at)?.has(node.text)) return bindings.get(at).get(node.text);
      }
      return undefined;
    }
    function origin(node, seen = new Set()) {
      node = unwrap(node);
      if (!node || seen.has(node)) return null;
      seen.add(node);
      if (ts.isIdentifier(node)) {
        const entry = lookup(node);
        if (entry?.from) return { label: node.text + ' from ' + entry.from, depth: 0, imported: true };
        return entry?.constant ? origin(entry.init, seen) : null;
      }
      const symbol = ownerSymbol(node);
      if (symbol && owners.has(symbol)) return { label: symbol, depth: 0, imported: false };
      const part = member(node);
      const start = part && origin(part.base, seen);
      return start && { ...start, depth: start.depth + 1 };
    }
    function routine(node) {
      const fn = enclosing(node, ts.isFunctionLike);
      return name(fn.name) || name(fn.parent?.name) || '<module-or-callback>';
    }
    function reportWrite(node, target, operation, methodCall = false) {
      const root = origin(target);
      // Calls on the facade itself are its public API (e.g. metrics.add).
      // Member collection mutations are different; Object/Reflect calls
      // directly targeting either a facade or a member remain writes.
      if (!root || (methodCall && !root.imported && root.depth === 0)) return;
      if (!root.imported && owners.get(root.label).size === 1 && owners.get(root.label).has(path)) return;
      // An imported binding cannot be reassigned in ESM, so report it too;
      // foreign facade writes include replacement as well as member mutation.
      add('cross-module-state', path, routine(node) + ': ' + operation + ' ' + root.label, node);
    }
    function rawFetch(node) {
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'fetch' && lookup(callee) === undefined) return true;
      const part = member(callee);
      return part?.key === 'fetch' && GLOBAL_OBJECTS.has(flat(part.base));
    }
    function hasSignal(node, seen = new Set()) {
      node = unwrap(node);
      if (!node || seen.has(node)) return false;
      seen.add(node);
      if (ts.isIdentifier(node)) {
        const item = lookup(node);
        return Boolean(item?.constant && hasSignal(item.init, seen));
      }
      if (ts.isObjectLiteralExpression(node)) {
        for (const item of [...node.properties].reverse()) {
          if (ts.isSpreadAssignment(item)) {
            if (hasSignal(item.expression, new Set(seen))) return true;
            continue;
          }
          const key = name(item.name) || (item.name && ts.isComputedPropertyName(item.name) ? name(item.name.expression) : '');
          if (key !== 'signal') continue;
          if (ts.isShorthandPropertyAssignment(item)) return true;
          const value = unwrap(item.initializer);
          return Boolean(value && value.kind !== ts.SyntaxKind.NullKeyword && value.kind !== ts.SyntaxKind.FalseKeyword &&
            !(ts.isIdentifier(value) && value.text === 'undefined') && !ts.isVoidExpression(value));
        }
        return false;
      }
      if (ts.isNewExpression(node) && flat(node.expression) === 'Request') return hasSignal(node.arguments?.[1], seen);
      return false;
    }
    function recognizedRequest(node) {
      return ts.isCallExpression(node) && (rawFetch(node) || CENTRAL_CALLS.has(flat(node.expression)));
    }
    function unboundedLoop(node) {
      if (ts.isForStatement(node)) return !node.condition || alwaysTrue(node.condition);
      return (ts.isWhileStatement(node) || ts.isDoStatement(node)) && alwaysTrue(node.expression);
    }
    function alwaysTrue(condition) {
      condition = unwrap(condition);
      return condition.kind === ts.SyntaxKind.TrueKeyword ||
        (ts.isNumericLiteral(condition) && Number(condition.text) !== 0);
    }
    function checkLoop(loop) {
      let requests = 0;
      const budgets = new Set();
      const counters = new Set();
      function inspect(node) {
        if (ts.isFunctionLike(node) || (node !== loop.statement && ts.isIterationStatement(node, false))) return;
        if (recognizedRequest(node)) requests++;
        if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
          if ([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
            counters.add(flat(node.operand));
          }
        }
        if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken].includes(node.operatorToken.kind)) {
          counters.add(flat(node.left));
        }
        if (ts.isIfStatement(node)) {
          function guard(test) {
            test = unwrap(test);
            if (!ts.isBinaryExpression(test)) return;
            if ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(test.operatorToken.kind)) {
              guard(test.left);
              guard(test.right);
            } else if ([ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
              ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken].includes(test.operatorToken.kind)) {
              for (let side of [test.left, test.right]) {
                side = unwrap(side);
                if ((ts.isPrefixUnaryExpression(side) || ts.isPostfixUnaryExpression(side)) &&
                    [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(side.operator)) side = side.operand;
                if (flat(side)) budgets.add(flat(side));
              }
            }
          }
          const yes = node.thenStatement;
          if ([ts.SyntaxKind.BreakStatement, ts.SyntaxKind.ReturnStatement, ts.SyntaxKind.ThrowStatement].includes(yes.kind) ||
              (ts.isBlock(yes) && yes.statements.some(child =>
                [ts.SyntaxKind.BreakStatement, ts.SyntaxKind.ReturnStatement, ts.SyntaxKind.ThrowStatement].includes(child.kind)))) {
            guard(node.expression);
          }
        }
        ts.forEachChild(node, inspect);
      }
      inspect(loop.statement);
      if (requests && ![...counters].some(counter => counter && budgets.has(counter))) {
        add('request-retry', path, routine(loop) + ': request in syntactically unbounded loop', loop);
      }
    }
    walk(source, node => {
      if (transfer && unboundedLoop(node)) checkLoop(node);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) reportWrite(node, node.left, 'assign');
      if (ts.isDeleteExpression(node)) reportWrite(node, node.expression, 'delete');
      if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
        reportWrite(node, node.operand, 'mutate');
      }
      if (!ts.isCallExpression(node)) return;
      if (transfer && rawFetch(node) && !hasSignal(node.arguments[1]) &&
          !(node.arguments.length < 2 && hasSignal(node.arguments[0]))) {
        add('request-timeout', path, routine(node) + ': raw fetch without explicit signal', node);
      }
      const method = member(node.expression);
      if (!method) return;
      const base = flat(method.base);
      if ((base === 'Object' && OBJECT_MUTATORS.has(method.key)) || (base === 'Reflect' && REFLECT_MUTATORS.has(method.key))) {
        reportWrite(node, node.arguments[0], method.key);
      } else if (MUTATORS.has(method.key)) {
        reportWrite(node, method.base, method.key, true);
      }
    });
  }
};
