import type { Emotion } from '@secretaryship/shared';
import type { BubblePiece } from './bubble';

type BreakPiece = Extract<BubblePiece, { kind: 'break' }>;

/** persona.json 里跟节奏有关的两个字段；没声明就走默认值 */
export interface PacerEmotionMeta {
  pause?: boolean;
  beat?: number;
}

export interface BubblePacerOptions {
  initialEmotion?: Emotion;
  /** 上一轮这张脸开始显示的时刻；0 = 不知道（当作已经显示很久） */
  initialFaceShownAt?: number;
  meta: (emotion: Emotion | undefined) => PacerEmotionMeta | undefined;
  /** 打招呼只借用这张脸，不要把 emotion.change 挂进自然回落 */
  emitEmotion: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  onDelta: (text: string) => void;
  onEmotion: (emotion: Emotion) => void;
  onBubble: (text: string, raw: string, emotion?: Emotion) => void;
}

interface BubbleInfo {
  text: string;
  emotion?: Emotion;
  /** 这一泡有没有真的换脸（写了标记，且和上一张不同） */
  faceChanged: boolean;
  /** 这张脸开始显示的时刻 */
  faceShownAt: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const chars = (text: string): number => [...text].length;

/** 读完这一条大概要多久 */
function readingMs(text: string): number {
  return clamp(700 + 55 * chars(text), 900, 3000);
}

/** 把这一条「打」出来大概要多久 */
function typingMs(text: string): number {
  return clamp(900 + 70 * chars(text), 1100, 3500);
}

/** 犹豫的第二泡：至少 2.5s，长句最多 5s */
function pauseFloorMs(text: string): number {
  return clamp(2200 + 40 * chars(text), 2500, 5000);
}

/** 第二泡开头是不是「犹豫/考虑」的口吻 */
const HESITANT_PREFIX = /^\s*(?:……|…|\.{3,}|嗯|唔|呃|啊|哦|那个|让我|我想|等等|稍等|好吧)/;

function isHesitantText(text: string): boolean {
  return HESITANT_PREFIX.test(text);
}

/** 一张新脸最少在屏幕上待多久（没标 beat 的表情也有兜底） */
const FACE_FLOOR_MS = 1200;

/**
 * 气泡节奏器。
 *
 * 第一泡照常流式发出；遇到 [[bubble]] 后进入「缓冲态」：继续读流，把第二泡的
 * 表情和文字攒起来（先不发给前端），等第二泡收尾或到达最早放行时间，再按算好的
 * 间隔放出去。放出去时用逐字假流式，复用前端已有的 caret / streaming 逻辑。
 *
 * 计时只有一个起点：第一泡收尾（holdT0）。
 *  - 最早放行：到了这个点第二泡还没生成完，就不再等，放出已有部分转真流式；
 *  - 最终间隔：第二泡生成完后按长度算 target；没到 target 就补等到 target。
 */
export class BubblePacer {
  emotion: Emotion | undefined;
  /** 当前这张脸开始显示的时刻；0 = 不知道 / 已经显示很久 */
  faceShownAt: number;

  private holding = false;
  private holdT0 = 0;
  private holdEarly = 0;
  private holdFirst: BubbleInfo | null = null;
  private bufText = '';
  private bufEmotion: Emotion | undefined;
  private bufEmotionChanged = false;
  /** 第二泡的正文本身带着犹豫（…… / 嗯…… 等） */
  private bufPauseText = false;
  private faceChangedInBubble = false;

  constructor(private readonly opts: BubblePacerOptions) {
    this.emotion = opts.initialEmotion;
    this.faceShownAt = opts.initialFaceShownAt ?? 0;
  }

  /** 当前气泡的表情（来自 [[emo:xxx]]） */
  async emotionPiece(next: Emotion): Promise<void> {
    const changed = next !== this.emotion;

    if (this.holding) {
      if (!this.bufEmotion) {
        this.bufEmotion = next;
        this.bufEmotionChanged = changed;
      } else if (this.bufEmotion !== next) {
        this.bufEmotion = next;
        this.bufEmotionChanged = true;
      }
      // 第二泡是犹豫表情：至少留 2.5s，别让慢模型把它吞掉
      if (this.opts.meta(next)?.pause) this.holdEarly = Math.max(this.holdEarly, 2500);
      return;
    }

    if (!changed) return;
    this.emotion = next;
    this.faceShownAt = this.opts.now();
    this.faceChangedInBubble = true;
    if (this.opts.emitEmotion) this.opts.onEmotion(next);
  }

  /** 当前气泡的增量文字 */
  async text(text: string): Promise<void> {
    if (this.holding) {
      this.bufText += text;
      if (!this.bufPauseText && isHesitantText(this.bufText)) {
        this.bufPauseText = true;
        this.holdEarly = Math.max(this.holdEarly, 2500);
      }
      if (this.bufText.trim() && this.opts.now() - this.holdT0 >= this.holdEarly) {
        await this.release();
      }
      return;
    }
    this.opts.onDelta(text);
  }

  /** 模型用 [[bubble]] 收尾了一条 */
  async break(piece: BreakPiece): Promise<void> {
    if (this.holding) {
      // 缓冲中的第二条被分隔符收尾：先按间隔放出去，再把它当作下一条的「第一泡」
      await this.release(piece.text);
      this.opts.onBubble(piece.text, piece.raw, piece.emotion);
      this.startHold({
        text: piece.text,
        emotion: piece.emotion,
        faceChanged: this.faceChangedInBubble,
        faceShownAt: this.faceShownAt,
      });
      return;
    }

    const info: BubbleInfo = {
      text: piece.text,
      emotion: piece.emotion,
      faceChanged: this.faceChangedInBubble,
      faceShownAt: this.faceShownAt,
    };
    this.opts.onBubble(piece.text, piece.raw, piece.emotion);
    this.startHold(info);
  }

  /** 流结束：把还在缓冲的第二条放出去（它由 done 收尾，不需要 assistant.bubble） */
  async end(): Promise<void> {
    if (!this.holding) return;
    if (!this.bufText.trim()) {
      this.cancel();
      return;
    }
    await this.release();
    this.faceChangedInBubble = false;
  }

  /** 中断：把已经缓冲的文字立刻吐出去，不再等间隔 */
  async abort(): Promise<void> {
    if (!this.holding) return;
    const text = this.bufText.trim();
    const emotion = this.bufEmotion;
    const changed = this.bufEmotionChanged;
    this.cancel();
    if (!text) return;
    if (emotion && changed) {
      this.emotion = emotion;
      this.faceShownAt = this.opts.now();
      if (this.opts.emitEmotion) this.opts.onEmotion(emotion);
    }
    this.opts.onDelta(text);
  }

  cancel(): void {
    this.holding = false;
    this.holdFirst = null;
    this.faceChangedInBubble = false;
    this.resetBuffer();
  }

  private startHold(first: BubbleInfo): void {
    this.holding = true;
    this.holdT0 = this.opts.now();
    this.holdFirst = first;
    this.holdEarly = this.earlyFor(first);
    this.faceChangedInBubble = false;
    this.resetBuffer();
  }

  /**
   * 最早放行时间：到这个点第二泡还没生成完，就先放已有的部分。
   * 它保证慢模型也不会把「强情绪的那一拍」吞掉。
   */
  private earlyFor(first: BubbleInfo): number {
    let early = Math.max(readingMs(first.text), 1200);
    if (first.faceChanged) early += this.beatOf(first.emotion);
    // 第一泡以省略号收尾：她话没说完，给足停顿
    if (/……\s*$/.test(first.text)) early = Math.max(early, 2500);
    return clamp(early, 1000, 5000);
  }

  private async release(finalText?: string): Promise<void> {
    if (!this.holding) return;
    const first = this.holdFirst;
    const text = (finalText?.trim() || this.bufText).trim();
    const emotion = this.bufEmotion;
    const changed = this.bufEmotionChanged;

    this.holding = false;
    this.holdFirst = null;
    if (!first || !text) {
      this.resetBuffer();
      return;
    }

    const target = this.targetFor(first, text, emotion);
    const elapsed = this.opts.now() - this.holdT0;
    const wait = Math.max(0, target - elapsed);
    if (wait > 0) await this.opts.sleep(wait);

    if (emotion && changed) {
      this.emotion = emotion;
      this.faceShownAt = this.opts.now();
      this.faceChangedInBubble = true;
      if (this.opts.emitEmotion) this.opts.onEmotion(emotion);
    } else {
      this.faceChangedInBubble = false;
    }

    await this.emitSlow(text);
    this.resetBuffer();
  }

  /** 两条之间到底停多久 */
  private targetFor(first: BubbleInfo, secondText: string, secondEmotion?: Emotion): number {
    let target = Math.max(readingMs(first.text), typingMs(secondText));

    const same = (secondEmotion ?? first.emotion) === first.emotion;
    target += same ? -250 : 300;

    if (first.faceChanged) {
      target += this.beatOf(first.emotion);
      const faceAge = this.holdT0 - first.faceShownAt;
      target = Math.max(target, FACE_FLOOR_MS - faceAge);
    }

    const trailingPause = /……\s*$/.test(first.text);
    const hesitant =
      this.bufPauseText ||
      trailingPause ||
      (secondEmotion ? this.opts.meta(secondEmotion)?.pause === true : false);
    if (hesitant) {
      target = Math.max(target, pauseFloorMs(secondText));
    }

    return clamp(target, 1000, 5000);
  }

  /**
   * 假流式：文字已经完整，按 30ms/字吐出去，标点后多停一点。
   * 复用前端的 assistant.delta + caret，网页/桌宠/手机看到的效果一致。
   */
  private async emitSlow(text: string): Promise<void> {
    for (const ch of text) {
      this.opts.onDelta(ch);
      const extra = /[。！？…]/.test(ch) ? 120 : /[，、；：]/.test(ch) ? 60 : 0;
      await this.opts.sleep(30 + extra);
    }
  }

  private beatOf(emotion?: Emotion): number {
    const beat = emotion ? this.opts.meta(emotion)?.beat ?? 0 : 0;
    return Number.isFinite(beat) ? clamp(beat, 0, 2000) : 0;
  }

  private resetBuffer(): void {
    this.bufText = '';
    this.bufEmotion = undefined;
    this.bufEmotionChanged = false;
    this.bufPauseText = false;
  }
}
