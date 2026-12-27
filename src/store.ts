/**
 * D1 数据访问层 — 对应原版 Database.php + ConfigManager.php
 */
import type { Account } from './aliyun';
import { normalizeHHMM } from './time.ts';
import { poolQuotaGb } from './traffic.ts';

export interface Prepared {
  bind(...args: any[]): Prepared;
  first<T = any>(): Promise<T | null>;
  all<T = any>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: any }>;
}

export interface Db {
  prepare(sql: string): Prepared;
  batch(stmts: any[]): Promise<any[]>;
}

const now = () => Math.floor(Date.now() / 1000);

/** 当前 schema 版本：与 settings.schema_version 比对，命中即跳过全部 DDL */
export const SCHEMA_VERSION = '1';

/** 登录失败锁定窗口（秒）：15 分钟 5 次 */
const LOGIN_WINDOW = 900;

/** 建表语句（与 schema.sql 一致，运行时自动执行） */
const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    access_key_id TEXT,
    access_key_secret TEXT,
    region_id TEXT,
    instance_id TEXT,
    max_traffic REAL,
    schedule_enabled INTEGER DEFAULT 0,
    start_time TEXT,
    stop_time TEXT,
    traffic_used REAL DEFAULT 0,
    instance_status TEXT DEFAULT 'Unknown',
    updated_at INTEGER DEFAULT 0,
    last_keep_alive_at INTEGER DEFAULT 0,
    remark TEXT DEFAULT '',
    site_type TEXT DEFAULT 'china',
    threshold_gb REAL DEFAULT 0,
    stop_mode TEXT DEFAULT '',
    stopped_mode TEXT DEFAULT '',
    public_ip TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT,
    message TEXT,
    created_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_logs_type_created ON logs (type, created_at)`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    bucket TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_login_attempts_expiry ON login_attempts (expires_at)`,
  `CREATE TABLE IF NOT EXISTS traffic_hourly (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER,
    traffic REAL,
    recorded_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_traffic_hourly_unique ON traffic_hourly (account_id, recorded_at)`,
  // pruneStats 按纯 recorded_at 谓词清理，(account_id, recorded_at) 索引用不上，
  // 没有这条就是全表扫描
  `CREATE INDEX IF NOT EXISTS idx_traffic_hourly_time ON traffic_hourly (recorded_at)`,
  `CREATE TABLE IF NOT EXISTS traffic_daily (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER,
    traffic REAL,
    recorded_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_traffic_daily_unique ON traffic_daily (account_id, recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_traffic_daily_time ON traffic_daily (recorded_at)`,
  `CREATE TABLE IF NOT EXISTS billing_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL,
    cache_type TEXT NOT NULL,
    billing_cycle TEXT DEFAULT '',
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(account_id, cache_type, billing_cycle)
  )`,
  // 事件表：一次连续故障只留一条（status=running），恢复后收尾
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    title TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_open ON events (account_id, kind, status)`,
  // 按行租约：每分钟 cron + 面板刷新可能同时落到同一台机器上，
  // 全局锁只能防「整轮重叠」，防不住「上一轮某个账号还没跑完、下一轮已经进了别的账号」
  `CREATE TABLE IF NOT EXISTS account_leases (
    account_id INTEGER PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    holder TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_started ON events (started_at)`,
];

/** 事件行：kind 目前只有 keepalive，留给后面的熔断/换班复用 */
export interface EventRow {
  id: number;
  account_id: number;
  kind: string;
  status: string;
  title: string;
  detail: string;
  attempts: number;
  started_at: number;
  updated_at: number;
  finished_at: number;
}

export class Store {
  // 显式字段而非构造函数参数属性：node --experimental-strip-types 不支持参数属性，
  // 而 store 的 SQL 契约需要能脱离 Workers 运行时单测（见 test/store-sync.test.mjs）
  db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** 幂等建表：schema_version 快路径（1 次 D1 读）+ 首次/升级时的单次 batch DDL（1 次 D1 往返） */
  async ensureSchema(): Promise<void> {
    const g = globalThis as any;
    if (g.__CDT_SCHEMA_READY__) return;

    // 快路径：版本已是最新直接返回；原来每个冷 isolate 都要串行发 23–27 次 D1 往返
    let currentVersion: string | null = null;
    try {
      const row = await this.db
        .prepare('SELECT value FROM settings WHERE key = ?')
        .bind('schema_version')
        .first<{ value: string }>();
      currentVersion = row?.value ?? null;
    } catch (_) {
      // settings 表还不存在（全新库）：走下面的完整建表
      currentVersion = null;
    }
    if (currentVersion === SCHEMA_VERSION) {
      g.__CDT_SCHEMA_READY__ = true;
      return;
    }

    const statements: string[] = [];
    // 旧版行式 login_attempts (id/ip/attempt_time) → 桶式结构：
    // 检测到旧列则整体重建（丢失的最多是一个 15 分钟锁定窗口，可接受）
    const cols = await this.db.prepare('PRAGMA table_info(login_attempts)').all<any>();
    if (Array.isArray(cols?.results) && cols.results.length > 0 && !cols.results.some((c: any) => c.name === 'bucket')) {
      statements.push('DROP INDEX IF EXISTS idx_login_ip_time', 'DROP TABLE login_attempts');
    }
    statements.push(...SCHEMA_STATEMENTS);
    // 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，
    // 缺列会让 syncAccounts 的 INSERT 直接报错（整轮配置保存失败）。
    // 只在表已存在（PRAGMA 有结果）时补，全新库建表语句里已含这些列。
    const accountInfo = await this.db.prepare('PRAGMA table_info(accounts)').all<any>();
    const existingColumns = new Set((accountInfo?.results || []).map((c: any) => String(c.name)));
    if (existingColumns.size > 0) {
      const migrations: Record<string, string> = {
        threshold_gb: 'REAL DEFAULT 0',
        stop_mode: "TEXT DEFAULT ''",
        stopped_mode: "TEXT DEFAULT ''",
        public_ip: "TEXT DEFAULT ''",
      };
      for (const [name, decl] of Object.entries(migrations)) {
        if (existingColumns.has(name)) continue;
        statements.push(`ALTER TABLE accounts ADD COLUMN ${name} ${decl}`);
      }
    }
    statements.push(`INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '${SCHEMA_VERSION}')`);
    // 单次 batch 执行全部 DDL + 补列 + 版本号（一次往返；D1 batch 在事务中顺序执行）
    await this.db.batch(statements.map((sql) => this.db.prepare(sql)));
    g.__CDT_SCHEMA_READY__ = true;
  }

  // ============ settings ============
  async getSetting(key: string, def: string | null = null): Promise<string | null> {
    const row = await this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind(key)
      .first<{ value: string }>();
    return row ? row.value : def;
  }

  async getAllSettings(): Promise<Record<string, string>> {
    const { results } = await this.db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
    const out: Record<string, string> = {};
    for (const r of results) out[r.key] = r.value;
    return out;
  }

  async saveSetting(key: string, value: string | number): Promise<void> {
    await this.db
      .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .bind(key, String(value))
      .run();
  }

  /** 批量写设置（saveConfig 一次保存 30+ 项，逐条写会放大 D1 往返与计费行数） */
  async saveSettings(pairs: [string, string | number][]): Promise<void> {
    if (!pairs.length) return;
    const stmts = pairs.map(([k, v]) =>
      this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(k, String(v)),
    );
    await this.db.batch(stmts);
  }

  /** 读取设置，不存在则生成并落库（并发安全：INSERT OR IGNORE 后回读；gen 可异步，便于落库前加密） */
  async getOrCreateSetting(key: string, gen: () => string | Promise<string>): Promise<string> {
    const cur = await this.getSetting(key);
    if (cur) return cur;
    await this.db
      .prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
      .bind(key, String(await gen()))
      .run();
    return (await this.getSetting(key)) || '';
  }

  async updateLastRunTime(t: number): Promise<void> {
    await this.saveSetting('last_monitor_run', t);
  }

  async getLastRunTime(): Promise<number> {
    const v = await this.getSetting('last_monitor_run', '0');
    return parseInt(v || '0', 10) || 0;
  }

  // ============ 监控互斥锁 ============
  /** 尝试获取监控锁（CAS）。cron 不会排队，上一轮跑超 60s 时 Cloudflare 会并发调起
   *  下一轮；无锁会导致定时开关机与告警通知被重复触发。
   *  锁值 = `<开始时间戳>#<runId>`；超过 ttl 秒视为上一轮已崩溃，允许抢占。
   *  返回锁持有者标识 holder（非空即拿到锁）；调用方必须在 finally 里
   *  releaseMonitorLock(holder)，且只能释放自己持有的锁。 */
  async acquireMonitorLock(ttlSeconds = 170, runId?: string): Promise<string | null> {
    const t = now();
    const holder = `${t}#${runId || crypto.randomUUID()}`;
    // 首次插入：只在键不存在时成功
    const ins = await this.db
      .prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
      .bind('monitor_lock', holder)
      .run();
    if (Number(ins?.meta?.changes || 0) === 1) return holder;
    // 已有锁：仅当已过期时抢占（单条 UPDATE，条件在 SQL 内判定，天然原子）。
    // 新锁值带 `#runId`，先取 `#` 前的时间戳比较；兼容旧版纯数字锁值。
    const upd = await this.db
      .prepare(
        `UPDATE settings SET value = ? WHERE key = ? AND (
          CASE WHEN instr(value, '#') > 0
            THEN CAST(substr(value, 1, instr(value, '#') - 1) AS INTEGER)
            ELSE CAST(value AS INTEGER)
          END
        ) < ?`,
      )
      .bind(holder, 'monitor_lock', t - ttlSeconds)
      .run();
    return Number(upd?.meta?.changes || 0) === 1 ? holder : null;
  }

  /** 条件释放：超时被下一轮抢占后，旧持有者不能把新持有者的锁清掉。
   *  传入 lastRunAt 时把「释放锁 + 写 last_monitor_run」合并为一次 batch（同一往返）。 */
  async releaseMonitorLock(holder: string, lastRunAt?: number): Promise<void> {
    const release = this.db
      .prepare("UPDATE settings SET value = '0' WHERE key = ? AND value = ?")
      .bind('monitor_lock', holder);
    if (lastRunAt === undefined) {
      await release.run();
      return;
    }
    await this.db.batch([
      release,
      this.db
        .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
        .bind('last_monitor_run', String(lastRunAt)),
    ]);
  }

  isInitialized(settings: Record<string, string>): boolean {
    return !!settings['admin_password'];
  }

  // ============ accounts ============
  async getAccounts(): Promise<Account[]> {
    const { results } = await this.db.prepare('SELECT * FROM accounts ORDER BY id ASC').all<any>();
    return results.map((r) => ({
      ...r,
      schedule_enabled: Number(r.schedule_enabled) || 0,
      max_traffic: Number(r.max_traffic) || 0,
      traffic_used: Number(r.traffic_used) || 0,
      updated_at: Number(r.updated_at) || 0,
      last_keep_alive_at: Number(r.last_keep_alive_at) || 0,
      threshold_gb: Number(r.threshold_gb) || 0,
      stop_mode: r.stop_mode || '',
      stopped_mode: r.stopped_mode || '',
      public_ip: r.public_ip || '',
    }));
  }

  async getAccountById(id: number): Promise<Account | null> {
    const row = await this.db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first<any>();
    if (!row) return null;
    return {
      ...row,
      schedule_enabled: Number(row.schedule_enabled) || 0,
      max_traffic: Number(row.max_traffic) || 0,
      traffic_used: Number(row.traffic_used) || 0,
      updated_at: Number(row.updated_at) || 0,
      last_keep_alive_at: Number(row.last_keep_alive_at) || 0,
      threshold_gb: Number(row.threshold_gb) || 0,
      stop_mode: row.stop_mode || '',
      stopped_mode: row.stopped_mode || '',
      public_ip: row.public_ip || '',
    };
  }

  /** 配置全量保存：账号增量同步（对应 updateConfig 的账号部分）
   *  身份匹配优先用主键 id（前端回传），仅在缺 id 时回落到 AK|region|instance 复合键。
   *  早期实现只用复合键：用户改 region 或 instance 后匹配失败 → 旧行被删、新行以空
   *  secret 插入，监控静默失效。 */
  async syncAccounts(newAccounts: any[]): Promise<void> {
    const existing = await this.getAccounts();
    const byId = new Map<number, Account>();
    const byComposite = new Map<string, number>();
    for (const row of existing) {
      byId.set(row.id, row);
      byComposite.set(`${row.access_key_id}|${row.region_id}|${row.instance_id || ''}`, row.id);
    }
    const keptIds: number[] = [];
    const stmts = [];

    for (const acc of newAccounts) {
      const compositeKey = `${acc.AccessKeyId}|${acc.regionId}|${acc.instanceId || ''}`;
      // 额度缺省按地域给（国内 20 / 海外 200）：让「只填 AK+实例」也能直接算百分比
      const maxTraffic = Number(acc.maxTraffic) || poolQuotaGb(acc.regionId);
      const params = [
        acc.AccessKeySecret,
        acc.regionId,
        acc.instanceId || '',
        maxTraffic,
        acc.schedule?.enabled ? 1 : 0,
        // 落库前规范化成两位 HH:mm：API 直连可能传 "9:00"，字符串窗口比较
        // 曾因此把窗口反转；非法值存空串（窗口视为未配置）
        normalizeHHMM(acc.schedule?.startTime),
        normalizeHHMM(acc.schedule?.stopTime),
        acc.remark || '',
        acc.siteType || 'china',
        // 实例级策略：阈值 0 = 用全局百分比；停机模式空 = 用全局 shutdown_mode
        Number(acc.thresholdGb) > 0 ? Number(acc.thresholdGb) : 0,
        acc.stopMode === 'Stop' || acc.stopMode === 'StopCharging' ? acc.stopMode : '',
      ];
      // 1) 优先按 id；2) 缺 id 或 id 已失效时回落复合键；3) 同一行不能被两条配置重复占用
      let existingId: number | undefined = acc.id != null ? Number(acc.id) : undefined;
      if (existingId !== undefined && !byId.has(existingId)) existingId = undefined;
      if (existingId === undefined) existingId = byComposite.get(compositeKey);
      if (existingId !== undefined && keptIds.includes(existingId)) existingId = undefined;

      if (existingId !== undefined) {
        keptIds.push(existingId);
        // id 已是稳定身份，AK ID 一并更新（用户可能只改了 AccessKey ID）
        stmts.push(
          this.db
            .prepare(
              `UPDATE accounts SET access_key_id=?, access_key_secret=?, region_id=?, instance_id=?, max_traffic=?,
               schedule_enabled=?, start_time=?, stop_time=?, remark=?, site_type=?, threshold_gb=?, stop_mode=? WHERE id=?`,
            )
            .bind(acc.AccessKeyId, ...params, existingId),
        );
      } else {
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO accounts (access_key_id, access_key_secret, region_id, instance_id, max_traffic,
               schedule_enabled, start_time, stop_time, remark, site_type, threshold_gb, stop_mode,
               traffic_used, instance_status, updated_at, last_keep_alive_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'Unknown', 0, 0)`,
            )
            .bind(acc.AccessKeyId, ...params),
        );
      }
    }

    const deleteIds = [...byId.keys()].filter((id) => !keptIds.includes(id));
    if (deleteIds.length) {
      const ph = deleteIds.map(() => '?').join(',');
      stmts.push(this.db.prepare(`DELETE FROM accounts WHERE id IN (${ph})`).bind(...deleteIds));
    }

    if (stmts.length) await this.db.batch(stmts);
  }

  /** 写回采集读数。stoppedMode/publicIp 传 undefined 表示「本轮没读到」，保持原值不动，
   *  否则一次瞬态失败会把上一条真实读数清空。 */
  async updateAccountStatus(
    id: number,
    traffic: number,
    status: string,
    updatedAt: number,
    stoppedMode?: string,
    publicIp?: string,
  ): Promise<void> {
    const sets = ['traffic_used=?', 'instance_status=?', 'updated_at=?'];
    const args: any[] = [traffic, status, updatedAt];
    if (stoppedMode !== undefined) {
      sets.push('stopped_mode=?');
      args.push(stoppedMode);
    }
    if (publicIp !== undefined) {
      sets.push('public_ip=?');
      args.push(publicIp);
    }
    args.push(id);
    await this.db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id=?`).bind(...args).run();
  }

  async updateLastKeepAlive(id: number, t: number): Promise<void> {
    await this.db.prepare('UPDATE accounts SET last_keep_alive_at=? WHERE id=?').bind(t, id).run();
  }

  // ============ events ============
  /**
   * 这台机器进行中的事件。一次连续故障只留一条：openEvent 之后每轮只改 detail /
   * attempts，恢复才 closeEvent —— 否则每分钟一条「保活失败」，日志和通知都会刷屏。
   */
  async getOpenEvent(accountId: number, kind: string): Promise<EventRow | null> {
    const row = await this.db
      .prepare("SELECT * FROM events WHERE account_id=? AND kind=? AND status='running' ORDER BY id DESC LIMIT 1")
      .bind(accountId, kind)
      .first<EventRow>();
    return row || null;
  }

  /** 面板徽章用：所有进行中的事件 */
  async getOpenEvents(): Promise<EventRow[]> {
    const { results } = await this.db.prepare("SELECT * FROM events WHERE status='running' ORDER BY id DESC").all<EventRow>();
    return results || [];
  }

  async openEvent(accountId: number, kind: string, title: string, detail: string, at = now()): Promise<number> {
    const res = await this.db
      .prepare(
        "INSERT INTO events (account_id, kind, status, title, detail, attempts, started_at, updated_at) VALUES (?, ?, 'running', ?, ?, 0, ?, ?)",
      )
      .bind(accountId, kind, title, detail, at, at)
      .run();
    return Number(res?.meta?.last_row_id || 0);
  }

  async updateEvent(
    id: number,
    patch: { detail?: string; attempts?: number; title?: string },
    at = now(),
  ): Promise<void> {
    const sets = ['updated_at=?'];
    const args: any[] = [at];
    if (patch.detail !== undefined) {
      sets.push('detail=?');
      args.push(patch.detail);
    }
    if (patch.attempts !== undefined) {
      sets.push('attempts=?');
      args.push(patch.attempts);
    }
    if (patch.title !== undefined) {
      sets.push('title=?');
      args.push(patch.title);
    }
    args.push(id);
    await this.db.prepare(`UPDATE events SET ${sets.join(', ')} WHERE id=?`).bind(...args).run();
  }

  async closeEvent(id: number, status: 'done' | 'error', detail: string, at = now()): Promise<void> {
    await this.db
      .prepare('UPDATE events SET status=?, detail=?, updated_at=?, finished_at=? WHERE id=?')
      .bind(status, detail, at, at, id)
      .run();
  }

  // ============ 按行租约 ============
  /**
   * 抢占一台机器的处理权：单条 upsert（INSERT … ON CONFLICT DO UPDATE … WHERE expires_at < now）。
   * 还没有行 → 插入成功；已有行且已过期 → 更新成功；别人正持有且未过期 → WHERE 不成立，0 行。
   * meta.changes > 0 即抢到（原来 UPDATE + INSERT OR IGNORE 两步写，现在一条语句）。
   */
  async acquireLease(accountId: number, ttlSeconds: number, holder: string, at = now()): Promise<boolean> {
    const expires = at + Math.max(30, ttlSeconds);
    const res = await this.db
      .prepare(
        `INSERT INTO account_leases (account_id, expires_at, holder) VALUES (?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET expires_at = excluded.expires_at, holder = excluded.holder
         WHERE account_leases.expires_at < ?`,
      )
      .bind(accountId, expires, holder, at)
      .run();
    return Number(res?.meta?.changes || 0) > 0;
  }

  /** 只释放自己持有的租约：别人抢走（并发超时）后不能替对方解锁 */
  async releaseLease(accountId: number, holder: string): Promise<void> {
    await this.db.prepare('DELETE FROM account_leases WHERE account_id=? AND holder=?').bind(accountId, holder).run();
  }

  async pruneEvents(keepDays = 30): Promise<void> {
    await this.db
      .prepare("DELETE FROM events WHERE status<>'running' AND finished_at>0 AND finished_at<?")
      .bind(now() - keepDays * 86400)
      .run();
  }

  // ============ logs ============
  async addLog(type: string, message: string): Promise<void> {
    await this.db.prepare('INSERT INTO logs (type, message, created_at) VALUES (?, ?, ?)').bind(type, message, now()).run();
  }

  async getLogsByTypes(types: string[], limit = 20): Promise<any[]> {
    const ph = types.map(() => '?').join(',');
    const { results } = await this.db
      .prepare(`SELECT * FROM logs WHERE type IN (${ph}) ORDER BY id DESC LIMIT ?`)
      .bind(...types, limit)
      .all<any>();
    return results.map((r) => ({ ...r, time_str: fmtTime(Number(r.created_at)) }));
  }

  /** 最近一条心跳日志时间（用于心跳降频） */
  async getLastHeartbeatTime(): Promise<number> {
    const row = await this.db
      .prepare("SELECT MAX(created_at) AS t FROM logs WHERE type = 'heartbeat'")
      .first<any>();
    return Number(row?.t || 0);
  }

  async clearLogsByTypes(types: string[]): Promise<void> {
    const ph = types.map(() => '?').join(',');
    await this.db.prepare(`DELETE FROM logs WHERE type IN (${ph})`).bind(...types).run();
  }

  /** 分级清理日志：普通日志 30 天，心跳日志 3 天
   *  注意: 条件必须用 type IN (...) 等值形式（不能用 type != ...），
   *  否则 SQLite 无法走 (type, created_at) 索引，全表扫描导致 D1 读取行数爆炸 */
  async pruneLogs(): Promise<void> {
    await this.db
      .prepare("DELETE FROM logs WHERE type = 'heartbeat' AND created_at < ?")
      .bind(now() - 3 * 86400)
      .run();
    await this.db
      .prepare("DELETE FROM logs WHERE type IN ('info','warning','error') AND created_at < ?")
      .bind(now() - 30 * 86400)
      .run();
    // 过期的登录失败桶（由 monitor 的 last_prune 每小时游标顺带触发，替代原每日 04:00 清理）
    await this.db.prepare('DELETE FROM login_attempts WHERE expires_at < ?').bind(now()).run();
  }

  // ============ login attempts（桶式：每 IP 一行 upsert，窗口过期自动归零，无需单独清理任务） ============
  /**
   * 登录尝试占位（先原子占位再校验）：窗口内原子 upsert 自增，窗口过期从 1 重新计数，
   * 随后读回并返回占位后的计数。调用方必须在 PBKDF2 校验之前调用：并发请求各自拿到
   * 递增后的计数，第 N+1 个直接拒绝，同一时刻最多放行阈值个校验。
   */
  async reserveLoginAttempt(bucket: string, windowSeconds = LOGIN_WINDOW): Promise<number> {
    const t = now();
    await this.db
      .prepare(
        `INSERT INTO login_attempts (bucket, attempts, expires_at) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET
           attempts = CASE WHEN login_attempts.expires_at <= ? THEN 1 ELSE login_attempts.attempts + 1 END,
           expires_at = CASE WHEN login_attempts.expires_at <= ? THEN excluded.expires_at ELSE login_attempts.expires_at END`,
      )
      .bind(bucket, t + windowSeconds, t, t)
      .run();
    const row = await this.db
      .prepare('SELECT attempts, expires_at FROM login_attempts WHERE bucket = ?')
      .bind(bucket)
      .first<{ attempts: number; expires_at: number }>();
    if (!row) return 0;
    return Number(row.expires_at) <= t ? 0 : Number(row.attempts);
  }

  /** 首启超时占位锁：INSERT OR IGNORE 原子占位；超过 ttl 的陈旧占位（上次初始化中断）可被抢占 */
  async claimSetupLock(ttlSeconds = 60, at = now()): Promise<boolean> {
    const ins = await this.db
      .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('setup_lock', ?)")
      .bind(String(at))
      .run();
    if (Number(ins?.meta?.changes || 0) === 1) return true;
    const upd = await this.db
      .prepare("UPDATE settings SET value = ? WHERE key = 'setup_lock' AND CAST(value AS INTEGER) < ?")
      .bind(String(at), at - ttlSeconds)
      .run();
    return Number(upd?.meta?.changes || 0) === 1;
  }

  async releaseSetupLock(): Promise<void> {
    await this.db.prepare("DELETE FROM settings WHERE key = 'setup_lock'").run();
  }

  async getRecentFailedAttempts(ip: string): Promise<number> {
    const row = await this.db
      .prepare('SELECT attempts, expires_at FROM login_attempts WHERE bucket = ?')
      .bind(ip)
      .first<{ attempts: number; expires_at: number }>();
    if (!row) return 0;
    return Number(row.expires_at) <= now() ? 0 : Number(row.attempts);
  }

  async clearLoginAttempts(ip: string): Promise<void> {
    await this.db.prepare('DELETE FROM login_attempts WHERE bucket = ?').bind(ip).run();
  }

  // ============ stats ============
  async addHourlyStat(accountId: number, traffic: number): Promise<void> {
    const hourTs = Math.floor(now() / 3600) * 3600;
    await this.db
      .prepare('INSERT OR REPLACE INTO traffic_hourly (account_id, traffic, recorded_at) VALUES (?, ?, ?)')
      .bind(accountId, traffic, hourTs)
      .run();
  }

  async addDailyStat(accountId: number, traffic: number): Promise<void> {
    const dayTs = shanghaiDayStart(now());
    await this.db
      .prepare('INSERT OR REPLACE INTO traffic_daily (account_id, traffic, recorded_at) VALUES (?, ?, ?)')
      .bind(accountId, traffic, dayTs)
      .run();
  }

  async getHourlyStats(accountId: number): Promise<{ traffic: number; recorded_at: number }[]> {
    const { results } = await this.db
      .prepare('SELECT traffic, recorded_at FROM traffic_hourly WHERE account_id = ? ORDER BY recorded_at DESC LIMIT 25')
      .bind(accountId)
      .all<any>();
    return results.map((r) => ({ traffic: Number(r.traffic), recorded_at: Number(r.recorded_at) })).reverse();
  }

  async getDailyStats(accountId: number): Promise<{ traffic: number; recorded_at: number }[]> {
    const { results } = await this.db
      .prepare('SELECT traffic, recorded_at FROM traffic_daily WHERE account_id = ? ORDER BY recorded_at DESC LIMIT 31')
      .bind(accountId)
      .all<any>();
    return results.map((r) => ({ traffic: Number(r.traffic), recorded_at: Number(r.recorded_at) })).reverse();
  }

  async pruneStats(): Promise<void> {
    await this.db.prepare('DELETE FROM traffic_hourly WHERE recorded_at < ?').bind(now() - 48 * 3600).run();
    await this.db.prepare('DELETE FROM traffic_daily WHERE recorded_at < ?').bind(now() - 60 * 86400).run();
  }

  // ============ billing cache ============
  async setBillingCache(accountId: number, cacheType: string, billingCycle: string, data: any): Promise<void> {
    await this.db
      .prepare(
        'INSERT OR REPLACE INTO billing_cache (account_id, cache_type, billing_cycle, data, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(accountId, cacheType, billingCycle, JSON.stringify(data), now())
      .run();
  }

  async getBillingCache(accountId: number, cacheType: string, billingCycle: string, maxAge = 21600): Promise<any | null> {
    const row = await this.db
      .prepare('SELECT data, updated_at FROM billing_cache WHERE account_id=? AND cache_type=? AND billing_cycle=? LIMIT 1')
      .bind(accountId, cacheType, billingCycle)
      .first<{ data: string; updated_at: number }>();
    if (!row) return null;
    if (now() - Number(row.updated_at) > maxAge) return null;
    try {
      return JSON.parse(row.data);
    } catch {
      return null;
    }
  }

  async pruneBillingCache(): Promise<void> {
    await this.db.prepare('DELETE FROM billing_cache WHERE updated_at < ?').bind(now() - 90 * 86400).run();
  }
}

/** 东八区 (Asia/Shanghai) 时间工具
 *  1991 年后中国无夏令时，UTC+8 固定偏移与 Intl 完全等价。
 *  Workers 每次 new Intl.DateTimeFormat 都是重量级操作（monitor 循环 / 日志列表里按行调用），
 *  改用纯算术后 CPU 开销降低一两个数量级。 */
const CST_OFFSET = 8 * 3600;
const p2 = (n: number) => String(n).padStart(2, '0');

function cstParts(ts: number) {
  const d = new Date((ts + CST_OFFSET) * 1000);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    s: d.getUTCSeconds(),
  };
}

/** 东八区 (Asia/Shanghai) 格式化时间戳 → YYYY-MM-DD HH:mm:ss */
export function fmtTime(ts: number): string {
  const p = cstParts(ts);
  return `${p.y}-${p2(p.mo)}-${p2(p.d)} ${p2(p.h)}:${p2(p.mi)}:${p2(p.s)}`;
}

/** 东八区 (Asia/Shanghai) 当前日期 YYYY-MM（阿里云账单周期按中国时区） */
export function shanghaiMonth(): string {
  const p = cstParts(Math.floor(Date.now() / 1000));
  return `${p.y}-${p2(p.mo)}`;
}

/** 东八区 (Asia/Shanghai) 指定时间戳 → HH:mm（图表横轴） */
export function shanghaiHM(ts: number): string {
  const p = cstParts(ts);
  return `${p2(p.h)}:${p2(p.mi)}`;
}

/** 东八区 (Asia/Shanghai) 指定时间戳 → YYYY-MM-DD（图表 30 天横轴） */
export function shanghaiDate(ts: number): string {
  const p = cstParts(ts);
  return `${p.y}-${p2(p.mo)}-${p2(p.d)}`;
}

/** 东八区 (Asia/Shanghai) 当天 0 点时间戳（日统计粒度） */
export function shanghaiDayStart(ts: number): number {
  const p = cstParts(ts);
  return Math.floor(Date.UTC(p.y, p.mo - 1, p.d) / 1000) - CST_OFFSET;
}

/** Asia/Shanghai 时区当前时间字符串 HH:mm */
export function shanghaiTimeStr(): string {
  const p = cstParts(Math.floor(Date.now() / 1000));
  return `${p2(p.h)}:${p2(p.mi)}`;
}

/** Asia/Shanghai 时区当前 HH / mm（用于凌晨维护窗口与整点判断） */
export function shanghaiHourMinute(): { h: string; m: string } {
  const p = cstParts(Math.floor(Date.now() / 1000));
  return { h: p2(p.h), m: p2(p.mi) };
}
