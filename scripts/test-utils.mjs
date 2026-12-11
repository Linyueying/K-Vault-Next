/**
 * 测试共用工具：在内存 SQLite 上按顺序应用全部迁移。
 *
 * 为什么要按序全量加载而不是逐个写死文件名：
 *   migrations/ 是会随迭代增长的（0001 → 0002 → ...）。如果每个测试都硬编码
 *   `readFileSync('migrations/0001_files.sql')`，那么每加一个迁移就要改一遍
 *   所有测试 —— 漏改的测试会因为"列不存在"而失败，且失败信息（no such column）
 *   看起来像业务代码 bug，白白浪费排查时间。
 *
 * 这里按文件名排序全量 exec，新增迁移自动生效，测试与生产 schema 永远同步。
 *
 * @module test-utils
 */

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, '..');

// Execute the synchronous page-specific scripts in the same order as the real admin entry.
export function readAdminAppSource(html = readFileSync(join(ROOT, 'admin.html'), 'utf8'), root = ROOT) {
  const footer = html.split('<script src="/assets/vendor/qrcode.js"></script>')[1] || '';
  const files = [...footer.matchAll(/<script src="\/(assets\/js\/[\w-]+\.js)"><\/script>/g)].map(m => m[1]);
  if (files.at(-1) !== 'assets/js/admin.js' || new Set(files).size !== files.length) {
    throw new Error('Expected synchronous admin scripts followed by one admin.js after QRCode');
  }
  return files.map(file => readFileSync(join(root, file), 'utf8')).join('\n');
}

// Capture the Vue options from the shipped entrypoint, not text between two adjacent methods.
export function readAdminOptions(globals = {}) {
  let options;
  runInNewContext(readAdminAppSource(), { window: {}, ...globals,
    Vue: { createApp(app) { options = app; return { mount() {} }; } },
  });
  return options;
}

/** 迁移目录（按文件名升序 = 执行顺序）。 */
export function migrationFiles() {
  const dir = join(ROOT, 'migrations');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => join(dir, name));
}

/**
 * 建一个内存 SQLite，按序应用全部迁移。
 * @returns {DatabaseSync}
 */
export function openMigratedDb() {
  const db = new DatabaseSync(':memory:');
  for (const file of migrationFiles()) {
    db.exec(readFileSync(file, 'utf8'));
  }
  return db;
}

/**
 * 把 node:sqlite 的 DatabaseSync 包装成 D1 的调用面
 * （prepare().bind().first()/all()/run()）。
 *
 * @param {DatabaseSync} db
 * @returns {{prepare: (sql: string) => any}}
 */
export function wrapAsD1(db) {
  const wrap = (sql, params = []) => ({
    bind(...args) { return wrap(sql, args); },
    async first() {
      return db.prepare(sql).get(...params) ?? null;
    },
    async all() {
      return { results: db.prepare(sql).all(...params) };
    },
    execute() {
      if (/^\s*SELECT\b/i.test(sql)) return { results: db.prepare(sql).all(...params) };
      const { changes } = db.prepare(sql).run(...params);
      return { success: true, meta: { changes } };
    },
    async run() { return this.execute(); },
  });
  return {
    prepare: sql => wrap(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

/**
 * 一步构造「带全量迁移的内存 D1 环境」。
 * @returns {{_db: DatabaseSync, DB: object}}
 */
export function makeMigratedEnv() {
  const db = openMigratedDb();
  return { _db: db, DB: wrapAsD1(db) };
}

/**
 * Node 没有 workerd 的 FixedLengthStream。
 *
 * 上传链路用 `new FixedLengthStream(bytes)` 做长度约束后再 pipeTo，测试环境缺这个
 * 全局类就只能走降级分支。这里用 TransformStream 模拟同样的约束：超出长度立刻抛，
 * 结束时不符也抛 —— 与 workerd 的行为一致，能真实暴露「少写/多写」的缺陷。
 *
 * 幂等，可重复调用。
 */
export function installFixedLengthStream() {
  if (typeof globalThis.FixedLengthStream === 'function') return;
  globalThis.FixedLengthStream = class FixedLengthStream extends TransformStream {
    constructor(expectedLength) {
      let seen = 0;
      super({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > expectedLength) throw new Error(`FixedLengthStream exceeded ${expectedLength} bytes`);
          controller.enqueue(chunk);
        },
        flush() {
          if (seen !== expectedLength) throw new Error(`FixedLengthStream ended prematurely: ${seen} !== ${expectedLength}`);
        },
      });
    }
  };
}

// The upload workbench's page modules are deferred classic scripts. Read their actual order.
export function readUploadAppSource({ root = ROOT, engine = false } = {}) {
  const html = readFileSync(join(root, 'upload.html'), 'utf8');
  const tags = [...html.matchAll(/<script\b([^>]*?)\bsrc=["']\/(assets\/js\/index(?:-[\w-]+)?\.js)(?:\?[^"']*)?["']([^>]*)><\/script>/gi)];
  const files = tags.map(([, before, file, after]) => {
    const attrs = before + ' ' + after;
    if (!/\bdefer\b/i.test(attrs) || /\basync\b|\btype\s*=\s*["']module["']/i.test(attrs)) throw new Error('Expected a deferred classic upload script: ' + file);
    return file;
  });
  if (files.at(-1) !== 'assets/js/index.js' || new Set(files).size !== files.length) throw new Error('Expected upload modules followed by one index.js');
  if (engine) files.unshift('assets/js/upload-engine.js');
  if (html.includes('/assets/js/device-preferences.js')) files.unshift('assets/js/device-preferences.js');
  return files.map(file => readFileSync(join(root, file), 'utf8')).join('\n');
}
