// 保活运行窗口回归：mgmt 的四条规则 + 坏配置按「不限」
import test from 'node:test';
import assert from 'node:assert/strict';
import { keepaliveWindow } from '../src/window.ts';

const H = (h, m = 0) => h * 60 + m;

test('当天窗口：左闭右开', () => {
  const cfg = { scheduleEnabled: 1, startTime: '08:00', stopTime: '22:00' };
  assert.equal(keepaliveWindow(cfg, H(8)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(21, 59)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(22)).allowed, false, '结束时刻本身就是窗口外');
  assert.equal(keepaliveWindow(cfg, H(7, 59)).allowed, false);
});

test('跨天窗口：今天 start 之后或次日 end 之前', () => {
  const cfg = { scheduleEnabled: 1, startTime: '20:00', stopTime: '06:00' };
  assert.equal(keepaliveWindow(cfg, H(23)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(2)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(12)).allowed, false);
  assert.match(keepaliveWindow(cfg, H(12)).summary, /次日 06:00/);
});

test('结束填 00:00：当天到午夜', () => {
  const cfg = { scheduleEnabled: 1, startTime: '08:00', stopTime: '00:00' };
  assert.equal(keepaliveWindow(cfg, H(23, 59)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(7)).allowed, false);
  assert.match(keepaliveWindow(cfg, H(0)).summary, /24:00/);
});

test('起止相同 = 不限（与定时停机的空窗口语义相反，这是有意的）', () => {
  const cfg = { scheduleEnabled: 1, startTime: '08:00', stopTime: '08:00' };
  assert.equal(keepaliveWindow(cfg, H(3)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(8)).allowed, true);
});

test('定时任务关闭 = 全天', () => {
  const cfg = { scheduleEnabled: 0, startTime: '08:00', stopTime: '22:00' };
  assert.equal(keepaliveWindow(cfg, H(3)).allowed, true);
  assert.equal(keepaliveWindow(cfg, H(3)).summary, '全天');
});

test('半截或非法配置按不限：一行坏配置不能把机器钉在停机状态', () => {
  assert.equal(keepaliveWindow({ scheduleEnabled: 1, startTime: '', stopTime: '06:00' }, H(3)).allowed, true);
  assert.equal(keepaliveWindow({ scheduleEnabled: 1, startTime: '25:00', stopTime: '06:00' }, H(3)).allowed, true);
  assert.equal(keepaliveWindow({ scheduleEnabled: 1, startTime: null, stopTime: null }, H(3)).summary, '');
});

test('分钟数越界按 24 小时取模，不会漏判', () => {
  const cfg = { scheduleEnabled: 1, startTime: '08:00', stopTime: '22:00' };
  assert.equal(keepaliveWindow(cfg, H(8) + 1440).allowed, true);
  assert.equal(keepaliveWindow(cfg, -60).allowed, false);
});
