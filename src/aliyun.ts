import { sumPoolTraffic, trafficDetails } from './traffic.ts';

/**
 * 阿里云 RPC 风格 OpenAPI 客户端 (Workers 版)
 * 对应原版 AliyunService.php，使用标准 RPC 签名 V1 (HMAC-SHA1)
 */

export interface Account {
  id: number;
  access_key_id: string;
  access_key_secret: string;
  region_id: string;
  instance_id: string;
  max_traffic: number;
  schedule_enabled: number;
  start_time: string;
  stop_time: string;
  traffic_used: number;
  instance_status: string;
  updated_at: number;
  last_keep_alive_at: number;
  remark: string;
  site_type: string;
  /** 实例级流量阈值（GB，0=回落到全局百分比阈值） */
  threshold_gb: number;
  /** 实例级停机模式（''=回落到全局 shutdown_mode） */
  stop_mode: string;
  /** 上次读到的真实停机模式（StopCharging / Stop / KeepCharging） */
  stopped_mode: string;
  /** 上次读到的公网 IP（空=无公网 IP） */
  public_ip: string;
}

/** 一次 DescribeInstances 取全的读数 */
export interface InstanceInfo {
  status: string;
  /** 真实停机模式：StopCharging / Stop / KeepCharging；Running 时可能为空 */
  stoppedMode: string;
  publicIp: string;
  regionId: string;
}

export interface RpcRequest {
  product: string;
  version: string;
  action: string;
  host: string;
  regionId: string;
  query?: Record<string, string | number>;
  timeout?: number;
  /** 返回错误文案 = 响应内容无效，按瞬态错误在退避循环内重试；返回 null = 有效（对齐上游 ad152f04） */
  validate?: (json: any) => string | null;
}

/** URL 编码（阿里云要求：空格 %20，非 RFC3986 的 +） */
function percentEncode(s: string): string {
  return encodeURIComponent(s)
    .replace(/\+/g, '%20')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

async function hmacSha1(key: string, data: string): Promise<string> {
  const keyBuf = new TextEncoder().encode(key);
  const dataBuf = new TextEncoder().encode(data);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, dataBuf);
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

/**
 * RPC 单次调用最多尝试次数（首试 + 1 次重试）。
 * Workers 免费档每次 invocation 只有 50 个子请求；重试过深会在阿里云抖动时把整轮打爆，
 * 宁可本轮记失败交给 monitor 的 fail_/backoff_ 机制下一轮再试（5 分钟退避）。
 */
export const RPC_MAX_ATTEMPTS = 2;

/** 单轮最多拉取的分页数：每页一次 rpc（≤ RPC_MAX_ATTEMPTS 次 fetch），未取全按读数不可用处理 */
export const TRAFFIC_MAX_PAGES = 2;

/** 指数退避重试（对应原版 executeWithRetry） */
export async function executeWithRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = RPC_MAX_ATTEMPTS,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      const code = String(e?.Code || e?.code || '');
      const isThrottling = /throttling/i.test(code);
      // 4xx 且非流控：直接抛出（如 AccessKey 错误）；429 与流控同类，按瞬态重试（对齐上游 ad152f04）
      if (!isThrottling && e?.statusCode !== 429 && (e?.statusCode >= 400 && e?.statusCode < 500)) {
        throw e;
      }
      if (attempt < maxAttempts - 1) {
        const base = Math.pow(2, attempt + 1) * 1000;
        const wait = base + Math.random() * 500;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  throw lastErr;
}

export class AliyunClient {
  async rpc(req: RpcRequest, accessKeyId: string, accessKeySecret: string): Promise<any> {
    return executeWithRetry(async () => {
      const params: Record<string, string> = {
        AccessKeyId: accessKeyId,
        Action: req.action,
        Format: 'JSON',
        RegionId: req.regionId,
        SignatureMethod: 'HMAC-SHA1',
        SignatureNonce: crypto.randomUUID(),
        SignatureVersion: '1.0',
        Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        Version: req.version,
        ...Object.fromEntries(
          Object.entries(req.query || {}).map(([k, v]) => [k, String(v)]),
        ),
      };

      const sortedKeys = Object.keys(params).sort();
      const canonicalQuery = sortedKeys
        .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
        .join('&');

      const stringToSign = `POST&${percentEncode('/')}&${percentEncode(canonicalQuery)}`;
      const signature = await hmacSha1(`${accessKeySecret}&`, stringToSign);
      params.Signature = signature;

      const body = new URLSearchParams(params).toString();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeout || 10000);

      let resp: Response;
      try {
        resp = await fetch(`https://${req.host}/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const text = await resp.text();
      let json: any = {};
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`Aliyun API 非 JSON 响应 (${resp.status}): ${text.slice(0, 200)}`);
      }

      // BSS 等 API 成功响应也带 Code 字段（如 Code:"Success", Message:"Successful!"），
      // 只有 Code 存在且不是 Success/200 才视为错误
      const code = json.Code;
      const okCode =
        code === undefined ||
        code === null ||
        String(code).toUpperCase() === 'SUCCESS' ||
        String(code) === '200';
      if (!resp.ok || !okCode) {
        const err: any = new Error(json.Message || `HTTP ${resp.status}`);
        err.Code = code;
        err.statusCode = resp.status;
        throw err;
      }
      // 响应体业务校验：失败视为瞬态错误，在同一个退避循环内重试（重试会重建签名参数）
      const invalid = req.validate?.(json);
      if (invalid) throw new Error(invalid);
      return json;
    });
  }

  /** 瞬态失败判定：5xx / 429 / 流控 / 超时 / 网络中断，用于「失败后回查真实状态」 */
  private isTransient(e: any): boolean {
    const status = Number(e?.statusCode) || 0;
    if (status === 429 || (status >= 500 && status < 600)) return true;
    const text = `${e?.Code || e?.code || ''} ${e?.name || ''} ${e?.message || ''}`;
    return /throttl|serviceunavailable|internalerror|timeout|timed out|aborted|abort|network|fetch failed|socket/i.test(
      text,
    );
  }

  /** 获取 CDT 流量 (GB)。
   *  返回 null = 读数不可用（地域缺失 / 空明细 / 分页未取全），调用方不能当 0 记账。
   *  口径：同流量池（国内 / 海外）跨地域合并，见 traffic.ts。 */
  async getTraffic(account: Account): Promise<number | null> {
    // 分不清流量池就不要相加：原版这里按「非 cn- 即海外」过滤，缺 region 时会把
    // 全部地域混成一个池，面板上的数字看着正常、实际是错账
    if (!String(account.region_id || '').trim()) return null;

    const details: any[] = [];
    let token: string | undefined;
    let complete = false;
    // 明细按地域拆分：单轮最多 TRAFFIC_MAX_PAGES 页（预算约束），超过即 complete=false
    // → sumPoolTraffic 返回 null（读数不可用，不写库、不把部分和当总量）
    for (let page = 0; page < TRAFFIC_MAX_PAGES; page++) {
      const query: Record<string, string | number> = {};
      if (token) query.NextToken = token;
      const result = await this.rpc(
        {
          product: 'CDT',
          version: '2021-08-13',
          action: 'ListCdtInternetTraffic',
          host: 'cdt.aliyuncs.com',
          regionId: 'cn-hongkong',
          query,
          // 首屏空明细是已知瞬态（上游 ad152f04）：当作空读数会让面板被假 0 覆盖
          validate:
            page === 0
              ? (json) => (trafficDetails(json).length ? null : 'CDT 接口返回空 TrafficDetails (瞬态,已重试)')
              : undefined,
        },
        account.access_key_id,
        account.access_key_secret,
      );
      details.push(...trafficDetails(result));
      token = result?.NextToken || result?.Data?.NextToken || undefined;
      if (!token) {
        complete = true;
        break;
      }
    }

    return sumPoolTraffic(details, account.region_id, complete);
  }

  /** 一次调用取全读数：状态 + 真实停机模式 + 公网 IP + 地域。
   *  原版用 DescribeInstanceStatus，拿不到 StoppedMode 与 IP；改 DescribeInstances。 */
  async getInstance(account: Account): Promise<InstanceInfo> {
    const region = String(account.region_id || '').trim();
    if (!account.instance_id) throw new Error('未配置 Instance ID');
    if (!region) throw new Error('未配置 Region ID');

    const result = await this.rpc(
      {
        product: 'Ecs',
        version: '2014-05-26',
        action: 'DescribeInstances',
        host: `ecs.${region}.aliyuncs.com`,
        regionId: region,
        query: { RegionId: region, InstanceIds: JSON.stringify([account.instance_id]) },
      },
      account.access_key_id,
      account.access_key_secret,
    );

    const instance = result?.Instances?.Instance?.[0];
    if (!instance) throw new Error('API 响应未找到实例 (请检查 Instance ID 与地域)');
    return {
      status: String(instance.Status || 'Unknown'),
      stoppedMode: String(instance.StoppedMode || ''),
      publicIp: String(instance.PublicIpAddress?.IpAddress?.[0] || ''),
      regionId: String(instance.RegionId || region),
    };
  }

  /** 关机，返回实际生效的停机模式（对应 mgmt stop_instance）。
   *  1) 瞬态失败先回查：已在 Stopped/Stopping 视为成功，避免把成功的关机记成失败
   *  2) 节省停机在该实例不可用（Not-applicable）且允许回退时，退成普通停机再试
   *  返回实际模式，调用方据此写日志与状态，而不是回写「我请求的模式」 */
  async stopInstance(account: Account, mode = 'KeepCharging', fallback = false): Promise<string> {
    if (!account.instance_id) throw new Error('未配置 Instance ID');
    try {
      await this.callStop(account, mode);
      return mode;
    } catch (e: any) {
      if (this.isTransient(e)) {
        const info = await this.getInstance(account).catch(() => null);
        if (info && (info.status === 'Stopped' || info.status === 'Stopping')) return mode;
      }
      if (fallback && mode !== 'Stop') {
        await this.callStop(account, 'Stop');
        return 'Stop';
      }
      throw e;
    }
  }

  private async callStop(account: Account, mode: string): Promise<void> {
    await this.rpc(
      {
        product: 'Ecs',
        version: '2014-05-26',
        action: 'StopInstance',
        host: `ecs.${account.region_id}.aliyuncs.com`,
        regionId: account.region_id,
        query: {
          RegionId: account.region_id,
          InstanceId: account.instance_id,
          StoppedMode: mode,
        },
        timeout: 15000,
      },
      account.access_key_id,
      account.access_key_secret,
    );
  }

  /** 开机；瞬态失败回查 Running/Starting 视为成功 */
  async startInstance(account: Account): Promise<void> {
    if (!account.instance_id) throw new Error('未配置 Instance ID');
    try {
      await this.rpc(
        {
          product: 'Ecs',
          version: '2014-05-26',
          action: 'StartInstance',
          host: `ecs.${account.region_id}.aliyuncs.com`,
          regionId: account.region_id,
          query: { RegionId: account.region_id, InstanceId: account.instance_id },
          timeout: 15000,
        },
        account.access_key_id,
        account.access_key_secret,
      );
    } catch (e: any) {
      if (this.isTransient(e)) {
        const info = await this.getInstance(account).catch(() => null);
        if (info && (info.status === 'Running' || info.status === 'Starting')) return;
      }
      throw e;
    }
  }

  private getBssEndpoint(siteType: string): { regionId: string; host: string } {
    if (siteType === 'international') {
      return { regionId: 'ap-southeast-1', host: 'business.ap-southeast-1.aliyuncs.com' };
    }
    return { regionId: 'cn-hangzhou', host: 'business.aliyuncs.com' };
  }

  /** 查询账户可用余额 */
  async getAccountBalance(account: Account): Promise<{ AvailableAmount: string; Currency: string }> {
    const bss = this.getBssEndpoint(account.site_type || 'china');
    const result = await this.rpc(
      {
        product: 'BssOpenApi',
        version: '2017-12-14',
        action: 'QueryAccountBalance',
        host: bss.host,
        regionId: bss.regionId,
      },
      account.access_key_id,
      account.access_key_secret,
    );
    return {
      AvailableAmount: result.Data?.AvailableAmount ?? '0',
      Currency: result.Data?.Currency ?? 'CNY',
    };
  }

  /** 查询指定实例当月账单 */
  async getInstanceBill(account: Account, billingCycle: string): Promise<{ TotalCost: number; Items: any[] }> {
    const bss = this.getBssEndpoint(account.site_type || 'china');
    const result = await this.rpc(
      {
        product: 'BssOpenApi',
        version: '2017-12-14',
        action: 'DescribeInstanceBill',
        host: bss.host,
        regionId: bss.regionId,
        query: { BillingCycle: billingCycle, InstanceID: account.instance_id, Granularity: 'MONTHLY' },
        timeout: 15000,
      },
      account.access_key_id,
      account.access_key_secret,
    );

    const items = result.Data?.Items || [];
    let total = 0;
    const details = items.map((item: any) => {
      const cost = Number(item.PretaxAmount || 0);
      total += cost;
      return {
        ProductName: item.ProductName || '',
        ProductCode: item.ProductCode || '',
        BillingType: item.BillingType || '',
        PretaxAmount: cost,
        DeductedByCashCoupons: Number(item.DeductedByCashCoupons || 0),
        DeductedByPrepaidCard: Number(item.DeductedByPrepaidCard || 0),
        PaymentAmount: Number(item.PaymentAmount || 0),
      };
    });
    return { TotalCost: Math.round(total * 100) / 100, Items: details };
  }

  /** 查询账单总览（按产品分类） */
  async getBillOverview(account: Account, billingCycle: string): Promise<{ TotalCost: number; Products: any[] }> {
    const bss = this.getBssEndpoint(account.site_type || 'china');
    const result = await this.rpc(
      {
        product: 'BssOpenApi',
        version: '2017-12-14',
        action: 'QueryBillOverview',
        host: bss.host,
        regionId: bss.regionId,
        query: { BillingCycle: billingCycle },
        timeout: 15000,
      },
      account.access_key_id,
      account.access_key_secret,
    );

    const items = result.Data?.Items?.Item || [];
    let total = 0;
    const products = [];
    for (const item of items) {
      const cost = Number(item.PretaxAmount || 0);
      if (cost <= 0) continue;
      total += cost;
      products.push({
        ProductName: item.ProductName || '',
        ProductCode: item.ProductCode || '',
        PretaxAmount: Math.round(cost * 100) / 100,
        PaymentAmount: Math.round(Number(item.PaymentAmount || 0) * 100) / 100,
      });
    }
    products.sort((a, b) => b.PretaxAmount - a.PretaxAmount);
    return { TotalCost: Math.round(total * 100) / 100, Products: products };
  }
}
