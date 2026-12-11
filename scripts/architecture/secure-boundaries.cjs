'use strict';

// Local, flow-insensitive AST checks, not a general verifier or secret scanner.
// Resolve lexical aliases, simple assignments/destructuring and common value
// transformations inside a module. Do not infer across unknown calls or imports;
// opaque application wrappers and dynamically selected fields are out of scope.
// Only console sinks (including simple aliases) are treated as logging APIs.
// Rule labels never include source values. The caller derives a source-safe digest.
const RAW = 1;
const CONFIG = 2;
const SECRET = 4;
const REQUEST = 8;
const RESPONSE = 16;
const ERROR = 32;
const HEADERS = 64;
const BODY = 128;
const ENVIRONMENT = 256;
const URL_VALUE = 512;
const CONSOLE = 1024;
const LOG = 2048;
const PRIVATE = RAW | CONFIG | SECRET | REQUEST | RESPONSE | ERROR | HEADERS | BODY | ENVIRONMENT | URL_VALUE;

const AUTH_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key',
  'x-api-token', 'x-auth-token', 'x-access-token', 'x-preview-token', 'x-origin-secret', 'x-upload-permit']);
const CONFIG_FIELDS = new Set(['basicuser', 'basicpass', 'basicpassword', 'adminuser', 'adminpassword', 'adminpass',
  'admintoken', 'authpassword', 'authtoken', 'authsecret', 'apitoken', 'apikey', 'previewtoken', 'previewpassword',
  'previewsecret', 'webdavpassword', 'webdavpass', 's3secretaccesskey', 's3accesskeyid', 'tgbottoken',
  'discordtoken', 'githubtoken', 'hftoken']);
const SECRET_FIELDS = new Set(['password', 'pass', 'secret', 'token', 'bearer', 'bearertoken', 'accesstoken',
  'refreshtoken', 'sessiontoken', 'sessioncookie', 'cookie', 'authorization', 'proxyauthorization', 'passkeysecret',
  'clientsecret', 'signingkey', 'privatekey', 'sharepassword', 'sharepasswordhash', 'vaultpassword',
  'masterpassword', 'plaintext', 'vaultplaintext', 'decrypteddocument', 'decryptedvault', 'signedurl', 'presignedurl',
  'filebody', 'filebytes', 'rawbody', 'rawheaders', 'rawrequest', 'rawresponse', 'rawerror', 'responsebody']);
const LOG_METHODS = new Set(['log', 'warn', 'error', 'info', 'debug', 'trace', 'dir', 'dirxml',
  'table', 'assert', 'group', 'groupCollapsed']);
const COMPARATORS = new Set(['safeStringEqual', 'timingSafeEqual', 'constantTimeEqual',
  'constantTimeEquals', 'secureCompare', 'compareDigest', 'passwordVerify']);
const TRANSFORMS = new Set(['String', 'encodeURIComponent', 'decodeURIComponent', 'atob', 'btoa',
  'trim', 'slice', 'subarray', 'substring', 'substr', 'split', 'toString', 'toLowerCase', 'toUpperCase',
  'replace', 'replaceAll', 'match', 'normalize', 'padStart', 'padEnd', 'concat', 'join', 'decode',
  'decodeURIComponent', 'toJSON', 'redactSecrets', 'getSessionFromCookie', 'extractBearerToken']);
const CODECS = new Set(['atob', 'decode', 'decodeURIComponent', 'decodeURI', 'decodeJwt', 'jwtDecode']);
const HTTP_READS = new Set(['json', 'text', 'formData', 'arrayBuffer', 'blob', 'bytes']);
const STABLE_FIELDS = new Set(['status', 'statusCode', 'ok', 'retryable', 'length', 'byteLength', 'size',
  'count', 'durationMs', 'method', 'bodyUsed']);

const normalize = text => text?.replace(/[_-]/g, '').toLowerCase();
const textOf = (ts, node) => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
const forEach = (ts, node, fn) => { ts.forEachChild(node, child => { fn(child); }); };

function unwrap(ts, node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) ||
      ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
      ts.isPartiallyEmittedExpression(node))) node = node.expression;
  return node;
}

function access(ts, node) {
  if (ts.isPropertyAccessExpression(node)) return [node.expression, node.name.text];
  if (ts.isElementAccessExpression(node)) {
    const name = unwrap(ts, node.argumentExpression);
    return [node.expression, name && ts.isStringLiteralLike(name) ? name.text : undefined];
  }
  return [null, undefined];
}

function nameOf(ts, node) {
  return textOf(ts, node) ?? access(ts, node)[1];
}

function hint(name) {
  const field = normalize(name);
  if (!field) return 0;
  if (CONFIG_FIELDS.has(field) && name === name.toUpperCase()) return CONFIG;
  if (field === 'env' || field === 'bindings') return ENVIRONMENT;
  if (field === 'req' || field === 'request' || field === 'incomingrequest') return REQUEST;
  if (field === 'res' || field === 'response' || field === 'upstreamresponse' || field === 'httpresponse') return RESPONSE;
  if (field === 'err' || field === 'error' || field === 'exception') return ERROR;
  if (field === 'headers' || field === 'requestheaders' || field === 'responseheaders') return HEADERS;
  if (field === 'body' || field === 'payload' || field === 'requestbody' || field === 'httppayload') return BODY;
  if (['authorization', 'proxyauthorization', 'authheader', 'cookie', 'cookieheader', 'bearertoken'].includes(field)) return RAW;
  return SECRET_FIELDS.has(field) ? SECRET : 0;
}

function project(base, name) {
  if (name == null) return base & PRIVATE;
  if (STABLE_FIELDS.has(name)) return 0;
  const normalized = normalize(name);
  if (base & CONSOLE) return LOG_METHODS.has(name) ? LOG : 0;
  if ((base & ENVIRONMENT) && CONFIG_FIELDS.has(normalized)) return CONFIG;
  if ((base & HEADERS) && AUTH_HEADERS.has(name.toLowerCase())) return RAW;
  if ((base & ERROR) && ['message', 'stack', 'cause'].includes(name)) return ERROR;
  if ((base & (REQUEST | RESPONSE)) && name === 'headers') return HEADERS;
  if ((base & (REQUEST | RESPONSE | BODY)) && ['url', 'referer', 'referrer'].includes(name)) return URL_VALUE;
  if ((base & RESPONSE) && ['data', 'statusText'].includes(name)) return BODY;
  if ((base & URL_VALUE) && ['origin', 'host', 'hostname', 'protocol', 'port'].includes(name)) return 0;
  const named = hint(name);
  if (named) return named;
  // An unknown field of a JSON body, header collection or arbitrary error may
  // still be raw diagnostic material. Primitive status projections above end it.
  return base & (RAW | CONFIG | SECRET | BODY | ERROR | URL_VALUE);
}

function buildBindings(ts, source) {
  const scopes = new WeakMap();
  const writes = [];
  const root = {up: null, bindings: new Map()};

  function find(scope, name) {
    for (let cursor = scope; cursor; cursor = cursor.up) {
      const entry = cursor.bindings.get(name);
      if (entry) return entry;
    }
    return null;
  }

  function bind(binding, scope, node, fields, fallback) {
    if (ts.isIdentifier(binding)) {
      const entries = scope.bindings.get(binding.text) ?? [];
      entries.push({node, fields, fallback: fallback || (!node && !fields.length ? hint(binding.text) : 0)});
      scope.bindings.set(binding.text, entries);
    } else if (ts.isObjectBindingPattern(binding)) {
      for (const child of binding.elements) {
        // A rest binding retains the whole object; a static field gets a projection.
        const name = textOf(ts, child.propertyName ?? child.name);
        bind(child.name, scope, node, child.dotDotDotToken ? fields : [...fields, name], fallback);
      }
    } else if (ts.isArrayBindingPattern(binding)) {
      for (const child of binding.elements) if (ts.isBindingElement(child)) {
        bind(child.name, scope, node, [...fields, undefined], fallback);
      }
    }
  }

  function walk(node, scope, parent) {
    if (ts.isFunctionLike(node) || ts.isBlock(node) || ts.isCatchClause(node)) {
      scope = {up: scope, bindings: new Map()};
    }
    scopes.set(node, scope);
    if (ts.isVariableDeclaration(node)) {
      const isCaught = parent && ts.isCatchClause(parent);
      bind(node.name, scope, node.initializer, [], isCaught ? ERROR : 0);
    } else if (ts.isParameter(node)) {
      const call = parent && callsForFunction.get(parent);
      const isRejected = call && access(ts, call.expression)[1] === 'catch';
      bind(node.name, scope, node.initializer, [], isRejected ? ERROR : 0);
    } else if (ts.isImportClause(node) && node.name) {
      // Imports shadow globals. Unresolved custom loggers are not guessed.
      scope.bindings.set(node.name.text, []);
    } else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) {
      scope.bindings.set(node.name.text, []);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      scope.up?.bindings.set(node.name.text, []);
    }
    if (ts.isCallExpression(node)) for (const argument of node.arguments) {
      const value = unwrap(ts, argument);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) callsForFunction.set(value, node);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = unwrap(ts, node.left);
      if (ts.isIdentifier(left)) writes.push([scope, left.text, node.right, [], 0]);
      else {
        const [object, name] = access(ts, left);
        if (object && ts.isIdentifier(object) && name) writes.push([scope, object.text, node.right, [], hint(name)]);
      }
    }
    forEach(ts, node, child => walk(child, scope, node));
  }

  const callsForFunction = new WeakMap();
  walk(source, root, null);
  for (const [scope, name, node, fields, fallback] of writes) find(scope, name)?.push({node, fields, fallback});
  return { scopes, find };
}

function valueScanner(ts, source) {
  const { scopes, find } = buildBindings(ts, source);
  const memo = new WeakMap();

  function taint(input, seen = new Set()) {
    const node = unwrap(ts, input);
    if (!node || seen.has(node) || seen.size >= 18) return 0;
    if (memo.has(node)) return memo.get(node);
    seen.add(node);
    try {
      const result = compute(node, seen);
      // A nested lookup could have pruned a lexical cycle; cache only full calls.
      if (seen.size === 1) memo.set(node, result);
      return result;
    } finally {
      seen.delete(node);
    }
  }

  function combined(nodes, seen) {
    return nodes.reduce((bits, node) => bits | taint(node, seen), 0);
  }

  // Use actual literal values when known before applying safe field-name
  // projections, e.g. {status: secret}.status is not a numeric HTTP status.
  function literalField(input, field, depth = 0) {
    const node = unwrap(ts, input);
    if (!node || field == null || depth >= 5) return undefined;
    if (ts.isIdentifier(node)) {
      const entries = find(scopes.get(node), node.text);
      if (entries?.length === 1 && !entries[0].fields.length) return literalField(entries[0].node, field, depth + 1);
      return undefined;
    }
    if (!ts.isObjectLiteralExpression(node)) return undefined;
    for (let i = node.properties.length - 1; i >= 0; i--) {
      const property = node.properties[i];
      if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return undefined;
      if (textOf(ts, property.name) !== field) continue;
      if (ts.isPropertyAssignment(property)) return property.initializer;
      if (ts.isShorthandPropertyAssignment(property)) return property.name;
      return undefined;
    }
    return undefined;
  }

  function compute(node, seen) {
    if (ts.isIdentifier(node)) {
      const values = find(scopes.get(node), node.text);
      if (values) return values.reduce((acc, item) => {
        const base = taint(item.node, seen) | item.fallback;
        return acc | item.fields.reduce(project, base);
      }, 0);
      return node.text === 'console' ? CONSOLE : hint(node.text);
    }
    if (ts.isStringLiteralLike(node)) {
      // Recognize credential-labelled values, never dump the literal itself.
      return /^(?:Bearer|Basic)\s+\S{12,}$/i.test(node.text) ||
        /[?&](?:X-Amz-Signature|X-Goog-Signature|access_token|signature)=[^&#\s]{8,}/i.test(node.text) ? SECRET : 0;
    }
    const [receiver, field] = access(ts, node);
    if (receiver) {
      if (field === 'console' && ts.isIdentifier(receiver) &&
          ['globalThis', 'window', 'self'].includes(receiver.text)) return CONSOLE;
      const known = literalField(receiver, field);
      return known ? taint(known, seen) : project(taint(receiver, seen), field);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const args = node.arguments ?? [];
      const name = nameOf(ts, node.expression);
      const [object, method] = access(ts, node.expression);
      const base = taint(object, seen);
      if (node.kind === ts.SyntaxKind.NewExpression) {
        if (name === 'Headers') return HEADERS;
        if (name === 'Request') return REQUEST;
        if (name === 'Response') return RESPONSE;
        if (name === 'File' || name === 'Blob') return BODY;
        if (name === 'Error' || name === 'TypeError' || name === 'DOMException') return ERROR;
        if (name === 'URL' || name === 'URLSearchParams') return combined(args, seen) & PRIVATE;
      }
      if (name === 'fetch') return RESPONSE;
      if ((method === 'get' || method === 'getAll') && args.length && ts.isStringLiteralLike(unwrap(ts, args[0]))) {
        if (AUTH_HEADERS.has(unwrap(ts, args[0]).text.toLowerCase()) && (base & HEADERS)) return RAW;
      }
      if (name === 'envValue' && args.length >= 2 &&
          CONFIG_FIELDS.has(normalize(textOf(ts, unwrap(ts, args[1]))))) return CONFIG;
      if (method && HTTP_READS.has(method) && (base & (REQUEST | RESPONSE | BODY))) return BODY;
      if (method === 'clone' && (base & (REQUEST | RESPONSE | HEADERS))) return base;
      if (method === 'bind' && (base & LOG)) return LOG;
      if (TRANSFORMS.has(name) || (object && ts.isIdentifier(object) &&
          ((object.text === 'JSON' && ['parse', 'stringify'].includes(method)) ||
           (['Array', 'Buffer', 'Uint8Array', 'Headers', 'Object'].includes(object.text) &&
            ['from', 'fromEntries', 'assign', 'values', 'entries'].includes(method))))) {
        return (base | combined(args, seen)) & PRIVATE;
      }
      return 0;
    }
    if (ts.isTemplateExpression(node)) return combined(node.templateSpans.map(span => span.expression), seen);
    if (ts.isTaggedTemplateExpression(node)) return taint(node.template, seen);
    if (ts.isConditionalExpression(node)) return taint(node.whenTrue, seen) | taint(node.whenFalse, seen);
    if (ts.isBinaryExpression(node)) {
      const K = ts.SyntaxKind;
      return [K.PlusToken, K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionToken, K.CommaToken].includes(node.operatorToken.kind)
        ? taint(node.left, seen) | taint(node.right, seen) : 0;
    }
    if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) return taint(node.expression, seen);
    if (ts.isArrayLiteralExpression(node)) return combined(node.elements, seen);
    if (ts.isObjectLiteralExpression(node)) return node.properties.reduce((bits, prop) => {
      if (ts.isPropertyAssignment(prop)) return bits | taint(prop.initializer, seen);
      if (ts.isSpreadAssignment(prop)) return bits | taint(prop.expression, seen);
      if (ts.isShorthandPropertyAssignment(prop)) return bits | taint(prop.name, seen);
      return bits;
    }, 0);
    return 0;
  }
  return taint;
}

function isPresence(ts, input) {
  const node = unwrap(ts, input);
  return node && (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.VoidExpression ||
    (ts.isIdentifier(node) && node.text === 'undefined') || (ts.isStringLiteralLike(node) && node.text === ''));
}

function isScheme(ts, input) {
  const node = unwrap(ts, input);
  return node && ts.isStringLiteralLike(node) && /^(?:basic|bearer|digest)\s*$/i.test(node.text);
}

function isRoute(path) {
  return path.startsWith('functions/') && !/^functions\/(?:utils|vendor)\//.test(path);
}

function isComparison(ts, node) {
  const K = ts.SyntaxKind;
  return ts.isBinaryExpression(node) && [K.EqualsEqualsToken, K.EqualsEqualsEqualsToken,
    K.ExclamationEqualsToken, K.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind);
}

/**
 * @param {{ts: typeof import('typescript'), files: Map<string, import('typescript').SourceFile>,
 *   add: (rule: string, path: string, detail: string, node?: import('typescript').Node) => void}} context
 */
exports.scan = ({ts, files, add}) => {
  for (const [path, source] of files) {
    const route = isRoute(path);
    const taint = valueScanner(ts, source);

    function routeComparison(left, right) {
      if (isPresence(ts, left) || isPresence(ts, right) || isScheme(ts, left) || isScheme(ts, right)) return false;
      const a = taint(left);
      const b = taint(right);
      if ((a | b) & RAW) return true;
      if (!((a | b) & CONFIG) || ((a & CONFIG) && (b & CONFIG))) return false;
      // Environment-only comparisons to literal flags are not input verification.
      const other = unwrap(ts, a & CONFIG ? right : left);
      return !ts.isStringLiteralLike(other) && !ts.isNumericLiteral(other) &&
        other.kind !== ts.SyntaxKind.TrueKeyword && other.kind !== ts.SyntaxKind.FalseKeyword;
    }

    function walk(node) {
      if (route && isComparison(ts, node) && routeComparison(node.left, node.right)) {
        add('route-credential-verification', path, 'route compares a credential outside centralized auth', node);
      }
      if (ts.isCallExpression(node)) {
        const name = nameOf(ts, node.expression);
        const [receiver, method] = access(ts, node.expression);
        const log = (taint(node.expression) & LOG) || (receiver &&
          ['call', 'apply'].includes(method) && (taint(receiver) & LOG));
        if (log && node.arguments.some(arg => taint(arg) & PRIVATE)) {
          add('sensitive-log', path, 'logging sink receives private or unprojected diagnostic data', node);
        }
        if (route && node.arguments.length > 0) {
          const configuredComparator = COMPARATORS.has(name) && node.arguments.length >= 2 &&
            routeComparison(node.arguments[0], node.arguments[1]);
          const rawDecode = (CODECS.has(name) ||
            (method === 'from' && receiver && ts.isIdentifier(receiver) && receiver.text === 'Buffer' &&
             /^(?:base64|base64url)$/i.test(textOf(ts, node.arguments[1]) ?? ''))) &&
            Boolean(taint(node.arguments[0]) & RAW);
          const memberComparison = receiver && ['startsWith', 'endsWith', 'includes', 'equals'].includes(method) &&
            ((taint(receiver) & RAW) && (taint(node.arguments[0]) & (CONFIG | RAW | SECRET)));
          if (configuredComparator || rawDecode || memberComparison) {
            add('route-credential-verification', path, rawDecode
              ? 'route decodes a request credential outside centralized auth'
              : 'route compares a credential outside centralized auth', node);
          }
        }
      }
      forEach(ts, node, walk);
    }
    walk(source);
  }
};
