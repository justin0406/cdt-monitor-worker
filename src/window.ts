/**
 * 保活运行窗口（纯函数，可直接单测）。
 *
 * 规则来自 cdt-management `app/shift.py:keepalive_window`，四条：
 *   1. 结束晚于开始 → 当天内，`start <= now < end`；
 *   2. 结束早于开始 → 跨天，`now >= start 或 now < end`；
 *   3. 结束填 00:00 且开始非零 → 当天到午夜（等价跨天到次日 0 点）；
 *   4. 起止相同 → 24 小时整，等于不限。
 *
 * 与 `time.ts:isTimeInRange` 的差别是有意的：定时停机的「起止相同」按空窗口处理
 * （没有任何一个时刻命中，等于没配定时任务，不会误停），而保活这边按「不限」
 * 处理（用户把时间填成一样，通常是想「全天保活」而不是「从不保活」）。两边语义
 * 相反，所以各自保留自己的实现，不合并。
 *
 * 没有抄 mgmt 的日期维度（`start_day/end_day`）：worker 的表里没有这两列，
 * 多一个维度要连着面板、校验、迁移一起改，等有真实需求再加。
 *
 * 配置读不懂（手改库写坏的半截配置）时按「不限」处理并照常保活 —— 宁可多跑，
 * 不能因为一行坏配置把用户的机器钉死在停机状态。
 */
import { parseHHMM } from './time.ts';

export interface WindowRule {
  /** 定时任务总开关：关掉时窗口没有意义，直接算全天 */
  scheduleEnabled: unknown;
  startTime: unknown;
  stopTime: unknown;
}

export interface WindowState {
  /** 此刻能不能保活 */
  allowed: boolean;
  /** 人话摘要，用于事件与通知；不限时为空串（不留「（）」） */
  summary: string;
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function isOn(value: unknown): boolean {
  return value === 1 || value === true || value === '1';
}

export function keepaliveWindow(rule: WindowRule, minutesNow: number): WindowState {
  if (!isOn(rule.scheduleEnabled)) return { allowed: true, summary: '全天' };

  const startRaw = String(rule.startTime ?? '').trim();
  const endRaw = String(rule.stopTime ?? '').trim();
  const start = startRaw ? parseHHMM(startRaw) : -1;
  const end = endRaw ? parseHHMM(endRaw) : -1;

  // 起止相同 = 24 小时整；半截 / 格式错（任一端为 -1）同样按不限
  const timed = start >= 0 && end >= 0 && start !== end;
  if (!timed) return { allowed: true, summary: '' };

  let summary: string;
  if (end > start) summary = `每天 ${hhmm(start)}–${hhmm(end)}`;
  else if (end === 0) summary = `每天 ${hhmm(start)}–24:00`;
  else summary = `每天 ${hhmm(start)}–次日 ${hhmm(end)}`;

  // 分钟数按 24 小时取模，调用方传什么都不会越界
  const minute = ((Math.floor(minutesNow) % 1440) + 1440) % 1440;
  let allowed: boolean;
  if (end > start) allowed = minute >= start && minute < end;
  else if (end === 0) allowed = minute >= start;
  else allowed = minute >= start || minute < end;

  return { allowed, summary };
}
