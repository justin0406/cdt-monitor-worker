// 编排层回归：租约异常必释放 / skipped 日志降噪 / 手动开机写状态 / 动作白名单
import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor } from '../src/monitor.ts';

function makeAccount(overrides = {}) {
  return {
    id: 7,
    access_key_id: 'LTAI5tTESTKEY123',
    access_key_secret: 'secret',
    region_id: 'cn-hangzhou',
    instance_id: 'i-123',
    max_traffic: 20,
    schedule_enabled: 0,
    start_time: '',
    stop_time: '',
    traffic_used: 3.5,
    instance_status: 'Running',
    updated_at: 0,
    last_keep_alive_at: 0,
    remark: '',
    site_type: 'china',
    threshold_gb: 0,
    stop_mode: '',
    stopped_mode: '',
    public_ip: '1.2.3.4',
    ...overrides,
  };
}

function makeFakeStore(opts = {}) {
  const calls = [];
  const handlers = {
    acquireLease: async () => (opts.lease === undefined ? true : opts.lease),
    getOpenEvent: async () => null,
    openEvent: async () => 1,
    getAccountById: async () => opts.account ?? null,
    getAllSettings: async () => opts.settings ?? {},
    getBillingCache: async () => null,
  };
  const names = [
    'acquireLease',
    'releaseLease',
    'addLog',
    'saveSetting',
    'saveSettings',
    'addHourlyStat',
    'addDailyStat',
    'updateAccountStatus',
    'updateLastKeepAlive',
    'getOpenEvent',
    'openEvent',
    'updateEvent',
    'closeEvent',
    'getAccountById',
    'getAllSettings',
    'getBillingCache',
    'setBillingCache',
  ];
  const store = { calls };
  for (const name of names) {
    store[name] = async (...args) => {
      calls.push({ name, args });
      if (opts.throwOn && opts.throwOn(name, args)) throw new Error(`boom:${name}`);
      if (handlers[name]) return handlers[name](...args);
      return undefined;
    };
  }
  return store;
}

function makeFakeClient(overrides = {}) {
  return {
    async getTraffic() { return 3.5; },
    async getInstance() {
      return { status: 'Running', stoppedMode: '', publicIp: '1.2.3.4', regionId: 'cn-hangzhou' };
    },
    async startInstance() {},
    async stopInstance(_account, mode) { return mode; },
    async getAccountBalance() { return { AvailableAmount: 10, Currency: 'CNY' }; },
    async getInstanceBill() { return { TotalCost: 1 }; },
    ...overrides,
  };
}

const fakeKeys = {
  async decryptAccount(account) { return account; },
  async decryptSettings(settings) { return settings; },
};

function makeCtx(overrides = {}) {
  return {
    settings: {},
    notifier: {
      notifySchedule: async () => true,
      notifyKeepalive: async () => true,
      sendTrafficWarning: async () => true,
    },
    currentTime: 1_800_000_000,
    currentUserTime: '2026-01-01 00:00:00',
    threshold: 95,
    shutdownMode: 'KeepCharging',
    thresholdAction: 'stop_and_notify',
    keepAlive: false,
    enableBilling: false,
    dryRun: false,
    runId: 'run-test',
    userInterval: 600,
    lastHeartbeat: 1_800_000_000,
    minutesNow: 0,
    ...overrides,
  };
}

test('C1 processAccount：处理中抛错时 finally 仍按 holder 释放租约', async () => {
  const account = makeAccount({ updated_at: 1_800_000_000 });
  const store = makeFakeStore({ throwOn: (name) => name === 'getOpenEvent' });
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  await assert.rejects(() => monitor.processAccount(account, makeCtx()), /boom:getOpenEvent/);
  const releases = store.calls.filter((c) => c.name === 'releaseLease');
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0].args, [7, 'run-test#7'], '必须按 holder 精确释放');
});

test('C1 processAccount：正常路径同样只释放一次租约并返回日志行', async () => {
  const account = makeAccount({ updated_at: 1_800_000_000 });
  const store = makeFakeStore();
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  const line = await monitor.processAccount(account, makeCtx());
  assert.match(line, /^\[LTAI5tTESTKEY123\] 无动作 \| 流量:17\.5% \| Running \| /);
  const releases = store.calls.filter((c) => c.name === 'releaseLease');
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0].args, [7, 'run-test#7']);
});

test('C1 processAccount：租约被占时 skipped 日志 5 分钟内只记一条，且不释放别人的租约', async () => {
  const store = makeFakeStore({ lease: false });
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  const account = makeAccount();
  const ctx = makeCtx();

  const r1 = await monitor.processAccount(account, ctx);
  const r2 = await monitor.processAccount(account, makeCtx({ settings: ctx.settings }));
  assert.match(r1, /skipped: lease held/);
  assert.match(r2, /skipped: lease held/);
  assert.equal(store.calls.filter((c) => c.name === 'addLog').length, 1, '5 分钟内重复 skipped 只记一条日志');
  assert.equal(store.calls.filter((c) => c.name === 'releaseLease').length, 0, '没抢到租约不能释放');

  await monitor.processAccount(account, makeCtx({ settings: ctx.settings, currentTime: ctx.currentTime + 301 }));
  assert.equal(store.calls.filter((c) => c.name === 'addLog').length, 2, '超过 5 分钟再次跳过重新记一条');
});

test('C2 controlInstance：手动 start 写回 Starting + updated_at=now，stop 写回 Stopping', async () => {
  const account = makeAccount({ instance_status: 'Stopped' });
  const store = makeFakeStore({
    account,
    settings: { dry_run: '0', keep_alive: '0', shutdown_mode: 'KeepCharging' },
  });
  const started = [];
  const client = makeFakeClient({
    async startInstance(a) { started.push(a.id); },
    async stopInstance(_a, mode) { return mode; },
  });
  const monitor = new Monitor(store, fakeKeys, client);

  const before = Math.floor(Date.now() / 1000);
  const res = await monitor.controlInstance(7, 'start');
  assert.equal(res.success, true);
  assert.deepEqual(started, [7]);
  const updates = store.calls.filter((c) => c.name === 'updateAccountStatus');
  assert.equal(updates.length, 1);
  const [id, traffic, status, updatedAt] = updates[0].args;
  assert.equal(id, 7);
  assert.equal(traffic, account.traffic_used);
  assert.equal(status, 'Starting');
  assert.ok(
    updatedAt >= before && updatedAt <= Math.floor(Date.now() / 1000),
    'updated_at 应写成当前时间（触发下一轮 cron 高频刷新，避免拿旧 Stopped 误跑保活）',
  );

  const resStop = await monitor.controlInstance(7, 'stop');
  assert.equal(resStop.success, true);
  const allUpdates = store.calls.filter((c) => c.name === 'updateAccountStatus');
  assert.equal(allUpdates.length, 2);
  assert.equal(allUpdates[1].args[2], 'Stopping');
  assert.equal(allUpdates[1].args[4], 'KeepCharging');
});

test('C2 controlInstance：非 start/stop 动作被白名单拒绝，不查库、不调阿里云、不写状态', async () => {
  const account = makeAccount();
  const store = makeFakeStore({ account, settings: { dry_run: '0' } });
  let called = 0;
  const client = makeFakeClient({
    async startInstance() { called++; },
    async stopInstance() { called++; return 'KeepCharging'; },
  });
  const monitor = new Monitor(store, fakeKeys, client);

  for (const act of ['reboot', '', 'start;drop', null, undefined]) {
    const res = await monitor.controlInstance(7, act);
    assert.equal(res.success, false);
  }
  assert.equal(called, 0);
  assert.equal(store.calls.filter((c) => c.name === 'getAccountById').length, 0, '白名单应在查库前拒绝');
  assert.equal(store.calls.filter((c) => c.name === 'updateAccountStatus').length, 0);
});

test('C2 controlInstance：start 失败时不写 Starting 状态', async () => {
  const account = makeAccount({ instance_status: 'Stopped' });
  const store = makeFakeStore({
    account,
    settings: { dry_run: '0', keep_alive: '0', shutdown_mode: 'KeepCharging' },
  });
  const client = makeFakeClient({
    async startInstance() { throw new Error('denied'); },
  });
  const monitor = new Monitor(store, fakeKeys, client);
  const res = await monitor.controlInstance(7, 'start');
  assert.equal(res.success, false);
  assert.equal(store.calls.filter((c) => c.name === 'updateAccountStatus').length, 0);
});
