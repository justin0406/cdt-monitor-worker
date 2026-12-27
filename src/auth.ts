/**
 * 鉴权原语：口令哈希、会话签发、CSRF 判定。
 *
 * 抽成独立模块的原因：index.ts 会碰到 Workers 运行时（env / D1），没法在 node 里
 * 单测；而这三样恰恰是最需要回归的——口令校验写错会让所有人登不进、会话签名写错
 * 会让旧 token 永不失效。
 *
 * 口令存储格式：`pbkdf2$<iterations>$<saltB64>$<hashB64>`
 *   - 迭代次数写进串里，以后调高默认值只影响新哈希，老口令仍按自己的次数校验；
 *   - 旧版是 AES-GCM 可逆密文（`enc:v1:…`），登录成功时顺手重哈希成 PBKDF2，
 *     不需要迁移脚本、也不会把任何人踢出去。
 */
export const SESSION_TTL = 7 * 24 * 3600; // 7 天
export const COOKIE_NAME = 'cdt_admin';

/**
 * PBKDF2 迭代次数。Workers 免费计划单请求 CPU 只有 10ms，而 PBKDF2-HMAC-SHA256
 * 是纯 CPU 活：10 万次在边缘机上约 20–30ms，会直接撞 CPU 上限（1102 错误 → 登录
 * 500）。6 万次在同样硬件上约 8–12ms，配合「5 次失败锁 15 分钟」的口令爆破防线
 * 足够；付费计划可以在面板里调高 `pwd_iterations`（新口令才生效）。
 *
 * 免费档 6 万次是否真的在 10ms 内无法本地实测（本地 CPU 与边缘机不同）：
 * 部署后在免费实例上连续登录几次，用 `npx wrangler tail --format pretty` 看
 * login 请求的 CPU 时间与是否出现 1102 / 500；若报 1102 或 CPU 贴近 10ms，
 * 先把 `pwd_iterations` 调到 40000 再重设一次口令（新哈希按新迭代数生成），
 * 仍不行再把这里的默认值降到 40_000–50_000（旧哈希自带迭代数，不受影响）。
 * 本轮保守保持 60_000 不改。
 */
export const PBKDF2_ITERATIONS = 60_000;
export const PBKDF2_PREFIX = 'pbkdf2';
/** 管理员口令最小长度（服务端校验；setup 与 save_config 共用） */
export const MIN_PASSWORD_LENGTH = 10;

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    out[i] = byte;
  }
  return out;
}

export async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

/** 常数时间字符串比较（先各自哈希，消除长度差异带来的短路） */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b || a.length !== b.length) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return constantTimeEqual(new Uint8Array(ha), new Uint8Array(hb));
}

/** 等长字节比较，逐字节 XOR 累加，不因首个不同就返回 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function toB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromB64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

async function pbkdf2(plain: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(plain), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return new Uint8Array(bits);
}

export function isPasswordHash(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(`${PBKDF2_PREFIX}$`);
}

/** 旧值（可逆密文或明文）需要升级；新格式不用动 */
export function needsPasswordUpgrade(value: unknown): boolean {
  return !isPasswordHash(value) && !!String(value ?? '');
}

export async function hashPassword(plain: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const iter = Math.max(1000, Math.floor(iterations) || PBKDF2_ITERATIONS);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(plain, salt, iter);
  return `${PBKDF2_PREFIX}$${iter}$${toB64(salt)}$${toB64(hash)}`;
}

/** 校验新格式口令；格式不认识（旧密文）一律 false，由调用方走兼容分支 */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  if (!plain || !isPasswordHash(stored)) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 4) return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = fromB64(parts[2]);
    expected = fromB64(parts[3]);
  } catch {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  const actual = await pbkdf2(plain, salt, iterations);
  return constantTimeEqual(actual, expected);
}

/**
 * 会话：`<ts>.<epoch>.<uuid>.<sig>`。
 *
 * epoch 是库里的一个计数器：改口令、点「退出其他设备」时 +1，所有旧 token 立即失效。
 * 这是唯一能在无状态边缘运行时里「强制下线」的手段——不然一张 7 天有效的签名
 * cookie 只能等它自然过期。
 */
export class Auth {
  secret: string;
  epoch: string;

  constructor(secret: string, epoch: string | number = '0') {
    this.secret = secret;
    this.epoch = String(epoch || '0');
  }

  async createSession(): Promise<string> {
    const payload = `${Date.now()}.${this.epoch}.${crypto.randomUUID()}`;
    const sig = await hmacSign(this.secret, payload);
    return `${payload}.${sig}`;
  }

  async verify(token: string | null): Promise<boolean> {
    if (!token) return false;
    const parts = token.split('.');
    if (parts.length !== 4) return false;
    // epoch 不匹配：口令改过 / 已强制下线，直接判废
    if (parts[1] !== this.epoch) return false;
    const payload = `${parts[0]}.${parts[1]}.${parts[2]}`;
    const expected = await hmacSign(this.secret, payload);
    const a = hexToBytes(expected);
    const b = hexToBytes(parts[3]);
    if (!a || !b) return false;
    if (!constantTimeEqual(a, b)) return false;
    const ts = parseInt(parts[0], 10);
    if (!Number.isFinite(ts)) return false;
    const age = Date.now() - ts;
    return age >= 0 && age < SESSION_TTL * 1000;
  }

  sessionCookie(token: string, secure: boolean): string {
    return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL}${secure ? '; Secure' : ''}`;
  }

  clearCookie(secure = false): string {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}

/**
 * CSRF 判定：带 Cookie 的写操作必须带自定义头 `X-CDT-CSRF: 1`。
 *
 * 浏览器的跨站表单/图片请求无法附加自定义头，而带自定义头的跨站 fetch 会先触发
 * 预检、被同源策略挡下（Worker 不回 CORS 头）。比校验 Origin 更省事，也不依赖
 * 用户从哪个域名访问（有些人是 workers.dev 自定义域混用）。
 */
export const CSRF_HEADER = 'x-cdt-csrf';

export function csrfOk(method: string, header: string | null): boolean {
  const m = String(method || 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  return header === '1';
}
