/**
 * 通知服务 — 对应原版 NotificationService.php
 * SMTP: 用 Workers socket (cloudflare:sockets) 实现，支持 SSL/STARTTLS
 * Telegram / Webhook: fetch 实现
 */

import { fmtTime } from './store.ts';
import type { Account } from './aliyun';

export type NotifyConfig = Record<string, string>;

/** 通知类 fetch 的统一超时（毫秒）：单个渠道挂起不能拖垮整轮 cron、拖到锁/租约过期 */
export const NOTIFY_TIMEOUT_MS = 8000;
/** SMTP 单步（连接/升级/读写）超时（毫秒） */
const SMTP_TIMEOUT_MS = 20000;

/** 东八区当前时间（通知正文时间戳） */
function nowText(): string {
  return fmtTime(Math.floor(Date.now() / 1000));
}

// ==================== SMTP ====================

interface SmtpResponse {
  code: number;
  message: string;
}

/** UTF-8 → base64（分块调用 fromCharCode，避免长正文爆栈） */
function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(bin);
}

/** base64 按 76 字符折行 —— RFC 5321 规定单行不得超过 998 字符，长 HTML 正文必须折行 */
function foldBase64(s: string, width = 76): string {
  const raw = utf8ToBase64(s);
  const lines: string[] = [];
  for (let i = 0; i < raw.length; i += width) lines.push(raw.slice(i, i + width));
  return lines.join('\r\n');
}

/** SMTP 命令/邮件头输入卫生：去掉 CR/LF，杜绝命令/头注入 */
export function sanitizeHeaderValue(value: unknown): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ');
}

/** 带超时的 Promise 竞速；无论成功、失败还是超时都会清理定时器 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 (${ms}ms)`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function sendMail(
  cfg: NotifyConfig,
  to: string,
  subject: string,
  htmlBody: string,
): Promise<true | string> {
  const host = cfg['notify_host'] || '';
  const port = parseInt(cfg['notify_port'] || '465', 10);
  const username = cfg['notify_username'] || '';
  const password = cfg['notify_password'] || '';
  const secure = cfg['notify_secure'] || 'ssl'; // ssl | tls | ''

  if (!host || !username || !password || !to) return 'SMTP 配置不完整';

  const safeHost = sanitizeHeaderValue(host);
  const safeUser = sanitizeHeaderValue(username);
  const safeTo = sanitizeHeaderValue(to);
  const safeSubject = sanitizeHeaderValue(subject);

  let socket: any = null;
  try {
    const { connect } = await import('cloudflare:sockets');
    const useImplicitTls = secure === 'ssl' || port === 465;
    const useStartTls = !useImplicitTls && (secure === 'tls' || port === 587);

    // Workers 的 connect() 通过 secureTransport 声明加密方式：
    //   'on'       → 立即 TLS（465 / SMTPS）
    //   'starttls' → 明文连接；运行时【不会】自动升级，必须在我方发出 STARTTLS
    //                并收到 220 后显式调用 socket.startTls()，
    //                升级返回一个新的 TLS Socket（旧 socket 随即被关闭），后续读写都要走新 socket。
    const options = useImplicitTls
      ? ({ secureTransport: 'on' } as any)
      : useStartTls
        ? ({ secureTransport: 'starttls' } as any)
        : undefined;

    socket = await withTimeout(
      Promise.resolve().then(() => connect({ hostname: safeHost, port }, options)),
      SMTP_TIMEOUT_MS,
      'SMTP 连接',
    );

    const decoder = new TextDecoder();
    let buf = '';

    const readResponse = async (): Promise<SmtpResponse[]> => {
      const reader = socket.readable.getReader();
      try {
        while (true) {
          const chunk: any = await withTimeout<any>(reader.read(), SMTP_TIMEOUT_MS, 'SMTP 读取响应');
          const { value, done } = chunk;
          if (done) throw new Error('SMTP 连接被关闭');
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\r\n');
          // 多行响应（250-xxx）以 "三位码 + 空格" 结尾
          if (lines.length >= 2 && /^\d{3} /.test(lines[lines.length - 2] || '')) {
            const text = buf;
            buf = '';
            return text
              .split('\r\n')
              .filter((l) => l.length)
              .map((l) => ({ code: parseInt(l.slice(0, 3), 10), message: l }));
          }
        }
      } finally {
        reader.releaseLock();
      }
    };

    const talk = async (send: string, expected: number[]): Promise<SmtpResponse[]> => {
      const writer = socket.writable.getWriter();
      try {
        await withTimeout(writer.write(new TextEncoder().encode(send)), SMTP_TIMEOUT_MS, 'SMTP 写入');
      } finally {
        writer.releaseLock();
      }
      const responses = await readResponse();
      const last = responses[responses.length - 1];
      if (!expected.includes(last.code)) throw new Error(`SMTP 错误: ${last.message}`);
      return responses;
    };

    // 220 欢迎
    const greet = await readResponse();
    if (greet[0].code !== 220) throw new Error(`SMTP 连接失败: ${greet[0].message}`);

    const ehlo = 'EHLO cdt-monitor\r\n';
    let resp = await talk(ehlo, [250]);

    // STARTTLS：发命令 → 收 220 → 显式升级到 TLS（拿到新 socket）→ 在 TLS 上重新 EHLO
    if (useStartTls) {
      await talk('STARTTLS\r\n', [220]);
      socket = await withTimeout(Promise.resolve().then(() => socket.startTls()), SMTP_TIMEOUT_MS, 'SMTP STARTTLS 升级');
      resp = await talk(ehlo, [250]);
    }
    void resp;

    await talk('AUTH LOGIN\r\n', [334]);
    await talk(`${utf8ToBase64(username)}\r\n`, [334]);
    await talk(`${utf8ToBase64(password)}\r\n`, [235]);

    await talk(`MAIL FROM:<${safeUser}>\r\n`, [250]);
    await talk(`RCPT TO:<${safeTo}>\r\n`, [250, 251]);

    await talk('DATA\r\n', [354]);
    const headers = [
      `From: 阿里云CDT监控 <${safeUser}>`,
      `To: <${safeTo}>`,
      `Subject: =?UTF-8?B?${utf8ToBase64(safeSubject)}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      `Date: ${new Date().toUTCString()}`,
      '',
    ].join('\r\n');
    await talk(`${headers}\r\n${foldBase64(htmlBody)}\r\n.\r\n`, [250]);

    await talk('QUIT\r\n', [221]);
    return true;
  } catch (e: any) {
    return 'SMTP: ' + String(e?.message || e);
  } finally {
    try {
      socket?.close?.();
    } catch {}
  }
}

// 掩码前缀与前端协议一致：`********` + 后 4 位（掩码值视为「未修改」）
const MASK_PREFIX = '********';

/** 测试接口的覆盖字段：掩码/空值一律视为未提供（防止把掩码当真实值，或借此改投主机） */
function overrideValue(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  return value.startsWith(MASK_PREFIX) ? '' : value;
}

// ==================== Telegram ====================

export async function sendTelegram(text: string, cfg: NotifyConfig, override?: any): Promise<true | string> {
  const tokenOverride = overrideValue(override?.token);
  const token = tokenOverride || cfg['notify_tg_token'] || '';
  const chatId = overrideValue(override?.chat_id) || cfg['notify_tg_chat_id'] || '';
  const proxyType = overrideValue(override?.proxy_type) || cfg['notify_tg_proxy_type'] || 'none';

  if (!token || !chatId) return 'Telegram Token 或 Chat ID 为空';

  let url = `https://api.telegram.org/bot${token}/sendMessage`;
  // C12：只在同时提供了「新的真实 token」时才允许覆盖反代主机；
  // 否则 mask 过的 token 回落库里真 token + 自定义 proxy_url 会把真 token 带路径泄漏到任意主机
  const proxyBase = (tokenOverride ? overrideValue(override?.proxy_url) : '') || cfg['notify_tg_proxy_url'] || '';
  if (proxyType === 'custom' && proxyBase) {
    const base = proxyBase.replace(/\/+$/, '');
    url = `${base}/bot${token}/sendMessage`;
  }

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    if (resp.status !== 200) return `Telegram HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
    return true;
  } catch (e: any) {
    return 'Telegram: ' + (e?.message || String(e));
  }
}

// ==================== Bark ====================

export async function sendBark(title: string, text: string, cfg: NotifyConfig, override?: any): Promise<true | string> {
  const deviceKeyOverride = overrideValue(override?.device_key);
  // 同 Telegram：覆盖 server 主机必须同时提供新的真实 device_key，否则一律用库里已存 server
  const server = String(
    (deviceKeyOverride ? overrideValue(override?.server) : '') || cfg['notify_bark_server'] || 'https://api.day.app',
  ).replace(/\/+$/, '');
  const deviceKey = deviceKeyOverride || cfg['notify_bark_device_key'] || '';
  if (!deviceKey) return 'Bark Server 或 Device Key 为空';

  try {
    const resp = await fetch(`${server}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ device_key: deviceKey, title, body: text }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    if (resp.status !== 200) return `Bark HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
    const json: any = await resp.json().catch(() => ({}));
    if (json.code !== undefined && Number(json.code) !== 200) return `Bark 错误: ${json.message || json.code}`;
    return true;
  } catch (e: any) {
    return 'Bark: ' + (e?.message || String(e));
  }
}

// ==================== Webhook ====================

/**
 * 构造 Webhook 自定义头：直接按 [k, v] 元组写入 Headers，
 * 值里含 ": "（如 Authorization: Digest ... / 时间戳）不再被 split 截断；
 * 过滤 CR/LF 与由运行时接管的保留头。
 */
export function buildCustomHeaders(headersStr: string): Headers {
  const headers = new Headers();
  if (!headersStr) return headers;
  try {
    const parsed = JSON.parse(headersStr);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [rawKey, rawVal] of Object.entries(parsed)) {
        const key = String(rawKey).replace(/[\r\n]/g, '').trim();
        const value = String(rawVal ?? '').replace(/[\r\n]+/g, ' ');
        if (!key || /^(host|content-length)$/i.test(key)) continue;
        try {
          headers.set(key, value);
        } catch {}
      }
    }
  } catch {}
  return headers;
}

/** 模板占位符单次替换：插入值里即使出现 #TRAFFIC# 等字面量也不会被二次替换 */
export function fillTemplate(template: string, replacePairs: Record<string, string>, requestType: string): string {
  return template.replace(/#(TITLE|MSG|ACCOUNT|TRAFFIC|MAX_TRAFFIC)#/g, (match) => {
    const value = replacePairs[match];
    if (value === undefined) return match;
    return requestType === 'JSON' ? JSON.stringify(value).slice(1, -1) : encodeURIComponent(value);
  });
}

export async function sendWebhook(
  text: string,
  title: string,
  summary: string,
  details: { label: string; value: string; highlight?: boolean }[],
  accountId: string,
  cfg: NotifyConfig,
  override?: any,
): Promise<true | string> {
  const urlOverride = overrideValue(override?.url);
  const url = urlOverride || cfg['notify_wh_url'] || '';
  const method = (overrideValue(override?.method) || cfg['notify_wh_method'] || 'GET').toUpperCase();
  const requestType = (overrideValue(override?.request_type) || cfg['notify_wh_request_type'] || 'JSON').toUpperCase();
  const headersOverride = overrideValue(override?.headers);
  const bodyOverride = overrideValue(override?.body);
  // 覆盖 URL（测试新地址）时不夹带库里已存的 headers/body（可能含 Authorization 等凭据），
  // 只有随新 URL 一起提供的新 headers/body 才生效
  const headersStr = headersOverride || (urlOverride ? '' : cfg['notify_wh_headers'] || '');
  const bodyTemplate = bodyOverride || (urlOverride ? '' : cfg['notify_wh_body'] || '');

  if (!url) return 'Webhook URL为空';

  let traffic = 'N/A';
  let maxTraffic = 'N/A';
  for (const d of details) {
    if (d.label === '当前流量') traffic = d.value.replace(' GB', '');
    if (d.label === '设定阈值') maxTraffic = d.value.replace('%', '');
  }

  const replacePairs: Record<string, string> = {
    '#TITLE#': title,
    '#MSG#': summary || text,
    '#ACCOUNT#': accountId,
    '#TRAFFIC#': traffic,
    '#MAX_TRAFFIC#': maxTraffic,
  };

  const customHeaders = buildCustomHeaders(headersStr);

  const urlReplaced = url.replace(/#(TITLE|MSG|ACCOUNT|TRAFFIC|MAX_TRAFFIC)#/g, (m: string) => encodeURIComponent(replacePairs[m] ?? ''));

  try {
    if (method === 'GET') {
      let finalUrl = urlReplaced;
      if (!bodyTemplate && !finalUrl.includes('?')) {
        const payload = new URLSearchParams({ title, text, time: nowText() });
        finalUrl += '?' + payload.toString();
      }
      const resp = await fetch(finalUrl, {
        headers: customHeaders,
        signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
      });
      if (resp.status >= 400) return `Webhook HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
      return true;
    }

    // POST
    let finalBody = '';
    if (bodyTemplate) {
      finalBody = fillTemplate(bodyTemplate, replacePairs, requestType);
      if (requestType === 'JSON') customHeaders.set('Content-Type', 'application/json');
      else if (requestType === 'FORM') {
        customHeaders.set('Content-Type', 'application/x-www-form-urlencoded');
        try {
          const decoded = JSON.parse(finalBody);
          if (decoded && typeof decoded === 'object') finalBody = new URLSearchParams(decoded).toString();
        } catch {}
      }
    } else {
      const payload = { title, text, time: nowText() };
      if (requestType === 'JSON') {
        finalBody = JSON.stringify(payload);
        customHeaders.set('Content-Type', 'application/json');
      } else {
        finalBody = new URLSearchParams(payload).toString();
        customHeaders.set('Content-Type', 'application/x-www-form-urlencoded');
      }
    }

    const resp = await fetch(urlReplaced, {
      method: 'POST',
      headers: customHeaders,
      body: finalBody,
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    if (resp.status >= 400) return `Webhook HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
    return true;
  } catch (e: any) {
    return 'Webhook: ' + (e?.message || String(e));
  }
}

// ==================== 组装 ====================

/** 邮件模板的动态字段全部来自 remark/实例 ID/错误文本，必须转义后进 HTML */
function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderEmailTemplate(title: string, summary: string, details: { label: string; value: string; highlight?: boolean }[], type = 'info'): string {
  let color = '#007AFF';
  if (type === 'warning') color = '#FF3B30';
  if (type === 'success') color = '#34C759';

  const rows = details
    .map((item) => {
      const valColor = item.highlight ? color : '#1C1C1E';
      return `<tr style='border-bottom: 1px solid #F2F2F7;'>
        <td style='padding: 12px 0; color: #8E8E93; font-size: 14px; width: 40%;'>${escapeHtml(item.label)}</td>
        <td style='padding: 12px 0; color: ${valColor}; font-size: 14px; font-weight: 600; text-align: right;'>${escapeHtml(item.value)}</td>
      </tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html><head><meta charset='utf-8'></head>
<body style='margin: 0; padding: 0; background-color: #F2F2F7; font-family: sans-serif;'>
<table width='100%' border='0' cellspacing='0' cellpadding='0'><tr><td align='center' style='padding: 40px 20px;'>
<table width='100%' border='0' cellspacing='0' cellpadding='0' style='max-width: 500px; background-color: #FFFFFF; border-radius: 24px; overflow: hidden;'>
<tr><td style='height: 6px; background-color: ${color};'></td></tr>
<tr><td style='padding: 40px 30px;'>
<div style='color: ${color}; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 8px;'>CDT MONITOR</div>
<h1 style='margin: 0 0 10px 0; font-size: 24px; color: #1C1C1E;'>${escapeHtml(title)}</h1>
<p style='margin: 0 0 30px 0; font-size: 15px; color: #8E8E93;'>${escapeHtml(summary)}</p>
<table width='100%' border='0' cellspacing='0' cellpadding='0' style='border-top: 1px solid #F2F2F7;'>${rows}</table>
</td></tr>
<tr><td style='background-color: #FAFAFC; padding: 20px; text-align: center; color: #AEAEB2; font-size: 12px;'>&copy; ${new Date().getFullYear()} CDT Monitor</td></tr>
</table></td></tr></table>
</body></html>`;
}

export interface NotificationResult {
  ok: boolean;
  message?: string;
}

export class Notifier {
  private cfg: NotifyConfig;

  constructor(cfg: NotifyConfig) {
    this.cfg = cfg;
  }

  setConfig(cfg: NotifyConfig) {
    this.cfg = cfg;
  }

  /** 分发所有已启用的通知渠道（并发 + 单渠道超时，任一渠道失败不影响其它渠道） */
  async dispatch(title: string, summary: string, details: any[], type: string, textMsg: string, accountId = ''): Promise<true | string> {
    const tasks: { label: string; run: () => Promise<true | string> }[] = [];

    // Email
    if ((this.cfg['notify_email_enabled'] ?? '1') === '1' && this.cfg['notify_email']) {
      const html = renderEmailTemplate(title, summary, details, type);
      tasks.push({ label: 'Email', run: () => sendMail(this.cfg, this.cfg['notify_email'], `CDT通知 - ${title}`, html) });
    }

    // Telegram
    if ((this.cfg['notify_tg_enabled'] ?? '0') === '1' && this.cfg['notify_tg_token'] && this.cfg['notify_tg_chat_id']) {
      tasks.push({ label: 'TG', run: () => sendTelegram(textMsg, this.cfg) });
    }

    // Webhook
    if ((this.cfg['notify_wh_enabled'] ?? '0') === '1' && this.cfg['notify_wh_url']) {
      tasks.push({ label: 'WH', run: () => sendWebhook(textMsg, title, summary, details, accountId, this.cfg) });
    }

    // Bark
    if ((this.cfg['notify_bark_enabled'] ?? '0') === '1' && this.cfg['notify_bark_device_key']) {
      tasks.push({ label: 'Bark', run: () => sendBark(title, textMsg, this.cfg) });
    }

    if (tasks.length === 0) return true;
    // 四渠道并发：最坏耗时 = 单渠道超时上限，而不是四者相加；allSettled 保证一个渠道抛错不连累其它渠道
    const results = await Promise.allSettled(tasks.map((t) => t.run()));
    const errors: string[] = [];
    let success = 0;
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const res: true | string = r.status === 'fulfilled' ? r.value : `异常: ${String((r.reason as any)?.message || r.reason)}`;
      if (res === true) success++;
      else errors.push(`${tasks[i].label}: ${res}`);
    }
    if (success === 0 && errors.length) return errors.join(' | ');
    if (errors.length) return '部分完成: ' + errors.join(' | ');
    return true;
  }

  async notifySchedule(actionType: string, account: any, description = ''): Promise<true | string> {
    if ((this.cfg['enable_schedule_email'] ?? '0') !== '1') return true;
    const title = '定时任务: ' + actionType;
    const maskedKey = String(account.access_key_id).slice(0, 7) + '***';
    const traffic = account.traffic_used != null ? Math.round(account.traffic_used * 100) / 100 : 'N/A';
    const threshold = this.cfg['traffic_threshold'] ?? 95;

    const details = [
      { label: '账号 ID', value: maskedKey },
      { label: '执行动作', value: actionType, highlight: true },
      { label: '执行时间', value: nowText() },
      { label: '当前流量', value: `${traffic} GB` },
      { label: '设定阈值', value: `${threshold}%` },
      { label: '详情说明', value: description || '根据预设时间表自动执行。' },
    ];
    const textMsg = `【CDT Monitor】${title}\n账号 ID: ${maskedKey}\n执行动作: ${actionType}\n当前流量: ${traffic} GB\n设定阈值: ${threshold}%\n执行时间: ${nowText()}\n详情说明: ${description || '根据预设时间表自动执行。'}`;
    return this.dispatch(title, `您的实例已执行${actionType}操作`, details, 'info', textMsg, account.access_key_id);
  }

  /** 保活事件通知（对应 mgmt 的 failover/keepalive 场景报告）。
   *  一次连续故障最多三条：开始（只在首次下发时）、恢复、放弃 —— 中间轮次只改事件，
   *  不发通知，否则 600 秒一轮的失败会变成手机上的骚扰。
   *  开关独立于「定时任务邮件」：有人只要保活告警、不要每小时的开机停机提醒。 */
  async notifyKeepalive(
    kind: 'started' | 'recovered' | 'gaveup',
    account: any,
    opts: { attempts: number; detail?: string; window?: string } = { attempts: 0 },
  ): Promise<true | string> {
    if ((this.cfg['notify_keepalive_enabled'] ?? '1') !== '1') return true;
    const labels: Record<string, string> = { started: '保活启动', recovered: '保活恢复', gaveup: '保活失败' };
    const type = kind === 'gaveup' ? 'warning' : kind === 'recovered' ? 'success' : 'info';
    const title = labels[kind];
    const maskedKey = String(account?.access_key_id ?? '').slice(0, 7) + '***';
    const summary =
      kind === 'started'
        ? '实例在工作窗口内非预期关机，已下发开机。'
        : kind === 'recovered'
          ? '实例已确认 Running，本次保活结束。'
          : '多次下发开机仍未能拉起，请人工确认。';
    const details = [
      { label: '账号 ID', value: maskedKey },
      { label: '实例 ID', value: String(account?.instance_id ?? '-') },
      { label: '地域', value: String(account?.region_id ?? '-') },
      { label: '事件', value: labels[kind], highlight: true },
      { label: '尝试次数', value: String(opts.attempts) },
      { label: '运行窗口', value: opts.window || '全天' },
      { label: '说明', value: opts.detail || summary },
      { label: '时间', value: nowText() },
    ];
    const textMsg = `【CDT Monitor】${title}\n账号 ID: ${maskedKey}\n实例 ID: ${String(account?.instance_id ?? '-')}\n尝试次数: ${opts.attempts}\n运行窗口: ${opts.window || '全天'}\n说明: ${opts.detail || summary}\n时间: ${nowText()}`;
    return this.dispatch(title, summary, details, type, textMsg, account?.access_key_id ?? '');
  }

  async sendTrafficWarning(
    accessKeyId: string,
    traffic: number,
    percentage: number,
    statusText: string,
    threshold: number,
    /** 实例级绝对阈值时传 "10 GB"，覆盖默认的百分比文案 */
    thresholdLabel?: string,
  ): Promise<true | string> {
    const title = '流量告警 - ' + statusText;
    const limitText = thresholdLabel || `${threshold}%`;
    const details = [
      { label: '账号 ID', value: String(accessKeyId).slice(0, 7) + '***' },
      { label: '当前流量', value: `${traffic} GB` },
      { label: '使用率', value: `${percentage}%`, highlight: true },
      { label: '设定阈值', value: limitText },
      { label: '当前状态', value: statusText },
    ];
    const textMsg = `【CDT Monitor】${title}\n账号 ID: ${String(accessKeyId).slice(0, 7)}***\n当前流量: ${traffic} GB\n使用率: ${percentage}%\n设定阈值: ${limitText}\n当前状态: ${statusText}`;
    return this.dispatch(title, '检测到流量异常或达到阈值', details, 'warning', textMsg, accessKeyId);
  }

  /** 每日报告（对应 mgmt daily_report）：每台一行，含额度/使用率/状态/IP/费用。
   *  使用率 <60 🟢、<90 🟡、否则 🔴；超阈值行高亮。 */
  async sendDailyReport(
    accounts: Account[],
    opts: {
      threshold: number;
      billingEnabled: boolean;
      readBilling: (account: Account) => Promise<any>;
    },
  ): Promise<true | string> {
    const rows: string[] = [];
    const details: any[] = [];
    let overCount = 0;

    for (const account of accounts) {
      const masked = String(account.access_key_id).slice(0, 7) + '***';
      const name = account.remark || masked;
      const thresholdGb = Number(account.threshold_gb) || 0;
      const quota = Number(account.max_traffic) || 0;
      const traffic = Number(account.traffic_used) || 0;
      const percent = quota > 0 ? Math.round((traffic / quota) * 1000) / 10 : 0;
      const over = thresholdGb > 0 ? traffic >= thresholdGb : percent >= opts.threshold;
      const limitText = thresholdGb > 0 ? `${thresholdGb} GB` : `${opts.threshold}%`;
      if (over) overCount++;

      const icon = percent >= 90 ? '🔴' : percent >= 60 ? '🟡' : '🟢';
      const remain = Math.max(0, Math.round((quota - traffic) * 100) / 100);
      const status = account.instance_status || 'Unknown';
      const ip = account.public_ip || '无公网IP';

      let line = `${icon} ${name} · ${account.region_id || '-'} · ${traffic.toFixed(2)}/${quota} GB (${percent}%) · 剩余 ${remain} GB · 阈值 ${limitText} · ${status} · ${ip}`;
      if (opts.billingEnabled) {
        const cost = await opts.readBilling(account).catch(() => null);
        if (cost && (cost.monthly_cost !== null || cost.balance !== null)) {
          const symbol = cost.currency === 'USD' ? '$' : '¥';
          const parts: string[] = [];
          if (cost.monthly_cost !== null) parts.push(`本月 ${symbol}${cost.monthly_cost}`);
          if (cost.balance !== null) parts.push(`余额 ${symbol}${cost.balance}`);
          line += ` · ${parts.join(' / ')}`;
        }
      }
      rows.push(line);
      details.push({ label: name, value: line.replace(`${icon} `, ''), highlight: over });
    }

    const title = '每日报告';
    const summary = `共 ${accounts.length} 台实例，超阈值 ${overCount} 台`;
    const textMsg = `【CDT Monitor】${title} (${nowText()})\n${summary}\n\n${rows.join('\n')}`;
    return this.dispatch(title, summary, details, overCount > 0 ? 'warning' : 'info', textMsg, '');
  }

  async sendTestEmail(to: string): Promise<true | string> {
    const details = [
      { label: '测试结果', value: '成功 (Success)' },
      { label: '发送时间', value: nowText() },
      { label: '服务器', value: 'Cloudflare Workers' },
    ];
    const html = renderEmailTemplate('测试邮件', 'SMTP 配置验证成功', details, 'success');
    return sendMail(this.cfg, to, 'CDT Monitor Test', html);
  }

  async sendTestTelegram(data: any): Promise<true | string> {
    const textMsg = `【CDT Monitor】测试推送\n这是一条来自 Telegram 的测试消息。\n发送时间: ${nowText()}`;
    return sendTelegram(textMsg, this.cfg, data);
  }

  async sendTestWebhook(data: any): Promise<true | string> {
    const textMsg = `【CDT Monitor】测试推送\n这是一条来自 Webhook 的测试消息。\n发送时间: ${nowText()}`;
    const summary = '这是一条来自 Webhook 的测试消息。';
    const threshold = this.cfg['traffic_threshold'] ?? 95;
    const details = [
      { label: '当前流量', value: '0 GB' },
      { label: '设定阈值', value: `${threshold}%` },
    ];
    return sendWebhook(textMsg, '测试推送', summary, details, 'test_account_id', this.cfg, data);
  }

  async sendTestBark(data: any): Promise<true | string> {
    const textMsg = `【CDT Monitor】测试推送\n这是一条来自 Bark 的测试消息。\n发送时间: ${nowText()}`;
    return sendBark('测试推送', textMsg, this.cfg, data);
  }
}
