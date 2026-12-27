/**
 * CDT-Monitor Worker 主入口
 * 路由对应原版 index.php 的 ?action=xxx 接口
 *
 * 鉴权模型：
 *  - 面板：HMAC 会话 Cookie（密钥来自 env.SESSION_SECRET，未配置时自动生成并存入 D1）
 *  - 外部自动化（Scriptable / 快捷指令）：GET /api/v1/status + Bearer <api_key>
 */
import { Store } from './store.ts';
import { Monitor } from './monitor.ts';
import { Notifier } from './notify.ts';
import { createKeystore, isEncrypted, ENCRYPTED_SETTING_KEYS, type Keystore } from './keystore.ts';
import { normalizeHHMM } from './time.ts';
import { poolQuotaGb } from './traffic.ts';
import { Auth, COOKIE_NAME, hashPassword, isPasswordHash, needsPasswordUpgrade, verifyPassword, csrfOk, safeEqual, MIN_PASSWORD_LENGTH } from './auth.ts';

interface Env {
  DB: any;
  ASSETS?: any;
  SESSION_SECRET?: string;
  /** 密钥加密主密钥（openssl rand -hex 32）；未设置时从 SESSION_SECRET 派生 */
  MASTER_KEY?: string;
}

/** 前端提交的掩码值前缀：命中即视为"未修改"，保留库中原值 */
const MASK_PREFIX = '********';

export function maskSecret(value: string | null | undefined): string {
  const s = String(value || '');
  if (!s) return '';
  return MASK_PREFIX + s.slice(-4);
}

export function isMasked(value: any): boolean {
  return typeof value === 'string' && value.startsWith(MASK_PREFIX);
}

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  // 面板只在 HTTPS 下提供（会话 Cookie 带 Secure）；HSTS 让浏览器后续直接走 HTTPS
  'Strict-Transport-Security': 'max-age=31536000',
};

function json(data: any, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function clientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || '0.0.0.0';
}

export type JsonBodyResult = { ok: true; data: any } | { ok: false };

/** 统一请求体解析：非法 JSON / 非对象（null、数组、标量）一律判失败，由调用方返回 400 而不是漏成 500 */
export async function readJson(request: Request): Promise<JsonBodyResult> {
  try {
    const data = await request.json();
    if (data && typeof data === 'object' && !Array.isArray(data)) return { ok: true, data };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

const BAD_JSON_BODY = { success: false, message: '请求体不是合法 JSON' };

/** 登录限流阈值：单 IP 15 分钟 5 次；全局桶 15 分钟 30 次（防换 IP 爆破） */
export const LOGIN_IP_LIMIT = 5;
export const LOGIN_GLOBAL_LIMIT = 30;
export const LOGIN_GLOBAL_BUCKET = '__global__';

/** 占位后的计数是否超限（大于阈值才拒绝：前 N 个并发各占一个名额） */
export function isLoginLocked(ipAttempts: number, globalAttempts: number): boolean {
  return ipAttempts > LOGIN_IP_LIMIT || globalAttempts > LOGIN_GLOBAL_LIMIT;
}

/**
 * 登录前置占位：先原子自增 IP 桶与全局桶，再判断是否超限。
 * 必须在密码校验之前调用 —— 并发请求各自拿到递增后的计数，第 N+1 个直接拒绝，
 * 不会出现「都读到 0 次后一起跑 PBKDF2」的并发绕过。
 */
export async function beginLoginAttempt(
  store: Store,
  ip: string,
): Promise<{ locked: boolean; ipCount: number; globalCount: number }> {
  const ipCount = await store.reserveLoginAttempt(ip);
  const globalCount = await store.reserveLoginAttempt(LOGIN_GLOBAL_BUCKET);
  return { locked: isLoginLocked(ipCount, globalCount), ipCount, globalCount };
}

function randomHex(bytes = 24): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 会话密钥：优先 env.SESSION_SECRET，否则自动生成并持久化到 D1（isolate 内缓存） */
let secretCache: string | null = null;

async function resolveSecret(env: Env, store: Store): Promise<string> {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (secretCache) return secretCache;
  secretCache = await store.getOrCreateSetting('session_secret', () => randomHex(32));
  return secretCache;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 外部自动化 API（Bearer api_key）—— 必须在静态资源兜底之前拦截
    if (path === '/api/v1/status') {
      return handleWidgetApi(request, env);
    }
    if (path.startsWith('/api/v1/')) {
      return json({ error: 'Not Found' }, 404);
    }

    const action = url.searchParams.get('action') || '';

    // 静态资源优先，未命中的请求才落到后面的 API 处理（避免每个 CSS/JS 请求都触碰 D1）
    if (!action) {
      const assetRes = await serveAsset(env, request);
      if (assetRes) return assetRes;
    }

    const store = new Store(env.DB);
    try {
      await store.ensureSchema();
    } catch (e: any) {
      // 静默吞掉会让后续每个查询以 "no such table" 暴露成 500，看不到根因
      console.error('[schema] ensure failed:', e?.message || e);
      return json({ error: 'Service temporarily unavailable (schema init failed)' }, 503);
    }
    const sessionSecret = await resolveSecret(env, store);
    const keys = await createKeystore(env.MASTER_KEY || sessionSecret);
    await migrateSecretEncryption(store, keys).catch(() => {});
    const monitor = new Monitor(store, keys);

    // 会话 epoch：改口令/强制下线时 +1，签出去的 cookie 立即作废（无状态运行时的唯一手段）
    const epoch = (await store.getSetting('session_epoch', '0')) || '0';
    const auth = new Auth(sessionSecret, epoch);
    const isSecure = url.protocol === 'https:';

    try {
      // ---- 公开接口 ----
      if (action === 'check_init') {
        try {
          const settings = await store.getAllSettings();
          return json({ initialized: store.isInitialized(settings) });
        } catch (e: any) {
          return json({ error: '数据库连接失败: ' + (e?.message || e) + ' (请确认 D1 数据库已创建且 wrangler.toml 的 database_id 已正确填写)' }, 500);
        }
      }

      if (action === 'setup') {
        if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
        const settings = await store.getAllSettings();
        if (store.isInitialized(settings)) {
          return json({ success: false, message: 'System already initialized' }, 403);
        }
        const body = await readJson(request);
        if (!body.ok) return json(BAD_JSON_BODY, 400);
        // 并发首启：两个 setup 同时通过 isInitialized 检查时，靠原子占位的 setup_lock 只放行一个；
        // 初始化完成后释放占位（后续再进 setup 由 admin_password 判定拒绝，删密码重置密码流程不受影响）
        if (!(await store.claimSetupLock())) {
          return json({ success: false, message: 'System already initialized' }, 403);
        }
        try {
          const latest = await store.getAllSettings();
          if (store.isInitialized(latest)) {
            return json({ success: false, message: 'System already initialized' }, 403);
          }
          await saveConfig(store, body.data, { isSetup: true }, keys);
          const token = await auth.createSession();
          return json({ success: true }, 200, { 'Set-Cookie': auth.sessionCookie(token, isSecure) });
        } catch (e: any) {
          return json({ success: false, message: e?.message || 'Setup failed' });
        } finally {
          await store.releaseSetupLock().catch(() => {});
        }
      }

      if (action === 'login') {
        if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
        const ip = clientIp(request);
        // 先原子占位再校验：并发请求各自拿到递增计数，第 6 个（或全局第 31 个）直接拒绝，不等 PBKDF2
        const attempt = await beginLoginAttempt(store, ip);
        if (attempt.locked) {
          // 只在跨过阈值那一刻记日志，避免被爆破时每次请求都写一行 D1 日志
          if (attempt.ipCount === LOGIN_IP_LIMIT + 1 || attempt.globalCount === LOGIN_GLOBAL_LIMIT + 1) {
            await store.addLog('warning', `登录被锁定: IP ${ip} 尝试次数过多`);
          }
          return json({ success: false, message: '错误次数过多，请 15 分钟后再试。' });
        }
        const { password } = (await request.json().catch(() => ({}))) as any;
        const settings = await store.getAllSettings();
        const stored = settings['admin_password'] || '';
        // 未初始化时不允许任何密码通过（避免空密码直接登录）
        let ok = false;
        if (stored && typeof password === 'string' && password) {
          if (isPasswordHash(stored)) {
            ok = await verifyPassword(password, stored);
          } else {
            // 旧版是可逆密文：解出明文比一次，成功后顺手重哈希成 PBKDF2（免迁移脚本）
            const legacy = await keys.decrypt(stored);
            ok = !!legacy && (await safeEqual(password, legacy));
          }
        }
        if (ok) {
          if (needsPasswordUpgrade(stored)) {
            const iter = parseInt(settings['pwd_iterations'] || '0', 10) || undefined;
            await store.saveSetting('admin_password', await hashPassword(password, iter));
          }
          // 成功登录重置 IP 桶与全局桶，避免正常管理员被自己之前的失败尝试牵连
          await store.clearLoginAttempts(ip);
          await store.clearLoginAttempts(LOGIN_GLOBAL_BUCKET);
          await store.addLog('info', `管理员登录成功 [IP: ${ip}]`);
          const token = await auth.createSession();
          return json({ success: true }, 200, { 'Set-Cookie': auth.sessionCookie(token, isSecure) });
        }
        // 失败不再追加计数：占位时已累加
        await store.addLog('warning', `管理员登录失败 [IP: ${ip}]`);
        return json({ success: false, message: '密码错误' });
      }

      if (action === 'check_login') {
        return json({ logged_in: await auth.verify(getCookie(request, COOKIE_NAME)) });
      }

      // ---- 需鉴权接口 ----
      if (!(await auth.verify(getCookie(request, COOKIE_NAME)))) {
        return json({ error: 'Unauthorized' }, 403);
      }
      // 写操作必须带自定义头：跨站表单/图片请求加不了自定义头，带头的跨站 fetch 会被预检挡下。
      // 只挡带 Cookie 的入口，/api/v1/* 走 Bearer，不受影响。
      if (!csrfOk(request.method, request.headers.get('X-CDT-CSRF'))) {
        await store.addLog('warning', `拒绝疑似 CSRF 请求: ${action} ${request.method}`);
        return json({ success: false, message: '缺少 CSRF 标记头（请刷新页面后重试）' }, 403);
      }

      switch (action) {
        case 'get_status': {
          // 只读 D1 缓存，不触发阿里云调用（采集由每分钟 cron 负责）
          return json(await monitor.getStatusForFrontend());
        }
        case 'control_instance': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { id, action: act } = body.data;
          if (!id || !act) return json({ success: false, message: '参数缺失' });
          const normalizedAct = String(act).trim().toLowerCase();
          if (normalizedAct !== 'start' && normalizedAct !== 'stop') {
            return json({ success: false, message: '不支持的操作（仅支持 start / stop）' }, 400);
          }
          return json(await monitor.controlInstance(Number(id), normalizedAct));
        }
        case 'get_config': {
          return json(await getConfigForFrontend(store, keys));
        }
        case 'save_config': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          try {
            const { passwordChanged } = await saveConfig(store, body.data, {}, keys);
            if (!passwordChanged) return json({ success: true });
            // 换口令 = 所有旧会话作废；当前设备换发一张新 epoch 的 cookie，免得自己被踢下线
            const nextEpoch = String((parseInt(epoch, 10) || 0) + 1);
            await store.saveSetting('session_epoch', nextEpoch);
            await store.addLog('info', '管理员密码已更新，其他设备会话已失效');
            const fresh = new Auth(sessionSecret, nextEpoch);
            const token = await fresh.createSession();
            return json({ success: true }, 200, { 'Set-Cookie': fresh.sessionCookie(token, isSecure) });
          } catch (e: any) {
            return json({ success: false, message: e?.message || '保存失败' });
          }
        }
        case 'revoke_sessions': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const nextEpoch = String((parseInt(epoch, 10) || 0) + 1);
          await store.saveSetting('session_epoch', nextEpoch);
          await store.addLog('info', '已强制下线其他设备');
          const fresh = new Auth(sessionSecret, nextEpoch);
          const token = await fresh.createSession();
          return json({ success: true }, 200, { 'Set-Cookie': fresh.sessionCookie(token, isSecure) });
        }
        case 'regenerate_api_key': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const apiKey = 'cdt_' + randomHex(24);
          await store.saveSetting('api_key', await keys.encrypt(apiKey));
          await store.addLog('info', 'API Key 已重置');
          return json({ success: true, api_key: apiKey });
        }
        case 'send_test_email': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { email } = body.data;
          const settings = await keys.decryptSettings(await store.getAllSettings());
          const result = await new Notifier(settings).sendTestEmail(email || '');
          return json({ success: result === true, message: result === true ? '' : result });
        }
        case 'send_test_telegram': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { telegram } = body.data;
          const settings = await keys.decryptSettings(await store.getAllSettings());
          // 前端拿到的是掩码 token，测试时若未重填则回落到库中真实配置
          const result = await new Notifier(settings).sendTestTelegram(sanitizeOverride(telegram, ['token', 'proxy_pass', 'proxy_url']));
          return json({ success: result === true, message: result === true ? '' : result });
        }
        case 'send_test_webhook': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { webhook } = body.data;
          const settings = await keys.decryptSettings(await store.getAllSettings());
          // 前端拿到的是掩码值，测试时若未重填则回落到库中真实配置（与 tg/bark 一致）
          const result = await new Notifier(settings).sendTestWebhook(sanitizeOverride(webhook || {}, ['url', 'headers', 'body']));
          return json({ success: result === true, message: result === true ? '' : result });
        }
        case 'send_test_bark': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { bark } = body.data;
          const settings = await keys.decryptSettings(await store.getAllSettings());
          const result = await new Notifier(settings).sendTestBark(sanitizeOverride(bark, ['device_key', 'server']));
          return json({ success: result === true, message: result === true ? '' : result });
        }
        case 'refresh_account': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { id } = body.data;
          const result = await monitor.refreshAccount(Number(id));
          if (result === false) return json({ success: false, message: 'Refresh failed' });
          if (typeof result === 'object') return json(result);
          return json({ success: true });
        }
        case 'get_logs': {
          const tab = url.searchParams.get('tab') || 'action';
          const types = tab === 'heartbeat' ? ['heartbeat'] : ['info', 'warning'];
          return json({ data: await store.getLogsByTypes(types, 20) });
        }
        case 'clear_logs': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          const body = await readJson(request);
          if (!body.ok) return json(BAD_JSON_BODY, 400);
          const { tab } = body.data;
          const types = tab === 'heartbeat' ? ['heartbeat'] : ['info', 'warning', 'error'];
          await store.clearLogsByTypes(types);
          return json({ success: true });
        }
        case 'get_history': {
          const id = Number(url.searchParams.get('id') || 0);
          return json({ data: await monitor.getAccountHistory(id) });
        }
        case 'logout': {
          if (request.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);
          // 退出登录即 bump epoch：该 token 在其它设备上也无法继续使用（单管理员场景语义直觉）
          const nextEpoch = String((parseInt(epoch, 10) || 0) + 1);
          await store.saveSetting('session_epoch', nextEpoch);
          await store.addLog('info', '管理员已退出登录');
          return json({ success: true }, 200, { 'Set-Cookie': auth.clearCookie(isSecure) });
        }
        default:
          return json({ error: 'Not Found', message: `Unknown action: ${action}` }, 404);
      }
    } catch (e: any) {
      // 不把内部堆栈/SQL 细节回传前端
      console.error('[api]', action, e?.stack || e?.message || e);
      return json({ error: 'Internal Server Error' }, 500);
    }
  },

  /** 每分钟触发 — 对应原版 cron monitor.php */
  async scheduled(_event: any, env: Env, ctx: any): Promise<void> {
    ctx.waitUntil(runMonitor(env));
  },
};

/** 外部只读接口：GET /api/v1/status（Authorization: Bearer cdt_xxx） */
async function handleWidgetApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return json({ error: 'Method Not Allowed' }, 405, { Allow: 'GET' });
  }
  const store = new Store(env.DB);
  try {
    await store.ensureSchema();
  } catch (e: any) {
    console.error('[schema] ensure failed:', e?.message || e);
    return json({ error: 'Service temporarily unavailable (schema init failed)' }, 503);
  }

  const apiKeyRaw = await store.getSetting('api_key');
  if (!apiKeyRaw) {
    return json({ error: 'API Key 未生成，请先在面板「系统配置 → API Key」中生成' }, 403);
  }
  const keys = await createKeystore(env.MASTER_KEY || (await resolveSecret(env, store)));
  const apiKey = await keys.decrypt(apiKeyRaw);
  const header = request.headers.get('Authorization') || '';
  const provided = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!(await safeEqual(provided, apiKey))) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const monitor = new Monitor(store, keys);
  return json(await monitor.getWidgetStatus());
}

async function runMonitor(env: Env): Promise<void> {
  const store = new Store(env.DB);
  try {
    await store.ensureSchema();
  } catch (e: any) {
    console.error('[schema] ensure failed, skip monitor run:', e?.message || e);
    return;
  }
  const keys = await createKeystore(env.MASTER_KEY || (await resolveSecret(env, store)));
  await migrateSecretEncryption(store, keys).catch(() => {});
  const monitor = new Monitor(store, keys);
  try {
    const output = await monitor.monitor();
    console.log('[monitor]', output.replace(/\n/g, ' | ').slice(0, 2000));
  } catch (e: any) {
    console.error('[monitor] error:', e?.message || e);
    try {
      await store.addLog('error', `监控任务异常: ${e?.message || e}`);
    } catch {}
  }
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

/** 读取静态资源（通过 assets 绑定）。成功返回 Response，未命中返回 null */
async function serveAsset(env: Env, request: Request): Promise<Response | null> {
  if (env.ASSETS) {
    const res = await env.ASSETS.fetch(request);
    if (res.ok) return res;
    if (res.status !== 404) return res;
  }
  return null;
}

export async function getConfigForFrontend(store: Store, keys: Keystore): Promise<any> {
  const settings = await store.getAllSettings();
  const accounts = await store.getAccounts();

  // 老版本升级上来的实例可能还没有 API Key，打开设置页时按需生成（加密落盘，展示前解密）
  const apiKeyRaw = settings['api_key'] || (await store.getOrCreateSetting('api_key', () => keys.encrypt('cdt_' + randomHex(24))));
  const apiKey = await keys.decrypt(apiKeyRaw);

  const config: any = {
    // 密码永不回传，前端用 has_password 判断是否需要重填
    has_password: !!settings['admin_password'],
    api_key: apiKey,
    traffic_threshold: parseInt(settings['traffic_threshold'] || '95', 10) || 95,
    enable_schedule_email: settings['enable_schedule_email'] === '1',
    shutdown_mode: settings['shutdown_mode'] || 'KeepCharging',
    threshold_action: settings['threshold_action'] || 'stop_and_notify',
    keep_alive: settings['keep_alive'] === '1',
    api_interval: parseInt(settings['api_interval'] || '600', 10) || 600,
    enable_billing: settings['enable_billing'] === '1',
    daily_report_enabled: settings['daily_report_enabled'] === '1',
    daily_report_time: settings['daily_report_time'] || '23:58',
    notify_keepalive_enabled: settings['notify_keepalive_enabled'] !== '0',
    dry_run: settings['dry_run'] === '1',
    Notification: {
      email_enabled: settings['notify_email_enabled'] !== '0',
      email: settings['notify_email'] || '',
      host: settings['notify_host'] || '',
      port: parseInt(settings['notify_port'] || '465', 10),
      username: settings['notify_username'] || '',
      password: maskSecret(await keys.decrypt(settings['notify_password'])),
      secure: settings['notify_secure'] || 'ssl',
      telegram: {
        enabled: settings['notify_tg_enabled'] === '1',
        token: maskSecret(await keys.decrypt(settings['notify_tg_token'])),
        chat_id: settings['notify_tg_chat_id'] || '',
        proxy_type: settings['notify_tg_proxy_type'] || 'none',
        // 已纳入加密清单：解密后只回显掩码，留空/保持掩码保存即不修改
        proxy_url: maskSecret(await keys.decrypt(settings['notify_tg_proxy_url'])),
      },
      bark: {
        enabled: settings['notify_bark_enabled'] === '1',
        server: settings['notify_bark_server'] || 'https://api.day.app',
        device_key: maskSecret(await keys.decrypt(settings['notify_bark_device_key'])),
      },
      webhook: {
        enabled: settings['notify_wh_enabled'] === '1',
        // Webhook URL/Headers/Body 常含 access_token / Authorization 等凭据：解密后只回显掩码
        url: maskSecret(await keys.decrypt(settings['notify_wh_url'])),
        method: settings['notify_wh_method'] || 'GET',
        request_type: settings['notify_wh_request_type'] || 'JSON',
        headers: maskSecret(await keys.decrypt(settings['notify_wh_headers'])),
        body: maskSecret(await keys.decrypt(settings['notify_wh_body'])),
      },
    },
    Accounts: [],
  };

  for (const row of accounts) {
    config.Accounts.push({
      // 稳定身份：前端原样回传，保存时据此匹配已有行（改 region/instance 不再丢密钥）
      id: row.id,
      AccessKeyId: row.access_key_id,
      AccessKeySecret: maskSecret(await keys.decrypt(row.access_key_secret)),
      regionId: row.region_id,
      instanceId: row.instance_id,
      maxTraffic: row.max_traffic,
      schedule: {
        enabled: row.schedule_enabled == 1,
        startTime: row.start_time,
        stopTime: row.stop_time,
      },
      remark: row.remark || '',
      siteType: row.site_type || 'china',
      // 实例级策略：thresholdGb=0 表示用全局百分比；stopMode 空表示用全局 shutdown_mode
      thresholdGb: row.threshold_gb || 0,
      stopMode: row.stop_mode || '',
      // 只读回显（保存时后端忽略，仅供面板排障）
      publicIp: row.public_ip || '',
      stoppedMode: row.stopped_mode || '',
      poolDefaultGb: poolQuotaGb(row.region_id),
    });
  }
  return config;
}

/** 首次部署升级：把存量明文密钥一次性重加密（幂等，isolate 级执行一次；无前缀即视为明文） */
export async function migrateSecretEncryption(store: Store, keys: Keystore): Promise<void> {
  const g = globalThis as any;
  if (g.__CDT_ENC_MIGRATED__) return;
  const settings = await store.getAllSettings();
  const pairs: [string, string][] = [];
  for (const k of ENCRYPTED_SETTING_KEYS) {
    if (settings[k] && !isEncrypted(settings[k])) pairs.push([k, await keys.encrypt(settings[k])]);
  }
  if (pairs.length) await store.saveSettings(pairs);

  const accounts = await store.getAccounts();
  const stmts = [];
  for (const a of accounts) {
    if (a.access_key_secret && !isEncrypted(a.access_key_secret)) {
      stmts.push(
        store.db.prepare('UPDATE accounts SET access_key_secret=? WHERE id=?').bind(await keys.encrypt(a.access_key_secret), a.id),
      );
    }
  }
  if (stmts.length) await store.db.batch(stmts);
  g.__CDT_ENC_MIGRATED__ = true;
}

/** 测试接口的临时覆盖参数：掩码/空值视为未填写，交给库中配置兜底 */
export function sanitizeOverride(obj: any, secretKeys: string[]): any {
  const out: any = { ...(obj || {}) };
  for (const k of secretKeys) {
    const v = out[k];
    if (v === undefined || v === null || v === '' || isMasked(v)) delete out[k];
  }
  return out;
}

/** 掩码/空值 = 不修改，返回 null 表示保留库中原值 */
function pickSecret(incoming: any): string | null {
  if (incoming === undefined || incoming === null || incoming === '') return null;
  if (isMasked(incoming)) return null;
  return String(incoming);
}

async function resolveAccountSecrets(store: Store, incoming: any[], keys: Keystore): Promise<any[]> {
  const existing = await store.getAccounts();
  const byId = new Map<number, string>();
  const byComposite = new Map<string, string>();
  for (const row of existing) {
    byId.set(row.id, row.access_key_secret);
    byComposite.set(`${row.access_key_id}|${row.region_id}|${row.instance_id || ''}`, row.access_key_secret);
  }
  return Promise.all(
    incoming.map(async (acc: any) => {
      // 与 syncAccounts 保持一致：id 优先，缺 id 回落复合键。
      // 否则用户只改 region/instance 时匹配失败，密钥会被清空。
      const id = acc.id != null ? Number(acc.id) : NaN;
      const kept =
        (Number.isFinite(id) ? byId.get(id) : undefined) ??
        byComposite.get(`${acc.AccessKeyId}|${acc.regionId}|${acc.instanceId || ''}`) ??
        '';
      const secret = pickSecret(acc.AccessKeySecret);
      // 新填明文 → 加密；掩码/留空 → 保留库中原值（密文原样保留，encrypt 内部会跳过已加密值）
      const finalSecret = secret === null ? kept : await keys.encrypt(secret);
      return { ...acc, AccessKeySecret: finalSecret };
    }),
  );
}

function hasField(obj: any, key: string): boolean {
  return (
    !!obj &&
    typeof obj === 'object' &&
    Object.prototype.hasOwnProperty.call(obj, key) &&
    obj[key] !== undefined &&
    obj[key] !== null
  );
}

/** 数值夹取：非法/缺失回落 fallback，小数四舍五入并限制在 [min, max] */
export function clampInt(value: any, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function enumField(value: any, allowed: string[], label: string): string {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${label} 取值不合法，仅支持 ${allowed.filter((v) => v !== '').join(' / ')}`);
  }
  return value;
}

const SHUTDOWN_MODES = ['KeepCharging', 'StopCharging', 'Stop'];
const THRESHOLD_ACTIONS = ['stop_and_notify', 'notify_only'];
const MAIL_SECURE_MODES = ['ssl', 'tls', ''];
const TG_PROXY_TYPES = ['none', 'custom', 'socks5'];
const WEBHOOK_METHODS = ['GET', 'POST'];
const WEBHOOK_REQUEST_TYPES = ['JSON', 'FORM'];

export async function saveConfig(
  store: Store,
  data: any,
  opts: { isSetup?: boolean },
  keys: Keystore,
): Promise<{ passwordChanged: boolean }> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('配置格式不正确');
  const existing = await store.getAllSettings();
  const pairs: [string, string | number][] = [];

  // 密码：留空/未提交 = 不修改（避免误清空后系统重新开放初始化向导）
  // 口令存 PBKDF2 哈希（不可逆）；旧版可逆密文在下次登录时自动升级
  const pwd = typeof data.admin_password === 'string' ? data.admin_password.trim() : '';
  let passwordChanged = false;
  if (pwd) {
    if (pwd.length < MIN_PASSWORD_LENGTH) throw new Error(`管理员密码至少 ${MIN_PASSWORD_LENGTH} 位`);
    const iter = parseInt(existing['pwd_iterations'] || '0', 10) || undefined;
    pairs.push(['admin_password', await hashPassword(pwd, iter)]);
    passwordChanged = true;
  } else if (!existing['admin_password'] || opts.isSetup) {
    throw new Error('管理员密码不能为空');
  }

  // 合并式保存：只更新 payload 里出现的字段，未出现的保持库中原值（局部调用不会把其它开关重置为默认）
  if (hasField(data, 'traffic_threshold')) {
    pairs.push(['traffic_threshold', clampInt(data.traffic_threshold, 1, 100, 95)]);
  }
  if (hasField(data, 'enable_schedule_email')) pairs.push(['enable_schedule_email', data.enable_schedule_email ? '1' : '0']);
  if (hasField(data, 'shutdown_mode')) {
    pairs.push(['shutdown_mode', enumField(data.shutdown_mode, SHUTDOWN_MODES, '停机模式')]);
  }
  if (hasField(data, 'threshold_action')) {
    pairs.push(['threshold_action', enumField(data.threshold_action, THRESHOLD_ACTIONS, '流量阈值动作')]);
  }
  if (hasField(data, 'keep_alive')) pairs.push(['keep_alive', data.keep_alive ? '1' : '0']);
  if (hasField(data, 'api_interval')) {
    pairs.push(['api_interval', clampInt(data.api_interval, 60, 86400, 600)]);
  }
  if (hasField(data, 'enable_billing')) pairs.push(['enable_billing', data.enable_billing ? '1' : '0']);
  if (hasField(data, 'daily_report_enabled')) pairs.push(['daily_report_enabled', data.daily_report_enabled ? '1' : '0']);
  if (hasField(data, 'notify_keepalive_enabled')) {
    pairs.push(['notify_keepalive_enabled', data.notify_keepalive_enabled ? '1' : '0']);
  }
  if (hasField(data, 'dry_run')) pairs.push(['dry_run', data.dry_run ? '1' : '0']);
  if (hasField(data, 'daily_report_time')) {
    // 空值回落默认 23:58；非法值存默认值（monitor 里 parseHHMM<0 直接跳过，不会误发）
    pairs.push(['daily_report_time', normalizeHHMM(String(data.daily_report_time || '23:58')) || '23:58']);
  }

  const N = data.Notification;
  if (N && typeof N === 'object' && !Array.isArray(N)) {
    if (hasField(N, 'email_enabled')) pairs.push(['notify_email_enabled', N.email_enabled ? '1' : '0']);
    if (hasField(N, 'email')) pairs.push(['notify_email', String(N.email)]);
    if (hasField(N, 'host')) pairs.push(['notify_host', String(N.host)]);
    if (hasField(N, 'port')) pairs.push(['notify_port', clampInt(N.port, 1, 65535, 465)]);
    if (hasField(N, 'username')) pairs.push(['notify_username', String(N.username)]);
    if (hasField(N, 'secure')) {
      pairs.push(['notify_secure', enumField(String(N.secure), MAIL_SECURE_MODES, 'SMTP 加密方式')]);
    }
    const smtpPass = pickSecret(N.password);
    if (smtpPass !== null) pairs.push(['notify_password', await keys.encrypt(smtpPass)]);

    const tg = N.telegram;
    if (tg && typeof tg === 'object' && !Array.isArray(tg)) {
      if (hasField(tg, 'enabled')) pairs.push(['notify_tg_enabled', tg.enabled ? '1' : '0']);
      if (hasField(tg, 'chat_id')) pairs.push(['notify_tg_chat_id', String(tg.chat_id)]);
      if (hasField(tg, 'proxy_type')) {
        pairs.push(['notify_tg_proxy_type', enumField(String(tg.proxy_type), TG_PROXY_TYPES, 'Telegram 代理类型')]);
      }
      // 反代 URL 可能含 user:pass@host：掩码/空值 = 不修改，新值加密落盘
      const tgProxy = pickSecret(tg.proxy_url);
      if (tgProxy !== null) pairs.push(['notify_tg_proxy_url', await keys.encrypt(tgProxy)]);
      const tgToken = pickSecret(tg.token);
      if (tgToken !== null) pairs.push(['notify_tg_token', await keys.encrypt(tgToken)]);
    }

    const wh = N.webhook;
    if (wh && typeof wh === 'object' && !Array.isArray(wh)) {
      if (hasField(wh, 'enabled')) pairs.push(['notify_wh_enabled', wh.enabled ? '1' : '0']);
      // Webhook URL（常含 access_token）/ Headers（常含 Authorization）/ Body 凭据：加密落盘，掩码/空值 = 不修改
      const whUrl = pickSecret(wh.url);
      if (whUrl !== null) pairs.push(['notify_wh_url', await keys.encrypt(whUrl)]);
      if (hasField(wh, 'method')) {
        pairs.push(['notify_wh_method', enumField(String(wh.method).toUpperCase(), WEBHOOK_METHODS, 'Webhook 请求方式')]);
      }
      if (hasField(wh, 'request_type')) {
        pairs.push([
          'notify_wh_request_type',
          enumField(String(wh.request_type).toUpperCase(), WEBHOOK_REQUEST_TYPES, 'Webhook 请求类型'),
        ]);
      }
      const whHeaders = pickSecret(wh.headers);
      if (whHeaders !== null) pairs.push(['notify_wh_headers', await keys.encrypt(whHeaders)]);
      const whBody = pickSecret(wh.body);
      if (whBody !== null) pairs.push(['notify_wh_body', await keys.encrypt(whBody)]);
    }

    const bk = N.bark;
    if (bk && typeof bk === 'object' && !Array.isArray(bk)) {
      if (hasField(bk, 'enabled')) pairs.push(['notify_bark_enabled', bk.enabled ? '1' : '0']);
      if (hasField(bk, 'server')) pairs.push(['notify_bark_server', String(bk.server || 'https://api.day.app')]);
      const barkKey = pickSecret(bk.device_key);
      if (barkKey !== null) pairs.push(['notify_bark_device_key', await keys.encrypt(barkKey)]);
    }
  }

  // 账号列表：只有 payload 显式带了 Accounts 才做增量同步（局部保存不碰账号）
  let accountsToSync: any[] | null = null;
  if (hasField(data, 'Accounts')) {
    if (!Array.isArray(data.Accounts)) throw new Error('Accounts 必须是数组');
    accountsToSync = data.Accounts;
  }

  if (pairs.length) await store.saveSettings(pairs);

  // 首次初始化时生成 API Key（加密落盘）
  if (!existing['api_key']) {
    await store.getOrCreateSetting('api_key', () => keys.encrypt('cdt_' + randomHex(24)));
  }

  if (accountsToSync) {
    await store.syncAccounts(await resolveAccountSecrets(store, accountsToSync, keys));
  }
  return { passwordChanged };
}
