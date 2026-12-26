#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const defaultConfigPath = path.join(repoRoot, 'wrangler.jsonc');
const allowedJurisdictions = new Set(['eu', 'fedramp']);
const kvIdPattern = /^[0-9a-f]{32}$/i;
const databaseIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Pages (unlike Workers) permits only production and preview. If one
// non-inheritable key is overridden, the other top-level non-inheritable
// keys must be declared in that environment as well.
// https://developers.cloudflare.com/pages/functions/wrangler-configuration/#non-inheritable-keys
const nonInheritable = ['vars', 'd1_databases', 'durable_objects', 'hyperdrive', 'kv_namespaces',
  'queues', 'r2_buckets', 'vectorize', 'services', 'analytics_engine_datasets', 'ai',
  // Also supported non-inheritable Pages binding types in the pinned Wrangler.
  'version_metadata', 'mtls_certificates', 'browser'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.length > 0 &&
  value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
const invalidJurisdictionHints = new Set(['auto', 'automatic', 'default', 'global', 'none', 'wnam', 'enam', 'weur', 'eeur', 'apac', 'oc']);

function usage() {
  console.log(`Usage:
  node scripts/cloudflare-pages-r2-doctor.js [--check] [--write]

Options:
  --check                         Check required binding declarations in an existing JSONC file (read-only).
  --write                         Create a NEW configuration file; never overwrite an existing path.
                                  Without either flag, print a new candidate to stdout.
  --config <path>                 Explicit relative paths use the current directory.
                                  Defaults to wrangler.jsonc in the script repository.
  --project-name <name>           Cloudflare Pages project name. Defaults to k-vault.
  --output-dir <path>             Pages build output directory. Defaults to ".".
  --compatibility-date <date>     Workers compatibility date. Defaults to today.
  --kv-id <id>                    Required KV namespace id for binding img_url (32 hexadecimal digits).
  --d1-id <uuid>                  Required D1 database id for binding DB (UUID).
  --d1-name <name>                Required D1 database name for binding DB.
  --r2-bucket <name>              R2 bucket name for binding R2_BUCKET.
  --r2-jurisdiction <value>       Optional R2 jurisdiction. Valid values: eu, fedramp.

Environment fallbacks:
  CF_PAGES_PROJECT / PAGES_PROJECT_NAME
  KV_NAMESPACE_ID / IMG_URL_KV_NAMESPACE_ID
  D1_DATABASE_ID
  D1_DATABASE_NAME
  R2_BUCKET_NAME / R2_BUCKET
  R2_BUCKET_JURISDICTION

Local validation only: no Cloudflare account/resource lookup or deployment.
A new candidate is not a replacement for your existing production/preview configuration.`);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function readArgValue(argv, index, name) {
  const current = argv[index];
  const prefix = `${name}=`;
  if (current.startsWith(prefix)) return { value: current.slice(prefix.length), nextIndex: index };
  if (argv[index + 1] && !argv[index + 1].startsWith('--')) return { value: argv[index + 1], nextIndex: index + 1 };
  throw new Error(`Missing value for ${name}`);
}

function parseArgs(argv) {
  const options = {
    mode: 'print',
    configPath: defaultConfigPath,
    projectName: process.env.CF_PAGES_PROJECT || process.env.PAGES_PROJECT_NAME || 'k-vault',
    outputDir: process.env.PAGES_BUILD_OUTPUT_DIR || '.',
    compatibilityDate: process.env.PAGES_COMPATIBILITY_DATE || todayUtc(),
    kvId: process.env.KV_NAMESPACE_ID || process.env.IMG_URL_KV_NAMESPACE_ID || '',
    d1Id: process.env.D1_DATABASE_ID || '',
    d1Name: process.env.D1_DATABASE_NAME || '',
    r2Bucket: process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || 'k-vault-files',
    r2Jurisdiction: process.env.R2_BUCKET_JURISDICTION || '',
  };

  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--check' || arg === '--write') {
      const mode = arg.slice(2);
      if (options.mode !== 'print' && options.mode !== mode) {
        throw new Error('Choose either --check or --write, not both.');
      }
      options.mode = mode;
      continue;
    }
    if (arg === '--allow-missing-kv') {
      throw new Error('--allow-missing-kv was removed. Provide --kv-id and --d1-id / --d1-name; both bindings are required.');
    }

    const valueOptions = new Map([
      ['--config', 'configPath'],
      ['--project-name', 'projectName'],
      ['--output-dir', 'outputDir'],
      ['--compatibility-date', 'compatibilityDate'],
      ['--kv-id', 'kvId'],
      ['--d1-id', 'd1Id'],
      ['--d1-name', 'd1Name'],
      ['--r2-bucket', 'r2Bucket'],
      ['--r2-jurisdiction', 'r2Jurisdiction'],
    ]);

    const matchedName = [...valueOptions.keys()].find((name) => arg === name || arg.startsWith(`${name}=`));
    if (matchedName) {
      const parsed = readArgValue(argv, i, matchedName);
      const key = valueOptions.get(matchedName);
      options[key] = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    throw new Error('Unknown argument. Run with --help for supported options.');
  }

  // The default is already absolute. Resolve only explicit relative input
  // against the caller directory, as a normal CLI path.
  options.configPath = path.resolve(options.configPath);
  options.r2Jurisdiction = String(options.r2Jurisdiction || '').trim().toLowerCase();
  return options;
}

function validateJurisdiction(value) {
  if (!value) return [];
  if (allowedJurisdictions.has(value)) return [];

  const hint = invalidJurisdictionHints.has(value)
    ? 'This value is a location hint or automatic placement marker, not an R2 jurisdiction.'
    : 'Only eu and fedramp are valid R2 jurisdiction values.';
  return [`Invalid R2 jurisdiction. ${hint}`];
}

function buildConfig(options) {
  const errors = [];
  if (!kvIdPattern.test(options.kvId)) errors.push('Required img_url KV namespace id: provide --kv-id <32 hexadecimal digits> or KV_NAMESPACE_ID.');
  if (!databaseIdPattern.test(options.d1Id)) errors.push('Required DB D1 database id: provide --d1-id <UUID> or D1_DATABASE_ID.');
  if (!nonempty(options.d1Name)) errors.push('Required DB D1 database name: provide --d1-name or D1_DATABASE_NAME.');
  if (errors.length) throw new Error(errors.join('\n'));

  const r2Bucket = { binding: 'R2_BUCKET', bucket_name: options.r2Bucket };
  if (options.r2Jurisdiction) r2Bucket.jurisdiction = options.r2Jurisdiction;
  const config = {
    $schema: './node_modules/wrangler/config-schema.json',
    name: options.projectName,
    pages_build_output_dir: options.outputDir,
    compatibility_date: options.compatibilityDate,
    kv_namespaces: [{binding: 'img_url', id: options.kvId}],
    d1_databases: [{binding: 'DB', database_id: options.d1Id, database_name: options.d1Name}],
    r2_buckets: [r2Bucket],
  };
  const issues = validateConfig(config);
  if (issues.length) throw new Error(issues.join('\n'));
  return config;
}

function renderJsonc(config, options) {
  const lines = [
    '// Cloudflare Pages configuration candidate for K-Vault-Next (local validation only).',
    '// When enabled as a deployment configuration this file becomes the source of truth.',
    '// Preserve the existing settings and resource identities; do not overwrite another configuration.',
    '// These default bindings apply to production and preview unless explicitly overridden.',
    '// For an active preview, configure separate KV, D1 and R2 resources in env.preview.',
  ];
  if (!options.r2Jurisdiction) {
    lines.push('// No R2 jurisdiction: appropriate for a standard bucket using automatic placement.');
  }
  lines.push(JSON.stringify(config, null, 2), '');
  return lines.join('\n');
}

function stripJsonComments(input) {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i], next = input[i + 1];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i++;
      output += input[i] || ' ';
      continue;
    }
    if (char === '/' && next === '*') {
      const close = input.indexOf('*/', i + 2);
      if (close < 0) throw new Error('Unterminated JSONC comment.');
      i = close + 1;
      // A comment can separate tokens, but must not concatenate them.
      output += ' ';
      continue;
    }
    output += char;
  }
  // Strip trailing commas only outside quoted strings. Config values such
  // as a URL or a literal ",}" must never be silently rewritten.
  let json = '';
  inString = escaped = false;
  for (let i = 0; i < output.length; i++) {
    const char = output[i];
    if (inString) {
      json += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    if (char === ',') {
      let next = i + 1;
      while (/\s/u.test(output[next] || '')) next++;
      if (output[next] === ']' || output[next] === '}') continue;
    }
    json += char;
  }
  return json;
}

function parseJsonc(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
    return JSON.parse(stripJsonComments(content));
  } catch {
    // JSON.parse can quote portions of the input, including variable values.
    throw new Error('Cannot read a valid JSON/JSONC configuration. Check the --config path and file syntax.');
  }
}

function validateBindingSet(config, label) {
  const issues = [];
  function required(list, name, type) {
    const entries = Array.isArray(config[list]) ? config[list] : [];
    const matches = entries.filter(item => object(item) && item.binding === name);
    if (matches.length !== 1) {
      issues.push(`${label}: declare exactly one ${type} binding named ${name} in ${list}.`);
      return null;
    }
    return matches[0];
  }
  const kv = required('kv_namespaces', 'img_url', 'KV namespace');
  if (kv && (typeof kv.id !== 'string' || !kvIdPattern.test(kv.id))) {
    issues.push(`${label}: img_url requires a valid 32-hexadecimal-digit namespace id.`);
  }
  const d1 = required('d1_databases', 'DB', 'D1 database');
  if (d1) {
    if (typeof d1.database_id !== 'string' || !databaseIdPattern.test(d1.database_id)) {
      issues.push(`${label}: DB requires a valid UUID database_id.`);
    }
    if (!nonempty(d1.database_name)) issues.push(`${label}: DB requires a database_name.`);
  }
  const r2 = required('r2_buckets', 'R2_BUCKET', 'R2 bucket');
  if (r2) {
    if (!nonempty(r2.bucket_name)) issues.push(`${label}: R2_BUCKET requires a bucket_name.`);
    if (Object.hasOwn(r2, 'jurisdiction')) {
      if (!nonempty(r2.jurisdiction)) issues.push(`${label}: R2_BUCKET jurisdiction must be omitted or a supported value.`);
      else issues.push(...validateJurisdiction(r2.jurisdiction.toLowerCase()).map(issue => `${label}: ${issue}`));
    }
  }
  // Reject a conflicting variable or resource declaration under one of the
  // required names rather than letting it hide the intended binding.
  const requiredNames = [['DB', 'd1_databases'], ['img_url', 'kv_namespaces'], ['R2_BUCKET', 'r2_buckets']];
  const inventories = nonInheritable.flatMap(key => {
    const value = config[key];
    if (key === 'vars') return object(value) ? Object.keys(value).map(name => ({name,key})) : [];
    const items = Array.isArray(value) ? value : Array.isArray(value?.bindings) ? value.bindings :
      Array.isArray(value?.producers) ? value.producers : object(value) && value.binding ? [value] : [];
    return items.filter(object).map(item => ({name:item.binding || item.name,key}));
  });
  for (const [name,own] of requiredNames) {
    if (inventories.some(entry => entry.name === name && entry.key !== own)) {
      issues.push(`${label}: ${name} conflicts with another binding or text variable; only declare it in ${own}.`);
    }
  }
  return issues;
}

function validCompatibilityDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  // Date can normalize impossible days (e.g. February 30), so round-trip.
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateConfig(config) {
  if (!object(config)) return ['Config is not a JSON object.'];
  const issues = [];
  if (!nonempty(config.name)) issues.push('Missing or invalid "name".');
  if (!nonempty(config.pages_build_output_dir)) issues.push('Missing or invalid "pages_build_output_dir".');
  if (!validCompatibilityDate(config.compatibility_date)) {
    issues.push('compatibility_date must be a valid calendar date in YYYY-MM-DD format.');
  }
  issues.push(...validateBindingSet(config, 'default'));

  if (Object.hasOwn(config, 'env') && !object(config.env)) {
    issues.push('env must be an object containing optional production and preview configurations.');
  } else if (object(config.env)) {
    if (Object.keys(config.env).some(key => !['production', 'preview'].includes(key))) {
      issues.push('Pages supports only env.production and env.preview.');
    }
    for (const name of ['production', 'preview']) {
      if (!Object.hasOwn(config.env, name)) continue;
      const env = config.env[name], label = 'env.' + name;
      if (!object(env)) {
        issues.push(`${label} must be a configuration object.`);
        continue;
      }
      if (Object.hasOwn(env, 'compatibility_date') && !validCompatibilityDate(env.compatibility_date)) {
        issues.push(`${label}: compatibility_date must be a valid calendar date in YYYY-MM-DD format.`);
      }
      if (!nonInheritable.some(key => Object.hasOwn(env, key))) continue;
      for (const key of nonInheritable) {
        if (Object.hasOwn(config, key) && !Object.hasOwn(env, key)) {
          issues.push(`${label}: Pages non-inheritable settings must be explicitly overridden; missing ${key}.`);
        }
      }
      issues.push(...validateBindingSet(env, label));
    }
  }
  return issues;
}

// Only compare valid declarations, after validateConfig succeeds. An
// undeclared preview does not prove that the owner uses one. An explicitly
// configured preview inherits top-level bindings unless it overrides a
// non-inheritable key; in that case validation has required a complete set.
function previewReuseWarnings(config) {
  if (!object(config.env) || !Object.hasOwn(config.env, 'preview')) return [];
  const effective = name => {
    const env = config.env[name];
    return object(env) && nonInheritable.some(key => Object.hasOwn(env, key)) ? env : config;
  };
  const production = effective('production'), preview = effective('preview');
  const binding = (env, list, name) => env[list].find(item => item?.binding === name);
  const checks = [
    ['img_url', 'kv_namespaces', entry => entry.id.toLowerCase()],
    ['DB', 'd1_databases', entry => entry.database_id.toLowerCase()],
    ['R2_BUCKET', 'r2_buckets', entry => JSON.stringify([entry.bucket_name,(entry.jurisdiction || '').toLowerCase()])],
  ];
  return checks.flatMap(([name,list,identity]) => identity(binding(production,list,name)) === identity(binding(preview,list,name))
    ? [`Warning: production and preview declare the same ${name} resource identifier. Use separate resources for isolated previews.`]
    : []);
}

function pathPresent(pathname) {
  try {
    // lstat also recognizes a dangling symbolic link.
    fs.lstatSync(pathname);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw new Error('Unable to inspect the requested configuration path.');
  }
}

function rejectExisting(pathname) {
  if (pathPresent(pathname)) {
    throw new Error('Refusing to overwrite or regenerate an existing configuration. Use --check, or --config with a new output path.');
  }
}

function rejectAlternateConfig(pathname) {
  // Adding another auto-discovered Wrangler config alongside one that already
  // exists could change which bindings are deployed, even without overwriting
  // its bytes. Write a named candidate instead and let the owner review it.
  const canonical = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];
  const basename = path.basename(pathname).toLowerCase();
  if (!canonical.includes(basename)) return;
  for (const name of canonical) {
    if (name !== basename && pathPresent(path.join(path.dirname(pathname), name))) {
      throw new Error('An existing Wrangler config already uses this directory. Use --config with a new non-default candidate filename; never shadow an existing configuration.');
    }
  }
}

function main() {
  const options = parseArgs(process.argv);
  if (options.help) {
    usage();
    return;
  }

  if (options.mode === 'check') {
    if (!fs.existsSync(options.configPath)) {
      throw new Error('Config file not found. Use --config <path> for an existing JSON/JSONC config.');
    }
    const config = parseJsonc(options.configPath);
    const issues = validateConfig(config);
    if (issues.length) {
      console.error('Cloudflare Pages R2 config check failed:');
      for (const issue of issues) console.error(`- ${issue}`);
      process.exitCode = 1;
      return;
    }
    for (const warning of previewReuseWarnings(config)) console.warn(warning);
    console.log('Cloudflare Pages R2 config check passed (local binding declarations only).');
    console.log('Actual resource existence, access, deployment settings and D1 readiness were not verified.');
    return;
  }

  rejectExisting(options.configPath);
  const config = buildConfig(options);
  const rendered = renderJsonc(config, options);

  if (options.mode === 'write') {
    rejectAlternateConfig(options.configPath);
    try {
      // Exclusive creation also protects against a path appearing after lstat.
      fs.writeFileSync(options.configPath, rendered, {encoding:'utf8', flag:'wx', mode:0o600});
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('Refusing to overwrite an existing configuration.');
      throw new Error('Could not create the new configuration file.');
    }
    console.log(`Created ${path.relative(process.cwd(), options.configPath)}`);
    console.log('Review before deploying: Pages will use an enabled config as the source of truth. Preserve original bindings and isolate previews.');
    return;
  }

  process.stdout.write(rendered);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
