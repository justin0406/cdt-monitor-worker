// 按行租约的 SQL 契约回归：抢锁靠「UPDATE 过期行」+「INSERT OR IGNORE」两步的
// changes 判定，写错一处就会「所有人都抢到」或「永远抢不到」——前者重复开关机，
// 后者监控静默停摆，都是线上极难复现的问题。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';

class FakeDb {
  constructor(changes) {
    this.changes = changes.slice(); // 每次 run 依次返回的 changes
    this.log = [];
    this.batches = [];
    this.firstRow = null; // first() 返回的行（登录占位读回计数用）
  }
  prepare(sql) {
    const self = this;
    return {
      sql,
      args: [],
      bind(...args) {
        const expected = (sql.match(/\?/g) || []).length;
        assert.equal(args.length, expected, `占位符不匹配: ${sql.slice(0, 80)}`);
        this.args = args;
        return this;
      },
      async run() {
        self.log.push({ sql, args: this.args });
        const changes = self.changes.length ? self.changes.shift() : 0;
        return { success: true, meta: { changes } };
      },
      async first() {
        self.log.push({ sql, args: this.args });
        return self.firstRow;
      },
      async all() {
        return { results: [] };
      },
    };
  }
  async batch(stmts) {
    this.batches.push(stmts.map((st) => ({ sql: st.sql, args: st.args })));
    return [];
  }
}

test('C16 抢租约：单条 upsert（INSERT … ON CONFLICT DO UPDATE … WHERE 过期）一次往返', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  assert.equal(await store.acquireLease(7, 300, 'runA#7', 1000), true);
  assert.equal(db.log.length, 1, '无论新建还是抢占都只有一条语句');
  assert.match(db.log[0].sql, /^INSERT INTO account_leases \(account_id, expires_at, holder\)/);
  assert.match(db.log[0].sql, /ON CONFLICT\(account_id\) DO UPDATE/);
  assert.match(db.log[0].sql, /WHERE account_leases\.expires_at < \?/, '必须带过期条件，否则会把在用的租约抢走');
  assert.deepEqual(db.log[0].args, [7, 1300, 'runA#7', 1000], '占位符顺序：id, expires, holder, at；过期时间 = now + ttl');
});

test('C16 抢租约：别人正持有且未过期 → WHERE 不成立 changes=0，返回 false', async () => {
  const db = new FakeDb([0]);
  const store = new Store(db);
  assert.equal(await store.acquireLease(7, 300, 'runC#7', 3000), false);
  assert.equal(db.log.length, 1);
});

test('C16 抢租约：ttl 有下限，负数/极小值不会造出「一抢就过期」的租约', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  await store.acquireLease(7, 0, 'runD#7', 5000);
  assert.equal(db.log[0].args[1], 5030, 'ttl 至少 30 秒');
});

test('释放租约：只删自己的 holder', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  await store.releaseLease(7, 'runA#7');
  assert.match(db.log[0].sql, /^DELETE FROM account_leases WHERE account_id=\? AND holder=\?/);
  assert.deepEqual(db.log[0].args, [7, 'runA#7'], '不带 holder 会替别人解锁');
});

test('监控锁：首次插入锁值带 runId，返回 holder', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  const holder = await store.acquireMonitorLock(170, 'run1');
  assert.match(holder, /^\d+#run1$/);
  assert.equal(db.log.length, 1);
  assert.match(db.log[0].sql, /^INSERT OR IGNORE INTO settings/);
  assert.deepEqual(db.log[0].args, ['monitor_lock', holder]);
});

test('监控锁：已有锁时按 # 前时间戳判断过期并抢占，成功返回新 holder', async () => {
  const db = new FakeDb([0, 1]);
  const store = new Store(db);
  const holder = await store.acquireMonitorLock(170, 'run2');
  assert.match(holder, /^\d+#run2$/);
  assert.equal(db.log.length, 2);
  const upd = db.log[1];
  assert.match(upd.sql, /^UPDATE settings SET value = \? WHERE key = \?/);
  assert.match(upd.sql, /instr\(value, '#'\)/, '必须按 # 前的时间戳比较，兼容旧版纯数字锁值');
  const ts = Number(holder.split('#')[0]);
  assert.deepEqual(upd.args, [holder, 'monitor_lock', ts - 170]);
});

test('监控锁：未过期被他人持有 → 两步都 0 行，返回 null', async () => {
  const db = new FakeDb([0, 0]);
  const store = new Store(db);
  assert.equal(await store.acquireMonitorLock(170, 'run3'), null);
});

test('监控锁释放：条件更新，只清自己持有的锁（超时被抢占后不清新锁）', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  await store.releaseMonitorLock('1700000000#runA');
  assert.match(db.log[0].sql, /^UPDATE settings SET value = '0' WHERE key = \? AND value = \?/);
  assert.deepEqual(db.log[0].args, ['monitor_lock', '1700000000#runA']);
  assert.equal(db.batches.length, 0);
});

test('C16 监控锁释放 + last_monitor_run 合并为一次 batch（同一往返）', async () => {
  const db = new FakeDb([]);
  const store = new Store(db);
  await store.releaseMonitorLock('1700000000#runA', 1800000123);
  assert.equal(db.log.length, 0, '不应再单独 run 一次释放语句');
  assert.equal(db.batches.length, 1);
  const [first, second] = db.batches[0];
  assert.match(first.sql, /^UPDATE settings SET value = '0' WHERE key = \? AND value = \?/);
  assert.deepEqual(first.args, ['monitor_lock', '1700000000#runA']);
  assert.match(second.sql, /^INSERT OR REPLACE INTO settings \(key, value\) VALUES \(\?, \?\)/);
  assert.deepEqual(second.args, ['last_monitor_run', '1800000123']);
});

test('C5 登录占位：先原子 upsert 自增，再读回占位后的计数', async () => {
  const db = new FakeDb([1]);
  db.firstRow = { attempts: 6, expires_at: 9999999999 };
  const store = new Store(db);
  assert.equal(await store.reserveLoginAttempt('1.2.3.4'), 6);
  assert.match(db.log[0].sql, /^INSERT INTO login_attempts/);
  assert.match(db.log[0].sql, /ON CONFLICT\(bucket\) DO UPDATE/);
  assert.equal(db.log[0].args[0], '1.2.3.4');
  assert.match(db.log[1].sql, /^SELECT attempts, expires_at FROM login_attempts WHERE bucket = \?/);
  assert.deepEqual(db.log[1].args, ['1.2.3.4']);
});

test('C5 登录占位：窗口已过期的行按 0 计（调用方从 1 重新开始）', async () => {
  const db = new FakeDb([1]);
  db.firstRow = { attempts: 99, expires_at: 1 };
  const store = new Store(db);
  assert.equal(await store.reserveLoginAttempt('1.2.3.4'), 0);
});

test('C13 首启占位锁：INSERT OR IGNORE 抢占，陈旧占位按 TTL 可抢占，成功后释放', async () => {
  const db1 = new FakeDb([1]);
  const store1 = new Store(db1);
  assert.equal(await store1.claimSetupLock(60, 1000), true);
  assert.match(db1.log[0].sql, /^INSERT OR IGNORE INTO settings \(key, value\) VALUES \('setup_lock', \?\)/);
  assert.deepEqual(db1.log[0].args, ['1000']);

  // 已有未过期占位 → insert 0 changes，update 条件（陈旧）也 0 → 抢不到
  const db2 = new FakeDb([0, 0]);
  const store2 = new Store(db2);
  assert.equal(await store2.claimSetupLock(60, 1000), false);
  assert.match(db2.log[1].sql, /^UPDATE settings SET value = \? WHERE key = 'setup_lock' AND CAST\(value AS INTEGER\) < \?/);
  assert.deepEqual(db2.log[1].args, ['1000', 940]);

  // 已有占位但已超过 TTL → update 命中可接管
  const db3 = new FakeDb([0, 1]);
  const store3 = new Store(db3);
  assert.equal(await store3.claimSetupLock(60, 1000), true);

  const db4 = new FakeDb([1]);
  const store4 = new Store(db4);
  await store4.releaseSetupLock();
  assert.match(db4.log[0].sql, /^DELETE FROM settings WHERE key = 'setup_lock'$/);
});
