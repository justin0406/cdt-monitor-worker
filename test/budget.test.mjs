// C9 子请求/CPU 预算回归：RPC 重试 ≤2 次、分页 ≤2 页、账号并发池 ≤2
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeWithRetry, RPC_MAX_ATTEMPTS, TRAFFIC_MAX_PAGES, AliyunClient } from '../src/aliyun.ts';
import { settleWithConcurrency, MAX_CONCURRENT_ACCOUNTS } from '../src/monitor.ts';

const GB = 1024 ** 3;
const account = { region_id: 'cn-hangzhou', access_key_id: 'ak', access_key_secret: 'sk' };

function withFastTimers(fn) {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (cb) => { cb(); return 0; };
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.setTimeout = realSetTimeout; });
}

test('C9 预算常量：RPC 最多尝试 2 次、分页最多 2 页、并发池 2', () => {
  assert.equal(RPC_MAX_ATTEMPTS, 2);
  assert.equal(TRAFFIC_MAX_PAGES, 2);
  assert.equal(MAX_CONCURRENT_ACCOUNTS, 2);
});

test('C9 executeWithRetry：默认最多 2 次尝试（首试 + 1 次重试）后抛错', async () => {
  let calls = 0;
  await withFastTimers(async () => {
    await assert.rejects(
      () => executeWithRetry(async () => {
        calls++;
        const err = new Error('busy');
        err.statusCode = 500;
        throw err;
      }),
      /busy/,
    );
  });
  assert.equal(calls, 2, '第 3 次重试必须被砍掉（免费档 50 子请求预算）');
});

test('C9 executeWithRetry：第 2 次成功直接返回；4xx 非流控不重试', async () => {
  let calls = 0;
  await withFastTimers(async () => {
    const value = await executeWithRetry(async () => {
      calls++;
      if (calls === 1) {
        const err = new Error('blip');
        err.statusCode = 502;
        throw err;
      }
      return 'ok';
    });
    assert.equal(value, 'ok');
    assert.equal(calls, 2);
  });

  let authCalls = 0;
  await withFastTimers(async () => {
    await assert.rejects(
      () => executeWithRetry(async () => {
        authCalls++;
        const err = new Error('forbidden');
        err.statusCode = 403;
        err.Code = 'InvalidAccessKeyId.NotFound';
        throw err;
      }),
      /forbidden/,
    );
  });
  assert.equal(authCalls, 1, '4xx 非流控立即失败，不浪费子请求');
});

test('C9 getTraffic：2 页内取全时正常合并，fetch 次数 = 页数', async () => {
  const realFetch = globalThis.fetch;
  const payloads = [
    { TrafficDetails: [{ BusinessRegionId: 'cn-hangzhou', Traffic: 1 * GB }], NextToken: 't1' },
    { TrafficDetails: [{ BusinessRegionId: 'cn-beijing', Traffic: 1 * GB }] },
  ];
  let calls = 0;
  globalThis.fetch = async () => {
    const body = payloads[calls++] || payloads[payloads.length - 1];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const value = await new AliyunClient().getTraffic(account);
    assert.equal(calls, 2);
    assert.equal(value, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('C9 getTraffic：NextToken 超过分页上限时停在 2 页并判读数不可用（null），不返回部分和', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    const body = {
      TrafficDetails: [{ BusinessRegionId: 'cn-hangzhou', Traffic: 1 * GB }],
      NextToken: `t${calls}`,
    };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const value = await new AliyunClient().getTraffic(account);
    assert.equal(calls, 2, '最多 2 页（每页 1 次 fetch，无重试路径）');
    assert.equal(value, null, '未取全一律不可用，不能把前两页当总量');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('C9 settleWithConcurrency：并发不超过 limit、结果按输入顺序、单个失败不影响其它', async () => {
  const started = [];
  const gates = [];
  let active = 0;
  let maxActive = 0;
  const promise = settleWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
    started.push(item);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => { gates[item] = resolve; });
    active--;
    if (item === 1) throw new Error('boom-1');
    return item * 10;
  });

  const tick = () => new Promise((r) => setTimeout(r, 0));
  await tick();
  assert.deepEqual(started, [0, 1], '一开始只启动 2 个（池上限）');
  gates[0]();
  await tick();
  assert.deepEqual(started, [0, 1, 2], '一个完成后才启动下一个');
  gates[1](); // 抛错也要释放池位
  await tick();
  assert.deepEqual(started, [0, 1, 2, 3]);
  gates[2]();
  gates[3]();
  await tick();
  gates[4]();

  const results = await promise;
  assert.equal(maxActive, 2);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.equal(results[0].value, 0);
  assert.equal(results[2].value, 20);
  assert.equal(results[4].value, 40);
});
