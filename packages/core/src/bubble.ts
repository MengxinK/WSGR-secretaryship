import type { Emotion, EmotionOption } from '@secretaryship/shared';
import { stripEmotionTags } from '@secretaryship/shared';
import { EmotionStreamFilter } from './emotion-filter';

/**
 * 把流式文本按 [[bubble]] 拆成一条条气泡，并逐条剥掉 [[emo:xxx]]。
 *
 * 两个关键点：
 *  1. 分隔符可能被切成两半（`[[bub` + `ble]]`），所以必须缓冲末尾可能是前缀的部分；
 *  2. 分隔符必须先切出来，再交给情绪过滤器 —— 否则 `[[bubble]]` 长得像情绪标记，
 *     会被过滤器扣住、最后原样漏进气泡里。
 *
 * 模型不写分隔符时，整个回复只有一条气泡，行为和以前一致。
 */

export type BubblePiece =
  | { kind: 'text'; text: string }
  | { kind: 'emotion'; emotion: Emotion }
  | { kind: 'break'; text: string; emotion?: Emotion; raw: string };

const KEYWORD = 'bubble';
const PREFIX = `[[${KEYWORD}]]`;
const MAX_BUBBLES = 6;

/**
 * 一条气泡就是一段：模型偶尔会在正文里写换行或空行（实测首轮出现过 \n\n），
 * 前端会因此多出一行。这里统一折叠掉，广播和落盘都只保留连续正文。
 */
function collapseLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\s*\n+\s*/g, '');
}

type ScanResult =
  | { kind: 'none' }
  | { kind: 'hold'; at: number }
  | { kind: 'match'; at: number; length: number };

export class BubbleStreamAssembler {
  private pending = '';
  private current = '';
  private filter: EmotionStreamFilter;
  private bubbleEmotion?: Emotion;
  /** 这一条是否真的写了标记（不是从上一句沿用来的） */
  private bubbleTagSeen = false;
  private lastEmotion?: Emotion;
  private readonly closed: string[] = [];

  constructor(private readonly allowed: EmotionOption[], initialEmotion?: Emotion) {
    this.filter = new EmotionStreamFilter(allowed);
    // 上一轮/上一条的表情：这一条没写新标记时沿用它
    this.lastEmotion = initialEmotion;
  }

  /** 当前还没收尾的那条气泡（纯文本，已剥标记） */
  get currentText(): string {
    return stripEmotionTags(this.current).trim();
  }

  /**
   * 当前这条的原始文本：只有模型真的写了标记时才带 `[[emo:xxx]]` 前缀。
   *
   * 不能拿 `emotion` 反推：`emotion` 会沿用上一句的表情，模型没写标记时也会
   * 返回一个值；拿它拼历史会让「每一条都像写过标记」，把统计和历史都污染掉。
   */
  get currentRawText(): string {
    const text = this.currentText;
    if (!text) return '';
    return this.bubbleTagSeen && this.bubbleEmotion
      ? `[[emo:${this.bubbleEmotion}]]${text}`
      : text;
  }

  /** 本轮已经收尾的气泡 */
  get closedBubbles(): string[] {
    return [...this.closed];
  }

  /** 当前气泡的表情（没有新标记时沿用上一条） */
  get emotion(): Emotion | undefined {
    return this.bubbleEmotion ?? this.lastEmotion;
  }

  /** 喂一段流式增量，返回要立刻广播的事件（文本 / 表情 / 收尾） */
  push(delta: string): BubblePiece[] {
    this.pending += delta;
    const out: BubblePiece[] = [];

    for (;;) {
      const scan = this.scan(this.pending);
      if (scan.kind === 'none') {
        if (this.pending) this.appendText(this.pending, out);
        this.pending = '';
        break;
      }
      if (scan.kind === 'hold') {
        const before = this.pending.slice(0, scan.at);
        if (before) this.appendText(before, out);
        this.pending = this.pending.slice(scan.at);
        break;
      }

      const before = this.pending.slice(0, scan.at);
      if (before) this.appendText(before, out);
      this.pending = this.pending.slice(scan.at + scan.length);

      if (this.closed.length >= MAX_BUBBLES) {
        // 超过上限：把分隔符当空格，别让模型无限连发
        this.appendText(' ', out);
        continue;
      }
      this.close(out);
    }

    return out;
  }

  /** 流结束：吐出缓冲和过滤器里剩余的字 */
  flush(): BubblePiece[] {
    const out: BubblePiece[] = [];
    if (this.pending) {
      this.appendText(this.pending, out);
      this.pending = '';
    }
    const tail = collapseLineBreaks(this.filter.flush());
    if (tail) {
      this.current += tail;
      out.push({ kind: 'text', text: tail });
    }
    return out;
  }

  /**
   * 把当前这条收尾（工具调用前用，避免下一轮的文字接在同一条里）。
   * 返回 break 事件；当前是空段时返回 undefined。
   */
  closeCurrent(): BubblePiece | undefined {
    const out: BubblePiece[] = [];
    this.close(out);
    return out.find((piece) => piece.kind === 'break');
  }

  private appendText(text: string, out: BubblePiece[]): void {
    const visible = collapseLineBreaks(this.filter.push(text));
    this.syncEmotion(out);
    if (visible) {
      this.current += visible;
      out.push({ kind: 'text', text: visible });
    }
  }

  private syncEmotion(out: BubblePiece[]): void {
    const detected = this.filter.detected;
    if (!detected) return;
    // 过滤器识别到标记 = 这条真的写了；沿用上一句的表情不算
    this.bubbleTagSeen = true;
    if (detected === this.bubbleEmotion) return;
    this.bubbleEmotion = detected;
    this.lastEmotion = detected;
    out.push({ kind: 'emotion', emotion: detected });
  }

  private close(out: BubblePiece[]): void {
    /*
     * 情绪过滤器还可能扣着未完成的标签前缀（以 [ 开头的短文本）。
     * 分隔符到来时先 flush，避免这一小段被扣在过滤器里、close 看到 current 为空就丢掉。
     */
    const tail = collapseLineBreaks(this.filter.flush());
    if (tail) {
      this.current += tail;
      out.push({ kind: 'text', text: tail });
    }
    /*
     * 兜底：模型可能把第二个标记写在正文中间（它以为空行＝新气泡）。
     * 过滤器只认气泡开头的标记，剩下的会在 close 这里被清掉，绝不让它露到正文里。
     */
    const text = stripEmotionTags(this.current).trim();
    const emotion = this.bubbleEmotion ?? this.lastEmotion;
    // 只有这条真的写了标记才保留前缀；沿用来的表情不能补进历史
    const raw =
      this.bubbleTagSeen && this.bubbleEmotion
        ? `[[emo:${this.bubbleEmotion}]]${text}`
        : text;
    this.current = '';
    this.bubbleEmotion = undefined;
    this.bubbleTagSeen = false;
    this.filter = new EmotionStreamFilter(this.allowed);
    if (!text) return;
    out.push({ kind: 'break', text, emotion, raw });
    this.closed.push(text);
  }

  /**
   * 找完整分隔符、需要继续等的前缀，或者什么都没有。
   * 只认 `[[bubble]]`（允许中间有空格、大小写不限），其他 `[[...]]` 原样放行。
   */
  private scan(text: string): ScanResult {
    let from = 0;
    for (;;) {
      const start = text.indexOf('[[', from);
      if (start < 0) {
        // 末尾单独一个 '[' 可能是分隔符的开头
        if (text.endsWith('[')) return { kind: 'hold', at: text.length - 1 };
        return { kind: 'none' };
      }

      const close = text.indexOf(']]', start + 2);
      if (close < 0) {
        /*
         * 还没闭合：把从 [[ 开始的尾巴去掉空白后和完整分隔符比。
         * 注意要把 `]` 也算进去 —— `[[bubble]` 只差最后一个括号，必须继续等，
         * 不能因为 inner 里多了一个 ] 就当成普通文本吐出去。
         */
        const tail = text.slice(start).toLowerCase().replace(/\s+/g, '');
        if (tail.length <= PREFIX.length && PREFIX.startsWith(tail)) {
          return { kind: 'hold', at: start };
        }
        from = start + 2;
        continue;
      }

      const inner = text.slice(start + 2, close).trim().toLowerCase();
      if (inner === KEYWORD) {
        return { kind: 'match', at: start, length: close + 2 - start };
      }
      from = close + 2;
    }
  }
}
