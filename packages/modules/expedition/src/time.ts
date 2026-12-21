/**
 * 远征时间的解析与展示。
 *
 * 全部是纯函数、显式传 now：这样「22:30 该顺延到明天」这类判断可以在测试里
 * 随便换时钟，不用真的等到半夜。
 */

/** 结束时刻至少要在 1 分钟后：更近的几乎肯定是听错了（或者提督在报"已经到点"） */
export const MIN_LEAD_MS = 60_000;
/** 上限 48 小时：舰R 最长的远征也到不了这个量级，超了多半是把"几点"听成了别的 */
export const MAX_LEAD_MS = 48 * 60 * 60_000;

const HHMM_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export type EndsAtResult =
  | { ok: true; endsAt: number; tomorrow: boolean }
  | { ok: false; error: string };

function two(value: number): string {
  return String(value).padStart(2, '0');
}

function validDate(year: number, month: number, day: number, hour: number, minute: number, second: number): Date | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  // 2026-02-31 会被 Date 悄悄滚到 3 月；回读一次就能识破这种"看起来合法"的输入
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
  return date;
}

/**
 * 把提督说的时间换算成绝对结束时刻（epoch ms）。
 *
 * 认这几种写法：
 *  - "22:30" / "22:30:15"：本机时区的今天；已经过了（或不到 1 分钟）就顺延到明天；
 *  - "2026-12-01 08:00[:15]"：本机时区的具体日期；
 *  - ISO 8601（带 Z 或 +08:00）：按它自带的时区算。
 *
 * 为什么"顺延明天"要写在返回值里：模型得能跟提督解释"我按明天 22:30 记的"，
 * 这比默默存一个明天的时刻、然后被问"怎么还没提醒"强。
 */
export function resolveEndsAt(input: string, now: number): EndsAtResult {
  const raw = (input ?? "").trim();
  if (!raw) return { ok: false, error: "时间不能为空" };

  const dateTime = DATE_TIME_RE.exec(raw);
  if (dateTime) {
    const date = validDate(
      Number(dateTime[1]),
      Number(dateTime[2]),
      Number(dateTime[3]),
      Number(dateTime[4]),
      Number(dateTime[5]),
      Number(dateTime[6] ?? 0),
    );
    if (!date) return { ok: false, error: "这个日期不存在：" + raw };
    return { ok: true, endsAt: date.getTime(), tomorrow: false };
  }

  if (ISO_RE.test(raw)) {
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) return { ok: false, error: "这个时间解析不出来：" + raw };
    return { ok: true, endsAt: parsed, tomorrow: false };
  }

  const hhmm = HHMM_RE.exec(raw);
  if (hhmm) {
    const hour = Number(hhmm[1]);
    const minute = Number(hhmm[2]);
    const second = Number(hhmm[3] ?? 0);
    if (hour > 23 || minute > 59 || second > 59) {
      return { ok: false, error: "没有这个时刻：" + raw };
    }
    const base = new Date(now);
    let candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate(),
      hour,
      minute,
      second,
      0,
    );
    let tomorrow = false;
    if (candidate.getTime() - now < MIN_LEAD_MS) {
      candidate = new Date(candidate.getTime() + 24 * 60 * 60_000);
      tomorrow = true;
    }
    return { ok: true, endsAt: candidate.getTime(), tomorrow };
  }

  return { ok: false, error: "看不懂的时间写法：" + raw };
}

/** 22:30 或 22:30:15（秒为 0 时不显示秒，多半是提督就是按分钟说的） */
export function formatClock(ts: number): string {
  const date = new Date(ts);
  const base = two(date.getHours()) + ":" + two(date.getMinutes());
  return date.getSeconds() === 0 ? base : base + ":" + two(date.getSeconds());
}

/** 2026-12-01 08:00 这种"跨天"时的完整写法 */
export function formatFull(ts: number): string {
  const date = new Date(ts);
  return (
    date.getFullYear() +
    "-" +
    two(date.getMonth() + 1) +
    "-" +
    two(date.getDate()) +
    " " +
    formatClock(ts)
  );
}

/** "4 小时 20 分 15 秒"：0 的单位直接省掉，别让提督读一串 0 天 0 小时 */
export function humanDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  if (total <= 0) return "已到点";
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (days) parts.push(days + " 天");
  if (hours) parts.push(hours + " 小时");
  if (minutes) parts.push(minutes + " 分");
  if (seconds) parts.push(seconds + " 秒");
  // 全部取整为 0 的极短时长：说"不到 1 秒"比说"已到点"准确
  return parts.length > 0 ? parts.join(" ") : "不到 1 秒";
}

/** 剩余时间，给工具返回值和提示词块用 */
export function describeRemaining(endsAt: number, now: number): string {
  const left = endsAt - now;
  return left <= 0 ? "已到点" : "还有 " + humanDuration(left);
}

/** 差值 <= 0 说明已经到点（sweep 的判断标准） */
export function isDue(endsAt: number, now: number): boolean {
  return endsAt <= now;
}
