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
        return null;
      },
      async all() {
        return { results: [] };
      },
    };
  }
  async batch() {
    return [];
  }
}

test('抢租约：旧租约过期 → UPDATE 命中即成功，不再 INSERT', async () => {
  const db = new FakeDb([1, 1]);
  const store = new Store(db);
  assert.equal(await store.acquireLease(7, 300, 'runA#7', 1000), true);
  assert.equal(db.log.length, 1, 'UPDATE 命中后不应再发 INSERT');
  assert.match(db.log[0].sql, /^UPDATE account_leases/);
  assert.match(db.log[0].sql, /expires_at<\?/, '必须带过期条件，否则会把在用的租约抢走');
  assert.deepEqual(db.log[0].args, [1300, 'runA#7', 7, 1000], '过期时间 = now + ttl');
});

test('抢租约：还没有行 → UPDATE 0 行、INSERT OR IGNORE 成功', async () => {
  const db = new FakeDb([0, 1]);
  const store = new Store(db);
  assert.equal(await store.acquireLease(7, 300, 'runB#7', 2000), true);
  assert.equal(db.log.length, 2);
  assert.match(db.log[1].sql, /^INSERT OR IGNORE INTO account_leases/);
});

test('抢租约：别人正持有且未过期 → 两步都 0 行，返回 false', async () => {
  const db = new FakeDb([0, 0]);
  const store = new Store(db);
  assert.equal(await store.acquireLease(7, 300, 'runC#7', 3000), false);
});

test('抢租约：ttl 有下限，负数/极小值不会造出「一抢就过期」的租约', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  await store.acquireLease(7, 0, 'runD#7', 5000);
  assert.equal(db.log[0].args[0], 5030, 'ttl 至少 30 秒');
});

test('释放租约：只删自己的 holder', async () => {
  const db = new FakeDb([1]);
  const store = new Store(db);
  await store.releaseLease(7, 'runA#7');
  assert.match(db.log[0].sql, /^DELETE FROM account_leases WHERE account_id=\? AND holder=\?/);
  assert.deepEqual(db.log[0].args, [7, 'runA#7'], '不带 holder 会替别人解锁');
});
