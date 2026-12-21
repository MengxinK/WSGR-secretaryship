import { resolveEmotion, type EmotionOption } from '@secretaryship/shared';

/** 允许在标记内部出现的字符（中英文情绪名 + 分隔符） */
const TAG_BODY = '[a-zA-Z0-9_\\-\\u4e00-\\u9fa5]';
const COMPLETE_TAG = new RegExp(`^\\s*\\[\\[\\s*emo\\s*[:：]\\s*(${TAG_BODY}+)\\s*\\]\\]`, 'i');
/** 判断「当前缓冲还可能是一个未完成的标记前缀」（必须有开头的 [，普通短文本立即放行） */
const PREFIX_TAG = new RegExp(
  `^\\s*\\[{1,2}\\s*e?m?o?\\s*[:：]?\\s*${TAG_BODY}*\\]{0,2}$`,
  'i',
);

const MAX_HOLD = 48;
const WHITESPACE_ONLY = /^\s*$/;

/**
 * 流式情绪标记过滤器。
 *
 * 模型输出形如 `[[emo:teasing]]又在偷懒吧？`，
 * 本类在 token 流中把标记剥掉，只把正文交给对话框；
 * 同时尽早识别出情绪，让立绘不用等整句生成完就能切换。
 *
 * 表情的合法值来自「当前角色声明的表情集」——每个角色可以是不同的一套。
 */
export class EmotionStreamFilter {
  private buffer = '';
  private done = false;
  private emotion: string | undefined;

  constructor(private readonly allowed: EmotionOption[] = []) {}

  /** 喂入一段增量文本，返回「可以立刻显示」的正文 */
  push(delta: string): string {
    if (this.done) return delta;
    this.buffer += delta;

    const matched = COMPLETE_TAG.exec(this.buffer);
    if (matched) {
      this.emotion = resolveEmotion(matched[1], this.allowed);
      this.done = true;
      const rest = this.buffer.slice(matched[0].length);
      this.buffer = '';
      return rest;
    }

    // 还可能是个未完成的标记 → 先扣着不显示
    // （纯空白也要扣：回复可能以换行/空格开头，紧接着才是 [[emo:]]）
    if (this.buffer.length <= MAX_HOLD && (WHITESPACE_ONLY.test(this.buffer) || PREFIX_TAG.test(this.buffer))) {
      return '';
    }

    // 确定不是标记 → 全部吐出
    this.done = true;
    const out = this.buffer;
    this.buffer = '';
    return out;
  }

  /** 流结束时调用，吐出剩余缓冲 */
  flush(): string {
    this.done = true;
    const out = this.buffer;
    this.buffer = '';
    return out;
  }

  /** 已识别的情绪（可能为 undefined） */
  get detected(): string | undefined {
    return this.emotion;
  }
}
