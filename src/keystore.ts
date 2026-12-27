/**
 * 敏感字段加密落盘 (AES-256-GCM)
 *
 * - 主密钥：env.MASTER_KEY（64 位 hex / base64 / 任意高熵字符串）优先；
 *   未配置时从 SESSION_SECRET 经 HKDF-SHA256 派生（SESSION_SECRET 未配置时会
 *   自动生成并持久化到 D1，因此派生密钥同样稳定）。
 * - 密文格式：enc:v1:<iv_base64>:<ciphertext_base64>
 * - 兼容旧数据：无前缀的值视为旧版明文，decrypt 原样透传；写入时自动升级为密文，
 *   migrateSecretEncryption 会把存量明文一次性重加密。
 * - 更换主密钥后旧密文解不开：decrypt 返回空串并打日志，需在面板重填各密钥。
 */
import type { Account } from './aliyun';

const PREFIX = 'enc:v1:';
/**
 * 加密落盘的 settings 键（与前端掩码协议覆盖的字段一致；session_secret 是密钥来源本身，必须除外）。
 *
 * `admin_password` **不在**这个列表里：口令现在存 PBKDF2 单向哈希，不是可逆密文。
 * 若留在这里，`migrateSecretEncryption` 会把哈希再 AES 加密一层——下次登录
 * `isPasswordHash()` 认不出来，人直接被锁在门外。新增可逆密钥字段时再往这里加。
 */
export const ENCRYPTED_SETTING_KEYS = [
  'api_key',
  'notify_password',
  'notify_tg_token',
  'notify_bark_device_key',
  // Webhook URL / 自定义头 / Body 与 TG 反代 URL 常含 access_token、Authorization、
  // user:pass@host 等凭据，和 token/device_key 同口径加密落盘；面板只回显掩码
  'notify_wh_url',
  'notify_wh_headers',
  'notify_wh_body',
  'notify_tg_proxy_url',
];

export interface Keystore {
  encrypt(plain: string): Promise<string>;
  decrypt(value: string | null | undefined): Promise<string>;
  decryptSettings(settings: Record<string, string>): Promise<Record<string, string>>;
  decryptAccount(account: Account): Promise<Account>;
}

export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** 主密钥解析：64 位 hex → 32 字节；base64 → 解码；否则按 UTF-8 字节（HKDF 会拉伸） */
function parseMasterKey(raw: string): ArrayBuffer {
  const s = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    return out.buffer;
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length % 4 === 0 && s.length >= 43) {
    const bin = atob(s);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
  }
  return new TextEncoder().encode(s).buffer as ArrayBuffer;
}

function toB64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

let keyCacheSecret: string | null = null;
let keyCache: Promise<CryptoKey> | null = null;

/** envSecret = env.MASTER_KEY || 解析后的 SESSION_SECRET（调用方负责解析） */
export async function createKeystore(envSecret: string): Promise<Keystore> {
  if (!keyCache || keyCacheSecret !== envSecret) {
    keyCacheSecret = envSecret;
    keyCache = (async () => {
      const base = await crypto.subtle.importKey('raw', parseMasterKey(envSecret), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new TextEncoder().encode('cdt-monitor-keystore-v1'),
          info: new TextEncoder().encode('aes-gcm'),
        },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
  }
  const key = await keyCache;

  async function decryptValue(value: string | null | undefined): Promise<string> {
    const v = String(value || '');
    if (!v || !isEncrypted(v)) return v; // 旧版明文透传
    try {
      const [ivB64, ctB64] = v.slice(PREFIX.length).split(':');
      const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
      const ct = Uint8Array.from(atob(ctB64), (c) => c.charCodeAt(0));
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return new TextDecoder().decode(plain);
    } catch (e: any) {
      console.error('[keystore] 解密失败（主密钥是否更换过？）请到面板重填该密钥:', e?.message || e);
      return '';
    }
  }

  return {
    async encrypt(plain: string): Promise<string> {
      if (!plain || isEncrypted(plain)) return plain; // 空值/已是密文：原样返回，避免二次加密
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
      return PREFIX + toB64(iv) + ':' + toB64(ct);
    },

    decrypt: decryptValue,

    async decryptSettings(settings) {
      const out: Record<string, string> = { ...settings };
      for (const k of ENCRYPTED_SETTING_KEYS) {
        if (out[k]) out[k] = await decryptValue(out[k]);
      }
      return out;
    },

    async decryptAccount(account) {
      if (!account.access_key_secret) return account;
      return { ...account, access_key_secret: await decryptValue(account.access_key_secret) };
    },
  };
}
