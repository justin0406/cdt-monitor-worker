// 请求体边界回归：统一 readJson() 对非法 JSON / 非对象一律判失败（路由返回 400 而非 500）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readJson } from '../src/index.ts';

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
