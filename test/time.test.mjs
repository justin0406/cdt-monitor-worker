// 时间窗口纯函数回归：覆盖字符串比较时代的反转 bug（"9:00" > "10:00"）
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHHMM, normalizeHHMM, isTimeInRange } from '../src/time.ts';

test('parseHHMM：两位/非零填充/非法', () => {
  assert.equal(parseHHMM('09:30'), 9 * 60 + 30);
  assert.equal(parseHHMM('9:30'), 9 * 60 + 30);
  assert.equal(parseHHMM('00:00'), 0);
  assert.equal(parseHHMM('24:00'), -1);
  assert.equal(parseHHMM('9:60'), -1);
  assert.equal(parseHHMM(''), -1);
  assert.equal(parseHHMM('abc'), -1);
});

test('normalizeHHMM：非零填充归一化，非法返回空串', () => {
  assert.equal(normalizeHHMM('9:00'), '09:00');
  assert.equal(normalizeHHMM('09:5'), '09:05');
  assert.equal(normalizeHHMM(' 10:00 '), '10:00');
  assert.equal(normalizeHHMM('25:00'), '');
  assert.equal(normalizeHHMM('9'), '');
  assert.equal(normalizeHHMM(null), '');
});

test('isTimeInRange：普通窗口（含端点语义 [start, end)）', () => {
  assert.equal(isTimeInRange('09:00', '09:00', '10:00'), true);
  assert.equal(isTimeInRange('09:59', '09:00', '10:00'), true);
  assert.equal(isTimeInRange('10:00', '09:00', '10:00'), false);
});

test('isTimeInRange：非零填充输入不再反转窗口（回归）', () => {
  // 字符串比较时代 "9:00" < "10:00" 为 false，窗口被反转成几乎全天命中
  assert.equal(isTimeInRange('08:00', '9:00', '10:00'), false);
  assert.equal(isTimeInRange('22:00', '9:00', '10:00'), false);
  assert.equal(isTimeInRange('09:30', '9:00', '10:00'), true);
});

test('isTimeInRange：跨零点窗口', () => {
  assert.equal(isTimeInRange('23:30', '23:00', '01:00'), true);
  assert.equal(isTimeInRange('00:30', '23:00', '01:00'), true);
  assert.equal(isTimeInRange('01:00', '23:00', '01:00'), false);
  assert.equal(isTimeInRange('12:00', '23:00', '01:00'), false);
});

test('isTimeInRange：非法/空窗口一律 false', () => {
  assert.equal(isTimeInRange('09:00', '', '10:00'), false);
  assert.equal(isTimeInRange('09:00', '9:00', ''), false);
  assert.equal(isTimeInRange('09:00', '9:00', '25:00'), false);
  assert.equal(isTimeInRange('09:00', '9:00', '9:00'), false);
});
