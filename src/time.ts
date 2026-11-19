/**
 * 时间窗口的纯函数：被 monitor（窗口判断）与 store（落库前规范化）共用，
 * 且不依赖任何运行时 API —— 可用 node --experimental-strip-types 直接单测。
 */

/** "HH:mm" → 当天分钟数，非法返回 -1 */
export function parseHHMM(value: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return -1;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return -1;
  return hh * 60 + mm;
}

/** 落库前的规范化：支持 "9:5" 这类非零填充输入，非法/越界返回空串 */
export function normalizeHHMM(value: unknown): string {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(value ?? '').trim());
  if (!m) return '';
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return '';
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * 当前时间是否落在 [start, end) 窗口内（支持跨零点）。
 * 一律转分钟数比较：字符串比较会把 "9:00" 判到 "10:00" 之后（'9' > '1'），
 * 非零填充的输入曾经把整个窗口反转成「几乎全天命中」。
 */
export function isTimeInRange(current: string, start: string, end: string): boolean {
  if (!start || !end) return false;
  const cur = parseHHMM(current);
  const s = parseHHMM(start);
  const e = parseHHMM(end);
  if (cur < 0 || s < 0 || e < 0) return false;
  if (s === e) return false;
  if (s < e) return cur >= s && cur < e;
  return cur >= s || cur < e;
}
