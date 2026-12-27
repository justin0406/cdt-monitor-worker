// index.ts 可脱离 Workers 运行时测试的部分：
// 请求体边界（readJson）、C5 登录原子占位/全局桶、C6 加密键与掩码回显、C7 合并式保存/夹取/枚举校验
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readJson,
  beginLoginAttempt,
  isLoginLocked,
  clampInt,
  saveConfig,
  getConfigForFrontend,
  migrateSecretEncryption,
  sanitizeOverride,
  LOGIN_IP_LIMIT,
  LOGIN_GLOBAL_LIMIT,
  LOGIN_GLOBAL_BUCKET,
} from '../src/index.ts';
import { createKeystore } from '../src/keystore.ts';

const TEST_MASTER = 'unit-test-master-key-0123456789abcdef';

function postReq(body) {
  return new Request('https://example.com/?action=test', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
  });
}

test('readJson：合法 JSON 对象返回 ok:true 与解析结果', async () => {
  const ok = await readJson(postReq('{"id":1,"action":"start"}'));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.data, { id: 1, action: 'start' });
});

test('readJson：非法 JSON / 空 body / null / 数组 / 标量一律 ok:false', async () => {
  for (const body of ['{bad json', '', 'null', '[]', '"text"', '123', 'true']) {
    const r = await readJson(postReq(body));
    assert.equal(r.ok, false, `应判失败: ${JSON.stringify(body)}`);
  }
  const noBody = await readJson(new Request('https://example.com/?action=test', { method: 'POST' }));
  assert.equal(noBody.ok, false);
});

function makeAtomicLoginStore() {
  const buckets = new Map();
  return {
    buckets,
    async reserveLoginAttempt(bucket) {
      await Promise.resolve(); // 让并发请求交错，验证自增原子性
      const next = (buckets.get(bucket) || 0) + 1;
      buckets.set(bucket, next);
      return next;
    },
  };
}

test('C5 登录限流：先原子占位再校验，20 个并发请求最多放行 5 个', async () => {
  const store = makeAtomicLoginStore();
  const results = await Promise.all(Array.from({ length: 20 }, () => beginLoginAttempt(store, '1.2.3.4')));
  assert.equal(results.filter((r) => !r.locked).length, LOGIN_IP_LIMIT);
  assert.equal(results.filter((r) => r.locked).length, 20 - LOGIN_IP_LIMIT);
  const counts = results.map((r) => r.ipCount).sort((a, b) => a - b);
  assert.deepEqual(counts, Array.from({ length: 20 }, (_, i) => i + 1), '每个并发请求拿到不同递增计数');
  assert.equal(store.buckets.get(LOGIN_GLOBAL_BUCKET), 20, '全局桶也同步累加');
});

test('C5 全局桶：换 IP 爆破也被 30 次/15 分钟挡住；锁定边界 >阈值', async () => {
  const store = makeAtomicLoginStore();
  for (let i = 0; i < LOGIN_GLOBAL_LIMIT; i++) {
    const r = await beginLoginAttempt(store, `ip-${i}`);
    assert.equal(r.locked, false, `第 ${i + 1} 次应放行`);
    assert.equal(r.ipCount, 1);
  }
  const blocked = await beginLoginAttempt(store, 'ip-new');
  assert.equal(blocked.locked, true);
  assert.equal(blocked.globalCount, LOGIN_GLOBAL_LIMIT + 1);
  assert.equal(blocked.ipCount, 1);
  assert.equal(isLoginLocked(5, 30), false);
  assert.equal(isLoginLocked(6, 1), true);
  assert.equal(isLoginLocked(1, 31), true);
});

test('C12 sanitizeOverride：掩码/空值视为未提供（含掩码 proxy_url 不再当主机覆盖）', () => {
  const out = sanitizeOverride(
    { token: '********abcd', proxy_pass: '', proxy_url: '********emony', chat_id: '42', proxy_type: 'custom' },
    ['token', 'proxy_pass', 'proxy_url'],
  );
  assert.deepEqual(out, { chat_id: '42', proxy_type: 'custom' });
  assert.deepEqual(sanitizeOverride({ url: '********3456', method: 'POST' }, ['url']), { method: 'POST' });
  // 非掩码新值原样保留
  assert.deepEqual(sanitizeOverride({ token: 'new-real-token' }, ['token']), { token: 'new-real-token' });
});

class FakeConfigStore {
  constructor(settings = {}) {
    this.settings = { ...settings };
    this.accounts = [];
    this.savedBatches = [];
  }
  async getAllSettings() { return { ...this.settings }; }
  async saveSettings(pairs) {
    this.savedBatches.push(pairs);
    for (const [k, v] of pairs) this.settings[k] = String(v);
  }
  async getOrCreateSetting(key, gen) {
    if (this.settings[key]) return this.settings[key];
    const v = await gen();
    this.settings[key] = String(v);
    return this.settings[key];
  }
  async getAccounts() { return this.accounts; }
  async syncAccounts(accounts) { this.accounts = accounts; }
}

function fullConfigPayload() {
  return {
    admin_password: 'longpassword123',
    traffic_threshold: 150,
    api_interval: -1,
    shutdown_mode: 'StopCharging',
    threshold_action: 'notify_only',
    keep_alive: true,
    enable_billing: true,
    daily_report_enabled: true,
    daily_report_time: '23:30',
    notify_keepalive_enabled: true,
    dry_run: false,
    enable_schedule_email: true,
    Notification: {
      email_enabled: true,
      email: 'a@b.com',
      host: 'smtp.example',
      port: 70000,
      username: 'u',
      password: 'smtp-secret',
      secure: 'tls',
      telegram: {
        enabled: true,
        token: 'tg-token-1234',
        chat_id: '42',
        proxy_type: 'custom',
        proxy_url: 'https://user:pass@proxy.example',
      },
      webhook: {
        enabled: true,
        url: 'https://hook.example/path?access_token=abcdef123456',
        method: 'POST',
        request_type: 'JSON',
        headers: '{"Authorization":"Bearer wh-secret"}',
        body: '{"title":"#TITLE#"}',
      },
      bark: { enabled: false, server: 'https://api.day.app', device_key: 'bark-key-1234' },
    },
    Accounts: [],
  };
}

test('C7 saveConfig：数值夹取 + 枚举校验 + 合并式保存（局部 payload 不重置）', async () => {
  const keys = await createKeystore(TEST_MASTER);
  const store = new FakeConfigStore();
  const res = await saveConfig(store, fullConfigPayload(), {}, keys);
  assert.equal(res.passwordChanged, true);
  assert.equal(store.settings.traffic_threshold, '100', '150 夹到 100');
  assert.equal(store.settings.api_interval, '60', '-1 夹到下限 60');
  assert.equal(store.settings.notify_port, '65535', '70000 夹到 65535');
  assert.equal(store.settings.shutdown_mode, 'StopCharging');
  assert.equal(store.settings.threshold_action, 'notify_only');
  assert.equal(store.settings.keep_alive, '1');

  // 局部 payload：只更新出现的字段，其余保持原值；未提交 Accounts 不清空账号
  store.accounts = [{ id: 1, access_key_id: 'AK' }];
  const snapshot = { ...store.settings };
  const partial = await saveConfig(store, { api_interval: 180 }, {}, keys);
  assert.equal(partial.passwordChanged, false);
  assert.equal(store.settings.api_interval, '180');
  for (const k of [
    'traffic_threshold', 'shutdown_mode', 'threshold_action', 'keep_alive', 'enable_billing',
    'daily_report_enabled', 'daily_report_time', 'notify_keepalive_enabled', 'dry_run',
    'notify_email', 'notify_host', 'notify_port', 'notify_wh_url', 'notify_tg_proxy_url',
    'notify_tg_token', 'admin_password',
  ]) {
    assert.equal(store.settings[k], snapshot[k], `${k} 不应被局部保存重置`);
  }
  assert.equal(store.accounts.length, 1, '未提交 Accounts 不清空账号');

  // Notification 局部更新：只改 telegram.enabled，不动邮件/Webhook 配置
  await saveConfig(store, { Notification: { telegram: { enabled: false } } }, {}, keys);
  assert.equal(store.settings.notify_tg_enabled, '0');
  assert.equal(store.settings.notify_email, 'a@b.com');
  assert.equal(store.settings.notify_wh_method, 'POST');
  assert.equal(store.settings.notify_tg_proxy_type, 'custom');

  // 非法枚举直接拒绝，且不写入任何配置
  const beforeBad = { ...store.settings };
  await assert.rejects(() => saveConfig(store, { shutdown_mode: 'Bogus' }, {}, keys), /停机模式/);
  await assert.rejects(() => saveConfig(store, { threshold_action: 'drop' }, {}, keys), /流量阈值动作/);
  await assert.rejects(
    () => saveConfig(store, { Notification: { webhook: { method: 'DELETE' } } }, {}, keys),
    /请求方式/,
  );
  await assert.rejects(
    () => saveConfig(store, { Notification: { telegram: { proxy_type: 'socks9' } } }, {}, keys),
    /代理类型/,
  );
  assert.deepEqual(store.settings, beforeBad, '校验失败不得落库');

  // 停机模式允许 Stop（服务端枚举含 Stop）；clampInt 边界
  await saveConfig(store, { shutdown_mode: 'Stop', traffic_threshold: 'abc', api_interval: 999999 }, {}, keys);
  assert.equal(store.settings.shutdown_mode, 'Stop');
  assert.equal(store.settings.traffic_threshold, '95', '非数字回落 fallback 95');
  assert.equal(store.settings.api_interval, '86400', '上限 86400');
  assert.equal(clampInt(0, 1, 100, 95), 1);
  assert.equal(clampInt('', 1, 100, 95), 95);
});

test('C13 saveConfig：口令最小长度 10 位（setup 与改密都拒短口令）', async () => {
  const keys = await createKeystore(TEST_MASTER);
  const fresh = new FakeConfigStore();
  await assert.rejects(
    () => saveConfig(fresh, { admin_password: '123456789' }, { isSetup: true }, keys),
    /至少 10 位/,
  );
  await assert.rejects(() => saveConfig(fresh, { admin_password: '' }, { isSetup: true }, keys), /不能为空/);
  const ok = await saveConfig(fresh, { admin_password: '1234567890' }, { isSetup: true }, keys);
  assert.equal(ok.passwordChanged, true);
  assert.match(fresh.settings.admin_password, /^pbkdf2\$/);
});

test('C6 saveConfig 加密落盘 + getConfigForFrontend 掩码回显 + 掩码回传不覆盖原值', async () => {
  const keys = await createKeystore(TEST_MASTER);
  const store = new FakeConfigStore();
  const payload = fullConfigPayload();
  await saveConfig(store, payload, {}, keys);

  // 新纳入加密清单的四个键必须密文落盘，且库里看不到明文
  for (const k of ['notify_wh_url', 'notify_wh_headers', 'notify_wh_body', 'notify_tg_proxy_url']) {
    assert.match(store.settings[k], /^enc:v1:/, `${k} 应密文落盘`);
  }
  assert.equal(await keys.decrypt(store.settings.notify_wh_url), payload.Notification.webhook.url);
  assert.equal(await keys.decrypt(store.settings.notify_wh_headers), payload.Notification.webhook.headers);
  assert.equal(await keys.decrypt(store.settings.notify_wh_body), payload.Notification.webhook.body);
  assert.equal(await keys.decrypt(store.settings.notify_tg_proxy_url), payload.Notification.telegram.proxy_url);
  assert.equal(store.settings.notify_wh_url.includes('hook.example'), false);

  // 面板回显掩码（后 4 位）
  const cfg = await getConfigForFrontend(store, keys);
  const mask = (s) => '********' + s.slice(-4);
  assert.equal(cfg.Notification.webhook.url, mask(payload.Notification.webhook.url));
  assert.equal(cfg.Notification.webhook.headers, mask(payload.Notification.webhook.headers));
  assert.equal(cfg.Notification.webhook.body, mask(payload.Notification.webhook.body));
  assert.equal(cfg.Notification.telegram.proxy_url, mask(payload.Notification.telegram.proxy_url));
  assert.equal(cfg.Notification.telegram.token, mask(payload.Notification.telegram.token));
  assert.equal(cfg.Notification.webhook.body.includes('#TITLE#'), false, '掩码回显不得泄露完整模板');
  assert.equal(cfg.Notification.webhook.method, 'POST');
  assert.equal(cfg.Notification.telegram.chat_id, '42');

  // 把掩码原样回传保存：必须保留原密文（改其他字段不会把凭据覆盖成掩码或空）
  const before = { ...store.settings };
  await saveConfig(store, {
    Notification: {
      webhook: {
        enabled: true,
        url: cfg.Notification.webhook.url,
        headers: cfg.Notification.webhook.headers,
        body: cfg.Notification.webhook.body,
      },
      telegram: { enabled: true, proxy_type: 'custom', proxy_url: cfg.Notification.telegram.proxy_url },
    },
  }, {}, keys);
  for (const k of ['notify_wh_url', 'notify_wh_headers', 'notify_wh_body', 'notify_tg_proxy_url']) {
    assert.equal(store.settings[k], before[k], `${k} 掩码回传不应覆盖原密文`);
  }

  // 填入新的真实值则重新加密覆盖
  await saveConfig(store, {
    Notification: {
      webhook: { url: 'https://new-hook.example/new?token=999' },
      telegram: { proxy_url: 'https://new-proxy.example' },
    },
  }, {}, keys);
  assert.equal(await keys.decrypt(store.settings.notify_wh_url), 'https://new-hook.example/new?token=999');
  assert.equal(await keys.decrypt(store.settings.notify_tg_proxy_url), 'https://new-proxy.example');
});

test('C6 存量明文自动迁移：webhook/proxy 字段首次加密、幂等、读路径兼容旧明文', async () => {
  delete globalThis.__CDT_ENC_MIGRATED__;
  const keys = await createKeystore(TEST_MASTER);
  const plain = {
    admin_password: 'pbkdf2$1000$c2FsdA==$aGFzaA==',
    notify_wh_url: 'https://hook.example/plain?token=abc',
    notify_wh_headers: '{"Authorization":"Bearer plain"}',
    notify_wh_body: '{"a":1}',
    notify_tg_proxy_url: 'https://user:pass@proxy.example',
    notify_tg_token: 'tg-plain-token',
  };
  const store = new FakeConfigStore(plain);
  try {
    // 读路径兼容：明文透传解密后照常掩码回显
    const mask = (s) => '********' + s.slice(-4);
    const before = await getConfigForFrontend(store, keys);
    assert.equal(before.Notification.webhook.url, mask(plain.notify_wh_url));
    assert.equal(before.Notification.telegram.proxy_url, mask(plain.notify_tg_proxy_url));

    await migrateSecretEncryption(store, keys);
    for (const k of ['notify_wh_url', 'notify_wh_headers', 'notify_wh_body', 'notify_tg_proxy_url', 'notify_tg_token']) {
      assert.match(store.settings[k], /^enc:v1:/, `${k} 迁移后应为密文`);
    }
    assert.equal(await keys.decrypt(store.settings.notify_wh_url), plain.notify_wh_url);
    assert.equal(await keys.decrypt(store.settings.notify_wh_headers), plain.notify_wh_headers);
    assert.equal(await keys.decrypt(store.settings.notify_wh_body), plain.notify_wh_body);
    assert.equal(await keys.decrypt(store.settings.notify_tg_proxy_url), plain.notify_tg_proxy_url);
    assert.equal(store.settings.admin_password, plain.admin_password, 'admin_password 哈希不得被再次加密');

    // 幂等：清除 isolate 标记后再跑一次迁移，密文保持不变（不会二次加密）
    const snapshot = { ...store.settings };
    delete globalThis.__CDT_ENC_MIGRATED__;
    await migrateSecretEncryption(store, keys);
    assert.deepEqual(store.settings, snapshot);

    // 迁移后读路径仍能正确解密并掩码
    const after = await getConfigForFrontend(store, keys);
    assert.equal(after.Notification.webhook.url, mask(plain.notify_wh_url));
    assert.equal(after.Notification.webhook.headers, mask(plain.notify_wh_headers));
  } finally {
    delete globalThis.__CDT_ENC_MIGRATED__;
  }
});

test('C18 安全响应头：Worker JSON 与静态资源均带 HSTS / nosniff / Permissions-Policy', async () => {
  const { SECURITY_HEADERS } = await import('../src/index.ts');
  assert.equal(SECURITY_HEADERS['Strict-Transport-Security'], 'max-age=31536000');
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
  assert.equal(SECURITY_HEADERS['Permissions-Policy'], 'geolocation=(), microphone=(), camera=()');

  const { readFileSync } = await import('node:fs');
  const headers = readFileSync(new URL('../static/_headers', import.meta.url), 'utf8');
  assert.match(headers, /Strict-Transport-Security: max-age=31536000/);
  assert.match(headers, /X-Content-Type-Options: nosniff/);
});

test('C18 wrangler.toml：run_worker_first 收敛为入口 + API，不再让全部静态资源唤醒 Worker', async () => {
  const { readFileSync } = await import('node:fs');
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const m = toml.match(/run_worker_first\s*=\s*(\[[^\]]*\])/);
  assert.ok(m, 'run_worker_first 应为数组形式');
  const patterns = JSON.parse(m[1]);
  assert.ok(patterns.includes('/'), '页面入口与 ?action= 查询走 Worker');
  assert.ok(patterns.includes('/index.html'));
  assert.ok(patterns.includes('/api/v1/*'));
  assert.equal(patterns.length, 3);
});
