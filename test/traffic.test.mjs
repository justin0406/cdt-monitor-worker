// CDT 流量口径纯函数回归：覆盖「空明细当 0」「缺 region 混池」这两类静默错账
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  poolOf,
  poolQuotaGb,
  trafficDetails,
  sumPoolTraffic,
  CHINA_POOL_QUOTA_GB,
  INTERNATIONAL_POOL_QUOTA_GB,
} from '../src/traffic.ts';

const GB = 1024 ** 3;

test('poolOf：香港算海外，cn- 算国内，其余算海外', () => {
  assert.equal(poolOf('cn-hongkong'), 'international');
  assert.equal(poolOf('cn-hangzhou'), 'china');
  assert.equal(poolOf('cn-beijing'), 'china');
  assert.equal(poolOf('ap-southeast-1'), 'international');
  assert.equal(poolOf('us-west-1'), 'international');
  assert.equal(poolOf(''), 'international');
  assert.equal(poolOf(null), 'international');
  assert.equal(poolOf('  CN-Hangzhou  '), 'china');
});

test('poolQuotaGb：国内 20 GB，海外 200 GB', () => {
  assert.equal(poolQuotaGb('cn-shanghai'), CHINA_POOL_QUOTA_GB);
  assert.equal(poolQuotaGb('cn-hongkong'), INTERNATIONAL_POOL_QUOTA_GB);
  assert.equal(poolQuotaGb('ap-southeast-1'), INTERNATIONAL_POOL_QUOTA_GB);
  assert.equal(CHINA_POOL_QUOTA_GB, 20);
  assert.equal(INTERNATIONAL_POOL_QUOTA_GB, 200);
});

test('trafficDetails：顶层/Data 下/单对象三种形状都认', () => {
  assert.deepEqual(trafficDetails({ TrafficDetails: [{ Traffic: 1 }] }), [{ Traffic: 1 }]);
  assert.deepEqual(trafficDetails({ Data: { TrafficDetails: [{ Traffic: 2 }] } }), [{ Traffic: 2 }]);
  assert.deepEqual(trafficDetails({ TrafficDetails: { Traffic: 3 } }), [{ Traffic: 3 }]);
  assert.deepEqual(trafficDetails({}), []);
  assert.deepEqual(trafficDetails(null), []);
});

test('sumPoolTraffic：同池跨地域合并（国内两台机器共用 20 GB）', () => {
  const details = [
    { BusinessRegionId: 'cn-hangzhou', Traffic: 1 * GB },
    { BusinessRegionId: 'cn-beijing', Traffic: 2 * GB },
    { BusinessRegionId: 'ap-southeast-1', Traffic: 100 * GB },
  ];
  assert.equal(sumPoolTraffic(details, 'cn-shanghai'), 3);
  assert.equal(sumPoolTraffic(details, 'ap-southeast-1'), 100);
});

test('sumPoolTraffic：空明细返回 null，不能当 0', () => {
  assert.equal(sumPoolTraffic([], 'cn-hangzhou'), null);
  assert.equal(sumPoolTraffic(undefined, 'cn-hangzhou'), null);
});

test('sumPoolTraffic：缺 region 返回 null（分不清池就不相加）', () => {
  const details = [{ BusinessRegionId: 'cn-hangzhou', Traffic: GB }];
  assert.equal(sumPoolTraffic(details, ''), null);
  assert.equal(sumPoolTraffic(details, null), null);
});

test('sumPoolTraffic：同池无明细且分页未取全 → null；取全 → 0', () => {
  const details = [{ BusinessRegionId: 'ap-southeast-1', Traffic: 5 * GB }];
  assert.equal(sumPoolTraffic(details, 'cn-hangzhou', false), null);
  assert.equal(sumPoolTraffic(details, 'cn-hangzhou', true), 0);
});

test('sumPoolTraffic：分页未取全时，即使已匹配到同池明细也返回 null（不返回部分和）', () => {
  const details = [
    { BusinessRegionId: 'cn-hangzhou', Traffic: 1 * GB },
    { BusinessRegionId: 'ap-southeast-1', Traffic: 50 * GB },
  ];
  assert.equal(sumPoolTraffic(details, 'cn-shanghai', false), null);
  assert.equal(sumPoolTraffic(details, 'ap-southeast-1', false), null);
  // 取全后正常返回同池合计
  assert.equal(sumPoolTraffic(details, 'cn-shanghai', true), 1);
  assert.equal(sumPoolTraffic(details, 'ap-southeast-1', true), 50);
});

test('sumPoolTraffic：兼容 RegionId 字段与脏数据', () => {
  const details = [
    { RegionId: 'cn-shenzhen', Traffic: GB / 2 },
    { BusinessRegionId: 'cn-shenzhen', Traffic: null },
    { BusinessRegionId: 'cn-shenzhen', Traffic: 'abc' },
  ];
  assert.equal(sumPoolTraffic(details, 'cn-shenzhen'), 0.5);
});
