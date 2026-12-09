// 保活判死状态机回归：次数判死、过渡态宽限、确认收尾、窗口外静默
import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeKeepalive, KEEPALIVE_GRACE_SECONDS } from '../src/events.ts';

const T0 = 1_800_000_000;

test('首次发现 Stopped：立刻下发一次开机并建事件', () => {
  const d = judgeKeepalive({ now: T0, status: 'Stopped', inWindow: true, state: null });
  assert.equal(d.action, 'start');
  assert.equal(d.tries, 1);
  assert.deepEqual(d.next, { since: T0, tries: 1 });
});

test('按次数判死：第 2、3 次继续试，第 4 轮放弃', () => {
  const two = judgeKeepalive({ now: T0 + 600, status: 'Stopped', inWindow: true, state: { since: T0, tries: 1 } });
  assert.equal(two.action, 'start');
  assert.equal(two.tries, 2);

  const three = judgeKeepalive({ now: T0 + 1200, status: 'Stopped', inWindow: true, state: { since: T0, tries: 2 } });
  assert.equal(three.action, 'start');
  assert.equal(three.tries, 3);
  assert.equal(three.milestone, true, '第 3 次命中里程碑');

  const give = judgeKeepalive({ now: T0 + 1800, status: 'Stopped', inWindow: true, state: { since: T0, tries: 3 } });
  assert.equal(give.action, 'giveup');
  assert.match(give.reason, /3 次/);
});

test('次数已满但墙钟不足 180 秒：等一等，别把慢启动判成起不来', () => {
  const d = judgeKeepalive({ now: T0 + 30, status: 'Stopped', inWindow: true, state: { since: T0, tries: 2 } });
  assert.equal(d.action, 'watch');
  assert.equal(d.tries, 2, '等待不消耗次数');
});

test('过渡态不下发指令：等宽限到期才判死', () => {
  const w = judgeKeepalive({ now: T0 + 60, status: 'Starting', inWindow: true, state: { since: T0, tries: 0 } });
  assert.equal(w.action, 'watch');

  const g = judgeKeepalive({
    now: T0 + KEEPALIVE_GRACE_SECONDS,
    status: 'Starting',
    inWindow: true,
    state: { since: T0, tries: 0 },
  });
  assert.equal(g.action, 'giveup');
  assert.match(g.reason, /未就绪/);
});

test('首次读到过渡态（Stopping）：只观察，不建动作', () => {
  const d = judgeKeepalive({ now: T0, status: 'Stopping', inWindow: true, state: null });
  assert.equal(d.action, 'watch');
  assert.equal(d.next.tries, 0);
});

test('Running 才收尾：动作不当结果', () => {
  const d = judgeKeepalive({ now: T0 + 600, status: 'Running', inWindow: true, state: { since: T0, tries: 1 } });
  assert.equal(d.action, 'resolve');
  assert.equal(d.next, null);
  assert.equal(d.tries, 1, '保留尝试次数，收尾文案要写「共尝试 N 次」');
});

test('窗口外：有事件静默收尾，无事件不动作（零通知）', () => {
  const r = judgeKeepalive({ now: T0, status: 'Stopped', inWindow: false, state: { since: T0, tries: 1 } });
  assert.equal(r.action, 'resolve');
  assert.equal(r.next, null);
  assert.match(r.reason, /窗口外/);

  assert.equal(judgeKeepalive({ now: T0, status: 'Stopped', inWindow: false, state: null }).action, 'idle');
});

test('未知状态按「没在跑」处理，照常尝试拉起', () => {
  const d = judgeKeepalive({ now: T0, status: '', inWindow: true, state: null });
  assert.equal(d.action, 'start');
});
