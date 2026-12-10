// JavaScript checks in tsconfig.json still run separately for the whole repo.
const { dirname, relative, resolve } = require('node:path');
const ts = require('typescript');

const root = resolve(__dirname, '..');
const config = resolve(root, 'tsconfig.core.json');
const format = {
  getCanonicalFileName: name => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase(),
  getCurrentDirectory: () => root,
  getNewLine: () => ts.sys.newLine,
};

function fail(diagnostics) {
  process.stderr.write(ts.formatDiagnostics(diagnostics, format));
  process.exitCode = 1;
}

const input = ts.readConfigFile(config, ts.sys.readFile);
if (input.error) {
  fail([input.error]);
} else {
  const parsed = ts.parseJsonConfigFileContent(input.config, ts.sys, dirname(config), undefined, config);
  if (parsed.errors.length) {
    fail(parsed.errors);
  } else if (!parsed.options.strict || !parsed.options.checkJs || !parsed.options.noEmit ||
      parsed.options.noCheck || input.config.files?.length !== parsed.fileNames.length ||
      parsed.fileNames.length === 0) {
    console.error('Core type gate requires strict + checkJs + noEmit, with explicit files.');
    process.exitCode = 1;
  } else {
    // TypeScript still resolves and checks imports. This tranche blocks on
    // every diagnostic in the explicit roots and non-file diagnostics. The
    // existing whole-repo gate still owns its baseline dependency checks.
    const canonicalPath = name => format.getCanonicalFileName(resolve(name));
    const roots = new Set(parsed.fileNames.map(canonicalPath));
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const blocking = diagnostics.filter(item => !item.file || roots.has(canonicalPath(item.file.fileName)));
    const deferred = diagnostics.filter(item => item.file && !roots.has(canonicalPath(item.file.fileName)));
    const unchecked = program.getSourceFiles().filter(file =>
      roots.has(canonicalPath(file.fileName)) && file.checkJsDirective?.enabled === false);
    if (deferred.length) {
      const dependencies = new Set(deferred.map(item => relative(root, item.file.fileName)));
      console.log(`Core gate: ${deferred.length} non-blocking strict diagnostics in ${dependencies.size} transitive files outside this tranche.`);
      console.log('See the unfiltered output with tsc --noEmit -p tsconfig.core.json.');
    }
    for (const file of unchecked) {
      console.error(`Core gate: type checking disabled in ${relative(root, file.fileName)}.`);
      process.exitCode = 1;
    }
    if (blocking.length) {
      fail(blocking);
    } else if (!unchecked.length) {
      console.log(`Core strict type check passed (${roots.size} explicit files).`);
    }
  }
}
