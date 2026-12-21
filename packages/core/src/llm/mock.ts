import {
  joinBubbles,
  splitBubbles,
  type ChatMessage,
  type Emotion,
  type LlmChatOptions,
  type LlmChunk,
  type LlmClient,
  type ToolSpec,
} from '@secretaryship/shared';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 离线演示的每一条气泡都带上这句提醒，避免被当成真实模型回复。 */
export const OFFLINE_DEMO_REMINDER = '（这是离线演示模式）';

const EMOTION_HINTS: Array<[RegExp, Emotion]> = [
  [/生气|讨厌|烦|哼|过分|笨蛋|差劲/, 'angry'],
  [/失望|难过|伤心|算了|没救了|唉/, 'disappointed'],
  [/担心|没事吧|小心|注意|身体|熬夜|感冒/, 'worried'],
  [/偷懒|摸鱼|明明|哦～|是吗|才不是|调皮|嘿嘿/, 'teasing'],
  [/那个|呃|有点|不太|不好意思|抱歉/, 'reluctant'],
];

function pickEmotion(text: string): Emotion {
  for (const [pattern, emotion] of EMOTION_HINTS) {
    if (pattern.test(text)) return emotion;
  }
  return 'smile';
}

function chunkify(text: string, size = 3): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

function findTool(tools: ToolSpec[] | undefined, name: string): ToolSpec | undefined {
  return tools?.find((tool) => tool.name === name);
}

/**
 * 离线演示客户端。
 *
 * 用途有两个：
 *  1. 没有配置 API Key 时，界面依然能完整跑通（含工具调用链路）；
 *  2. 作为主程序回路的回归测试替身，不消耗任何额度。
 */
export class MockLlmClient implements LlmClient {
  readonly provider = 'mock';
  readonly model: string;
  readonly label: string;

  constructor(reason?: string) {
    this.model = 'offline-demo';
    this.label = reason ? `离线演示 · ${reason}` : '离线演示模式';
  }

  async *chat(messages: ChatMessage[], options: LlmChatOptions = {}): AsyncGenerator<LlmChunk, void, unknown> {
    const last = messages[messages.length - 1];
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const tools = options.tools;

    // 第二轮：工具结果已回灌 → 用结果组织回答
    if (last && last.role === 'tool') {
      const summary = last.content.length > 120 ? `${last.content.slice(0, 120)}…` : last.content;
      yield* this.stream(`收到了，${summary}`, 'smile');
      return;
    }

    const timeTool = findTool(tools, 'get_time');
    const weatherTool = findTool(tools, 'get_weather');
    const newsTool = findTool(tools, 'get_news');

    if (timeTool && /几点|时间|日期|星期|今天/.test(lastUser)) {
      yield* this.emitToolCall(0, timeTool.name, {});
      return;
    }
    if (weatherTool && /天气|气温|下雨|温度/.test(lastUser)) {
      yield* this.emitToolCall(0, weatherTool.name, { city: '北京' });
      return;
    }
    if (newsTool && /新闻|资讯|发生什么|热点/.test(lastUser)) {
      yield* this.emitToolCall(0, newsTool.name, {});
      return;
    }
    if (!this.knows(lastUser)) {
      yield* this.stream('（当前是离线演示模式，配置 LLM_API_KEY 后我就能真正聊天了）', 'reluctant');
      return;
    }

    yield* this.stream(this.reply(lastUser), pickEmotion(lastUser));
  }

  private knows(text: string): boolean {
    return /你好|在吗|雪见|名字|介绍|是谁|谢谢|再见|晚安|早上好|晚上好|吃什么|无聊|陪我/.test(text);
  }

  private reply(text: string): string {
    if (/你好|在吗|早上好|晚上好/.test(text)) return '提督，我在的。[[bubble]]今天也请多指教～';
    if (/名字|介绍|是谁/.test(text)) return '我是雪见，提督的秘书舰。[[bubble]]虽然只是驱逐舰，可靠这一点我还是有自信的。';
    if (/谢谢/.test(text)) return '不、不用谢啦……[[bubble]]能帮上提督就好。';
    if (/再见|晚安/.test(text)) return '晚安，提督。[[bubble]]记得早点休息，我会守着这里的。';
    if (/吃什么/.test(text)) return '提督又没好好吃饭吧？[[bubble]]厨房还有味增汤，我去热一下。';
    if (/无聊|陪我/.test(text)) return '那就陪提督说说话吧。[[bubble]]今天想聊点什么呢？';
    return `提督说的「${text.slice(0, 20)}」，我记下了。`;
  }

  private async *emitToolCall(index: number, name: string, args: Record<string, unknown>): AsyncGenerator<LlmChunk, void, unknown> {
    await sleep(120);
    yield { toolCallDelta: { index, id: `call_${Date.now().toString(36)}`, name } };
    const argsText = JSON.stringify(args);
    for (const piece of chunkify(argsText, 6)) {
      await sleep(10);
      yield { toolCallDelta: { index, argumentsText: piece } };
    }
    yield { finishReason: 'tool_calls' };
  }

  private async *stream(text: string, emotion: Emotion): AsyncGenerator<LlmChunk, void, unknown> {
    await sleep(150);
    // 提醒以气泡为单位追加，保证一条回复里的每一句演示台词都带有标记。
    const marked = joinBubbles(splitBubbles(text).map((bubble) => `${bubble}${OFFLINE_DEMO_REMINDER}`));
    for (const piece of chunkify(`[[emo:${emotion}]]${marked}`)) {
      await sleep(28);
      yield { text: piece };
    }
    yield { finishReason: 'stop' };
  }
}
