/**
 * 核心监控逻辑 — 对应原版 AliyunTrafficCheck.php
 */
import type { Account, InstanceInfo } from './aliyun.ts';
import { AliyunClient } from './aliyun.ts';
import type { Keystore } from './keystore.ts';
import { Store, shanghaiTimeStr, shanghaiHourMinute, shanghaiMonth, shanghaiHM, shanghaiDate, fmtTime } from './store.ts';
import type { EventRow } from './store.ts';
import { Notifier } from './notify.ts';
import { isTimeInRange, parseHHMM } from './time.ts';
import { keepaliveWindow } from './window.ts';
import {
  judgeKeepalive,
  KEEPALIVE_KIND,
  KEEPALIVE_TRIES,
  KEEPALIVE_STALL_SECONDS,
  KEEPALIVE_GRACE_SECONDS,
  TRANSIENT_STATUS,
} from './events.ts';

const REGION_NAMES: Record<string, string> = {
  'cn-hongkong': '中国香港',
  'ap-southeast-1': '新加坡',
  'us-west-1': '美国(硅谷)',
  'us-east-1': '美国(弗吉尼亚)',
  'cn-hangzhou': '华东1(杭州)',
  'cn-shanghai': '华东2(上海)',
  'cn-qingdao': '华北1(青岛)',
  'cn-beijing': '华北2(北京)',
  'cn-zhangjiakou': '华北3(张家口)',
  'cn-huhehaote': '华北5(呼和浩特)',
  'cn-wulanchabu': '华北6(乌兰察布)',
  'cn-shenzhen': '华南1(深圳)',
  'cn-heyuan': '华南2(河源)',
  'cn-guangzhou': '华南3(广州)',
  'cn-chengdu': '西南1(成都)',
  'ap-northeast-1': '日本(东京)',
  'ap-northeast-2': '韩国(首尔)',
};

const TRANSIENT_STATES = ['Starting', 'Stopping', 'Pending', 'Unknown'];

/** 采集间隔下限兜底（秒）：库里被写成负数/0 时按 60 秒封底，避免每轮都判过期打爆阿里云 API */
export function parseUserInterval(raw: string | undefined): number {
  return Math.max(60, parseInt(raw || '600', 10) || 600);
}

/** 阿里云写操作结果：ok=真实下发成功；dry=演练模式未下发；false=失败 */
type ActionOutcome = 'ok' | 'dry' | false;
interface StopOutcome {
  outcome: ActionOutcome;
  mode: string;
}

// parseHHMM / isTimeInRange 收敛到 ./time（store 落库规范化也用它，
// 且可脱离 Workers 运行时直接单测）

/** 计划任务补跑窗口（分钟）：cron 漏跑一两次也能在窗口内补上 */
const SCHEDULE_CATCHUP_MINUTES = 30;

/** 按行租约 TTL：比全局锁（170 秒）长一档，慢账号不会因为锁先过期就被别人重复处理 */
const ACCOUNT_LEASE_SECONDS = 300;

/** 并发池上限：同时处理的账号数。免费档 10ms CPU + 50 子请求 + 170s 锁 TTL 下，2 路并发足够 */
export const MAX_CONCURRENT_ACCOUNTS = 2;

/**
 * 带并发上限的 allSettled：结果顺序与输入一致，单个任务失败不影响其它任务。
 * 手写 5 行池子，不引第三方依赖（p-limit 之类）。
 */
export async function settleWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** 单轮监控的共享上下文（循环外算一次，各账号只读） */
export interface AccountContext {
  settings: Record<string, string>;
  notifier: Notifier;
  currentTime: number;
  currentUserTime: string;
  threshold: number;
  shutdownMode: string;
  thresholdAction: string;
  keepAlive: boolean;
  enableBilling: boolean;
  /** 演练模式：只走流程、不下发任何阿里云写操作 */
  dryRun: boolean;
  /** 本轮唯一标识：按行租约的持有者标记 */
  runId: string;
  userInterval: number;
  lastHeartbeat: number;
  minutesNow: number;
}

/** 可注入依赖（测试/确定性）：不传时全部走真实实现 */
export interface MonitorDeps {
  client?: AliyunClient;
  /** 当前 Unix 秒 */
  now?: () => number;
  /** 失败回查前的等待（毫秒） */
  sleep?: (ms: number) => Promise<void>;
  /** Asia/Shanghai 当前 HH / mm */
  hourMinute?: () => { h: string; m: string };
  /** 当前 Asia/Shanghai 时间字符串 HH:mm */
  timeStr?: () => string;
  /** 当前 Asia/Shanghai 月份 YYYY-MM */
  month?: () => string;
  /** 本轮 runId 生成 */
  randomUUID?: () => string;
  /** 通知器工厂（runOnce 内部创建） */
  createNotifier?: (settings: Record<string, string>) => Notifier;
}

/** 单账号一轮处理的可变状态：各步骤函数共享读写，processAccount 只做编排 */
export interface AccountRunState {
  account: Account;
  ctx: AccountContext;
  actions: string[];
  forceRefresh: boolean;
  statusTransformed: boolean;
  traffic: number;
  status: string;
  stoppedMode: string;
  publicIp: string;
  apiStatusLog: string;
  lastUpdate: number;
  /** 实例级流量阈值（GB，0 = 回落全局百分比） */
  thresholdGb: number;
  /** 实例级停机模式（空 = 回落全局 shutdown_mode） */
  stopMode: string;
  shouldCheckApi: boolean;
  isOverThreshold: boolean;
  trafficDesc: string;
  usagePercent: number;
  thresholdText: string;
}

export function createAccountRunState(account: Account, ctx: AccountContext): AccountRunState {
  return {
    account,
    ctx,
    actions: [],
    forceRefresh: false,
    statusTransformed: false,
    traffic: account.traffic_used,
    status: account.instance_status || 'Unknown',
    stoppedMode: account.stopped_mode || '',
    publicIp: account.public_ip || '',
    apiStatusLog: '',
    lastUpdate: account.updated_at || 0,
    thresholdGb: Number(account.threshold_gb) || 0,
    stopMode: String(account.stop_mode || '').trim() || ctx.shutdownMode,
    shouldCheckApi: false,
    isOverThreshold: false,
    trafficDesc: '',
    usagePercent: 0,
    thresholdText: '',
  };
}

/** 计划任务时间窗：到点后 30 分钟内都算该执行，key = 计划归属日期 + 计划时间 */
export function schedulePlanWindow(plan: string, currentTime: number, minutesNow: number): { inWindow: boolean; key: string } {
  const at = parseHHMM(plan);
  if (at < 0) return { inWindow: false, key: '' };
  const diff = (minutesNow - at + 1440) % 1440;
  // 跨零点时该计划属于前一天（例如 23:50 的计划在 00:10 补跑）
  const dayOffset = minutesNow < at ? -1 : 0;
  return {
    inWindow: diff < SCHEDULE_CATCHUP_MINUTES,
    key: `${shanghaiDate(currentTime + dayOffset * 86400)} ${plan}`,
  };
}

export class Monitor {
  /**
   * 演练模式（settings.dry_run）：读数照常、判断照常、通知照常，只跳过 start/stop
   * 这类写操作。用来验证定时表、阈值、保活窗口配得对不对，又不怕真把机器关了。
   */
  private dryRun = false;
  private client: AliyunClient;
  private store: Store;
  private keys: Keystore;
  private deps: MonitorDeps;
  /** 本轮最后运行时间：不在 runOnce 里单独写库，而是在 finally 释放锁时与锁清零合并成一次 batch */
  private pendingLastRun: number | null = null;

  // 显式字段 + 可选 client / deps 注入：node --experimental-strip-types 不支持参数属性，
  // 注入假 client 后编排层（租约释放/手动开机/锁所有权）也能单测
  constructor(store: Store, keys: Keystore, client?: AliyunClient, deps: MonitorDeps = {}) {
    this.store = store;
    this.keys = keys;
    this.deps = deps;
    this.client = client || deps.client || new AliyunClient();
  }

  private nowSeconds(): number {
    return this.deps.now ? this.deps.now() : Math.floor(Date.now() / 1000);
  }

  private hourMinute(): { h: string; m: string } {
    return this.deps.hourMinute ? this.deps.hourMinute() : shanghaiHourMinute();
  }

  private timeStr(): string {
    return this.deps.timeStr ? this.deps.timeStr() : shanghaiTimeStr();
  }

  private month(): string {
    return this.deps.month ? this.deps.month() : shanghaiMonth();
  }

  private sleep(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((r) => setTimeout(r, ms));
  }

  private async logNotificationResult(result: true | string | undefined, key: string) {
    if (result === true) {
      await this.store.addLog('info', `通知推送成功 [${key}]`);
    } else if (typeof result === 'string' && result !== '') {
      await this.store.addLog('warning', `通知推送异常/失败 [${key}]: ${result}`);
    }
  }

  /** 返回 null = 读数不可用（缺 region / 空明细 / 分页未取全），调用方不能当 0 写库 */
  private async safeGetTraffic(account: Account): Promise<number | null> {
    try {
      return await this.client.getTraffic(account);
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (e?.Code) await this.store.addLog('error', `流量查询配置错误: ${e.Code}`);
      else if (/超时|timeout|abort/i.test(msg)) await this.store.addLog('error', '流量查询失败: 阿里云接口超时');
      else if (/TrafficDetails/i.test(msg)) await this.store.addLog('error', '流量查询失败: CDT 返回空流量明细 (已重试)');
      else await this.store.addLog('error', '流量查询失败: 系统未知错误');
      return null;
    }
  }

  /** 一次 DescribeInstances 取状态 + 真实停机模式 + 公网 IP；失败返回 null */
  private async safeGetInstance(account: Account): Promise<InstanceInfo | null> {
    try {
      return await this.client.getInstance(account);
    } catch (e: any) {
      await this.store.addLog(
        'error',
        `实例读数查询失败 [${String(account.access_key_id).slice(0, 7)}***]: ${e?.Code ? '鉴权失败或配置错误' : e?.message || '无法连接API'}`,
      );
      return null;
    }
  }

  private async safeStart(account: Account): Promise<ActionOutcome> {
    if (this.dryRun) {
      await this.store.addLog('warning', `[演练] 跳过开机 [${String(account.access_key_id).slice(0, 7)}***]`);
      return 'dry';
    }
    try {
      await this.client.startInstance(account);
      return 'ok';
    } catch (e: any) {
      await this.store.addLog('error', `实例操作失败 [start]: ${e?.Code ? '权限不足或配置错误' : e?.message || '无法连接API'}`);
      return false;
    }
  }

  /** 关机；mode 为实际生效的停机模式（可能是回退后的 Stop），outcome=false 表示失败 */
  private async safeStop(account: Account, mode: string, fallback = false): Promise<StopOutcome> {
    if (this.dryRun) {
      await this.store.addLog('warning', `[演练] 跳过停机（${mode}）[${String(account.access_key_id).slice(0, 7)}***]`);
      return { outcome: 'dry', mode };
    }
    try {
      return { outcome: 'ok', mode: await this.client.stopInstance(account, mode, fallback) };
    } catch (e: any) {
      await this.store.addLog('error', `实例操作失败 [stop]: ${e?.Code ? '权限不足或配置错误' : e?.message || '无法连接API'}`);
      return { outcome: false, mode };
    }
  }

  /** 每分钟 cron 入口 — 对应原版 monitor() */
  async monitor(): Promise<string> {
    // 互斥：cron 不排队，上一轮超 60s 会与下一轮并发。拿不到锁直接跳过本轮，
    // 数据由下一轮继续采集（宁可少采一次，也不要重复开关机/重复告警）。
    // 锁值带 runId，释放时只清自己持有的锁（超时被抢占后不会误清下一轮的锁）。
    const runId = this.deps.randomUUID ? this.deps.randomUUID() : crypto.randomUUID();
    const lockHolder = await this.store.acquireMonitorLock(170, runId);
    if (!lockHolder) {
      console.log('[monitor] 上一轮仍在执行，跳过本轮');
      return 'skipped: previous run still in progress';
    }
    try {
      return await this.runOnce(runId);
    } finally {
      const lastRunAt = this.pendingLastRun;
      this.pendingLastRun = null;
      // 锁清零 + last_monitor_run 合并为一次 batch 写入（同一往返，省一次每分钟固定写）
      const release = lastRunAt != null
        ? this.store.releaseMonitorLock(lockHolder, lastRunAt)
        : this.store.releaseMonitorLock(lockHolder);
      await release.catch(() => {});
    }
  }

  private async runOnce(runId: string): Promise<string> {
    // 凭据字段解密（旧明文透传）；其余设置键原样保留
    const settings = await this.keys.decryptSettings(await this.store.getAllSettings());
    const notifier = this.deps.createNotifier ? this.deps.createNotifier(settings) : new Notifier(settings);

    const currentTime = this.nowSeconds();
    const { h, m } = this.hourMinute();

    // 清理：D1 按行计费，且 pruneStats 的 DELETE 走不了索引会全表扫描，
    // 没必要每分钟跑一次，改为每小时一次（用 last_prune 游标控制）
    const lastPrune = parseInt(settings['last_prune'] || '0', 10) || 0;
    if (currentTime - lastPrune >= 3600) {
      await this.store.pruneLogs();
      await this.store.pruneStats();
      await this.store.pruneBillingCache();
      await this.store.pruneEvents();
      await this.store.saveSetting('last_prune', currentTime);
      settings['last_prune'] = String(currentTime);
    }

    const currentUserTime = this.timeStr();
    const threshold = parseInt(settings['traffic_threshold'] || '95', 10) || 95;
    const shutdownMode = settings['shutdown_mode'] || 'KeepCharging';
    const thresholdAction = settings['threshold_action'] || 'stop_and_notify';
    const keepAlive = settings['keep_alive'] === '1';
    const enableBilling = settings['enable_billing'] === '1';
    const userInterval = parseUserInterval(settings['api_interval']);
    this.dryRun = settings['dry_run'] === '1';
    if (this.dryRun) console.log('[monitor] 演练模式：不会下发任何开机/停机指令');

    const accounts = await Promise.all((await this.store.getAccounts()).map((a) => this.keys.decryptAccount(a)));
    // 心跳降频基准必须在循环外取一次：原来在循环内取，多账号时 A 记账后 B 会被
    // "5 分钟内不记" 直接吞掉，导致 B 的心跳日志永久缺失。
    const lastHeartbeat = await this.store.getLastHeartbeatTime();

    // 各账号只写自己的 sched_/alert_/fail_/backoff_ 键，settings 对象的并发写入互不干扰。
    const ctx: AccountContext = {
      settings,
      notifier,
      currentTime,
      currentUserTime,
      threshold,
      shutdownMode,
      thresholdAction,
      keepAlive,
      enableBilling,
      dryRun: this.dryRun,
      runId,
      userInterval,
      lastHeartbeat,
      minutesNow: Number(h) * 60 + Number(m),
    };
    // 账号间有限并发（MAX_CONCURRENT_ACCOUNTS）：全并发会让子请求/CPU 预算随账号数线性膨胀；
    // 串行又会让 N 个账号最坏耗时叠加。并发池 2 + 每账号子请求有上限，免费档才不会触顶。
    // settleWithConcurrency 保留 allSettled 语义：单账号异常不连累其他账号，结果顺序与输入一致。
    const results = await settleWithConcurrency(accounts, MAX_CONCURRENT_ACCOUNTS, (account) =>
      this.processAccount(account, ctx),
    );
    const logs: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled') {
        logs.push(r.value);
      } else {
        const id = accounts[i].access_key_id;
        const msg = r.reason?.message || r.reason;
        console.error('[monitor] 账号处理异常:', id, msg);
        await this.store.addLog('error', `账号处理异常 [${id}]: ${msg}`).catch(() => {});
        logs.push(`[${id}] 处理异常: ${msg}`);
      }
    }

    // 最后运行时间暂存，由 monitor() 在释放锁时合并写入（仍在本轮其它步骤之前取值，语义不变）
    this.pendingLastRun = currentTime;
    const reportLine = await this.maybeDailyReport(settings, notifier, currentTime, ctx.minutesNow).catch((e: any) => {
      console.error('[monitor] daily report failed:', e?.message || e);
      return '';
    });
    if (reportLine) logs.push(reportLine);
    return logs.join('\n');
  }

  /** 每日报告：到点当天只发一次，按日期去重（对应 mgmt _maybe_daily_report）。
   *  与定时开关机共用 30 分钟补跑窗口，cron 漏跑一两次也能补发。 */
  private async maybeDailyReport(
    settings: Record<string, string>,
    notifier: Notifier,
    currentTime: number,
    minutesNow: number,
  ): Promise<string> {
    if (settings['daily_report_enabled'] !== '1') return '';
    const target = parseHHMM(settings['daily_report_time'] || '23:58');
    if (target < 0) return '';
    const diff = (minutesNow - target + 1440) % 1440;
    if (diff >= SCHEDULE_CATCHUP_MINUTES) return '';
    // 跨零点补发时归属前一天（与计划任务同一套日期归属逻辑）
    const dayOffset = minutesNow < target ? -1 : 0;
    const dateKey = shanghaiDate(currentTime + dayOffset * 86400);
    // 只存「最后一次发送的日期」而不是每天一个键，否则 settings 表一年长 365 行
    const sentKey = 'daily_report_last';
    if (settings[sentKey] === dateKey) return '';

    const accounts = await Promise.all((await this.store.getAccounts()).map((a) => this.keys.decryptAccount(a)));
    const billingCycle = this.month();
    const result = await notifier.sendDailyReport(accounts, {
      threshold: parseInt(settings['traffic_threshold'] || '95', 10) || 95,
      billingEnabled: settings['enable_billing'] === '1',
      readBilling: (account) => this.readBilling(account, billingCycle),
    });

    // 先标记再落日志：发送失败也不重试，避免每 30 分钟一轮把渠道打爆
    settings[sentKey] = dateKey;
    await this.store.saveSetting(sentKey, dateKey);
    await this.store.addLog('info', `每日报告已生成 (${dateKey})`);
    await this.logNotificationResult(result, 'daily_report');
    return `每日报告: ${dateKey} ${result === true ? '已发送' : '部分渠道失败'}`;
  }

  /** 单账号一轮处理：租约 → 定时 → 采集 → 熔断 → 保活 → 过渡态 → 账单预热 → 心跳日志 */
  private async processAccount(account: Account, ctx: AccountContext): Promise<string> {
    // 按行租约：同一台机器同一时刻只允许一个处理者。全局锁只能防「整轮重叠」，
    // 防不住「上一轮某个慢账号还没跑完、下一轮已经进了同一个账号」
    const holder = `${ctx.runId}#${account.id}`;
    if (!(await this.store.acquireLease(account.id, ACCOUNT_LEASE_SECONDS, holder))) {
      return this.handleLeaseHeld(account, ctx);
    }
    const state = createAccountRunState(account, ctx);
    // 整个处理体包在 try/finally 里：任何一步抛错都必须释放租约，否则账号被锁 300 秒空转
    try {
      await this.runScheduleStep(state);
      await this.collectStep(state);
      await this.evaluateThresholdStep(state);
      await this.runKeepaliveStep(state);
      await this.applyTransitionStatus(state);
      await this.warmBillingStep(state);
      return await this.finishAccountRun(state);
    } finally {
      await this.store.releaseLease(account.id, holder).catch(() => {});
    }
  }

  /** 租约被占：日志降噪 —— 慢账号占租约期间每 5 分钟最多记一条 warning，不再每分钟刷屏 */
  private async handleLeaseHeld(account: Account, ctx: AccountContext): Promise<string> {
    const { settings, currentTime } = ctx;
    const skipKey = `lease_skip_${account.id}`;
    const lastSkipLog = parseInt(settings[skipKey] || '0', 10) || 0;
    if (currentTime - lastSkipLog >= 300) {
      settings[skipKey] = String(currentTime);
      await this.store.saveSetting(skipKey, currentTime);
      await this.store.addLog('warning', `跳过本轮（该账号仍在处理中）[${account.access_key_id}]`);
    }
    return `[${account.access_key_id}] skipped: lease held`;
  }

  /** 1. 定时任务（按 Asia/Shanghai 时间）：到点后 30 分钟内都算该执行，同一计划点只执行一次 */
  private async runScheduleStep(state: AccountRunState): Promise<void> {
    const { account, ctx, actions } = state;
    const { settings, currentTime, minutesNow, notifier } = ctx;
    if (account.schedule_enabled != 1) return;

    const startPlan = account.start_time
      ? schedulePlanWindow(account.start_time, currentTime, minutesNow)
      : { inWindow: false, key: '' };
    if (startPlan.inWindow && settings[`sched_start_${account.id}`] !== startPlan.key) {
      const started = await this.safeStart(account);
      if (started) {
        actions.push('定时启动');
        settings[`sched_start_${account.id}`] = startPlan.key;
        await this.store.saveSetting(`sched_start_${account.id}`, startPlan.key);
        await this.store.addLog('info', `执行定时启动 [${account.access_key_id}]`);
        const mailRes = await notifier.notifySchedule('定时启动', account, '计划任务已触发，实例正在启动。');
        await this.logNotificationResult(mailRes, account.access_key_id);
        state.forceRefresh = true;
        state.statusTransformed = true;
      }
    }

    const stopPlan = account.stop_time
      ? schedulePlanWindow(account.stop_time, currentTime, minutesNow)
      : { inWindow: false, key: '' };
    if (stopPlan.inWindow && settings[`sched_stop_${account.id}`] !== stopPlan.key) {
      const stopRes = await this.safeStop(account, state.stopMode, true);
      if (stopRes.outcome) {
        if (stopRes.outcome === 'ok') state.stoppedMode = stopRes.mode;
        actions.push(`定时停止(${stopRes.mode})`);
        settings[`sched_stop_${account.id}`] = stopPlan.key;
        await this.store.saveSetting(`sched_stop_${account.id}`, stopPlan.key);
        await this.store.addLog('info', `执行定时停止 [${account.access_key_id}]`);
        const mailRes = await notifier.notifySchedule('定时停止', account, '计划任务已触发，实例已停止。');
        await this.logNotificationResult(mailRes, account.access_key_id);
        state.forceRefresh = true;
        state.statusTransformed = true;
      }
    }
  }

  /** 2. 自适应心跳采集：过渡态 60s、稳态 userInterval、整点强制；连续 2 次失败退避 5 分钟 */
  private async collectStep(state: AccountRunState): Promise<void> {
    const { account, ctx } = state;
    const { settings, currentTime, userInterval } = ctx;
    const isTransientState = TRANSIENT_STATES.includes(state.status);
    const currentInterval = isTransientState || state.statusTransformed ? 60 : userInterval;
    let shouldCheckApi = state.forceRefresh || currentTime - state.lastUpdate > currentInterval;
    const mm = this.hourMinute().m;
    if (mm === '00') shouldCheckApi = true;

    // 连续失败退避：API 挂了时不能每分钟打满重试，否则更容易被阿里云限流
    const backoffKey = `backoff_${account.id}`;
    const failKey = `fail_${account.id}`;
    const backoffUntil = parseInt(settings[backoffKey] || '0', 10) || 0;
    if (!state.forceRefresh && currentTime < backoffUntil) shouldCheckApi = false;
    state.shouldCheckApi = shouldCheckApi;

    if (shouldCheckApi) {
      const newTraffic = await this.safeGetTraffic(account);
      let info = await this.safeGetInstance(account);
      if (!info) {
        await this.sleep(500);
        info = await this.safeGetInstance(account);
      }

      // null = 读数不可用，不能当 0 写库（会把面板与历史统计一起清零）
      let newUpdateTime = currentTime;
      if (newTraffic === null) {
        state.apiStatusLog = '流量读数不可用';
        newUpdateTime = state.lastUpdate;
      } else {
        state.traffic = newTraffic;
        state.apiStatusLog = '已更新';
        await this.store.addHourlyStat(account.id, state.traffic);
        await this.store.addDailyStat(account.id, state.traffic);
      }

      if (!info) {
        newUpdateTime = state.lastUpdate;
        state.apiStatusLog += '(状态Unknown)';
      } else {
        state.status = info.status;
        state.stoppedMode = info.stoppedMode || state.stoppedMode;
        state.publicIp = info.publicIp;
        state.apiStatusLog += TRANSIENT_STATES.includes(info.status) ? ' [过渡态]' : ' [稳定态]';
      }

      // 失败计数 → 连续 2 次失败进入 5 分钟退避，成功则清零
      if (newTraffic === null || !info) {
        const fails = (parseInt(settings[failKey] || '0', 10) || 0) + 1;
        settings[failKey] = String(fails);
        if (fails >= 2) {
          const until = currentTime + 300;
          settings[backoffKey] = String(until);
          settings[failKey] = '0';
          await this.store.saveSettings([['backoff_' + account.id, until], ['fail_' + account.id, 0]]);
        } else {
          await this.store.saveSetting(failKey, fails);
        }
      } else if (parseInt(settings[failKey] || '0', 10)) {
        settings[failKey] = '0';
        await this.store.saveSetting(failKey, 0);
      }

      await this.store.updateAccountStatus(
        account.id,
        state.traffic,
        state.status,
        newUpdateTime,
        state.stoppedMode,
        state.publicIp,
      );
    } else {
      const timeLeft = Math.max(0, currentInterval - (currentTime - state.lastUpdate));
      state.apiStatusLog = currentTime < backoffUntil
        ? `缓存(接口退避中,${backoffUntil - currentTime}s)`
        : `缓存(${timeLeft}s)`;
    }
  }

  /** 3. 流量熔断：超限关机（每次刷新都尝试）+ 首次告警（去重，回落复位） */
  private async evaluateThresholdStep(state: AccountRunState): Promise<void> {
    const { account, ctx, actions } = state;
    const { settings, currentTime, threshold, thresholdAction, notifier } = ctx;
    const maxTraffic = account.max_traffic;
    const usagePercent = maxTraffic > 0 ? Math.round((state.traffic / maxTraffic) * 10000) / 100 : 0;
    // 绝对阈值优先：多台机器共用一个流量池时，百分比对单机没有意义
    const isOverThreshold = state.thresholdGb > 0 ? state.traffic >= state.thresholdGb : usagePercent >= threshold;
    const thresholdText = state.thresholdGb > 0 ? `${state.thresholdGb}GB` : `${threshold}%`;
    let trafficDesc = state.thresholdGb > 0
      ? `流量:${state.traffic.toFixed(2)}/${maxTraffic}GB 阈值:${thresholdText}`
      : `流量:${usagePercent}%`;
    // 告警去重：超限期间只推一次，回落到阈值以下才复位（否则每 10 分钟一封邮件）
    const alertKey = `alert_${account.id}`;
    const alreadyAlerted = settings[alertKey] === '1';
    const shouldCheckApi = state.shouldCheckApi;

    if (isOverThreshold) {
      trafficDesc += '[警告]';
      // 关机动作每次刷新都尝试（实例可能被外部重新拉起），通知则只发一次
      if (shouldCheckApi && thresholdAction === 'stop_and_notify' && !['Stopped', 'Stopping'].includes(state.status)) {
        const stopRes = await this.safeStop(account, state.stopMode, true);
        if (stopRes.outcome) {
          if (stopRes.outcome === 'ok') state.stoppedMode = stopRes.mode;
          actions.push(`超限关机(${stopRes.mode})`);
          await this.store.addLog(
            'warning',
            `流量超限自动关机 [${account.access_key_id}] 使用率:${usagePercent}% 阈值:${thresholdText} 停机模式:${stopRes.mode}`,
          );
          // 演练模式不把假过渡态写进库（读数/通知仍照常走流程）
          if (stopRes.outcome === 'ok') {
            await this.store.updateAccountStatus(account.id, state.traffic, 'Stopping', currentTime, state.stoppedMode, state.publicIp);
            state.status = 'Stopping';
          }
        }
      }
      if (shouldCheckApi && !alreadyAlerted) {
        if (thresholdAction !== 'stop_and_notify') {
          actions.push('超限告警');
          await this.store.addLog(
            'warning',
            `流量超限触发告警 [${account.access_key_id}] 使用率:${usagePercent}% 阈值:${thresholdText}`,
          );
        }
        settings[alertKey] = '1';
        await this.store.saveSetting(alertKey, '1');
        const statusText = actions.includes('超限关机') ? '超限关机' : '超限';
        const mailRes = await notifier.sendTrafficWarning(
          account.access_key_id,
          state.traffic,
          usagePercent,
          statusText,
          threshold,
          state.thresholdGb > 0 ? `${state.thresholdGb} GB` : undefined,
        );
        await this.logNotificationResult(mailRes, account.access_key_id);
      }
    } else if (alreadyAlerted) {
      settings[alertKey] = '0';
      await this.store.saveSetting(alertKey, '0');
      await this.store.addLog('info', `流量回落至阈值以下 [${account.access_key_id}] 使用率:${usagePercent}%`);
    }

    state.trafficDesc = trafficDesc;
    state.usagePercent = usagePercent;
    state.isOverThreshold = isOverThreshold;
    state.thresholdText = thresholdText;
  }

  /** 4. 保活逻辑（判死状态机 + 事件）：一次连续故障只留一条事件，最多 3 条通知 */
  private async runKeepaliveStep(state: AccountRunState): Promise<void> {
    const { account, ctx, actions } = state;
    const { currentTime, minutesNow, keepAlive, notifier, dryRun } = ctx;
    const win = keepaliveWindow(
      { scheduleEnabled: account.schedule_enabled, startTime: account.start_time, stopTime: account.stop_time },
      minutesNow,
    );
    const open = await this.store.getOpenEvent(account.id, KEEPALIVE_KIND);

    // 这些情况不保活，并且把开着的异常事件静默收尾（不发通知）：
    // 保活被关掉、流量已熔断。熔断必须单独挡住 —— 否则「保活拉起 → 熔断停机」
    // 每分钟来回震荡一次，实例永远处于 Starting/Stopping。
    if (!keepAlive) {
      if (open) await this.store.closeEvent(open.id, 'done', `保活已关闭（共尝试 ${open.attempts} 次）`, currentTime);
      return;
    }
    if (state.isOverThreshold) {
      if (open) await this.store.closeEvent(open.id, 'done', `流量已达阈值，暂停保活（共尝试 ${open.attempts} 次）`, currentTime);
      return;
    }
    if (state.statusTransformed) return;

    const decision = judgeKeepalive({
      now: currentTime,
      status: state.status,
      inWindow: win.allowed,
      state: open ? { since: open.started_at, tries: open.attempts } : null,
      windowSummary: win.summary,
      triesLimit: KEEPALIVE_TRIES,
      stallSeconds: KEEPALIVE_STALL_SECONDS,
      graceSeconds: KEEPALIVE_GRACE_SECONDS,
    });

    if (decision.action === 'resolve') {
      const tried = open ? open.attempts : 0;
      if (open) {
        await this.store.closeEvent(open.id, 'done', `${decision.reason}（共尝试 ${tried} 次）`, currentTime);
      }
      if (tried > 0) {
        actions.push('保活恢复');
        await this.store.addLog('info', `保活已恢复 [${account.access_key_id}] ${decision.reason}`);
        const mailRes = await notifier.notifyKeepalive('recovered', account, {
          attempts: tried,
          detail: decision.reason,
          window: win.summary,
        });
        await this.logNotificationResult(mailRes, account.access_key_id);
      } else if (open) {
        await this.store.addLog('info', `保活事件收尾 [${account.access_key_id}] ${decision.reason}`);
      }
      return;
    }

    if (decision.action === 'watch') {
      if (!open) {
        await this.store.openEvent(account.id, KEEPALIVE_KIND, '保活中', decision.reason, currentTime);
        await this.store.addLog('warning', `实例未运行（${state.status || '未知'}），开始保活观察 [${account.access_key_id}]`);
        // 过渡态的首次观察不发通知：那多半是定时关机/别的流程刚下发的动作
        if (!TRANSIENT_STATUS.includes(state.status)) {
          const mailRes = await notifier.notifyKeepalive('started', account, {
            attempts: 0,
            detail: decision.reason,
            window: win.summary,
          });
          await this.logNotificationResult(mailRes, account.access_key_id);
        }
      } else {
        await this.store.updateEvent(open.id, { detail: decision.reason }, currentTime);
      }
      return;
    }

    if (decision.action === 'start') {
      if (dryRun) {
        // 演练模式：只记录本应下发开机，不建事件/不推进 attempts/不写 Starting 与保活时间，
        // 否则 480 秒后会按假状态发「保活失败」通知，面板也会显示假的过渡态
        await this.safeStart(account);
        actions.push(decision.tries > 1 ? `保活启动(演练)#${decision.tries}` : '保活启动(演练)');
        await this.store.addLog(
          'warning',
          `[演练] 跳过保活启动状态写入（第 ${decision.tries} 次）[${account.access_key_id}]`,
        );
        return;
      }
      let eventId = open ? open.id : 0;
      if (!eventId) {
        eventId = await this.store.openEvent(account.id, KEEPALIVE_KIND, '保活中', decision.reason, currentTime);
        const mailRes = await notifier.notifyKeepalive('started', account, {
          attempts: decision.tries,
          detail: decision.reason,
          window: win.summary,
        });
        await this.logNotificationResult(mailRes, account.access_key_id);
      }
      const started = await this.safeStart(account);
      const startOk = started === 'ok';
      await this.store.updateEvent(
        eventId,
        {
          attempts: decision.tries,
          detail: startOk
            ? `第 ${decision.tries} 次下发开机成功，等待就绪`
            : `第 ${decision.tries} 次下发开机失败`,
        },
        currentTime,
      );
      if (startOk) {
        actions.push(decision.tries > 1 ? `保活启动#${decision.tries}` : '保活启动');
        await this.store.addLog('info', `执行保活启动（第 ${decision.tries} 次）[${account.access_key_id}]`);
        await this.store.updateLastKeepAlive(account.id, currentTime);
        await this.store.updateAccountStatus(account.id, state.traffic, 'Starting', currentTime);
        state.status = 'Starting';
      } else {
        state.apiStatusLog += ` [保活启动失败#${decision.tries}]`;
        await this.store.addLog('warning', `保活启动失败（第 ${decision.tries} 次）[${account.access_key_id}]`);
      }
      if (decision.milestone) {
        await this.store.addLog('warning', `保活里程碑：已尝试 ${decision.tries} 次 [${account.access_key_id}] ${win.summary}`);
      }
      return;
    }

    if (decision.action === 'giveup') {
      const tried = open ? open.attempts : decision.tries;
      if (open) {
        await this.store.closeEvent(open.id, 'error', `${decision.reason}（共尝试 ${tried} 次）`, currentTime);
      }
      actions.push('保活失败');
      await this.store.addLog('error', `保活失败 [${account.access_key_id}] ${decision.reason}`);
      const mailRes = await notifier.notifyKeepalive('gaveup', account, {
        attempts: tried,
        detail: decision.reason,
        window: win.summary,
      });
      await this.logNotificationResult(mailRes, account.access_key_id);
    }
  }

  /** 定时动作后的强制过渡态写回（演练模式跳过假过渡态） */
  private async applyTransitionStatus(state: AccountRunState): Promise<void> {
    if (!state.statusTransformed) return;
    const { account, ctx } = state;
    if (!ctx.dryRun) {
      const tempStatus = state.actions.includes('定时启动') ? 'Starting' : 'Stopping';
      await this.store.updateAccountStatus(
        account.id,
        state.traffic,
        tempStatus,
        ctx.currentTime,
        state.stoppedMode,
        state.publicIp,
      );
      state.apiStatusLog += ' -> 强制过渡态';
    } else {
      state.apiStatusLog += ' -> 演练跳过假过渡态';
    }
  }

  /** 5. 费用缓存预热（每账号每 6 小时最多一次 API 调用，命中缓存则不请求） */
  private async warmBillingStep(state: AccountRunState): Promise<void> {
    if (!state.ctx.enableBilling) return;
    await this.safeGetBillingInfo(state.account, this.month());
  }

  /** 收尾：拼日志行 + 心跳降频写库（有动作立即记；无动作 5 分钟一条） */
  private async finishAccountRun(state: AccountRunState): Promise<string> {
    const { account, ctx, actions } = state;
    const actionLog = actions.length ? actions.join(', ') : '无动作';
    const logLine = `[${account.access_key_id}] ${actionLog} | ${state.trafficDesc} | ${state.status} | ${state.apiStatusLog}`;
    if (actions.length > 0 || ctx.currentTime - ctx.lastHeartbeat >= 300) {
      await this.store.addLog('heartbeat', logLine);
    }
    return logLine;
  }

  /** 面板状态卡片 — 只读 D1 缓存，不触发任何阿里云调用
   *  采集统一由每分钟 cron 负责：面板刷新再也不会烧 API 配额，未登录用户也拿不到数据 */
  async getStatusForFrontend(): Promise<any> {
    const settings = await this.store.getAllSettings();
    const threshold = parseInt(settings['traffic_threshold'] || '95', 10) || 95;
    const billingEnabled = settings['enable_billing'] === '1';
    const accounts = await this.store.getAccounts();
    const billingCycle = this.month();

    // 进行中的事件一次性取出：面板只读缓存，不能按账号逐条查（N+1）
    const openEvents = await this.store.getOpenEvents();
    const data = [];
    for (const account of accounts) {
      data.push(await this.buildStatusItem(account, threshold, billingEnabled, billingCycle, openEvents));
    }
    return { data, system_last_run: await this.store.getLastRunTime() };
  }

  /** Scriptable / 快捷指令组件接口 — 只读缓存，字段兼容 CDT-Monitor-scriptable.js */
  async getWidgetStatus(): Promise<any> {
    const settings = await this.store.getAllSettings();
    const threshold = parseInt(settings['traffic_threshold'] || '95', 10) || 95;
    const billingEnabled = settings['enable_billing'] === '1';
    const accounts = await this.store.getAccounts();
    const billingCycle = this.month();

    const list: any[] = [];
    // data：与面板 get_status 完全一致的结构（兼容直接读 ?action=get_status 的脚本）
    const panelData: any[] = [];
    const openEvents = await this.store.getOpenEvents();
    for (const account of accounts) {
      const item = await this.buildStatusItem(account, threshold, billingEnabled, billingCycle, openEvents);
      panelData.push(item);
      list.push({
        account: item.account,
        remark: item.remark,
        region: item.region,
        region_name: item.regionName,
        status: item.instanceStatus,
        instance_status: item.instanceStatus,
        flow_used: item.flow_used,
        flow_total: item.flow_total,
        percentage: item.percentageOfUse,
        threshold: item.threshold,
        threshold_gb: item.threshold_gb,
        stopped_mode: item.stopped_mode,
        public_ip: item.public_ip,
        monthly_cost: item.cost ? item.cost.monthly_cost : null,
        balance: item.cost ? item.cost.balance : null,
        currency: item.cost ? item.cost.currency : 'CNY',
        last_updated: item.lastUpdated,
      });
    }

    return {
      data: panelData,
      accounts: list,
      system_last_run: await this.store.getLastRunTime(),
      updated_at: fmtTime(this.nowSeconds()),
    };
  }

  private async buildStatusItem(
    account: Account,
    threshold: number,
    billingEnabled: boolean,
    billingCycle: string,
    openEvents: EventRow[] = [],
  ): Promise<any> {
    const lastUpdate = account.updated_at || 0;
    const traffic = account.traffic_used;
    const status = account.instance_status || 'Unknown';
    const usagePercent = account.max_traffic > 0 ? Math.round((traffic / account.max_traffic) * 10000) / 100 : 0;
    const thresholdGb = Number(account.threshold_gb) || 0;
    // 阈值口径与熔断一致：配了绝对 GB 就按 GB 判，否则按全局百分比
    const overThreshold = thresholdGb > 0 ? traffic >= thresholdGb : usagePercent >= threshold;

    const item: any = {
      id: account.id,
      account: String(account.access_key_id).slice(0, 7) + '***',
      flow_total: account.max_traffic,
      flow_used: Math.round(traffic * 100) / 100,
      percentageOfUse: usagePercent,
      region: account.region_id,
      regionName: REGION_NAMES[account.region_id] || account.region_id,
      rate95: overThreshold,
      threshold,
      threshold_gb: thresholdGb,
      thresholdLabel: thresholdGb > 0 ? `${thresholdGb} GB` : `${threshold}%`,
      instanceStatus: status,
      // 真实停机模式（StopCharging/Stop/KeepCharging）与公网 IP：排障时最常问的两个字段
      stopped_mode: account.stopped_mode || '',
      stop_mode: account.stop_mode || '',
      public_ip: account.public_ip || '',
      lastUpdated: lastUpdate > 0 ? fmtTime(lastUpdate) : '尚未采集',
      remark: account.remark || '',
      lastKeepAlive: account.last_keep_alive_at > 0 ? fmtTime(account.last_keep_alive_at) : '',
      // 进行中的保活事件：卡片据此显示「保活中（第 2/3 次）」。
      // 已收尾的事件不进卡片 —— 结论看日志和通知，卡片只回答「现在在不在处理」。
      event: (() => {
        const ev = openEvents.find((e) => e.account_id === account.id);
        if (!ev) return null;
        return { kind: ev.kind, attempts: ev.attempts, detail: ev.detail, since: ev.started_at };
      })(),
    };

    if (billingEnabled) {
      item.cost = await this.readBilling(account, billingCycle);
    }
    return item;
  }

  /** 只读账单缓存（允许 7 天内旧数据，避免面板/组件请求触发 BSS 调用） */
  private async readBilling(account: Account, billingCycle: string): Promise<any> {
    const costInfo: any = {
      enabled: true,
      monthly_cost: null,
      balance: null,
      currency: 'CNY',
      last_updated: null,
      error: null,
    };

    const sevenDays = 7 * 86400;
    const balanceCache = await this.store.getBillingCache(account.id, 'balance', '', sevenDays);
    if (balanceCache) {
      costInfo.balance = balanceCache.AvailableAmount;
      costInfo.currency = balanceCache.Currency || 'CNY';
    }
    if (account.instance_id) {
      const billCache = await this.store.getBillingCache(account.id, 'instance_bill', billingCycle, sevenDays);
      if (billCache) costInfo.monthly_cost = billCache.TotalCost;
    }
    if (costInfo.balance === null && costInfo.monthly_cost === null) {
      costInfo.error = '账单缓存为空，等待定时任务采集';
    }
    return costInfo;
  }

  /** 手动刷新单个账号 — 对应 refreshAccount */
  async refreshAccount(id: number): Promise<boolean | { success: boolean; billing_error: string }> {
    const raw = await this.store.getAccountById(id);
    if (!raw) return false;
    const target = await this.keys.decryptAccount(raw);

    const currentTime = this.nowSeconds();
    const traffic = await this.safeGetTraffic(target);
    let info = await this.safeGetInstance(target);
    if (!info) {
      await this.sleep(500);
      info = await this.safeGetInstance(target);
    }
    const settings = await this.store.getAllSettings();
    // 两个读数都失败：保留原 updated_at（不能把旧的 Stopped 刷成「刚更新」，
    // 否则 cron 在 api_interval 内误判数据新鲜不再重试），并复用主路径的失败计数/退避
    if (traffic === null && !info) {
      const failKey = `fail_${id}`;
      const backoffKey = `backoff_${id}`;
      const fails = (parseInt(settings[failKey] || '0', 10) || 0) + 1;
      if (fails >= 2) {
        await this.store.saveSettings([
          [backoffKey, currentTime + 300],
          [failKey, 0],
        ]);
      } else {
        await this.store.saveSetting(failKey, fails);
      }
      return false;
    }
    let finalTraffic = target.traffic_used;
    if (traffic !== null) {
      finalTraffic = traffic;
      await this.store.addHourlyStat(id, traffic);
      await this.store.addDailyStat(id, traffic);
    }
    await this.store.updateAccountStatus(
      id,
      finalTraffic,
      info?.status || target.instance_status || 'Unknown',
      currentTime,
      info ? info.stoppedMode || undefined : undefined,
      info ? info.publicIp : undefined,
    );

    const billingEnabled = settings['enable_billing'] === '1';
    if (!billingEnabled) return true;

    const billingCycle = this.month();
    let billingError: string | null = null;

    const balanceCache = await this.store.getBillingCache(id, 'balance', '', 21600);
    if (!balanceCache) {
      try {
        const balance = await this.client.getAccountBalance(target);
        await this.store.setBillingCache(id, 'balance', '', balance);
      } catch (e: any) {
        billingError = '余额查询失败: ' + e?.message;
      }
    }

    if (target.instance_id) {
      const billCache = await this.store.getBillingCache(id, 'instance_bill', billingCycle, 21600);
      if (!billCache) {
        try {
          const bill = await this.client.getInstanceBill(target, billingCycle);
          await this.store.setBillingCache(id, 'instance_bill', billingCycle, bill);
        } catch (e: any) {
          billingError = (billingError ? billingError + '; ' : '') + '账单查询失败: ' + e?.message;
        }
      }
    }

    if (billingError) {
      await this.store.addLog('warning', `账单刷新异常 [${target.access_key_id}]: ${billingError}`);
      return { success: true, billing_error: billingError };
    }
    return true;
  }

  /** 手动控制实例 — 对应 controlInstance */
  async controlInstance(id: number, action: string): Promise<{ success: boolean; message: string }> {
    // 动作白名单：非 start/stop 一律拒绝，不能把任意字符串当 start 执行
    const act = String(action || '').trim().toLowerCase();
    if (act !== 'start' && act !== 'stop') {
      return { success: false, message: '不支持的操作（仅支持 start / stop）' };
    }
    const raw = await this.store.getAccountById(id);
    if (!raw) return { success: false, message: '账户配置未找到' };
    const account = await this.keys.decryptAccount(raw);

    const currentStatus = account.instance_status || 'Unknown';
    if (['Pending', 'Starting', 'Stopping'].includes(currentStatus)) {
      return { success: false, message: `实例状态更新中 (${currentStatus})，请稍后刷新页面查看最新状态，不要重复操作。` };
    }

    const settings = await this.store.getAllSettings();
    this.dryRun = settings['dry_run'] === '1';
    if (this.dryRun) {
      // 演练模式下手动操作也拦下来：返回「没做」而不是假装成功，免得用户以为关掉了
      await this.store.addLog('warning', `[演练] 拒绝了手动 ${act} 请求 [${account.access_key_id}]`);
      return { success: false, message: '当前为演练模式（DRY_RUN），不会真的下发开关机指令。' };
    }
    const keepAlive = settings['keep_alive'] === '1';
    if (keepAlive && act === 'stop') {
      // 保活只会在"开机时段内"拉起实例。若配置了定时开关机且当前不在开机时段，
      // 手动关机不会被保活撤销，应放行
      const inScheduleWindow =
        account.schedule_enabled == 1 && isTimeInRange(this.timeStr(), account.start_time, account.stop_time);
      const keepAliveActive = account.schedule_enabled == 0 || inScheduleWindow;
      if (keepAliveActive) {
        await this.store.addLog('warning', `拒绝手动关机请求 [${account.access_key_id}]: 实例保活功能已开启`);
        return { success: false, message: '操作被拒绝：当前开启了"实例保活"模式，不允许手动关机。' };
      }
    }

    // 实例级停机模式优先，空则回落全局
    const stopMode = String(account.stop_mode || '').trim() || settings['shutdown_mode'] || 'KeepCharging';
    if (act === 'stop') {
      const stopRes = await this.safeStop(account, stopMode);
      if (stopRes.outcome !== 'ok') return { success: false, message: '操作执行失败' };
      await this.store.addLog('info', `手动控制实例 [${account.access_key_id}] 执行: stop 停机模式:${stopRes.mode}`);
      await this.store.updateAccountStatus(
        account.id,
        account.traffic_used,
        'Stopping',
        this.nowSeconds(),
        stopRes.mode,
        undefined,
      );
      return { success: true, message: `指令发送成功（停机模式: ${stopRes.mode}）` };
    }
    if ((await this.safeStart(account)) === 'ok') {
      const nowSec = this.nowSeconds();
      await this.store.addLog('info', `手动控制实例 [${account.access_key_id}] 执行: start`);
      // 与定时启动路径一致：写回 Starting + updated_at=now，让下一轮 cron 视为过渡态
      // 高频刷新读数，而不是拿旧的 Stopped 缓存跑保活、再发一遍开机并误报保活失败
      await this.store.updateAccountStatus(account.id, account.traffic_used, 'Starting', nowSec);
      return { success: true, message: '指令发送成功' };
    }
    return { success: false, message: '操作执行失败' };
  }

  /** 账户历史图表数据 — 对应 getAccountHistory */
  async getAccountHistory(id: number): Promise<any> {
    const account = await this.store.getAccountById(id);
    if (!account) return { error: 'Account not found' };

    const rawHourly = await this.store.getHourlyStats(id);
    const chartHourly = rawHourly.map((r) => ({
      time: shanghaiHM(r.recorded_at),
      full_time: fmtTime(r.recorded_at),
      value: Math.round(r.traffic * 1000) / 1000,
    }));

    const rawDaily = await this.store.getDailyStats(id);
    const chartDaily = rawDaily.map((r) => ({
      date: shanghaiDate(r.recorded_at),
      value: Math.round(r.traffic * 1000) / 1000,
    }));

    return { history_24h: chartHourly, history_30d: chartDaily };
  }

  /** 费用信息（带缓存）— 对应 safeGetBillingInfo */
  private async safeGetBillingInfo(account: Account, billingCycle: string): Promise<any> {
    const costInfo: any = {
      enabled: true,
      monthly_cost: null,
      balance: null,
      currency: 'CNY',
      last_updated: null,
      error: null,
    };

    const balanceCache = await this.store.getBillingCache(account.id, 'balance', '', 21600);
    if (balanceCache) {
      costInfo.balance = balanceCache.AvailableAmount;
      costInfo.currency = balanceCache.Currency || 'CNY';
    } else {
      try {
        const balance = await this.client.getAccountBalance(account);
        costInfo.balance = balance.AvailableAmount;
        costInfo.currency = balance.Currency || 'CNY';
        await this.store.setBillingCache(account.id, 'balance', '', balance);
      } catch {
        costInfo.error = '余额查询失败';
      }
    }

    if (account.instance_id) {
      const billCache = await this.store.getBillingCache(account.id, 'instance_bill', billingCycle, 21600);
      if (billCache) {
        costInfo.monthly_cost = billCache.TotalCost;
      } else {
        try {
          const bill = await this.client.getInstanceBill(account, billingCycle);
          costInfo.monthly_cost = bill.TotalCost;
          await this.store.setBillingCache(account.id, 'instance_bill', billingCycle, bill);
        } catch {
          costInfo.error = costInfo.error ? 'BSS权限不足' : '账单查询失败';
        }
      }
    }

    costInfo.last_updated = fmtTime(this.nowSeconds());
    return costInfo;
  }
}
