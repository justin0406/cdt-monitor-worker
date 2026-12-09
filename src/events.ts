/**
 * 保活判死状态机（纯函数，可直接单测）。
 *
 * 口径来自 cdt-management `app/shift.py` 的「当班起不来」判定，两条并行：
 *   - 确实没在跑（Stopped / 读不到状态）→ 按**次数**：试满 KEEPALIVE_TRIES 次
 *     start_instance 还起不来才算失败。不能用墙钟：巡检间隔可配，180 秒在
 *     600 秒间隔下只有 0.3 次，和「尝试 3 次无法拉起」对不上。
 *   - 正在起（Starting / Pending）→ 按**时间**：这一阶段不再下发指令、次数不涨，
 *     只能靠兜底。Windows 正常开机要 2–3 分钟，拿 180 秒卡它等于把正常的慢启动
 *     判成起不来。
 *
 * 另一个墙钟下限 KEEPALIVE_STALL_SECONDS（180 秒）只在「次数已经用满、但这段
 * 异常还没持续到 180 秒」时生效：mgmt 是为了加速轮（10 秒一轮）加这条，worker
 * 没有加速轮，但手动点「立即检查」、或 cron 与刷新叠加时同样可能在一分钟内
 * 烧完 3 次，把慢启动判死。加上这条后行为与日常巡检一致。
 *
 * 「一次连续故障只一条事件」由调用方落库实现：本函数只回答「这一轮该做什么」，
 * 状态（首次发现时间、已试次数）由调用方从 events 行读出来传进来。
 */
export const KEEPALIVE_TRIES = 3;
export const KEEPALIVE_STALL_SECONDS = 180;
export const KEEPALIVE_GRACE_SECONDS = 480;
/** 里程碑：只在这几次尝试上补一行，每分钟一行同义句会把日志糊成一片 */
export const KEEPALIVE_MILESTONES = [3, 10, 30, 100, 300, 1000, 3000];

export const TRANSIENT_STATUS = ['Starting', 'Pending', 'Stopping'];
/** 事件种类：一次连续故障一条，恢复后收尾 */
export const KEEPALIVE_KIND = 'keepalive';

export type KeepaliveAction = 'idle' | 'resolve' | 'watch' | 'start' | 'giveup';

export interface KeepaliveState {
  /** 首次发现「该跑没跑」的时间戳（秒） */
  since: number;
  /** 已下发过的开机次数 */
  tries: number;
}

export interface JudgeInput {
  /** 当前时间戳（秒） */
  now: number;
  /** 本轮读到的实例状态；读失败时传库里的旧值 */
  status: string;
  /** 此刻是否在保活运行窗口内 */
  inWindow: boolean;
  /** 已存在的进行中事件；没有则 null */
  state: KeepaliveState | null;
  windowSummary?: string;
  triesLimit?: number;
  stallSeconds?: number;
  graceSeconds?: number;
}

export interface JudgeResult {
  action: KeepaliveAction;
  /** 下一轮要用的状态；null = 这一轮之后不再跟踪 */
  next: KeepaliveState | null;
  /** 人话，写事件详情/日志 */
  reason: string;
  /** 记在事件上的尝试次数 */
  tries: number;
  /** 本次尝试次数命中里程碑（3/10/30/…），调用方据此补一行进度 */
  milestone: boolean;
}

export function judgeKeepalive(input: JudgeInput): JudgeResult {
  const { now, inWindow, state } = input;
  const status = String(input.status ?? '');
  const limit = Math.max(1, Math.floor(input.triesLimit ?? KEEPALIVE_TRIES));
  const stall = Math.max(0, Math.floor(input.stallSeconds ?? KEEPALIVE_STALL_SECONDS));
  const grace = Math.max(0, Math.floor(input.graceSeconds ?? KEEPALIVE_GRACE_SECONDS));
  const windowText = String(input.windowSummary ?? '');

  // 1) 窗口外：保活不管事，开着的异常事件静默收尾（mgmt：窗口外主动停机、零通知）
  if (!inWindow) {
    return state
      ? { action: 'resolve', next: null, reason: `运行窗口外${windowText ? `（${windowText}）` : ''}`, tries: state.tries, milestone: false }
      : { action: 'idle', next: null, reason: '运行窗口外', tries: 0, milestone: false };
  }

  // 2) 已经在跑：确认到位才收尾 —— 这是「动作不当结果」的那一步
  if (status === 'Running') {
    return state
      ? { action: 'resolve', next: null, reason: '已确认实例运行', tries: state.tries, milestone: false }
      : { action: 'idle', next: null, reason: '运行中', tries: 0, milestone: false };
  }

  const transient = TRANSIENT_STATUS.includes(status);

  // 3) 首次发现不在跑
  if (!state) {
    if (transient) {
      // 过渡态不下发指令：会打断正在进行的启动/停机，等它自己走完
      return { action: 'watch', next: { since: now, tries: 0 }, reason: `${status} 中，等待就绪`, tries: 0, milestone: false };
    }
    return {
      action: 'start',
      next: { since: now, tries: 1 },
      reason: `发现 ${status || '未知'}，下发开机`,
      tries: 1,
      milestone: false,
    };
  }

  // 4) 过渡态兜底：按时间判死，次数不涨
  if (transient) {
    const waited = Math.max(0, now - state.since);
    if (waited >= grace) {
      return { action: 'giveup', next: state, reason: `已 ${waited} 秒未就绪（${status}）`, tries: state.tries, milestone: false };
    }
    return { action: 'watch', next: state, reason: `${status} 中，已等 ${waited} 秒`, tries: state.tries, milestone: false };
  }

  // 5) 确实没在跑：按次数判死
  if (state.tries >= limit) {
    return { action: 'giveup', next: state, reason: `已尝试 ${state.tries} 次仍未能拉起`, tries: state.tries, milestone: false };
  }
  const waited = Math.max(0, now - state.since);
  if (state.tries >= limit - 1 && waited < stall) {
    return {
      action: 'watch',
      next: state,
      reason: `已尝试 ${state.tries} 次，等待 ${stall - waited} 秒后再试`,
      tries: state.tries,
      milestone: false,
    };
  }

  const tries = state.tries + 1;
  return {
    action: 'start',
    next: { since: state.since, tries },
    reason: `第 ${tries} 次下发开机（${status || '未知'}）`,
    tries,
    milestone: KEEPALIVE_MILESTONES.includes(tries),
  };
}
