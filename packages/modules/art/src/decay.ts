import type { Emotion, PersonaView } from '@secretaryship/shared';

/** 一个「这张脸还挂多久」的阶段 */
export interface DecayStage {
  emotion: Emotion;
  ms: number;
}

const MIN = 60_000;

/**
 * 分级回落计划。
 *
 * 只写「起始表情 → 中间过渡」的完整链路，最后统一回 defaultEmotion。
 * 中间某一级在当前人格里没有图时，把它的时长并到前一级；第一级永远保留
 * （缺图时前端本来就会回退到该人格的默认立绘）。
 *
 * 时间约定（都是绝对毫秒，重启/刷新后按 startedAt 重算）：
 *  - angry 整段 30 分钟：15 生气 → 10 严肃 → 5 郁闷
 *  - crying / disappointed 依次降温，其余情绪直接回默认
 *  - 默认表情和 resting:true 的表情不参与计时
 */
const PLANS: Record<string, DecayStage[]> = {
  angry: [
    { emotion: 'angry', ms: 15 * MIN },
    { emotion: 'serious', ms: 10 * MIN },
    { emotion: 'gloomy', ms: 5 * MIN },
  ],
  crying: [
    { emotion: 'crying', ms: 10 * MIN },
    { emotion: 'gloomy', ms: 5 * MIN },
  ],
  disappointed: [
    { emotion: 'disappointed', ms: 8 * MIN },
    { emotion: 'gloomy', ms: 5 * MIN },
  ],
  gloomy: [{ emotion: 'gloomy', ms: 6 * MIN }],
  worried: [{ emotion: 'worried', ms: 6 * MIN }],
  serious: [{ emotion: 'serious', ms: 4 * MIN }],
  reluctant: [{ emotion: 'reluctant', ms: 3 * MIN }],
  teasing: [{ emotion: 'teasing', ms: 2 * MIN }],
  smug: [{ emotion: 'smug', ms: 2 * MIN }],
  mysterious: [{ emotion: 'mysterious', ms: 2 * MIN }],
  eager: [{ emotion: 'eager', ms: 2 * MIN }],
  dazed: [{ emotion: 'dazed', ms: 2 * MIN }],
  shy: [{ emotion: 'shy', ms: 2 * MIN }],
  shocked: [{ emotion: 'shocked', ms: 1 * MIN }],
  laugh: [{ emotion: 'laugh', ms: 1 * MIN }],
};

/** 没在表里的自定义表情给一个不显眼的默认时长 */
const DEFAULT_HOLD_MS = 3 * MIN;

/** 这些情绪自然冷却后，下一轮给模型一句「气已经消了」 */
const COOLING = new Set(['angry', 'crying', 'disappointed']);

export function isRestingEmotion(persona: PersonaView | undefined, emotion: Emotion): boolean {
  if (!persona) return false;
  if (emotion === persona.defaultEmotion) return true;
  return persona.emotions.some((item) => item.emotion === emotion && item.resting === true);
}

export function isCoolingEmotion(emotion: Emotion): boolean {
  return COOLING.has(emotion);
}

/** 该表情当前人格有没有可显示的图（system 不算） */
function canShow(persona: PersonaView, emotion: Emotion): boolean {
  const item = persona.emotions.find((entry) => entry.emotion === emotion);
  return Boolean(item?.exists && !item.system);
}

/**
 * 生成某个起始表情的完整回落计划。
 * 返回空数组 = 这个表情是基线（默认/resting）或人格缺失，不需要计时。
 */
export function planFor(persona: PersonaView | undefined, start: Emotion): DecayStage[] {
  if (!persona || isRestingEmotion(persona, start)) return [];

  const base = PLANS[start] ?? [{ emotion: start, ms: DEFAULT_HOLD_MS }];
  const stages: DecayStage[] = [];
  let carry = 0;

  for (let index = 0; index < base.length; index += 1) {
    const stage = base[index];
    if (!stage) continue;

    // 第一级是用户已经看到的脸，必须保留；后面缺图才跳到下一级。
    if (index > 0 && (!canShow(persona, stage.emotion) || stage.emotion === stages.at(-1)?.emotion)) {
      carry += stage.ms;
      continue;
    }

    stages.push({ emotion: stage.emotion, ms: stage.ms + carry });
    carry = 0;
  }

  if (carry > 0 && stages.length > 0) {
    stages[stages.length - 1]!.ms += carry;
  }

  return stages;
}

export interface DecayPosition {
  /** 当前阶段表情；null = 整段计划已经结束 */
  emotion: Emotion | null;
  /** 当前阶段还剩多久（毫秒） */
  remainingMs: number;
  /** 当前阶段结束的绝对时间 */
  stageEndsAt: number;
  /** 整段计划结束的绝对时间 */
  planEndsAt: number;
}

/** 按绝对时间求当前落在哪一段、这一段还剩多久 */
export function positionAt(stages: DecayStage[], startedAt: number, now: number): DecayPosition {
  const total = stages.reduce((sum, stage) => sum + stage.ms, 0);
  const planEndsAt = startedAt + total;
  let cursor = startedAt;

  for (const stage of stages) {
    cursor += stage.ms;
    if (now < cursor) {
      return {
        emotion: stage.emotion,
        remainingMs: Math.max(0, cursor - now),
        stageEndsAt: cursor,
        planEndsAt,
      };
    }
  }

  return { emotion: null, remainingMs: 0, stageEndsAt: planEndsAt, planEndsAt };
}
