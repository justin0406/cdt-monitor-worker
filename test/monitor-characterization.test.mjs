// processAccount 行为 characterization：重构（抽步骤函数 + AccountRunState + deps）前后必须逐条等价
import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor } from '../src/monitor.ts';
import { shanghaiDate, shanghaiHourMinute } from '../src/store.ts';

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
  const state = { openEvent: opts.openEvent ?? null, billingCache: opts.billingCache ?? {} };
  const handlers = {
    acquireLease: async () => (opts.lease === undefined ? true : opts.lease),
    getOpenEvent: async () => state.openEvent,
    openEvent: async () => 1,
    getBillingCache: async (_id, type) => state.billingCache[type] ?? null,
    getAccounts: async () => opts.accounts ?? [],
    acquireMonitorLock: async (_ttl, runId) => `1700000000#${runId}`,
    ...opts.handlers,
  };
  const names = [
    'acquireLease', 'releaseLease', 'addLog', 'saveSetting', 'saveSettings',
    'addHourlyStat', 'addDailyStat', 'updateAccountStatus', 'updateLastKeepAlive',
    'getOpenEvent', 'openEvent', 'updateEvent', 'closeEvent', 'getBillingCache', 'setBillingCache',
    'getAccountById', 'getAllSettings', 'getAccounts', 'acquireMonitorLock', 'releaseMonitorLock',
  ];
  const store = { calls, state };
  for (const name of names) {
    store[name] = async (...args) => {
      calls.push({ name, args });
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
    currentUserTime: '2026-01-15 08:00:00',
    threshold: 95,
    shutdownMode: 'KeepCharging',
    thresholdAction: 'stop_and_notify',
    keepAlive: false,
    enableBilling: false,
    dryRun: false,
    runId: 'run-test',
    userInterval: 600,
    lastHeartbeat: 0,
    minutesNow: 0,
    ...overrides,
  };
}

const callsOf = (store, name) => store.calls.filter((c) => c.name === name);

test('char 正常采集：读数写库 + 小时/日统计 + 心跳日志', async () => {
  const account = makeAccount({ updated_at: 0 });
  const store = makeFakeStore();
  const client = makeFakeClient({
    async getTraffic() { return 4; },
    async getInstance() { return { status: 'Running', stoppedMode: 'StopCharging', publicIp: '5.6.7.8', regionId: 'cn-hangzhou' }; },
  });
  const monitor = new Monitor(store, fakeKeys, client);
  const line = await monitor.processAccount(account, makeCtx());
  assert.equal(line, '[LTAI5tTESTKEY123] 无动作 | 流量:20% | Running | 已更新 [稳定态]');
  assert.deepEqual(callsOf(store, 'addHourlyStat').map((c) => c.args), [[7, 4]]);
  assert.deepEqual(callsOf(store, 'addDailyStat').map((c) => c.args), [[7, 4]]);
  assert.deepEqual(callsOf(store, 'updateAccountStatus').map((c) => c.args), [
    [7, 4, 'Running', 1_800_000_000, 'StopCharging', '5.6.7.8'],
  ]);
  assert.deepEqual(callsOf(store, 'addLog').map((c) => [c.args[0], c.args[1]]), [
    ['heartbeat', '[LTAI5tTESTKEY123] 无动作 | 流量:20% | Running | 已更新 [稳定态]'],
  ]);
  assert.deepEqual(callsOf(store, 'releaseLease').map((c) => c.args), [[7, 'run-test#7']]);
});

test('char 缓存命中：未到采集间隔不调阿里云、不写状态，日志标缓存剩余秒数', async () => {
  if (shanghaiHourMinute().m === '00') return; // 整点强制采集，跳过该分钟的缓存路径断言
  const account = makeAccount({ updated_at: 1_800_000_000 });
  const store = makeFakeStore();
  let apiCalls = 0;
  const client = makeFakeClient({
    async getTraffic() { apiCalls++; return 3.5; },
    async getInstance() { apiCalls++; return { status: 'Running', stoppedMode: '', publicIp: '', regionId: '' }; },
  });
  const monitor = new Monitor(store, fakeKeys, client);
  const line = await monitor.processAccount(account, makeCtx());
  assert.equal(apiCalls, 0);
  assert.equal(line, '[LTAI5tTESTKEY123] 无动作 | 流量:17.5% | Running | 缓存(600s)');
  assert.equal(callsOf(store, 'updateAccountStatus').length, 0);
  assert.equal(callsOf(store, 'addHourlyStat').length, 0);
  assert.deepEqual(callsOf(store, 'addLog').map((c) => [c.args[0], c.args[1]]), [
    ['heartbeat', '[LTAI5tTESTKEY123] 无动作 | 流量:17.5% | Running | 缓存(600s)'],
  ]);
});

test('char 退避中：backoff 未到期不采集，日志标退避剩余秒数', async () => {
  const account = makeAccount({ updated_at: 0 });
  const settings = { backoff_7: String(1_800_000_120) };
  const store = makeFakeStore();
  let apiCalls = 0;
  const client = makeFakeClient({
    async getTraffic() { apiCalls++; return 3.5; },
    async getInstance() { apiCalls++; return { status: 'Running', stoppedMode: '', publicIp: '', regionId: '' }; },
  });
  const monitor = new Monitor(store, fakeKeys, client);
  const line = await monitor.processAccount(account, makeCtx({ settings }));
  assert.equal(apiCalls, 0);
  assert.match(line, /\| 缓存\(接口退避中,120s\)$/);
  assert.equal(callsOf(store, 'saveSetting').length, 0);
});

test('char 阈值超限：关机 + 写 Stopping + 首次告警；已告警不重发；回落清零', async () => {
  const account = makeAccount({ updated_at: 0 });
  const store = makeFakeStore();
  const stopCalls = [];
  const warns = [];
  const client = makeFakeClient({
    async getTraffic() { return 19.5; },
    async getInstance() { return { status: 'Running', stoppedMode: '', publicIp: '1.2.3.4', regionId: 'cn-hangzhou' }; },
    async stopInstance(_a, mode) { stopCalls.push(mode); return mode; },
  });
  const ctx = makeCtx();
  ctx.notifier.sendTrafficWarning = async (...args) => { warns.push(args); return true; };
  const monitor = new Monitor(store, fakeKeys, client);

  const line = await monitor.processAccount(account, ctx);
  assert.equal(line, '[LTAI5tTESTKEY123] 超限关机(KeepCharging) | 流量:97.5%[警告] | Stopping | 已更新 [稳定态]');
  assert.deepEqual(stopCalls, ['KeepCharging']);
  assert.deepEqual(callsOf(store, 'updateAccountStatus').map((c) => [c.args[2], c.args[3]]), [
    ['Running', 1_800_000_000],
    ['Stopping', 1_800_000_000],
  ]);
  assert.deepEqual(callsOf(store, 'saveSetting').map((c) => c.args), [['alert_7', '1']]);
  assert.equal(warns.length, 1);
  // 注意：现状 actions.push('超限关机(KeepCharging)') 带模式后缀，statusText 的 includes('超限关机') 为 false
  // → 通知里实际是「超限」；characterization 锁定现状，重构不改行为
  assert.deepEqual(warns[0], ['LTAI5tTESTKEY123', 19.5, 97.5, '超限', 95, undefined]);
  assert.ok(callsOf(store, 'addLog').some((c) => c.args[0] === 'warning' && /流量超限自动关机/.test(c.args[1])));

  // 第二次：已告警 → 仍尝试关机但不重复通知
  const store2 = makeFakeStore();
  const warns2 = [];
  const ctx2 = makeCtx({ settings: { alert_7: '1' } });
  ctx2.notifier.sendTrafficWarning = async (...args) => { warns2.push(args); return true; };
  await new Monitor(store2, fakeKeys, client).processAccount(account, ctx2);
  assert.equal(warns2.length, 0, '已告警不重发');
  assert.equal(callsOf(store2, 'saveSetting').length, 0);

  // 回落：清零 alert_7 并记 info
  const store3 = makeFakeStore();
  const client3 = makeFakeClient({
    async getTraffic() { return 1; },
    async getInstance() { return { status: 'Running', stoppedMode: '', publicIp: '1.2.3.4', regionId: 'cn-hangzhou' }; },
  });
  const line3 = await new Monitor(store3, fakeKeys, client3).processAccount(
    account,
    makeCtx({ settings: { alert_7: '1' } }),
  );
  assert.match(line3, /\| 流量:5% \| Running \| 已更新 \[稳定态\]$/);
  assert.deepEqual(callsOf(store3, 'saveSetting').map((c) => c.args), [['alert_7', '0']]);
  assert.ok(callsOf(store3, 'addLog').some((c) => c.args[0] === 'info' && /流量回落至阈值以下/.test(c.args[1])));
});

test('char 保活启动：Stopped → 建事件 + 通知 + 开机 + Starting；干燥/演练路径由既有测试覆盖', async () => {
  const account = makeAccount({ instance_status: 'Stopped', updated_at: 0 });
  const store = makeFakeStore();
  const started = [];
  const events = [];
  const notifies = [];
  const client = makeFakeClient({
    async getTraffic() { return 3.5; },
    async getInstance() { return { status: 'Stopped', stoppedMode: 'KeepCharging', publicIp: '', regionId: 'cn-hangzhou' }; },
    async startInstance(a) { started.push(a.id); },
  });
  const ctx = makeCtx({ keepAlive: true });
  ctx.notifier.notifyKeepalive = async (...args) => { notifies.push(args); return true; };
  const monitor = new Monitor(store, fakeKeys, client);
  const line = await monitor.processAccount(account, ctx);
  assert.match(line, /保活启动/);
  assert.deepEqual(started, [7]);
  assert.deepEqual(callsOf(store, 'openEvent').map((c) => c.args.slice(0, 2)), [[7, 'keepalive']]);
  const evUpdate = callsOf(store, 'updateEvent');
  assert.equal(evUpdate.length, 1);
  assert.equal(evUpdate[0].args[0], 1);
  assert.deepEqual(evUpdate[0].args[1], { attempts: 1, detail: '第 1 次下发开机成功，等待就绪' });
  assert.deepEqual(callsOf(store, 'updateLastKeepAlive').map((c) => c.args), [[7, 1_800_000_000]]);
  const statuses = callsOf(store, 'updateAccountStatus').map((c) => c.args[2]);
  assert.deepEqual(statuses, ['Stopped', 'Starting']);
  assert.equal(notifies[0][0], 'started');
  assert.equal(notifies[0][2].attempts, 1);
});

test('char 保活恢复：已有事件 + 读到 Running → 关闭事件 + 恢复通知；未尝试过不发通知', async () => {
  const openEvent = { id: 9, account_id: 7, kind: 'keepalive', status: 'running', attempts: 2, started_at: 1_800_000_000 - 600 };
  const account = makeAccount({ instance_status: 'Running', updated_at: 0 });
  const store = makeFakeStore({ openEvent });
  const notifies = [];
  const client = makeFakeClient();
  const ctx = makeCtx({ keepAlive: true });
  ctx.notifier.notifyKeepalive = async (...args) => { notifies.push(args); return true; };
  const line = await new Monitor(store, fakeKeys, client).processAccount(account, ctx);
  assert.match(line, /保活恢复/);
  assert.equal(callsOf(store, 'closeEvent').length, 1);
  assert.equal(callsOf(store, 'closeEvent')[0].args[0], 9);
  assert.equal(callsOf(store, 'closeEvent')[0].args[1], 'done');
  assert.equal(notifies[0][0], 'recovered');
  assert.equal(notifies[0][2].attempts, 2);

  // 未尝试过（attempts=0）的观察事件：收尾但不发恢复通知
  const store2 = makeFakeStore({ openEvent: { ...openEvent, attempts: 0 } });
  const notifies2 = [];
  const ctx2 = makeCtx({ keepAlive: true });
  ctx2.notifier.notifyKeepalive = async (...args) => { notifies2.push(args); return true; };
  await new Monitor(store2, fakeKeys, client).processAccount(account, ctx2);
  assert.equal(callsOf(store2, 'closeEvent').length, 1);
  assert.equal(notifies2.length, 0);
  assert.ok(callsOf(store2, 'addLog').some((c) => /保活事件收尾/.test(c.args[1])));
});

test('char 保活关闭/熔断：仅静默收尾进行中的事件，不下发开机', async () => {
  const openEvent = { id: 9, account_id: 7, kind: 'keepalive', status: 'running', attempts: 2, started_at: 1_800_000_000 - 600 };
  const account = makeAccount({ instance_status: 'Stopped', updated_at: 0 });
  let starts = 0;
  const client = makeFakeClient({
    async getInstance() { return { status: 'Stopped', stoppedMode: '', publicIp: '', regionId: 'cn-hangzhou' }; },
    async startInstance() { starts++; },
  });
  const store = makeFakeStore({ openEvent });
  await new Monitor(store, fakeKeys, client).processAccount(account, makeCtx({ keepAlive: false }));
  assert.equal(starts, 0);
  assert.equal(callsOf(store, 'closeEvent').length, 1);
  assert.match(callsOf(store, 'closeEvent')[0].args[2], /保活已关闭（共尝试 2 次）/);

  // 熔断（超限）优先于保活
  const store2 = makeFakeStore({ openEvent });
  const client2 = makeFakeClient({
    async getTraffic() { return 19.5; },
    async getInstance() { return { status: 'Stopped', stoppedMode: '', publicIp: '', regionId: 'cn-hangzhou' }; },
    async startInstance() { starts++; },
  });
  await new Monitor(store2, fakeKeys, client2).processAccount(account, makeCtx({ keepAlive: true }));
  assert.equal(starts, 0);
  assert.match(callsOf(store2, 'closeEvent')[0].args[2], /流量已达阈值，暂停保活（共尝试 2 次）/);
});

test('char 定时启动：写去重键 + 通知 + 强制过渡态 Starting；同日第二次不再执行', async () => {
  const account = makeAccount({ updated_at: 0, schedule_enabled: 1, start_time: '10:00', stop_time: '' });
  const store = makeFakeStore();
  const started = [];
  const notifies = [];
  const client = makeFakeClient({
    async startInstance(a) { started.push(a.id); },
  });
  const ctx = makeCtx({ minutesNow: 10 * 60 });
  ctx.notifier.notifySchedule = async (...args) => { notifies.push(args); return true; };
  const monitor = new Monitor(store, fakeKeys, client);
  const line = await monitor.processAccount(account, ctx);
  const key = `${shanghaiDate(1_800_000_000)} 10:00`;
  assert.equal(line, '[LTAI5tTESTKEY123] 定时启动 | 流量:17.5% | Running | 已更新 [稳定态] -> 强制过渡态');
  assert.deepEqual(started, [7]);
  assert.deepEqual(notifies, [['定时启动', account, '计划任务已触发，实例正在启动。']]);
  assert.deepEqual(callsOf(store, 'saveSetting').map((c) => c.args), [['sched_start_7', key]]);
  const statuses = callsOf(store, 'updateAccountStatus').map((c) => c.args.slice(0, 4));
  assert.deepEqual(statuses, [
    [7, 3.5, 'Running', 1_800_000_000],
    [7, 3.5, 'Starting', 1_800_000_000],
  ]);

  // 已执行过：不再启动、不再通知
  const store2 = makeFakeStore();
  const started2 = [];
  const notifies2 = [];
  const ctx2 = makeCtx({ minutesNow: 10 * 60, settings: { sched_start_7: key } });
  ctx2.notifier.notifySchedule = async (...args) => { notifies2.push(args); return true; };
  const line2 = await new Monitor(store2, fakeKeys, makeFakeClient({ async startInstance(a) { started2.push(a.id); } })).processAccount(account, ctx2);
  assert.equal(started2.length, 0);
  assert.equal(notifies2.length, 0);
  assert.equal(line2, '[LTAI5tTESTKEY123] 无动作 | 流量:17.5% | Running | 已更新 [稳定态]');
});

test('char 采集失败：保留旧读数/旧 updated_at，累计 fail；第 2 次失败写 backoff 并清零 fail', async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  try {
    const account = makeAccount({ updated_at: 1_700_000_000, traffic_used: 3.5 });
    const store = makeFakeStore();
    let getTrafficCalls = 0;
    let getInstanceCalls = 0;
    const client = makeFakeClient({
      async getTraffic() { getTrafficCalls++; throw new Error('down'); },
      async getInstance() { getInstanceCalls++; throw new Error('down'); },
    });
    const monitor = new Monitor(store, fakeKeys, client);
    const line = await monitor.processAccount(account, makeCtx());
    assert.equal(getTrafficCalls, 1, 'getTraffic 自身 rpc 重试在 client 层，这里只调一次');
    assert.equal(getInstanceCalls, 2, '失败后 500ms 回查一次');
    assert.equal(line, '[LTAI5tTESTKEY123] 无动作 | 流量:17.5% | Running | 流量读数不可用(状态Unknown)');
    assert.deepEqual(callsOf(store, 'updateAccountStatus').map((c) => c.args), [
      [7, 3.5, 'Running', 1_700_000_000, '', '1.2.3.4'],
    ]);
    assert.deepEqual(callsOf(store, 'saveSetting').map((c) => c.args), [['fail_7', 1]]);
    assert.equal(callsOf(store, 'addHourlyStat').length, 0);
    assert.ok(callsOf(store, 'addLog').some((c) => c.args[0] === 'error' && c.args[1] === '流量查询失败: 系统未知错误'));

    // 第二次失败（fail_7=1）→ backoff + fail 归零，一次 saveSettings
    const store2 = makeFakeStore();
    const line2 = await new Monitor(store2, fakeKeys, client).processAccount(
      account,
      makeCtx({ settings: { fail_7: '1' } }),
    );
    assert.match(line2, /流量读数不可用\(状态Unknown\)$/);
    assert.deepEqual(callsOf(store2, 'saveSettings').map((c) => c.args), [
      [[['backoff_7', 1_800_000_300], ['fail_7', 0]]],
    ]);
    assert.equal(callsOf(store2, 'saveSetting').length, 0, '两次失败只走 saveSettings 一次写');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('char 采集失败后恢复成功：清零 fail 计数', async () => {
  const account = makeAccount({ updated_at: 0 });
  const store = makeFakeStore();
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  await monitor.processAccount(account, makeCtx({ settings: { fail_7: '1' } }));
  assert.deepEqual(callsOf(store, 'saveSetting').map((c) => c.args), [['fail_7', 0]]);
});

test('char 账单预热：enableBilling 时首次拉余额与月账单并写缓存；命中缓存不调 API', async () => {
  const account = makeAccount({ updated_at: 0 });
  const store = makeFakeStore();
  const balanceCalls = [];
  const billCalls = [];
  const client = makeFakeClient({
    async getAccountBalance(a) { balanceCalls.push(a.id); return { AvailableAmount: 10, Currency: 'CNY' }; },
    async getInstanceBill(a) { billCalls.push(a.id); return { TotalCost: 1 }; },
  });
  await new Monitor(store, fakeKeys, client).processAccount(account, makeCtx({ enableBilling: true }));
  assert.deepEqual(balanceCalls, [7]);
  assert.deepEqual(billCalls, [7]);
  const caches = callsOf(store, 'setBillingCache').map((c) => [c.args[0], c.args[1], c.args[2]]);
  assert.equal(caches.length, 2);
  assert.deepEqual(caches[0], [7, 'balance', '']);
  assert.equal(caches[1][0], 7);
  assert.equal(caches[1][1], 'instance_bill');

  // 缓存命中：不再调 API
  balanceCalls.length = 0;
  billCalls.length = 0;
  const store2 = makeFakeStore({ billingCache: { balance: { AvailableAmount: 5 }, instance_bill: { TotalCost: 2 } } });
  await new Monitor(store2, fakeKeys, client).processAccount(account, makeCtx({ enableBilling: true }));
  assert.equal(balanceCalls.length, 0);
  assert.equal(billCalls.length, 0);
  assert.equal(callsOf(store2, 'setBillingCache').length, 0);
});

test('char 心跳降频：无动作且 5 分钟内已记过心跳则不写 heartbeat 日志', async () => {
  const account = makeAccount({ updated_at: 0 });
  const store = makeFakeStore();
  await new Monitor(store, fakeKeys, makeFakeClient()).processAccount(
    account,
    makeCtx({ lastHeartbeat: 1_800_000_000 - 120 }),
  );
  assert.equal(callsOf(store, 'addLog').length, 0);
  // 有动作时忽略降频，照记心跳
  const store2 = makeFakeStore();
  await new Monitor(store2, fakeKeys, makeFakeClient()).processAccount(
    account,
    makeCtx({ lastHeartbeat: 1_800_000_000 - 10, settings: { alert_7: '1' }, threshold: 10 }),
  );
  assert.ok(callsOf(store2, 'addLog').some((c) => c.args[0] === 'heartbeat'));
});
