// syncAccounts / updateAccountStatus 的 SQL 契约回归：
// 占位符个数与 bind 参数不一致时，D1 只在运行时才报错（typecheck 抓不到），
// 而这条路径一旦失败就是「保存配置」整轮失败、监控静默停摆。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';

/** 最小 D1 假实现：记录语句，并在 bind 时校验占位符数量 */
class FakeDb {
  constructor(rows = []) {
    this.rows = rows;
    this.log = [];
    this.batches = [];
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
      async all() {
        self.log.push({ sql, args: this.args });
        if (/PRAGMA table_info/.test(sql)) {
          return { results: ['id', 'access_key_id', 'access_key_secret', 'region_id', 'instance_id', 'max_traffic', 'schedule_enabled', 'start_time', 'stop_time', 'traffic_used', 'instance_status', 'updated_at', 'last_keep_alive_at', 'remark', 'site_type'].map((name) => ({ name })) };
        }
        if (/SELECT \* FROM accounts/.test(sql)) return { results: self.rows };
        return { results: [] };
      },
      async first() {
        self.log.push({ sql, args: this.args });
        return null;
      },
      async run() {
        self.log.push({ sql, args: this.args });
        return { success: true };
      },
    };
  }
  async batch(stmts) {
    this.batches.push(stmts);
    return stmts.map(() => ({ success: true }));
  }
}

const baseRow = {
  id: 1,
  access_key_id: 'LTAI-old',
  access_key_secret: 'enc:old',
  region_id: 'cn-hangzhou',
  instance_id: 'i-old',
  max_traffic: 20,
  schedule_enabled: 0,
  start_time: '',
  stop_time: '',
  traffic_used: 3,
  instance_status: 'Running',
  updated_at: 100,
  last_keep_alive_at: 0,
  remark: '',
  site_type: 'china',
};

test('syncAccounts：按 id 更新，写入实例级阈值与停机模式', async () => {
  const db = new FakeDb([baseRow]);
  const store = new Store(db);
  await store.syncAccounts([
    {
      id: 1,
      AccessKeyId: 'LTAI-new',
      AccessKeySecret: 'enc:new',
      regionId: 'cn-hangzhou',
      instanceId: 'i-old',
      maxTraffic: 20,
      thresholdGb: 12.5,
      stopMode: 'StopCharging',
      schedule: { enabled: true, startTime: '9:00', stopTime: '23:00' },
      remark: 'hk',
      siteType: 'international',
    },
  ]);
  const stmts = db.batches.at(-1);
  assert.equal(stmts.length, 1);
  assert.match(stmts[0].sql, /UPDATE accounts SET/);
  assert.match(stmts[0].sql, /threshold_gb=\?/);
  assert.equal(stmts[0].args.at(-3), 12.5);
  assert.equal(stmts[0].args.at(-2), 'StopCharging');
  assert.equal(stmts[0].args.at(-1), 1);
  assert.equal(stmts[0].args[6], '09:00'); // 落库前规范化
  assert.equal(stmts[0].args[7], '23:00');
});

test('syncAccounts：新增账号时额度按地域缺省（国内 20 / 海外 200）', async () => {
  const db = new FakeDb([]);
  const store = new Store(db);
  await store.syncAccounts([
    { AccessKeyId: 'A', AccessKeySecret: 's', regionId: 'cn-shanghai', instanceId: 'i-1', schedule: {} },
    { AccessKeyId: 'B', AccessKeySecret: 's', regionId: 'ap-southeast-1', instanceId: 'i-2', schedule: {} },
  ]);
  const stmts = db.batches.at(-1);
  assert.equal(stmts.length, 2);
  assert.equal(stmts[0].args[4], 20);
  assert.equal(stmts[1].args[4], 200);
});

test('syncAccounts：非法停机模式不落库（回落全局）', async () => {
  const db = new FakeDb([]);
  const store = new Store(db);
  await store.syncAccounts([
    { AccessKeyId: 'A', AccessKeySecret: 's', regionId: 'cn-shanghai', instanceId: 'i-1', stopMode: 'KeepCharging', schedule: {} },
  ]);
  // INSERT 的 bind 顺序是 [AK, ...params]，没有尾随 id
  assert.equal(db.batches.at(-1)[0].args.at(-1), '');
});

test('updateAccountStatus：不传回读字段时不动 stopped_mode/public_ip', async () => {
  const db = new FakeDb([]);
  const store = new Store(db);
  await store.updateAccountStatus(7, 1.5, 'Running', 1700000000);
  const sql = db.log.at(-1).sql;
  assert.equal(sql, 'UPDATE accounts SET traffic_used=?, instance_status=?, updated_at=? WHERE id=?');

  await store.updateAccountStatus(7, 1.5, 'Stopped', 1700000001, 'StopCharging', '1.2.3.4');
  const full = db.log.at(-1);
  assert.match(full.sql, /stopped_mode=\?/);
  assert.match(full.sql, /public_ip=\?/);
  assert.deepEqual(full.args, [1.5, 'Stopped', 1700000001, 'StopCharging', '1.2.3.4', 7]);
});
