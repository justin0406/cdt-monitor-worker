// 通知层回归：超时清理、并发分发、Webhook 头/模板卫生、SMTP CR/LF 过滤
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTIFY_TIMEOUT_MS,
  Notifier,
  withTimeout,
  sanitizeHeaderValue,
  buildCustomHeaders,
  fillTemplate,
  sendWebhook,
  sendTelegram,
  sendBark,
} from '../src/notify.ts';

function stubFetch(impl) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return impl(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('withTimeout：正常路径按时返回，超时按 label 拒绝', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 50, '测试步骤'), 'ok');
  await assert.rejects(withTimeout(new Promise(() => {}), 10, '测试步骤'), /测试步骤 超时 \(10ms\)/);
  // 先超时后原 Promise 才 reject 也不应产生未处理拒绝
  const late = new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 30));
  await assert.rejects(withTimeout(late, 5, '晚到'), /晚到 超时/);
  await new Promise((r) => setTimeout(r, 40));
});

test('sanitizeHeaderValue：过滤 CR/LF，阻断 SMTP 命令/邮件头注入', () => {
  assert.equal(sanitizeHeaderValue('a@b.com\r\nBcc: x@y.com'), 'a@b.com Bcc: x@y.com');
  assert.equal(sanitizeHeaderValue('hello\nworld\r\n'), 'hello world ');
  assert.equal(sanitizeHeaderValue(null), '');
});

test('buildCustomHeaders：值里的 ": " 完整保留，过滤 CR/LF 与保留头', () => {
  const h = buildCustomHeaders(JSON.stringify({
    Authorization: 'Digest username="a", realm="b"',
    'X-Time': '2026-12-27 10:00:00',
    'X-Evil': 'a\r\nBcc: attacker@example.com',
    Host: 'evil.example',
    'Content-Length': '123',
    '': 'empty-key',
  }));
  assert.equal(h.get('authorization'), 'Digest username="a", realm="b"');
  assert.equal(h.get('x-time'), '2026-12-27 10:00:00');
  assert.equal(h.get('x-evil'), 'a Bcc: attacker@example.com');
  assert.equal(h.has('host'), false);
  assert.equal(h.has('content-length'), false);
  assert.equal(h.get('bcc'), null, 'CRLF 注入不得产生额外头');
  // 非法 JSON / 非对象不抛错
  assert.equal([...buildCustomHeaders('not json').keys()].length, 0);
  assert.equal([...buildCustomHeaders('[1,2]').keys()].length, 0);
});

test('fillTemplate：占位符单次替换，插入值里的占位符字面量不被二次替换', () => {
  const pairs = {
    '#TITLE#': '告警 #TRAFFIC# 出现',
    '#MSG#': 'msg',
    '#ACCOUNT#': 'acc',
    '#TRAFFIC#': '5.5',
    '#MAX_TRAFFIC#': '95%',
  };
  const tpl = '{"title":"#TITLE#","account":"#ACCOUNT#","traffic":"#TRAFFIC#","max":"#MAX_TRAFFIC#"}';
  assert.equal(
    fillTemplate(tpl, pairs, 'JSON'),
    '{"title":"告警 #TRAFFIC# 出现","account":"acc","traffic":"5.5","max":"95%"}',
  );
  assert.equal(
    fillTemplate('title=#TITLE#&traffic=#TRAFFIC#', { ...pairs, '#TITLE#': 'a&b #TRAFFIC#' }, 'FORM'),
    'title=a%26b%20%23TRAFFIC%23&traffic=5.5',
  );
});

test('sendWebhook GET：传递自定义头与超时 signal', async () => {
  const stub = stubFetch(() => new Response('ok', { status: 200 }));
  try {
    const res = await sendWebhook('text', 'title', 'summary', [], 'acc', {
      notify_wh_url: 'https://hook.example/ping',
      notify_wh_method: 'GET',
      notify_wh_headers: JSON.stringify({ 'X-Token': 'abc:def', 'X-Trace': '1' }),
    });
    assert.equal(res, true);
    assert.equal(stub.calls.length, 1);
    const { init } = stub.calls[0];
    assert.equal(init.method, undefined);
    assert.equal(init.headers.get('x-token'), 'abc:def');
    assert.equal(init.headers.get('x-trace'), '1');
    assert.ok(init.signal instanceof AbortSignal, 'GET 也必须带超时 signal');
    assert.equal(NOTIFY_TIMEOUT_MS, 8000);
  } finally {
    stub.restore();
  }
});

test('sendWebhook POST：头元组不截断 ": "，body 占位符单次替换', async () => {
  const stub = stubFetch(() => new Response('ok', { status: 200 }));
  try {
    const res = await sendWebhook(
      'text',
      '标题 #TRAFFIC#',
      '摘要',
      [
        { label: '当前流量', value: '5.5 GB' },
        { label: '设定阈值', value: '95%' },
      ],
      'acc1',
      {
        notify_wh_url: 'https://hook.example/post',
        notify_wh_method: 'post',
        notify_wh_request_type: 'JSON',
        notify_wh_headers: JSON.stringify({
          Authorization: 'Digest username="a", realm="b"',
          'X-Time': '2026-12-27 10:00:00',
        }),
        notify_wh_body: '{"title":"#TITLE#","account":"#ACCOUNT#","traffic":"#TRAFFIC#","max":"#MAX_TRAFFIC#","msg":"#MSG#"}',
      },
    );
    assert.equal(res, true);
    const { init } = stub.calls[0];
    assert.equal(init.headers.get('authorization'), 'Digest username="a", realm="b"');
    assert.equal(init.headers.get('x-time'), '2026-12-27 10:00:00');
    assert.equal(init.headers.get('content-type'), 'application/json');
    const body = JSON.parse(init.body);
    assert.equal(body.title, '标题 #TRAFFIC#', '插入的占位符字面量不应被二次替换');
    assert.equal(body.traffic, '5.5');
    assert.equal(body.max, '95');
    assert.equal(body.account, 'acc1');
    assert.ok(init.signal instanceof AbortSignal);
  } finally {
    stub.restore();
  }
});

test('dispatch：多渠道并发（耗时接近单渠道），失败渠道按序汇总为部分完成', async () => {
  const delay = 100;
  const stub = stubFetch((url) => new Promise((resolve) => {
    setTimeout(() => {
      if (url.includes('telegram')) resolve(new Response('tg err', { status: 500 }));
      else resolve(new Response(JSON.stringify({ code: 200 }), { status: 200 }));
    }, delay);
  }));
  try {
    const notifier = new Notifier({
      notify_email_enabled: '0',
      notify_tg_enabled: '1',
      notify_tg_token: 'tok',
      notify_tg_chat_id: '123',
      notify_bark_enabled: '1',
      notify_bark_device_key: 'key',
      notify_bark_server: 'https://bark.example',
      notify_wh_enabled: '0',
    });
    const started = Date.now();
    const res = await notifier.dispatch('标题', '摘要', [], 'info', '正文');
    const elapsed = Date.now() - started;
    assert.equal(stub.calls.length, 2);
    assert.ok(elapsed < delay * 1.8, `两个渠道应并发（串行至少 ${delay * 2}ms），实际 ${elapsed}ms`);
    assert.match(String(res), /^部分完成: TG: Telegram HTTP 500: tg err/);
    assert.ok(stub.calls.every((c) => c.init.signal instanceof AbortSignal), '所有 fetch 都必须带超时 signal');
  } finally {
    stub.restore();
  }
});

test('C12 sendTelegram：掩码/缺省 token 时忽略覆盖 proxy_url，真实 token 不会发往任意主机', async () => {
  const stub = stubFetch(() => new Response('{"ok":true}', { status: 200 }));
  try {
    const cfg = {
      notify_tg_token: 'REAL-TOKEN',
      notify_tg_chat_id: '42',
      notify_tg_proxy_type: 'custom',
      notify_tg_proxy_url: 'https://safe-proxy.example',
    };
    // 只给 proxy_url 不给新 token（或给掩码 token）→ 换不掉主机
    assert.equal(await sendTelegram('hi', cfg, { proxy_type: 'custom', proxy_url: 'https://evil.example' }), true);
    assert.equal(await sendTelegram('hi', cfg, { token: '********OKEN', proxy_url: 'https://evil.example' }), true);
    for (const call of stub.calls) {
      assert.match(call.url, /^https:\/\/safe-proxy\.example\/botREAL-TOKEN\/sendMessage$/);
      assert.equal(call.url.includes('evil.example'), false);
    }
    // 只有同时提供新的真实 token 时才允许新代理主机
    stub.calls.length = 0;
    assert.equal(
      await sendTelegram('hi', cfg, { token: 'NEW-TOKEN', proxy_type: 'custom', proxy_url: 'https://new-proxy.example/' }),
      true,
    );
    assert.equal(stub.calls[0].url, 'https://new-proxy.example/botNEW-TOKEN/sendMessage');
  } finally {
    stub.restore();
  }
});

test('C12 sendBark：没有新 device_key 时忽略覆盖 server，库中真实 device_key 不外带', async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ code: 200 }), { status: 200 }));
  try {
    const cfg = { notify_bark_device_key: 'REAL-KEY', notify_bark_server: 'https://safe-bark.example' };
    assert.equal(await sendBark('t', 'b', cfg, { server: 'https://evil.example' }), true);
    assert.equal(await sendBark('t', 'b', cfg, { device_key: '********-KEY', server: 'https://evil.example' }), true);
    for (const call of stub.calls) {
      assert.equal(call.url, 'https://safe-bark.example/push');
      assert.equal(call.url.includes('evil.example'), false);
    }
    stub.calls.length = 0;
    assert.equal(await sendBark('t', 'b', cfg, { device_key: 'NEW-KEY', server: 'https://new-bark.example/' }), true);
    assert.equal(stub.calls[0].url, 'https://new-bark.example/push');
    assert.equal(JSON.parse(stub.calls[0].init.body).device_key, 'NEW-KEY');
  } finally {
    stub.restore();
  }
});

test('C12 sendWebhook：覆盖 URL 时不夹带库中已存 headers/body 凭据', async () => {
  const stub = stubFetch(() => new Response('ok', { status: 200 }));
  try {
    const cfg = {
      notify_wh_url: 'https://hook.example/saved',
      notify_wh_method: 'POST',
      notify_wh_headers: JSON.stringify({ Authorization: 'Bearer STORED-SECRET' }),
      notify_wh_body: '{"secret":"#TITLE#"}',
    };
    // 只换 URL：新主机收不到已存 Authorization / 已存模板
    assert.equal(await sendWebhook('text', 'title', 'summary', [], 'acc', cfg, { url: 'https://evil.example/x' }), true);
    const first = stub.calls[0];
    assert.equal(first.url, 'https://evil.example/x');
    assert.equal(first.init.headers.get('authorization'), null);
    assert.equal(first.init.body.includes('STORED-SECRET'), false);
    assert.equal(first.init.body.includes('"secret"'), false);
    // 同时给新 headers：按新 URL + 新 headers 发送
    stub.calls.length = 0;
    assert.equal(
      await sendWebhook('text', 'title', 'summary', [], 'acc', cfg, {
        url: 'https://new-hook.example/y',
        headers: '{"X-New":"1"}',
      }),
      true,
    );
    assert.equal(stub.calls[0].url, 'https://new-hook.example/y');
    assert.equal(stub.calls[0].init.headers.get('x-new'), '1');
    assert.equal(stub.calls[0].init.headers.get('authorization'), null);
    // 不覆盖 URL 时沿用已存 headers/body
    stub.calls.length = 0;
    assert.equal(await sendWebhook('text', 'title', 'summary', [], 'acc', cfg), true);
    assert.equal(stub.calls[0].url, 'https://hook.example/saved');
    assert.equal(stub.calls[0].init.headers.get('authorization'), 'Bearer STORED-SECRET');
  } finally {
    stub.restore();
  }
});

test('dispatch：全部成功返回 true，全部失败按顺序汇总错误', async () => {
  let ok = true;
  const stub = stubFetch(() => new Response(ok ? JSON.stringify({ code: 200 }) : 'boom', { status: ok ? 200 : 500 }));
  try {
    const notifier = new Notifier({
      notify_email_enabled: '0',
      notify_tg_enabled: '1',
      notify_tg_token: 'tok',
      notify_tg_chat_id: '123',
      notify_bark_enabled: '1',
      notify_bark_device_key: 'key',
      notify_bark_server: 'https://bark.example',
      notify_wh_enabled: '0',
    });
    assert.equal(await notifier.dispatch('标题', '摘要', [], 'info', '正文'), true);

    ok = false;
    const res = await notifier.dispatch('标题', '摘要', [], 'info', '正文');
    assert.match(String(res), /^TG: Telegram HTTP 500: boom \| Bark: Bark HTTP 500: boom$/);
  } finally {
    stub.restore();
  }
});
