// 鉴权原语回归：口令哈希、旧密文升级判定、会话 epoch、CSRF 判定
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Auth,
  PBKDF2_PREFIX,
  csrfOk,
  hashPassword,
  isPasswordHash,
  needsPasswordUpgrade,
  safeEqual,
  verifyPassword,
  CSRF_HEADER,
} from '../src/auth.ts';

test('口令哈希：格式带迭代次数，可校验，不同盐不同串', async () => {
  const a = await hashPassword('s3cret-pass', 2000);
  const b = await hashPassword('s3cret-pass', 2000);
  assert.match(a, new RegExp(`^${PBKDF2_PREFIX}\\$2000\\$`));
  assert.notEqual(a, b, '同一口令两次哈希应因随机盐而不同');
  assert.equal(await verifyPassword('s3cret-pass', a), true);
  assert.equal(await verifyPassword('s3cret-pass', b), true);
  assert.equal(await verifyPassword('wrong-pass', a), false);
});

test('口令哈希：低迭代也能跑（测试不拖慢 CI），篡改密文一律 false', async () => {
  const h = await hashPassword('p', 1000);
  assert.equal(await verifyPassword('p', h), true);
  assert.equal(await verifyPassword('p', h.replace(/\$[^$]+$/, '$AAAA')), false);
  assert.equal(await verifyPassword('p', 'pbkdf2$abc$x$y'), false);
  assert.equal(await verifyPassword('p', 'enc:v1:aaa:bbb'), false, '旧密文不走新校验');
  assert.equal(await verifyPassword('', h), false);
});

test('旧值识别：可逆密文/明文需要升级，新哈希不用', () => {
  assert.equal(isPasswordHash('pbkdf2$1000$c2FsdA==$aGFzaA=='), true);
  assert.equal(isPasswordHash('enc:v1:aaa:bbb'), false);
  assert.equal(needsPasswordUpgrade('enc:v1:aaa:bbb'), true);
  assert.equal(needsPasswordUpgrade('plain-old-password'), true);
  assert.equal(needsPasswordUpgrade(''), false, '空值不是待升级口令');
  assert.equal(needsPasswordUpgrade('pbkdf2$1000$c2FsdA==$aGFzaA=='), false);
});

test('常数时间比较：内容不同/长度不同都 false', async () => {
  assert.equal(await safeEqual('abc', 'abc'), true);
  assert.equal(await safeEqual('abc', 'abd'), false);
  assert.equal(await safeEqual('abc', 'abcd'), false);
  assert.equal(await safeEqual('', ''), false);
});

test('会话：签发后可验，epoch 变了立即失效（改密码/强制下线的机制）', async () => {
  const auth = new Auth('test-secret', '7');
  const token = await auth.createSession();
  assert.equal(await auth.verify(token), true);
  assert.equal(token.split('.').length, 4, 'payload.ts.epoch.uuid.sig 四段');

  const bumped = new Auth('test-secret', '8');
  assert.equal(await bumped.verify(token), false, 'epoch 不匹配必须失效');
  assert.equal(await new Auth('other-secret', '7').verify(token), false, '换密钥必须失效');
});

test('会话：签名被篡改、过期、格式不对都 false', async () => {
  const auth = new Auth('s', '0');
  const token = await auth.createSession();
  const parts = token.split('.');

  const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3].replace(/^./, (c) => (c === 'a' ? 'b' : 'a'))}`;
  assert.equal(await auth.verify(tampered), false);

  const old = `${Date.now() - 8 * 24 * 3600 * 1000}.0.uuid`;
  const oldToken = `${old}.${await (async () => {
    const { hmacSign } = await import('../src/auth.ts');
    return hmacSign('s', old);
  })()}`;
  assert.equal(await auth.verify(oldToken), false, '超过 7 天必须失效');

  assert.equal(await auth.verify('garbage'), false);
  assert.equal(await auth.verify(null), false);
});

test('CSRF：只读放行，写操作必须有标记头', () => {
  assert.equal(csrfOk('GET', null), true);
  assert.equal(csrfOk('HEAD', null), true);
  assert.equal(csrfOk('POST', null), false);
  assert.equal(csrfOk('POST', '1'), true);
  assert.equal(csrfOk('DELETE', ''), false);
  assert.equal(CSRF_HEADER, 'x-cdt-csrf', '头名大小写无关，但服务端读这个名字');
});

test('口令哈希不能被当成可逆密文再加密一层（否则登录直接锁死）', async () => {
  const { ENCRYPTED_SETTING_KEYS } = await import('../src/keystore.ts');
  assert.equal(
    ENCRYPTED_SETTING_KEYS.includes('admin_password'),
    false,
    'admin_password 是 PBKDF2 哈希；留在加密列表里会被 migrateSecretEncryption 再包一层，isPasswordHash 认不出',
  );
});

test('C6 加密键清单包含 Webhook URL/Headers/Body 与 TG 反代 URL', async () => {
  const { ENCRYPTED_SETTING_KEYS } = await import('../src/keystore.ts');
  for (const key of ['notify_wh_url', 'notify_wh_headers', 'notify_wh_body', 'notify_tg_proxy_url']) {
    assert.equal(ENCRYPTED_SETTING_KEYS.includes(key), true, `${key} 应纳入加密键清单`);
  }
  assert.equal(ENCRYPTED_SETTING_KEYS.includes('session_secret'), false, 'session_secret 是密钥来源自身，不能加密');
});

test('C13 clearCookie：Secure 属性与签发时保持一致；口令最小长度 10', async () => {
  const { MIN_PASSWORD_LENGTH } = await import('../src/auth.ts');
  assert.equal(MIN_PASSWORD_LENGTH, 10);
  const auth = new Auth('s', '0');
  const secure = auth.clearCookie(true);
  const plain = auth.clearCookie();
  assert.match(secure, /^cdt_admin=;.*Max-Age=0.*; Secure$/);
  assert.match(plain, /^cdt_admin=;.*Max-Age=0$/);
  assert.equal(plain.includes('Secure'), false);
});
