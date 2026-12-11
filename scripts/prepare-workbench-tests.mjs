import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(args) {
  const result = spawnSync(npm, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// Existing CI provisions browser and type tools separately. Supply the locked build
// tools from the same root lockfile when it reaches the workbench browser suite.
if (!existsSync(new URL('../node_modules/vite/bin/vite.js', import.meta.url))) {
  if (!/^(1|true)$/i.test(process.env.CI ?? '')) throw new Error('请先运行 npm ci 安装工作台构建依赖');
  run(['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
}
run(['run', 'build:workbench']);
