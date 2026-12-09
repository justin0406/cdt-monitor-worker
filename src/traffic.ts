/**
 * CDT 流量口径的纯函数（零 Workers 依赖，可直接 node --experimental-strip-types 单测）。
 *
 * 关键事实：`ListCdtInternetTraffic` 只有地域维度，没有实例维度；阿里云免费额度按账号
 * 两个池计算（中国内地 / 非中国内地），同池跨地域合并累计。所以「这台机器用了多少」
 * 只能读「账号在该池的合计」。原版把这套口径散在 AliyunService 里，这里抽成纯函数，
 * 便于回归测试「空明细不当 0」「缺 region 判不可用」这类静默错误。
 */

export type Pool = 'china' | 'international';

/** 免费额度：中国内地 20 GB/月，非中国内地 200 GB/月 */
export const CHINA_POOL_QUOTA_GB = 20;
export const INTERNATIONAL_POOL_QUOTA_GB = 200;

/**
 * 地域所属流量包。
 * 香港必须单独判（`cn-hongkong` 前缀是 cn-，但计入非中国内地池）。
 * 无法识别的地域按海外池处理：宁可少判超限，也不要误关国内机器。
 */
export function poolOf(regionId: string | null | undefined): Pool {
  const region = String(regionId || '').trim().toLowerCase();
  if (region.startsWith('cn-hongkong')) return 'international';
  if (region.startsWith('cn-')) return 'china';
  return 'international';
}

/** 该地域的免费额度（GB） */
export function poolQuotaGb(regionId: string | null | undefined): number {
  return poolOf(regionId) === 'china' ? CHINA_POOL_QUOTA_GB : INTERNATIONAL_POOL_QUOTA_GB;
}

/** 兼容三种响应形状：明细在顶层 / 包在 Data 下 / 单条记录是对象而非数组 */
export function trafficDetails(result: any): any[] {
  const norm = (v: any): any[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []);
  const top = norm(result?.TrafficDetails);
  if (top.length) return top;
  return norm(result?.Data?.TrafficDetails);
}

/**
 * 把一页或多页明细折算成「该账号在该池已用流量（GB）」。
 *
 * 返回 null 表示读数不可用，**绝不能当成 0**：
 * - 明细为空：接口正常但没数据（月末清零、地域未开通 CDT 统计）
 * - 缺 region：分不清落在哪个池，相加就是错账
 * - 同池无明细但分页未取全：可能在被截断的那几页
 *
 * `complete=false` 由调用方在 NextToken 续拉未完成时传入。
 */
export function sumPoolTraffic(
  details: any[],
  regionId: string | null | undefined,
  complete = true,
): number | null {
  if (!Array.isArray(details) || details.length === 0) return null;
  const region = String(regionId || '').trim();
  if (!region) return null;

  const pool = poolOf(region);
  let bytes = 0;
  let matched = 0;
  for (const detail of details) {
    const detailRegion = String(detail?.BusinessRegionId || detail?.RegionId || '').trim();
    if (!detailRegion || poolOf(detailRegion) !== pool) continue;
    bytes += Number(detail?.Traffic || 0) || 0;
    matched++;
  }
  if (matched === 0 && !complete) return null;
  return bytes / 1024 ** 3;
}
