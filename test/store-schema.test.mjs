// C16 schema 初始化回归：schema_version 快路径（1 次 D1 读）、单次 batch DDL、补列/旧表重建
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, SCHEMA_VERSION } from '../src/store.ts';

class FakeSchemaDb {
  constructor(opts = {}) {
    this.version = opts.version ?? null;
    this.settingsMissing = !!opts.settingsMissing;
    this.loginCols = opts.loginCols || [];
    this.accountCols = opts.accountCols || [];
    this.firstCalls = [];
    this.allCalls = [];
    this.runCalls = [];
    this.batches = [];
  }
  prepare(sql) {
    const db = this;
    return {
      sql,
      args: [],
      bind(...args) { this.args = args; return this; },
      async first() {
        db.firstCalls.push({ sql, args: this.args });
        if (db.settingsMissing) throw new Error('no such table: settings');
        return db.version === null ? null : { value: db.version };
      },
      async all() {
        db.allCalls.push({ sql, args: this.args });
        if (sql.startsWith('PRAGMA table_info(login_attempts)')) return { results: db.loginCols };
        if (sql.startsWith('PRAGMA table_info(accounts)')) return { results: db.accountCols };
        return { results: [] };
      },
      async run() {
        db.runCalls.push({ sql, args: this.args });
        return { success: true, meta: {} };
      },
    };
  }
  async batch(stmts) {
    this.batches.push(stmts.map((s) => ({ sql: s.sql, args: s.args })));
    return [];
  }
}

function resetSchemaFlag() {
  delete globalThis.__CDT_SCHEMA_READY__;
}

test('C16 ensureSchema：schema_version 命中时只读 1 次直接返回（isolate 内后续 0 次）', async () => {
  resetSchemaFlag();
  try {
    const db = new FakeSchemaDb({ version: SCHEMA_VERSION });
    const store = new Store(db);
    await store.ensureSchema();
    assert.equal(db.firstCalls.length, 1, '冷启动只 1 次 D1 读');
    assert.equal(db.allCalls.length, 0, '不跑 PRAGMA');
    assert.equal(db.runCalls.length, 0, '不逐条 run DDL');
    assert.equal(db.batches.length, 0, '不跑 batch');
    assert.equal(globalThis.__CDT_SCHEMA_READY__, true);

    await store.ensureSchema();
    assert.equal(db.firstCalls.length, 1, '同 isolate 第二次调用被内存标记短路');
  } finally {
    resetSchemaFlag();
  }
});

test('C16 ensureSchema：全新库（settings 表不存在）→ 一次 batch 建全部表 + 写 schema_version', async () => {
  resetSchemaFlag();
  try {
    const db = new FakeSchemaDb({ settingsMissing: true });
    const store = new Store(db);
    await store.ensureSchema();
    assert.equal(db.runCalls.length, 0, 'DDL 不再逐条串行 run');
    assert.equal(db.batches.length, 1, '全部 DDL 合并为一次 batch');
    const stmts = db.batches[0];
    assert.equal(stmts.length, 18, "全部建表/索引语句 + schema_version 一条");
    assert.ok(stmts.some((s) => /CREATE TABLE IF NOT EXISTS settings/.test(s.sql)));
    assert.ok(stmts.some((s) => /CREATE TABLE IF NOT EXISTS account_leases/.test(s.sql)));
    assert.ok(stmts.some((s) => /CREATE INDEX IF NOT EXISTS idx_events_started/.test(s.sql)));
    assert.equal(
      stmts.some((s) => /ALTER TABLE/.test(s.sql)),
      false,
      '全新库建表语句已含全部列，不应再 ALTER',
    );
    const last = stmts[stmts.length - 1];
    assert.match(last.sql, /INSERT OR REPLACE INTO settings \(key, value\) VALUES \('schema_version', '1'\)/);
    assert.equal(globalThis.__CDT_SCHEMA_READY__, true);
  } finally {
    resetSchemaFlag();
  }
});

test('C16 ensureSchema：老库缺列时把 4 条 ALTER 一并塞进同一个 batch；列已齐则不加', async () => {
  resetSchemaFlag();
  try {
    const db = new FakeSchemaDb({
      version: '0',
      accountCols: [{ name: 'id' }, { name: 'threshold_gb' }],
    });
    await new Store(db).ensureSchema();
    assert.equal(db.batches.length, 1);
    const alters = db.batches[0].filter((s) => /^ALTER TABLE accounts ADD COLUMN/.test(s.sql));
    assert.deepEqual(alters.map((s) => s.sql.match(/ADD COLUMN (\w+)/)[1]), ['stop_mode', 'stopped_mode', 'public_ip']);

    resetSchemaFlag();
    const full = ['threshold_gb', 'stop_mode', 'stopped_mode', 'public_ip'].map((name) => ({ name }));
    const db2 = new FakeSchemaDb({ version: '0', accountCols: full });
    await new Store(db2).ensureSchema();
    assert.equal(db2.batches[0].some((s) => /ALTER TABLE/.test(s.sql)), false);
  } finally {
    resetSchemaFlag();
  }
});

test('C16 ensureSchema：旧版行式 login_attempts 先 DROP 再建表（同一 batch 内保持顺序）', async () => {
  resetSchemaFlag();
  try {
    const db = new FakeSchemaDb({
      version: '0',
      loginCols: [{ name: 'id' }, { name: 'ip' }, { name: 'attempt_time' }],
    });
    await new Store(db).ensureSchema();
    const sqls = db.batches[0].map((s) => s.sql);
    const dropIdx = sqls.indexOf('DROP TABLE login_attempts');
    const createIdx = sqls.findIndex((s) => /CREATE TABLE IF NOT EXISTS login_attempts/.test(s));
    assert.ok(sqls.includes('DROP INDEX IF EXISTS idx_login_ip_time'));
    assert.ok(dropIdx >= 0 && createIdx > dropIdx, 'DROP 必须在 CREATE 之前');
  } finally {
    resetSchemaFlag();
  }
});

test('C16 ensureSchema：已是桶式 login_attempts 不重建；batch 失败不置 ready 标记（下次重试）', async () => {
  resetSchemaFlag();
  try {
    const db = new FakeSchemaDb({
      settingsMissing: true,
      loginCols: [{ name: 'bucket' }, { name: 'attempts' }, { name: 'expires_at' }],
    });
    await new Store(db).ensureSchema();
    assert.equal(db.batches[0].some((s) => /DROP TABLE login_attempts/.test(s.sql)), false);

    resetSchemaFlag();
    const failing = new FakeSchemaDb({ settingsMissing: true });
    failing.batch = async () => { throw new Error('D1 batch failed'); };
    await assert.rejects(() => new Store(failing).ensureSchema(), /D1 batch failed/);
    assert.notEqual(globalThis.__CDT_SCHEMA_READY__, true, '失败后必须允许下次请求重试');
  } finally {
    resetSchemaFlag();
  }
});
