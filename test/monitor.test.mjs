// 编排层回归：租约异常必释放 / skipped 日志降噪 / 手动开机写状态 / 动作白名单 /
// 锁所有权 / 每日报告去重 / 演练模式不写假状态 / refreshAccount 全失败保留 updated_at
import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor, parseUserInterval } from '../src/monitor.ts';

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
    getLastHeartbeatTime: async () => 0,
    acquireLease: async () => (opts.lease === undefined ? true : opts.lease),
    getOpenEvent: async () => null,
    openEvent: async () => 1,
    getAccountById: async () => opts.account ?? null,
    getAllSettings: async () => opts.settings ?? {},
    getBillingCache: async () => null,
    getAccounts: async () => opts.accounts ?? [],
    acquireMonitorLock: async (ttl, runId) =>
      'lockHolder' in opts ? opts.lockHolder : `1700000000#${runId}`,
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
    'getAccounts',
    'acquireMonitorLock',
    'releaseMonitorLock',
    'getLastHeartbeatTime',
    'pruneLogs',
    'pruneStats',
    'pruneBillingCache',
    'pruneEvents',
    'updateLastRunTime',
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

test('C7/C17 parseUserInterval：下限 60 秒兜底（负数/过小不放大调用频率，0 按缺省回落 600）', () => {
  assert.equal(parseUserInterval('-1'), 60);
  assert.equal(parseUserInterval('0'), 600);
  assert.equal(parseUserInterval('30'), 60);
  assert.equal(parseUserInterval('abc'), 600);
  assert.equal(parseUserInterval(undefined), 600);
  assert.equal(parseUserInterval('600'), 600);
  assert.equal(parseUserInterval('1800'), 1800);
});

test('C17 monitor()：锁 holder 传给 releaseMonitorLock，异常路径也释放；同类 runId 贯穿 runOnce', async () => {
  const store = makeFakeStore();
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  let seenRunId = '';
  monitor.runOnce = async (runId) => {
    seenRunId = runId;
    throw new Error('boom');
  };
  await assert.rejects(() => monitor.monitor(), /boom/);
  const acq = store.calls.filter((c) => c.name === 'acquireMonitorLock');
  const rel = store.calls.filter((c) => c.name === 'releaseMonitorLock');
  assert.equal(acq.length, 1);
  assert.equal(acq[0].args[0], 170);
  assert.equal(seenRunId, acq[0].args[1], 'runOnce 与锁使用同一个 runId');
  assert.equal(rel.length, 1);
  assert.deepEqual(rel[0].args, [`1700000000#${seenRunId}`], '只能释放自己拿到的那个 holder');
});

test('C17 monitor()：抢不到锁直接跳过本轮，不跑 runOnce 也不释放别人的锁', async () => {
  const store = makeFakeStore({ lockHolder: null });
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  let ran = 0;
  monitor.runOnce = async () => { ran++; return ''; };
  const out = await monitor.monitor();
  assert.match(out, /skipped: previous run still in progress/);
  assert.equal(ran, 0);
  assert.equal(store.calls.filter((c) => c.name === 'releaseMonitorLock').length, 0);
});

test('C17 maybeDailyReport：同一天只发一次并落库去重键，次日再发', async () => {
  const settings = { daily_report_enabled: '1', daily_report_time: '23:58' };
  const store = makeFakeStore({ settings, accounts: [makeAccount()] });
  let sends = 0;
  const notifier = {
    async sendDailyReport(accounts) {
      sends++;
      assert.equal(accounts.length, 1);
      return true;
    },
  };
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  const ts = Math.floor(Date.UTC(2026, 0, 2, 15, 58) / 1000); // 上海 2026-01-02 23:58
  const first = await monitor.maybeDailyReport(settings, notifier, ts, 23 * 60 + 58);
  assert.match(first, /每日报告: 2026-01-02 已发送/);
  assert.equal(sends, 1);
  const second = await monitor.maybeDailyReport(settings, notifier, ts + 60, 23 * 60 + 59);
  assert.equal(second, '');
  assert.equal(sends, 1, '同一天第二次不得重复发送');
  const nextDay = await monitor.maybeDailyReport(settings, notifier, ts + 86400, 23 * 60 + 58);
  assert.match(nextDay, /每日报告: 2026-01-03/);
  assert.equal(sends, 2);
  const saves = store.calls.filter((c) => c.name === 'saveSetting' && c.args[0] === 'daily_report_last');
  assert.deepEqual(saves.map((c) => c.args[1]), ['2026-01-02', '2026-01-03']);
});

test('C15 演练模式：保活只记演练日志，不调 startInstance/不建事件/不推进 attempts/不写 Starting', async () => {
  const account = makeAccount({ instance_status: 'Stopped', updated_at: 1_800_000_000 });
  const settings = { keep_alive: '1', dry_run: '1' };
  const store = makeFakeStore({ settings });
  let starts = 0;
  const client = makeFakeClient({
    async startInstance() { starts++; },
  });
  const monitor = new Monitor(store, fakeKeys, client);
  monitor.dryRun = true;
  const line = await monitor.processAccount(account, makeCtx({ keepAlive: true, dryRun: true, settings }));
  assert.equal(starts, 0, '演练模式不得调用阿里云 startInstance');
  assert.equal(store.calls.filter((c) => c.name === 'openEvent').length, 0, '不建事件');
  assert.equal(store.calls.filter((c) => c.name === 'updateEvent').length, 0, '不推进 attempts');
  assert.equal(store.calls.filter((c) => c.name === 'updateLastKeepAlive').length, 0);
  assert.equal(store.calls.filter((c) => c.name === 'updateAccountStatus').length, 0, '不写假 Starting 状态');
  assert.match(line, /保活启动\(演练\)/);
  assert.ok(
    store.calls.some((c) => c.name === 'addLog' && /\[演练\] 跳过保活启动状态写入/.test(c.args[1])),
    '应记录演练跳过状态写入的日志',
  );
});

test('C15 演练模式：定时启动不写假过渡态（Starting），但记录去重键与通知', async () => {
  const account = makeAccount({
    instance_status: 'Stopped',
    updated_at: 1_800_000_000,
    schedule_enabled: 1,
    start_time: '10:00',
    stop_time: '',
  });
  const settings = { dry_run: '1' };
  const store = makeFakeStore({ settings });
  let starts = 0;
  let notified = 0;
  const client = makeFakeClient({ async startInstance() { starts++; } });
  const monitor = new Monitor(store, fakeKeys, client);
  monitor.dryRun = true;
  const ctx = makeCtx({
    dryRun: true,
    settings,
    minutesNow: 10 * 60,
    notifier: {
      notifySchedule: async () => { notified++; return true; },
      notifyKeepalive: async () => true,
      sendTrafficWarning: async () => true,
    },
  });
  const line = await monitor.processAccount(account, ctx);
  assert.equal(starts, 0);
  assert.equal(notified, 1, '演练模式通知照常');
  assert.ok(store.calls.some((c) => c.name === 'saveSetting' && c.args[0] === 'sched_start_7'));
  const fakeStarting = store.calls
    .filter((c) => c.name === 'updateAccountStatus')
    .some((c) => c.args[2] === 'Starting');
  assert.equal(fakeStarting, false, '不得写入假的 Starting 过渡态');
  assert.match(line, /定时启动/);
});

test('C15 refreshAccount：两读数均失败时保留 updated_at、不写状态，并累计失败/进入退避', async () => {
  const account = makeAccount({ updated_at: 1234 });
  const settings = { fail_7: '0', enable_billing: '0' };
  const store = makeFakeStore({ account, settings });
  const client = makeFakeClient({
    async getTraffic() { throw new Error('down'); },
    async getInstance() { throw new Error('down'); },
  });
  const monitor = new Monitor(store, fakeKeys, client);
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  try {
    const before = Math.floor(Date.now() / 1000);
    const res = await monitor.refreshAccount(7);
    assert.equal(res, false);
    assert.equal(store.calls.filter((c) => c.name === 'updateAccountStatus').length, 0, '全失败不得刷新 updated_at');
    assert.equal(store.calls.filter((c) => c.name === 'addHourlyStat').length, 0);
    const failCall = store.calls.find((c) => c.name === 'saveSetting' && c.args[0] === 'fail_7');
    assert.ok(failCall, '失败应累计 fail_7');
    assert.equal(failCall.args[1], 1);

    // 第二次失败（fail 已有 1 次）→ 写入 5 分钟退避并清零 fail
    settings.fail_7 = '1';
    const res2 = await monitor.refreshAccount(7);
    assert.equal(res2, false);
    const backoff = store.calls.find((c) => c.name === 'saveSettings');
    assert.ok(backoff, '应写入 backoff_7');
    assert.equal(backoff.args[0][0][0], 'backoff_7');
    assert.ok(backoff.args[0][0][1] >= before + 300 && backoff.args[0][0][1] <= Math.floor(Date.now() / 1000) + 300);
    assert.equal(backoff.args[0][1][0], 'fail_7');
    assert.equal(backoff.args[0][1][1], 0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('C16 monitor()：锁释放与 last_monitor_run 合并（releaseMonitorLock 带 lastRunAt），不再单独写 last_run', async () => {
  const store = makeFakeStore({ accounts: [] });
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  monitor.runOnce = async () => {
    monitor.pendingLastRun = 1_800_000_123;
    return 'ok';
  };
  const out = await monitor.monitor();
  assert.equal(out, 'ok');
  const acq = store.calls.find((c) => c.name === 'acquireMonitorLock');
  const rel = store.calls.filter((c) => c.name === 'releaseMonitorLock');
  assert.equal(rel.length, 1);
  assert.deepEqual(rel[0].args, [`1700000000#${acq.args[1]}`, 1_800_000_123]);
  assert.equal(store.calls.filter((c) => c.name === 'updateLastRunTime').length, 0);
});

test('C16 真实 runOnce 路径：结束后 pendingLastRun 由 finally 合并写入并在下一轮清空', async () => {
  const store = makeFakeStore({ accounts: [] });
  const monitor = new Monitor(store, fakeKeys, makeFakeClient());
  const before = Math.floor(Date.now() / 1000);
  await monitor.monitor();
  const rel = store.calls.filter((c) => c.name === 'releaseMonitorLock');
  assert.equal(rel.length, 1);
  assert.equal(rel[0].args.length, 2);
  assert.ok(rel[0].args[1] >= before && rel[0].args[1] <= Math.floor(Date.now() / 1000));
  assert.equal(monitor.pendingLastRun, null, 'finally 里清空，避免下一轮复用旧值');
  assert.equal(store.calls.filter((c) => c.name === 'updateLastRunTime').length, 0);
});

test('deps 注入：hourMinute 决定是否整点强制采集（默认走真实时钟）', async () => {
  const account = makeAccount({ updated_at: 1_800_000_000 });
  const ctx = makeCtx({ lastHeartbeat: 1_800_000_000 });

  let apiCalls = 0;
  const clientCached = makeFakeClient({
    async getTraffic() { apiCalls++; return 3.5; },
    async getInstance() { apiCalls++; return { status: 'Running', stoppedMode: '', publicIp: '', regionId: '' }; },
  });
  const storeCached = makeFakeStore();
  const cached = new Monitor(storeCached, fakeKeys, clientCached, { hourMinute: () => ({ h: '12', m: '30' }) });
  const lineCached = await cached.processAccount(account, ctx);
  assert.equal(apiCalls, 0);
  assert.match(lineCached, /缓存\(600s\)$/);

  let apiCalls2 = 0;
  const clientForced = makeFakeClient({
    async getTraffic() { apiCalls2++; return 3.5; },
    async getInstance() { apiCalls2++; return { status: 'Running', stoppedMode: '', publicIp: '', regionId: '' }; },
  });
  const storeForced = makeFakeStore();
  const forced = new Monitor(storeForced, fakeKeys, clientForced, { hourMinute: () => ({ h: '12', m: '00' }) });
  const lineForced = await forced.processAccount(account, ctx);
  assert.equal(apiCalls2, 2, '整点强制采集：getTraffic + getInstance');
  assert.match(lineForced, /已更新 \[稳定态\]$/);
});

test('deps 注入：sleep / client 可选通道（getInstance 失败回查一次，不依赖真实 500ms 等待）', async () => {
  const account = makeAccount({ updated_at: 0 });
  const store = makeFakeStore();
  const slept = [];
  let instanceCalls = 0;
  const client = makeFakeClient({
    async getInstance() {
      instanceCalls++;
      if (instanceCalls === 1) throw new Error('blip');
      return { status: 'Running', stoppedMode: 'StopCharging', publicIp: '9.9.9.9', regionId: 'cn-hangzhou' };
    },
  });
  const monitor = new Monitor(store, fakeKeys, undefined, {
    client,
    sleep: async (ms) => { slept.push(ms); },
  });
  const line = await monitor.processAccount(account, makeCtx());
  assert.deepEqual(slept, [500]);
  assert.equal(instanceCalls, 2);
  assert.match(line, /Running \| 已更新 \[稳定态\]$/);
  assert.deepEqual(
    store.calls.filter((c) => c.name === 'updateAccountStatus').map((c) => c.args.slice(1, 3)),
    [[3.5, 'Running']],
    '回查成功后只写一次状态（traffic 3.5 + 回查到的 Running）',
  );
});

test('deps 注入：now / randomUUID / timeStr / month / createNotifier 接入 monitor() 与 runOnce', async () => {
  const store = makeFakeStore({ accounts: [] });
  let notifierCreated = false;
  const monitor = new Monitor(store, fakeKeys, makeFakeClient(), {
    now: () => 1_800_000_555,
    hourMinute: () => ({ h: '10', m: '30' }),
    timeStr: () => '10:30',
    month: () => '2026-01',
    randomUUID: () => 'fixed-run',
    createNotifier: () => {
      notifierCreated = true;
      return { notifySchedule: async () => true, notifyKeepalive: async () => true, sendTrafficWarning: async () => true };
    },
  });
  const out = await monitor.monitor();
  assert.equal(out, '');
  assert.equal(notifierCreated, true);
  const acq = store.calls.find((c) => c.name === 'acquireMonitorLock');
  assert.deepEqual(acq.args, [170, 'fixed-run']);
  const rel = store.calls.find((c) => c.name === 'releaseMonitorLock');
  assert.deepEqual(rel.args, ['1700000000#fixed-run', 1_800_000_555]);
});
