#!/usr/bin/env node
/**
 * 下载路径判定：isChunkedTelegramDownload 的跨页一致性。
 *
 * 重点回归「键名是 telegram: 但对象已迁移到 R2」的情况 —— 旧逻辑只看 URL
 * 前缀，会把这类文件交给 Telegram 分片下载器，最后卡在
 * 「无法确认 Telegram 分片边界」，表现就是点击下载没反应。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const coreSource = fs.readFileSync(new URL('../assets/js/app-core.js', import.meta.url), 'utf8');
const engineSource = fs.readFileSync(new URL('../assets/js/download-engine.js', import.meta.url), 'utf8');
const sandbox = vm.createContext({ window: {}, navigator: {}, console });
vm.runInContext(coreSource, sandbox);
vm.runInContext(engineSource, sandbox);
const KVault = sandbox.window.KVault;
assert.ok(KVault && typeof KVault.isChunkedTelegramDownload === 'function', 'KVault.isChunkedTelegramDownload 必须存在');
const isChunked = KVault.isChunkedTelegramDownload;

const TG_URL = 'https://vault.test/file/telegram%3Atg_1795745670921_trxvcl.apk';
const cases = [
  ['null file', null, TG_URL, false],
  ['Telegram 分片：显式标记', { fileSize: 900e6, telegramChunked: true }, TG_URL, true],
  ['迁移到 R2：storageType=r2（后台列表）', { fileSize: 49e6, storageType: 'r2' }, TG_URL, false],
  ['迁移到 R2：storageMode=r2', { fileSize: 49e6, storageMode: 'r2' }, TG_URL, false],
  ['迁移到 R2：storage=r2', { fileSize: 49e6, storage: 'r2' }, TG_URL, false],
  ['迁移到 R2：targetMode=r2', { fileSize: 49e6, targetMode: 'r2' }, TG_URL, false],
  ['迁移到 R2：storageType 在 metadata 里（本地历史）', { size: 49e6, metadata: { storageType: 'r2' } }, TG_URL, false],
  ['迁移到 R2：残留 telegramChunked=true 也不误判', { fileSize: 49e6, storageType: 'r2', telegramChunked: true }, TG_URL, false],
  ['迁移到 R2：历史条目 storageMode=telegram 但 metadata 已是 r2', { size: 49e6, storageMode: 'telegram', metadata: { storageType: 'r2' } }, TG_URL, false],
  ['分享页：telegramChunked=false', { fileSize: 900e6, telegramChunked: false }, TG_URL, false],
  ['Telegram 分片：storage=telegram', { fileSize: 100e6, storage: 'telegram' }, TG_URL, true],
  ['Telegram 分片：只有 URL 前缀 + 大文件', { size: 30 * 1024 * 1024 }, TG_URL, true],
  ['Telegram 小文件：不切片', { fileSize: 5 * 1024 * 1024 }, TG_URL, false],
  ['R2 普通大文件：URL 无 telegram 前缀', { fileSize: 900e6, storageType: 'r2' }, 'https://vault.test/file/r2%3Aabc.bin', false],
];

let failed = 0;
for (const [name, file, url, expected] of cases) {
  const actual = Boolean(isChunked(file, url));
  if (actual !== expected) {
    failed += 1;
    console.error(`[FAIL] ${name}: 期望 ${expected}，实际 ${actual}`);
  } else {
    console.log(`[OK]   ${name}`);
  }
}
if (failed) {
  console.error(`\n${failed} 个用例失败`);
  process.exit(1);
}
console.log('\n下载路径判定：全部通过');
