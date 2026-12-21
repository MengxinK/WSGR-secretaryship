import type {
  ChatMessage,
  Emotion,
  EmotionOption,
  EventBus,
  LlmClient,
  Logger,
  PersonaView,
  SpeakRequest,
  SpeakResult,
  Storage,
  ToolCall,
  ToolSpec,
} from '@secretaryship/shared';
import type { AppConfig } from './config';
import { BubbleStreamAssembler, type BubblePiece } from './bubble';
import { BubblePacer } from './bubble-pacer';
import { buildSystemPrompt, formatNow, formatSinceLastTurn, formatGapFollowUp } from './persona';
import type { PersonaRegistry } from './personas';
import type { PreferencesStore } from './preferences';
import type { ModuleRegistry } from './registry';
import type { PersonaSwitcher } from './settings/persona-switch';
import {
  detectSwitchCandidate,
  isPronounSwitchRequest,
  personasMentioned,
} from './settings/persona-switch';
import { baseEmotionOptions, joinBubbles, optionsFromPersona, splitBubbles } from '@secretaryship/shared';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DEFAULT_SESSION_ID = 'main';
const MAX_TOOL_ROUNDS = 4;
const LLM_TIMEOUT_MS = 120_000;

/** 上下文预算：prompt 达到预算的 80% 就触发压缩 */
const COMPACT_TRIGGER_RATIO = 0.8;
/** 一次压掉 history 的约 50% */
const COMPACT_TARGET_RATIO = 0.5;
/** 压缩后至少保留最近 8 轮（按 user 消息数） */
const COMPACT_MIN_TURNS = 8;
/** 估算 prompt 的固定开销：人设 + 工具定义 + 本轮上下文块，约 6K */
const PROMPT_OVERHEAD_TOKENS = 6000;
/** 字符 → token 的粗略比例；只用于请求前兜底，真实值以 usage 为准 */
const TOKENS_PER_CHAR = 0.7;

/** 95% 硬上限：超过就先强制裁剪，不再等摘要 */
const COMPACT_HARD_RATIO = 0.95;
/**
 * 会话摘要的目标上限（token）。
 *
 * 不能按「正文 600~800 字」直接折算：推理模型（如 deepseek-flash）会先把输出预算花在
 * reasoning 上，1000 时实测出现过「推理占满、正文为空」和「651 字截断」。给到 4096，
 * 正常摘要仍在千字以内停住，只有个别推理偏长的调用才会用到余量。
 */
const SUMMARY_MAX_TOKENS = 4096;
/** 摘要调用的超时；失败就保留原历史，下一轮再试 */
const SUMMARY_TIMEOUT_MS = 90_000;
/** 摘要失败后的重试间隔 */
const SUMMARY_COOLDOWN_MS = 30_000;
/** 连续失败后的降级冷却：期间只裁剪，不再尝试摘要 */
const SUMMARY_FAILURE_COOLDOWN_MS = 10 * 60_000;
const SUMMARY_FAILURE_LIMIT = 2;
/** 异常数据保险：历史条数硬上限 */
const MAX_HISTORY_MESSAGES = 4000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------ 图片 ------------------------------ */
/* 先只支持单图；前端会压到 1280px 以内，这里再兜一层格式/体积校验。 */
const MAX_IMAGES = 1;
const MAX_IMAGE_DATA_URL_CHARS = 4_000_000;
const IMAGE_DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i;
/** 图片描述是给记忆用的，必须客观；超时也放行，记忆会退回占位文本。 */
const CAPTION_TIMEOUT_MS = 8_000;

const CAPTION_SYSTEM = [
  '你是一个客观的图片描述助手。',
  '只描述图片里能直接看到的事实：主体、数量、动作、场景、显著颜色、图片里的文字。',
  '不要角色扮演，不要猜测用户身份或关系，不要评价，不要输出 Markdown。',
  '用中文，200 字以内。',
].join('\n');

/** 会话摘要：旧摘要 + 本次被压缩的对话 → 新摘要 */
function summarySystem(userTitle: string): string {
  return [
    '你是一个剧情摘要助手。把「旧摘要」和「本次被压缩的对话」合并成一段新的会话摘要，只输出摘要正文。',
    '规则：',
    '- 只写对话里出现过的事，不编造、不推测；',
    '- 第三人称客观叙述，不要用角色的口吻说话；',
    `- 称呼对方为「${userTitle}」，不要写「用户」；旧摘要里的「用户」也要改成「${userTitle}」；`,
    '- 结构：【最近】这次被压缩的对话，占一半以上；【较早】旧摘要里仍然重要的部分；【未完成】承诺、约定、还没接上的事；',
    '- 保留关系变化、承诺、称呼、情绪转折；过滤寒暄和一次性问答；',
    '- 带上时间词（昨天、周三、上周），不要写具体日期；',
    '- 总长 600~800 字。',
  ].join('\n');
}

/** 只接受 data URL；非法/超大的直接丢掉（前端应已压缩） */
function normalizeImages(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (value): value is string =>
        typeof value === 'string' &&
        value.length <= MAX_IMAGE_DATA_URL_CHARS &&
        IMAGE_DATA_URL_RE.test(value),
    )
    .slice(0, MAX_IMAGES);
}

/** 用同一个视觉模型生成客观描述，供记忆模块使用 */
async function describeImages(client: LlmClient, images: string[], turnId?: string): Promise<string> {
  if (images.length === 0 || client.provider === 'mock') return '';
  const messages: ChatMessage[] = [
    { role: 'system', content: CAPTION_SYSTEM },
    { role: 'user', content: '请客观描述这张图片。', images },
  ];
  let text = '';
  for await (const chunk of client.chat(messages, {
    temperature: 0.2,
    /*
     * 200 字描述本身只要 ~150 token；但推理模型会先花 reasoning，300 实测会被吃满、
     * 正文为空（2026-12-06 image-cache-test）。给到 2000，正常描述仍在几百 token 停住。
     */
    maxTokens: 2000,
    trace: { tag: 'caption', meta: { turnId } },
  })) {
    if (chunk.text) text += chunk.text;
  }
  return text.trim().slice(0, 600);
}

/** 等描述，但绝不因为图片描述把整轮回复卡死 */
function waitForCaption(promise: Promise<string>, ms: number): Promise<string> {
  return Promise.race([
    promise,
    new Promise<string>((resolve) => setTimeout(() => resolve(''), ms)),
  ]);
}

/**
 * 进模型前把「旧图片」换成文字说明：
 *  - 当前这一轮保留原图（模型要真的看）；
 *  - 更早的历史不重发 base64（省 token，也避免上下文爆炸），只给描述/占位。
 */
function stripOldImages(history: ChatMessage[], currentUser: ChatMessage): ChatMessage[] {
  return history.map((message) => {
    if (message === currentUser || !message.images?.length) return message;
    const note = message.imageCaption
      ? `[对方之前发过一张图片，客观描述：${message.imageCaption}]`
      : '[对方之前发过一张图片]';
    return {
      ...message,
      images: undefined,
      content: message.content ? `${message.content}\n${note}` : note,
    };
  });
}

/**
 * 把「tool 消息」与「带 tool_calls 的 assistant」重新配对，丢掉配不上的残片。
 *
 * 为什么必须有这一层：把历史当环形窗口截断时（historyWindow），边界完全可能落在
 * assistant(tool_calls) 与它的 tool 返回之间。剩下的那条 tool 消息没有前因，
 * 接口会直接 400（"Messages with role 'tool' must be a response to a preceding
 * message with 'tool_calls'"），而且**之后每一轮都会失败**——实测踩过一次，
 * 整个会话就这样废掉了。同理，被打断的半组 tool_calls 也会让接口报
 * "must be followed by tool messages"。
 *
 * 两种残片都在这里清掉：孤儿 tool 消息、以及没等到（全部）回复的 tool_calls。
 * 丢掉一轮工具往返，代价远小于"这个角色再也说不了话"。
 */
export function sanitizeToolHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  /** 正在等回复的那组 tool_calls（索引指向 out 里那条 assistant） */
  let pending: { ids: Set<string>; index: number } | null = null;

  const dropPending = (): void => {
    if (!pending) return;
    // 连同它的半截结果一起丢掉
    out.splice(pending.index, out.length - pending.index);
    pending = null;
  };

  for (const message of messages) {
    if (message.role === 'tool') {
      // 配不上任何一个待回复的 id → 孤儿，丢
      if (!pending || !message.tool_call_id || !pending.ids.has(message.tool_call_id)) continue;
      out.push(message);
      pending.ids.delete(message.tool_call_id);
      if (pending.ids.size === 0) pending = null;
      continue;
    }

    if (message.role === 'assistant') {
      // 上一条 assistant 的 tool_calls 还没等到完整回复，就来了新的 assistant
      if (pending) dropPending();
      out.push(message);
      const calls = message.tool_calls ?? [];
      if (calls.length > 0) {
        pending = { ids: new Set(calls.map((call) => call.id)), index: out.length - 1 };
      }
      continue;
    }

    // user / system：出现时说明上一组 tool_calls 已经断了
    if (pending) dropPending();
    out.push(message);
  }

  if (pending) dropPending();
  return out;
}

/** 估算一条消息占多少字符：只算正文和工具参数，不把 JSON 结构算进去 */
function messageChars(message: ChatMessage): number {
  let chars = typeof message.content === 'string' ? message.content.length : 0;
  for (const call of message.tool_calls ?? []) {
    chars += call.function.name.length + call.function.arguments.length;
  }
  if (message.tool_call_id) chars += 24;
  return chars;
}

/**
 * 批量压缩历史。
 *
 * 不逐条滑动（slice(-window)）：逐条会让整个前缀每轮位移，prompt cache 从第 2 条起就断。
 * 这里一次丢掉约一半，裁点落在 user 消息上：既保证下一轮是一轮的开头，
 * 也避免切开 assistant(tool_calls) 与它的 tool 返回。
 */
export function compactHistory(messages: ChatMessage[]): {
  kept: ChatMessage[];
  dropped: number;
  cut: number;
  droppedMessages: ChatMessage[];
} {
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') userIndices.push(i);
  }
  // 轮次太少就不动：宁可暂时超一点，也不要把整段对话切碎
  if (userIndices.length <= COMPACT_MIN_TURNS) {
    return { kept: messages, dropped: 0, cut: 0, droppedMessages: [] };
  }

  /*
   * before[i] = 第 i 条 user 之前已经有多少字符。
   * 选最接近 50% 字符量的 user 边界，同时保证裁完还剩下至少 COMPACT_MIN_TURNS 轮。
   */
  const before: number[] = [];
  let total = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i] as ChatMessage;
    if (message.role === 'user') before.push(total);
    total += messageChars(message);
  }
  const target = total * COMPACT_TARGET_RATIO;
  const maxCutUser = userIndices.length - COMPACT_MIN_TURNS;
  let cutUser = 0;
  for (let i = 1; i <= maxCutUser; i += 1) {
    if ((before[i] ?? total) <= target) cutUser = i;
    else break;
  }
  // 第一条就超过一半（通常是超长粘贴）：至少裁掉第一轮
  if (cutUser === 0) cutUser = Math.min(1, maxCutUser);
  const cut = userIndices[cutUser];
  if (cut === undefined || cut <= 0) {
    return { kept: messages, dropped: 0, cut: 0, droppedMessages: [] };
  }

  const kept = sanitizeToolHistory(messages.slice(cut));
  return {
    kept,
    dropped: messages.length - kept.length,
    cut,
    droppedMessages: messages.slice(0, cut),
  };
}

export interface SessionRecord {
  /** 上一次请求的 prompt token（服务商返回；没有 usage 时是估算值） */
  lastPromptTokens?: number;
  /** 上一次请求里缓存命中的 token（服务商支持时才有） */
  lastCacheHitTokens?: number;
  /** lastPromptTokens 是否来自服务商 usage（false = 字符估算） */
  lastPromptExact?: boolean;
  /** 被压缩掉的部分的会话摘要；固定注入在 system 之后 */
  summary?: string;
  summaryUpdatedAt?: number;
  id: string;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface OrchestratorDeps {
  bus: EventBus;
  log: Logger;
  llm: LlmClient;
  registry: ModuleRegistry;
  storage: Storage;
  config: AppConfig;
  personas: PersonaRegistry;
  preferences: PreferencesStore;
  /** 当前角色切换（可选：只跑部分模块的调试形态也能用） */
  switcher?: PersonaSwitcher;
}

/**
 * 组装最终发给模型的消息。
 *
 * 关键：**稳定内容在前，易变内容在后**。
 * system（人设/工具）与历史是稳定前缀，可以命中服务商的 prompt 缓存；
 * 每轮都变的上下文块（记忆、当前时间）插在最后一条 user 消息之前，
 * 这样只有末尾一小段按未命中计费。
 */
function withContextBlock(
  system: string,
  history: ChatMessage[],
  contextBlock: string,
  summary?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: system }];
  if (summary) messages.push({ role: 'system', content: `【此前对话摘要】
${summary}` });
  messages.push(...history);
  if (!contextBlock) return messages;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && message.role === 'user') {
      messages.splice(i, 0, { role: 'system', content: contextBlock });
      break;
    }
  }
  return messages;
}

function mergeToolCallDelta(target: ToolCall[], delta: NonNullable<import('@secretaryship/shared').LlmChunk['toolCallDelta']>): void {
  const existing = target[delta.index] ?? { id: '', name: '', argumentsText: '' };
  if (delta.id) existing.id = delta.id;
  if (delta.name) existing.name = (existing.name ?? '') + delta.name;
  if (delta.argumentsText) existing.argumentsText += delta.argumentsText;
  target[delta.index] = existing;
}

function parseArgs(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return { __raw: trimmed };
  }
}

function safeSessionId(id: string | undefined): string {
  return id && SESSION_ID_RE.test(id) ? id : DEFAULT_SESSION_ID;
}

/**
 * 最近 8 个用户回合内的「话题角色」。
 *
 * 只看 user 消息里点名的角色：连续用「她」不会刷新，也不会改变焦点；
 * 超过 8 个用户回合没有出现名字就作废。最近一句同时点了两个人 → 不猜。
 */
export function findFocus(
  history: ChatMessage[],
  personas: PersonaView[],
  currentId: string,
): { id: string; name: string } | undefined {
  let turns = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (!message || message.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content : '';
    const mentioned = personasMentioned(text, personas, currentId);
    if (mentioned.length > 1) return undefined;
    if (mentioned.length === 1) {
      const only = mentioned[0];
      return only && turns <= 8 ? { id: only.id, name: only.name } : undefined;
    }
    turns += 1;
    if (turns > 8) return undefined;
  }
  return undefined;
}

/**
 * 对话编排：用户输入 → 上下文组装 → LLM 流式 → 情绪剥离 → 工具调用 → 回灌再生成。
 * 模块只通过 ModuleRegistry 参与，编排层不感知任何模块实现。
 */
export class Orchestrator {
  private readonly busy = new Set<string>();
  /** 正在后台生成摘要的会话（key → 本次任务 token） */
  private readonly summaryJobs = new Map<string, number>();
  /** 摘要已准备好、等下一轮 saveHistory 原子套用的会话 */
  private readonly pendingSummary = new Map<string, { cut: number; summary: string }>();
  /** 摘要连续失败与冷却 */
  private readonly summaryFailures = new Map<string, { count: number; nextAt: number }>();
  /** 间隔提示后的第二轮补提示（会话 key → 过期时间） */
  private readonly gapFollowUps = new Map<string, number>();
  private summarySeq = 0;
  /** 会话文件写入队列：turn 保存、手动摘要、重置都串行化 */
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  private promptCache?: { personaId: string; text: string };
  private currentLlm: LlmClient;

  constructor(private readonly deps: OrchestratorDeps) {
    this.currentLlm = deps.llm;
  }

  get llm(): LlmClient {
    return this.currentLlm;
  }

  /** 运行中热切换大模型（设置面板保存后调用），已连接的会话立即生效 */
  setLlm(client: LlmClient): void {
    this.currentLlm = client;
    this.deps.log.info(`大模型已切换为 ${client.label}`);
  }

  private sessionKeyFor(personaId: string, sessionId: string): string {
    return `${personaId || 'default'}__${safeSessionId(sessionId)}`;
  }

  /**
   * 摘要里怎么称呼对方：读人格的 `userTitle`（提督大人 / 长官 / 司令官…），没写就用「提督」。
   * 会话键是 `${personaId}__${sessionId}`，人格 id 不含「__」，所以取前半段即可。
   */
  private userTitleFor(sessionKey: string): string {
    const personaId = sessionKey.split('__')[0] ?? '';
    const view = this.deps.personas.list().find((item) => item.id === personaId);
    return view?.userTitle?.trim() || '提督';
  }

  /**
   * 每个角色一套独立会话：切换人格就换一段对话历史，
   * 不会出现"白雪聊到一半突然变成另一个人接着上文"的错乱。
   *
   * 注意：这是"当前"人格的键。一轮对话进行中必须用开头算好的键
   * （见 handleUserMessage 里的 historyKey），否则生成到一半切换人格，
   * 会把这一轮写进另一个角色的会话文件里。
   */
  private sessionKey(sessionId: string): string {
    const personaId = this.deps.personas.activeId() || 'default';
    return this.sessionKeyFor(personaId, sessionId);
  }

  /** 当前角色可用的表情（角色没声明时回落到基础 6 个）；系统表情不算「可用」 */
  private emotionOptionsFor(personaId: string): EmotionOption[] {
    const view =
      this.deps.personas.list().find((item) => item.id === personaId) ?? this.deps.personas.active();
    const declared = optionsFromPersona(
      // 系统表情（如「搜索中」）只给界面过渡用：不进提示词、也不许模型拿它当语气
      (view?.emotions ?? []).filter((item) => !item.system),
    ).filter((item) => item.key);
    return declared.length > 0 ? declared : baseEmotionOptions();
  }

  /**
   * 组装 system prompt。
   * personaId 由调用方在「一轮开始时」确定并传进来 —— 不能在这里读 active()，
   * 否则生成过程中切换人格会让本轮提示词跟着变。
   */
  private async systemPrompt(tools: ToolSpec[], personaId: string): Promise<string> {
    const view = this.deps.personas.list().find((item) => item.id === personaId) ?? this.deps.personas.active();
    if (!this.promptCache || this.promptCache.personaId !== personaId) {
      this.promptCache = { personaId, text: await this.deps.personas.loadPrompt(personaId) };
    }
    return buildSystemPrompt(this.promptCache.text, {
      characterName: view?.name ?? '助手',
      tools,
      emotions: this.emotionOptionsFor(personaId),
      medium: view?.medium ?? 'screen',
      defaultEmotion: view?.defaultEmotion,
    });
  }

  /** 人设改动或切换人格后调用，下次对话重新读取 persona.md */
  invalidatePersona(): void {
    this.promptCache = undefined;
  }

  async getHistory(sessionId = DEFAULT_SESSION_ID): Promise<ChatMessage[]> {
    return this.readHistory(this.sessionKey(sessionId));
  }

  /** 设置面板的上下文用量：最后一次请求的实际/估算 prompt 大小 */
  async contextStatus(sessionId = DEFAULT_SESSION_ID): Promise<{
    usedTokens?: number;
    budget: number;
    exact: boolean;
    cacheHitTokens?: number;
    messageCount: number;
    summaryUpdatedAt?: number;
    pending: boolean;
    updatedAt: number;
  }> {
    const key = this.sessionKey(sessionId);
    const record = await this.readRecord(key);
    return {
      usedTokens: record.lastPromptTokens,
      budget: this.deps.preferences.current().historyTokenBudget,
      exact: record.lastPromptExact === true,
      cacheHitTokens: record.lastCacheHitTokens,
      messageCount: record.messages.length,
      summaryUpdatedAt: record.summaryUpdatedAt,
      pending: this.pendingSummary.has(key) || this.summaryJobs.has(key),
      updatedAt: record.updatedAt,
    };
  }

  async getSummary(sessionId = DEFAULT_SESSION_ID): Promise<{ summary?: string; summaryUpdatedAt?: number }> {
    const record = await this.readRecord(this.sessionKey(sessionId));
    return { summary: record.summary, summaryUpdatedAt: record.summaryUpdatedAt };
  }

  /**
   * 手动修改会话摘要。
   * 手动编辑优先：取消在途/待套用的自动摘要；下一次请求会付一次全量 prefill（摘要位置变了）。
   */
  async setSummary(summary: string, sessionId = DEFAULT_SESSION_ID): Promise<void> {
    const key = this.sessionKey(sessionId);
    this.cancelSummary(key);
    await this.withSessionWrite(key, async () => {
      const record = await this.readRecord(key);
      const next = summary.trim().slice(0, 4000);
      record.summary = next || undefined;
      record.summaryUpdatedAt = next ? Date.now() : undefined;
      record.updatedAt = Date.now();
      record.lastPromptTokens = this.estimatePromptTokens(record.messages, record.summary);
      record.lastCacheHitTokens = undefined;
      record.lastPromptExact = false;
      await this.deps.storage.writeJson(`sessions/${key}`, record);
    });
  }

  private async readRecord(key: string): Promise<SessionRecord> {
    const record = await this.deps.storage.readJson<SessionRecord>(`sessions/${key}`, {
      id: key,
      updatedAt: 0,
      messages: [],
    });
    // 读入就消毒：老版本截断留下的孤儿 tool 消息在这条路径上被清掉，会话能自愈
    return { ...record, messages: sanitizeToolHistory(record.messages ?? []) };
  }

  private async readHistory(key: string): Promise<ChatMessage[]> {
    return (await this.readRecord(key)).messages;
  }

  /** 请求前兜底：字符估算；有上一次的 usage 时不用它 */
  private estimatePromptTokens(messages: ChatMessage[], summary?: string): number {
    let chars = summary ? summary.length + 10 : 0;
    for (const message of messages) chars += messageChars(message);
    return PROMPT_OVERHEAD_TOKENS + Math.ceil(chars * TOKENS_PER_CHAR);
  }

  /** 本地单槽 / 离线演示：后台摘要会和主对话抢 slot，直接裁剪更稳 */
  private summaryUnavailable(): boolean {
    return this.currentLlm.isLocal === true || this.currentLlm.provider === 'mock';
  }

  private emitTruncated(sessionId: string, dropped: number, kept: number): void {
    this.deps.bus.emit({ type: 'history.truncated', sessionId, dropped, kept, at: Date.now() });
  }

  private cancelSummary(key: string): void {
    // 删除后，在途任务的 token 对不上，结果会被丢弃
    this.summaryJobs.delete(key);
    this.pendingSummary.delete(key);
  }

  /**
   * 请求前预压缩：只在估算/上次 usage 已经越过 80% 时动手。
   *  - 80~95% + 云端：只启动后台摘要，历史先不动；
   *  - 95% 以上或本地单槽：直接批量裁剪，避免请求溢出。
   */
  private async prepareHistory(record: SessionRecord, sessionId: string, key: string): Promise<ChatMessage[]> {
    /*
     * 先把「已经生成好、只等下一轮套用」的摘要落地。
     *
     * 以前这里先判断 95% 再 cancelSummary，会把 pending 摘要一起删掉；
     * 现在套用并写盘后再继续，硬裁省的只是「来不及生成」，不会丢已生成的。
     */
    const pending = this.pendingSummary.get(key);
    if (pending && pending.cut > 0 && pending.cut < record.messages.length) {
      this.pendingSummary.delete(key);
      const kept = sanitizeToolHistory(record.messages.slice(pending.cut));
      const dropped = record.messages.length - kept.length;
      record.messages = kept;
      record.summary = pending.summary;
      record.summaryUpdatedAt = Date.now();
      record.updatedAt = Date.now();
      record.lastPromptTokens = this.estimatePromptTokens(kept, record.summary);
      record.lastPromptExact = false;
      record.lastCacheHitTokens = undefined;
      // saveHistory 会重新读 latest，这里不写盘的话这次套用会丢
      await this.withSessionWrite(key, () =>
        this.deps.storage.writeJson(`sessions/${key}`, record),
      );
      this.emitTruncated(sessionId, dropped, kept.length);
      this.deps.log.info(`上下文预算：预压缩前套用会话摘要，压缩 ${dropped} 条，保留 ${kept.length} 条`);
    }

    const budget = this.deps.preferences.current().historyTokenBudget;
    const estimate = record.lastPromptTokens ?? this.estimatePromptTokens(record.messages, record.summary);
    if (estimate < budget * COMPACT_TRIGGER_RATIO) return record.messages;

    if (
      estimate >= budget * COMPACT_HARD_RATIO ||
      this.summaryUnavailable() ||
      record.messages.length > MAX_HISTORY_MESSAGES
    ) {
      this.cancelSummary(key);
      const { kept, dropped } = compactHistory(record.messages);
      if (dropped > 0) {
        this.emitTruncated(sessionId, dropped, kept.length);
        this.deps.log.info(
          `上下文预算：约 ${estimate} / ${budget} token，请求前压缩 ${dropped} 条，保留 ${kept.length} 条`,
        );
      }
      return kept;
    }

    // 云端：历史先不动，摘要准备好了再在 saveHistory 里一次换上
    if (this.startSummary(key, sessionId, record.messages, record.summary)) {
      return record.messages;
    }
    // 连续失败/冷却中：不等摘要，直接裁剪
    const { kept, dropped } = compactHistory(record.messages);
    if (dropped > 0) {
      this.emitTruncated(sessionId, dropped, kept.length);
      this.deps.log.info(
        `上下文预算：约 ${estimate} / ${budget} token，摘要不可用，压缩 ${dropped} 条，保留 ${kept.length} 条`,
      );
    }
    return kept;
  }

  /**
   * 生成/合并会话摘要，放到 pendingSummary 等下一轮原子应用。
   * 返回 false = 当前不适合做摘要（本地/离线/连续失败），调用方直接裁剪。
   */
  private startSummary(
    key: string,
    sessionId: string,
    messages: ChatMessage[],
    summary?: string,
  ): boolean {
    if (this.summaryUnavailable()) return false;
    if (this.summaryJobs.has(key) || this.pendingSummary.has(key)) return true;

    const failures = this.summaryFailures.get(key);
    if (failures) {
      if (failures.nextAt > Date.now()) return false;
      if (failures.count >= SUMMARY_FAILURE_LIMIT) this.summaryFailures.delete(key);
    }

    const cutInfo = compactHistory(messages);
    if (cutInfo.dropped === 0) return true;

    const token = ++this.summarySeq;
    this.summaryJobs.set(key, token);
    const client = this.currentLlm;
    void (async () => {
      try {
        const next = await this.summarize(
          client,
          sessionId,
          summary,
          cutInfo.droppedMessages,
          cutInfo.cut,
          this.userTitleFor(key),
        );
        if (this.summaryJobs.get(key) !== token) return;
        this.pendingSummary.set(key, { cut: cutInfo.cut, summary: next });
        this.summaryFailures.delete(key);
        this.deps.log.info(`会话摘要已准备好：${next.length} 字，等待下一轮套用（${sessionId}）`);
      } catch (err) {
        if (this.summaryJobs.get(key) !== token) return;
        const count = (this.summaryFailures.get(key)?.count ?? 0) + 1;
        const cooldown = count >= SUMMARY_FAILURE_LIMIT ? SUMMARY_FAILURE_COOLDOWN_MS : SUMMARY_COOLDOWN_MS;
        this.summaryFailures.set(key, { count, nextAt: Date.now() + cooldown });
        this.deps.log.warn(`会话摘要生成失败（${count} 次），暂时只裁剪`, err);
      } finally {
        if (this.summaryJobs.get(key) === token) this.summaryJobs.delete(key);
      }
    })();
    return true;
  }

  private async summarize(
    client: LlmClient,
    sessionId: string,
    oldSummary: string | undefined,
    dropped: ChatMessage[],
    cut: number,
    userTitle: string,
  ): Promise<string> {
    const transcript = dropped
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => {
        const text = splitBubbles(typeof message.content === 'string' ? message.content : '').join(' ');
        return text ? `${message.role === 'user' ? userTitle : '角色'}：${text}` : '';
      })
      .filter(Boolean)
      .join('\n');
    if (!transcript) throw new Error('被压缩的对话没有可摘要的正文');

    const user = [
      `【现在时间】${formatNow(new Date())}`,
      '',
      '【旧摘要】',
      oldSummary?.trim() || '（无）',
      '',
      '【本次被压缩的对话】',
      transcript,
      '',
      '请输出合并后的新摘要。',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUMMARY_TIMEOUT_MS);
    let text = '';
    try {
      for await (const chunk of client.chat(
        [
          { role: 'system', content: summarySystem(userTitle) },
          { role: 'user', content: user },
        ],
        {
          temperature: 0.2,
          maxTokens: SUMMARY_MAX_TOKENS,
          signal: controller.signal,
          trace: { tag: 'summary', meta: { sessionId, cut } },
        },
      )) {
        if (chunk.text) text += chunk.text;
      }
    } finally {
      clearTimeout(timer);
    }
    const out = text.trim();
    if (!out) throw new Error('摘要为空');
    return out;
  }

  async resetSession(sessionId = DEFAULT_SESSION_ID): Promise<void> {
    const key = this.sessionKey(sessionId);
    this.cancelSummary(key);
    this.summaryFailures.delete(key);
    await this.withSessionWrite(key, async () => {
      await this.deps.storage.remove(`sessions/${key}`);
    });
    this.deps.log.info(`会话 ${key} 已清空`);
  }

  private withSessionWrite<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.writeQueues.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.writeQueues.set(key, next.catch(() => undefined));
    return next;
  }

  private saveHistory(
    key: string,
    sessionId: string,
    messages: ChatMessage[],
    promptTokens?: number,
    cacheHitTokens?: number,
  ): Promise<void> {
    return this.withSessionWrite(key, async () => {
    const budget = this.deps.preferences.current().historyTokenBudget;
    const latest = await this.readRecord(key);
    let summary = latest.summary;
    let summaryUpdatedAt = latest.summaryUpdatedAt;
    const used = promptTokens ?? this.estimatePromptTokens(messages, summary);
    let kept = messages;
    let dropped = 0;

    const pending = this.pendingSummary.get(key);
    if (pending) {
      this.pendingSummary.delete(key);
      if (pending.cut > 0 && pending.cut < messages.length) {
        kept = sanitizeToolHistory(messages.slice(pending.cut));
        dropped = messages.length - kept.length;
        summary = pending.summary;
        summaryUpdatedAt = Date.now();
        this.emitTruncated(sessionId, dropped, kept.length);
        this.deps.log.info(
          `上下文预算：套用会话摘要，压缩 ${dropped} 条，保留 ${kept.length} 条`,
        );
      }
    } else if (used >= budget * COMPACT_HARD_RATIO || messages.length > MAX_HISTORY_MESSAGES) {
      // 95% 硬上限：摘要还没好也不能再拖，先裁
      this.cancelSummary(key);
      const compacted = compactHistory(messages);
      kept = compacted.kept;
      dropped = compacted.dropped;
      if (dropped > 0) {
        this.emitTruncated(sessionId, dropped, kept.length);
        this.deps.log.info(
          `上下文预算：${promptTokens ?? '估算'} / ${budget} token，硬上限压缩 ${dropped} 条，保留 ${kept.length} 条`,
        );
      }
    } else if (used >= budget * COMPACT_TRIGGER_RATIO) {
      const started = this.startSummary(key, sessionId, messages, summary);
      if (!started) {
        // 本地/离线/连续失败：不等摘要，直接批量裁剪
        const compacted = compactHistory(messages);
        kept = compacted.kept;
        dropped = compacted.dropped;
        if (dropped > 0) {
          this.emitTruncated(sessionId, dropped, kept.length);
          this.deps.log.info(
            `上下文预算：${promptTokens ?? '估算'} / ${budget} token，压缩 ${dropped} 条，保留 ${kept.length} 条`,
          );
        }
      }
    }

    const record: SessionRecord = {
      id: key,
      updatedAt: Date.now(),
      // 消毒可能切开 tool_calls 与它的返回，compactHistory 内部已处理
      messages: dropped > 0 ? kept : sanitizeToolHistory(kept),
      // 压缩后 prompt 会变小，先记估算值；下一轮真实 usage 会覆盖
      lastPromptTokens: dropped > 0 ? this.estimatePromptTokens(kept, summary) : used,
      lastCacheHitTokens: dropped > 0 ? undefined : cacheHitTokens,
      lastPromptExact: dropped > 0 ? false : promptTokens !== undefined,
      summary,
      summaryUpdatedAt,
    };
    await this.deps.storage.writeJson(`sessions/${key}`, record);
    });
  }

  isBusy(sessionId = DEFAULT_SESSION_ID): boolean {
    if (this.deps.switcher?.isSwitching()) return true;
    return this.busy.has(this.sessionKey(sessionId));
  }

  async handleUserMessage(
    rawSessionId: string | undefined,
    rawText: string,
    rawImages?: unknown,
  ): Promise<void> {
    const sessionId = safeSessionId(rawSessionId);

    // 切换中不接受新消息：前端会禁用输入，这里再拦一次，防止别的客户端 / 脚本插进来
    if (this.deps.switcher?.isSwitching()) {
      this.deps.bus.emit({
        type: 'assistant.error',
        sessionId,
        personaId: this.deps.personas.activeId() || 'default',
        message: '正在切换角色，稍等…',
        at: Date.now(),
      });
      return;
    }

    /*
     * 把这一轮归属的「人格 + 会话键」在开头一次性钉死。
     *
     * 生成一句话要好几秒，用户完全可能在这期间切换人格；如果后面每一步都去读
     * activeId()，就会出现：白雪的回复被写进雪见的会话文件、甚至被记进雪见的日记。
     * 那样两个人格就真的"串"了。
     */
    const personaId = this.deps.personas.activeId() || 'default';
    const turnId = `${personaId}-${Date.now().toString(36)}`;
    const historyKey = this.sessionKeyFor(personaId, sessionId);
    const busyKey = historyKey;
    const text = rawText.trim();
    const images = normalizeImages(rawImages);
    if (!text && images.length === 0) {
      if (Array.isArray(rawImages) && rawImages.length > 0) {
        this.deps.bus.emit({
          type: 'assistant.error',
          sessionId,
          personaId,
          message: '这张图片格式不支持或太大了（只支持单张 PNG/JPEG/WebP，压缩后 ≤ 4MB）',
          at: Date.now(),
        });
      }
      return;
    }

    if (this.busy.has(busyKey)) {
      this.deps.bus.emit({
        type: 'assistant.error',
        sessionId,
        personaId,
        message: '上一条回复还在生成中，稍等一下下～',
        at: Date.now(),
      });
      return;
    }
    /*
     * 白雪彩蛋：当前是吹雪且这句话是口令时，直接走解封 + 换人，不进入模型回合。
     * trySummonSecret 同步返回 true 并在后台完成切换；失败会自己发 assistant.error。
     */
    if (this.deps.switcher?.trySummonSecret(personaId, sessionId, text)) {
      /*
       * 发送端已经本地回显（store 会忽略 user.message），这里补一条广播，
       * 让同机其它页面也能看到提督刚说了什么；换人完成后这条会被清掉。
       */
      this.deps.bus.emit({
        type: 'user.message',
        sessionId,
        text,
        images: images.length > 0 ? images : undefined,
        at: Date.now(),
      });
      return;
    }
    this.busy.add(busyKey);

    let record: SessionRecord;
    let history: ChatMessage[];
    let gapText: string | null;
    try {
      record = await this.readRecord(historyKey);
      /*
       * 间隔提示只在「隔了一段时间后的第一轮」有；首轮如果只回了一个字，
       * 下一轮模型很容易又滑回旧场景，所以再补一轮（30 分钟内有效）。
       */
      const now = new Date();
      gapText = formatSinceLastTurn(record.updatedAt, now);
      if (gapText) {
        this.gapFollowUps.set(historyKey, now.getTime() + 30 * 60_000);
      } else {
        const until = this.gapFollowUps.get(historyKey);
        this.gapFollowUps.delete(historyKey);
        if (until && until > now.getTime()) gapText = formatGapFollowUp();
      }
      history = await this.prepareHistory(record, sessionId, historyKey);
    } catch (err) {
      /*
       * 读盘 / 写盘失败也必须收尾。
       *
       * 以前这两个 await 在 try 之外：抛错时 finally 清不到 busy（这个会话再也发不出话），
       * 而 WS 侧是 `void handleUserMessage(...)`，异常直接变成 unhandledRejection。
       */
      this.busy.delete(busyKey);
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log.error('准备历史失败', err);
      this.deps.bus.emit({
        type: 'assistant.error',
        sessionId,
        personaId,
        message: '出错了：' + message,
        at: Date.now(),
      });
      return;
    }
    /*
     * 当前用户消息之前最后一条有正文的助手回复。
     * persona 切换用它识别「上一句问要不要叫 X 来 → 这一句答好」，
     * 其它工具不依赖它。
     */
    const lastAssistantText = [...history]
      .reverse()
      .find(
        (message) =>
          message.role === 'assistant' &&
          typeof message.content === 'string' &&
          message.content.trim().length > 0,
      )?.content as string | undefined;

    /*
     * 程序侧只做「兜底」，不代替模型判断：
     *  - 强句式 / 明确确认，且只命中一个角色时，才认为意图明确；
     *  - 模糊句（「和X聊聊」）在 auto 档不切，只登记"待确认"，让模型先问一句；
     *  - 先给模型一句提示，让它照常调用 switch_persona（ask 档据此弹卡）；
     *  - auto 档如果模型这次没调用，本轮结束后程序补一次，避免"说了换却没反应"。
     */
    const tier = this.deps.preferences.current().permissions.settings;
    const switcher = this.deps.switcher;
    // 最近 8 个用户回合里唯一被点名的角色（代词校验用）
    const focus = findFocus(history, this.deps.personas.list(), personaId);
    // 上一轮问过「要不要叫她来」：这一句答好/是的就消费掉（只认紧邻一轮）
    const confirmed = switcher?.consumeConfirmation(sessionId, text, lastAssistantText);
    // 上一轮问过「是谁」：这一句点名谁就是谁
    const clarified = switcher?.consumeClarification(sessionId, text);
    const candidate =
      !confirmed && !clarified && tier !== 'off'
        ? detectSwitchCandidate(text, lastAssistantText, this.deps.personas.list())
        : undefined;
    const switchIntent = confirmed
      ? { id: confirmed.targetId, name: confirmed.targetName }
      : clarified
        ? { id: clarified.id, name: clarified.name }
        : candidate?.strength === 'strong'
          ? { id: candidate.id, name: candidate.name }
          : undefined;
    const weakAsk =
      Boolean(switcher) &&
      tier === 'auto' &&
      !confirmed &&
      !clarified &&
      candidate?.strength === 'weak' &&
      candidate.id !== personaId;
    if (weakAsk && switcher && candidate) {
      switcher.expectConfirmation({
        sessionId,
        from: personaId,
        targetId: candidate.id,
        targetName: candidate.name,
      });
    }

    /*
     * 只有代词的切换请求：
     *  - 有焦点：让模型按焦点确认「谁？基林吗？」，不在程序里直接说；
     *  - 无焦点（含 8 轮过期）：让模型问是谁，并记住"等提督点名"。
     */
    const pronounRequest = isPronounSwitchRequest(text);
    if (pronounRequest && !focus && switcher) {
      switcher.expectClarification({ sessionId, from: personaId });
    }
    const switchNudge = confirmed
      ? `【切换确认】对方已经答应切换到${confirmed.targetName}。请直接调用 switch_persona，不要让对方再重复。`
      : clarified
        ? `【切换确认】对方说的是${clarified.name}。请直接调用 switch_persona。`
        : switchIntent && switchIntent.id !== personaId
          ? `【切换请求】对方这句话已经明确要切换到${switchIntent.name}。请调用 switch_persona，不要让对方重复。`
          : weakAsk && candidate
            ? `【先问一句】对方只是说想找${candidate.name}聊，没有明确下令。请用你自己的话问一句「要不要叫她来找你」，不要要求对方说固定句式，也不要现在切换。`
            : pronounRequest && focus
              ? `【代词请求】对方这句只用了代词，最近提到的角色是${focus.name}。如果对方是要切换，请调用 switch_persona；拿不准就用你自己的话问一句「谁？${focus.name}吗？」，不要照抄。`
              : pronounRequest && !focus
                ? '【代词请求】对方这句只用了代词，最近没有明确在说谁。请用你自己的话问一句「谁？」，不要照抄，也不要现在切换。'
                : undefined;

    history.push({ role: 'user', content: text, images: images.length > 0 ? images : undefined });
    const currentUser = history[history.length - 1] as ChatMessage;
    this.deps.bus.emit({
      type: 'user.message',
      sessionId,
      text,
      images: images.length > 0 ? images : undefined,
      at: Date.now(),
    });

    /*
     * 图片描述和主回复并行跑：
     *  - 主回复要的是「看图聊天」，用原图；
     *  - 记忆要的是「客观描述」，用同一次视觉模型生成的文字；
     *  - 若描述超时/失败，记忆退回占位，不耽误回复。
     */
    const captionPromise: Promise<string> =
      images.length > 0
        ? describeImages(this.currentLlm, images, turnId).catch((err) => {
            this.deps.log.warn('图片描述生成失败，记忆将使用占位文本', err);
            return '';
          })
        : Promise.resolve('');

    try {
      const { text: reply, raw, bubbles, lastText, emotion, promptTokens, cacheHitTokens, tools } = await this.runTurn({
        sessionId,
        personaId,
        turnId,
        messages: history,
        anchor: currentUser,
        userText: text,
        lastAssistantText,
        switchNudge,
        confirmedTargetId: confirmed?.targetId,
        clarifiedTargetId: clarified?.id,
        focusPersonaId: focus?.id,
        focusPersonaName: focus?.name,
        tools: this.deps.registry.toolSpecs(),
        summary: record.summary,
        gapText,
      });

      /*
       * 图片描述用于两件事：写进记忆、以后重放旧图时替代原图。
       * 它和主回复并行跑，到这里通常已经完成；最多再等 8 秒，不无限拖住收尾。
       */
      let imageNote = '';
      if (images.length > 0) {
        const caption = await waitForCaption(captionPromise, CAPTION_TIMEOUT_MS);
        if (caption) {
          currentUser.imageCaption = caption;
          imageNote = '[图片] 客观描述：' + caption;
        } else {
          imageNote = '[图片]（未能自动生成图片描述）';
        }
      }

      // 落盘保留 [[bubble]]，回放时前端拆成多条；done 只给纯文本
      history.push({ role: 'assistant', content: raw });
      await this.saveHistory(historyKey, sessionId, history, promptTokens, cacheHitTokens);
      this.deps.bus.emit({
        type: 'assistant.done',
        sessionId,
        personaId,
        text: reply,
        lastText,
        bubbles,
        emotion,
        at: Date.now(),
      });

      // 记忆只拿文字：图片本身不进日记/画像，只有客观描述进 pending。
      const memoryUserText = [text, imageNote].filter(Boolean).join('\n');

      /*
       * 这一轮结束后可能有「切换角色」在排队。
       * 必须先 await onTurnComplete（记忆模块在这之后才写 pending），再 flush 旧角色，
       * 否则这一轮会被漏掉（SETTINGS_EXPANSION_PLAN §4.2）。
       * 没有 pending 时保持原来的后台异步，不拖慢收尾。
       */
      const turnComplete = this.deps.registry.dispatchTurnComplete({
        personaId,
        sessionId,
        userText: memoryUserText,
        assistantText: splitBubbles(raw).join('\n'),
        at: new Date(),
        // 这一轮调过哪些工具：整理时据此知道「有操作副作用」，但工具本身不进日记
        tools,
        // 离线演示的假对话不该进记忆（记忆模块据此在源头就不写 pending）
        mock: this.llm.provider === 'mock',
      });

      const hasPending = switcher?.hasPending() === true;
      const fallbackSwitch =
        !hasPending &&
        Boolean(switcher) &&
        switchIntent !== undefined &&
        tier === 'auto' &&
        switchIntent.id !== personaId &&
        this.deps.personas.activeId() === personaId;

      if (hasPending || fallbackSwitch) {
        try {
          await turnComplete;
        } catch (err) {
          this.deps.log.warn('onTurnComplete 处理失败', err);
        }
        if (hasPending) {
          await switcher!.applyPending();
        } else if (fallbackSwitch && switchIntent) {
          // 模型这次没调工具：程序补一次（只限 auto + 强句式/明确确认）
          switcher!.schedule({
            from: personaId,
            to: switchIntent.id,
            toName: switchIntent.name,
            reason: '提督明确要求切换',
            userText: text,
            turnId,
          });
          await switcher!.applyPending();
        }
      } else {
        void turnComplete.catch((err) => this.deps.log.warn('onTurnComplete 处理失败', err));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log.error('生成回复失败', err);
      // 这一轮没说完就不切：不弹"已切换"，也不补那句打招呼
      this.deps.switcher?.cancel('刚才那轮没说完，没有切换');
      const isAbort = err instanceof Error && err.name === 'AbortError';
      this.deps.bus.emit({
        type: 'assistant.error',
        sessionId,
        personaId,
        message: isAbort ? '等太久啦，模型没有响应……提督再试一次？' : '出错了：' + message,
        at: Date.now(),
      });
    } finally {
      this.busy.delete(busyKey);
    }
  }

  /**
   * 一次「生成轮」的公共部分：组请求 → 流式 → 工具往返 → 收尾。
   *
   * 为什么要抽出来：普通对话与「角色主动开口」走的是同一套流式与工具回灌逻辑，
   * 各写一份迟早会走样（工具结果与 tool_calls 必须严格配对，写漏一次接口就直接 400）。
   * 两条路径的差别只在"谁发起、要不要落历史、要不要进记忆"，那些留给调用方决定。
   *
   * @param messages 可变工作副本：工具往返产生的 assistant(tool_calls) / tool 消息会 push 进来
   * @param anchor   上下文块的插入锚点，必须就是 messages 里的那条 user 消息
   */
  private async runTurn(opts: {
    sessionId: string;
    personaId: string;
    turnId: string;
    messages: ChatMessage[];
    anchor: ChatMessage;
    userText: string;
    /** 本轮之前最后一条助手回复（persona 跟随确认用） */
    lastAssistantText?: string;
    /** 程序判断出的明确切换请求：给模型一句"该调工具了"的提示 */
    switchNudge?: string;
    /** 已消费的待确认目标：工具据此放行「好」这种没带名字的回答 */
    confirmedTargetId?: string;
    /** 「问是谁」之后提督点名的目标 */
    clarifiedTargetId?: string;
    /** 最近唯一的话题角色（代词校验） */
    focusPersonaId?: string;
    focusPersonaName?: string;
    /** 是否把表情标记发到总线（打招呼只取 emotion 返回值，不挂自然回落计划） */
    emitEmotion?: boolean;
    /** true = 不拼记忆/远征/时间等上下文块（切换后的招呼是「刚到场」，不该被旧往事带跑） */
    skipContext?: boolean;
    /** 会话摘要（固定注入在 system 之后；skipContext 时不用） */
    summary?: string;
    /** 距上次对话的提示（已按间隔档位生成；没有就不注入） */
    gapText?: string | null;
    tools: ToolSpec[];
  }): Promise<{
    text: string;
    raw: string;
    bubbles: string[];
    lastText: string;
    emotion?: Emotion;
    promptTokens?: number;
    cacheHitTokens?: number;
    /** 本轮实际调用过的工具名（去重）；记忆整理据此识别「操作轮」 */
    tools: string[];
  }> {
    const { sessionId, personaId, turnId, messages, anchor } = opts;
    const usedTools = new Set<string>();
    const system = await this.systemPrompt(opts.tools, personaId);
    // 本轮允许的表情：跟随本轮的角色（每个角色可以是不同的一套）
    const allowedEmotions = this.emotionOptionsFor(personaId);
    const personaView =
      this.deps.personas.list().find((item) => item.id === personaId) ?? this.deps.personas.active();
    const emotionMeta = new Map(
      (personaView?.emotions ?? []).map((item) => [item.emotion, item] as const),
    );

    // 记忆等模块贡献的上下文块：每轮都变，所以拼在消息末尾（保住前缀缓存）
    const now = new Date();
    const blocks = opts.skipContext ? [] : await this.deps.registry.collectPromptBlocks({
      personaId,
      userText: opts.userText,
      recent: messages.slice(-6),
      now,
    });
    const contextBlock = opts.skipContext
      ? ''
      : [...blocks, opts.switchNudge, opts.gapText, formatNow(now)]
          .filter(Boolean)
          .join('\n\n');

    let emotion: Emotion | undefined;
    // 当前这张脸开始显示的时刻（跨工具轮沿用；0 = 不知道 / 已显示很久）
    let faceShownAt = 0;
    let finalText = '';
    let promptTokens: number | undefined;
    let cacheHitTokens: number | undefined;
    let finalRaw = '';
    let finalBubbles: string[] = [];
    let finalLastText = '';

    /** 把装配器吐出的事件交给节奏器；节奏器决定什么时候真正发给前端 */
    const handlePieces = async (pieces: BubblePiece[], pacer: BubblePacer): Promise<void> => {
      for (const piece of pieces) {
        if (piece.kind === 'text') await pacer.text(piece.text);
        else if (piece.kind === 'emotion') await pacer.emotionPiece(piece.emotion);
        else await pacer.break(piece);
      }
    };

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      // 旧图片不重发；当前这一轮的原图保留（模型要真的看）。
      const request = withContextBlock(
        system,
        stripOldImages(sanitizeToolHistory(messages), anchor),
        contextBlock,
        opts.skipContext ? undefined : opts.summary,
      );
      const assembler = new BubbleStreamAssembler(allowedEmotions, emotion);
      const toolCalls: ToolCall[] = [];
      const roundBubbles: string[] = [];
      const roundRawBubbles: string[] = [];
      const pacer = new BubblePacer({
        initialEmotion: emotion,
        initialFaceShownAt: faceShownAt,
        meta: (key) => {
          const item = key ? emotionMeta.get(key) : undefined;
          if (!item) return undefined;
          return {
            ...(item.pause ? { pause: true } : {}),
            ...(item.beat ? { beat: item.beat } : {}),
          };
        },
        emitEmotion: opts.emitEmotion !== false,
        now: () => Date.now(),
        sleep,
        onDelta: (text) =>
          this.deps.bus.emit({ type: 'assistant.delta', sessionId, personaId, text, at: Date.now() }),
        onEmotion: (next) =>
          this.deps.bus.emit({
            type: 'emotion.change',
            emotion: next,
            source: 'tag',
            personaId,
            at: Date.now(),
          }),
        onBubble: (text, raw, next) => {
          roundBubbles.push(text);
          roundRawBubbles.push(raw);
          this.deps.bus.emit({
            type: 'assistant.bubble',
            sessionId,
            personaId,
            text,
            emotion: next,
            at: Date.now(),
          });
        },
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
      try {
        for await (const chunk of this.currentLlm.chat(request, {
          tools: opts.tools,
          signal: controller.signal,
          trace: { tag: 'chat', meta: { turnId, sessionId, personaId, round } },
        })) {
          if (chunk.text) {
            await handlePieces(assembler.push(chunk.text), pacer);
          }
          if (chunk.toolCallDelta) mergeToolCallDelta(toolCalls, chunk.toolCallDelta);
          if (chunk.usage) {
            promptTokens = chunk.usage.promptTokens ?? promptTokens;
            cacheHitTokens = chunk.usage.cacheHitTokens ?? cacheHitTokens;
            this.deps.bus.emit({
              type: 'llm.usage',
              sessionId,
              model: this.currentLlm.model,
              usage: chunk.usage,
              at: Date.now(),
            });
          }
        }
      } catch (err) {
        await pacer.abort();
        throw err;
      } finally {
        clearTimeout(timer);
      }

      await handlePieces(assembler.flush(), pacer);
      await pacer.end();
      emotion = pacer.emotion;
      faceShownAt = pacer.faceShownAt;

      const calls = toolCalls.filter((call) => call.name);
      if (calls.length === 0) {
        const open = assembler.currentText;
        const openRaw = assembler.currentRawText;
        if (openRaw) roundRawBubbles.push(openRaw);
        finalBubbles = open ? [...roundBubbles, open] : [...roundBubbles];
        finalText = finalBubbles.join('\n');
        finalRaw = joinBubbles(roundRawBubbles);
        // 只有「还没收尾」的最后一条才需要 done 去替换；以分隔符结尾时这里是空串
        finalLastText = open;
        break;
      }

      /*
       * 工具轮：先把这轮说过的话收尾成独立气泡，再执行工具。
       * 否则下一轮的文字会续在同一口气泡里，而且 done 会覆盖掉工具前的半句话。
       */
      const closed = assembler.closeCurrent();
      if (closed && closed.kind === 'break') {
        roundBubbles.push(closed.text);
        roundRawBubbles.push(closed.raw);
        this.deps.bus.emit({
          type: 'assistant.bubble',
          sessionId,
          personaId,
          text: closed.text,
          emotion: closed.emotion,
          at: Date.now(),
        });
      }

      messages.push({
        role: 'assistant',
        content: joinBubbles(roundRawBubbles),
        tool_calls: calls.map((call) => ({
          id: call.id || 'call_' + Math.random().toString(36).slice(2, 10),
          type: 'function' as const,
          function: { name: call.name, arguments: call.argumentsText || '{}' },
        })),
      });

      for (const call of calls) {
        usedTools.add(call.name);
        const args = parseArgs(call.argumentsText);
        const at = Date.now();
        this.deps.bus.emit({ type: 'tool.call', name: call.name, args, at });
        const result = await this.deps.registry.callTool(call.name, args, {
          userText: opts.userText,
          personaId: opts.personaId,
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          lastAssistantText: opts.lastAssistantText,
          confirmedTargetId: opts.confirmedTargetId,
          clarifiedTargetId: opts.clarifiedTargetId,
          focusPersonaId: opts.focusPersonaId,
          focusPersonaName: opts.focusPersonaName,
        });
        const preview = result.ok
          ? JSON.stringify(result.data ?? {}).slice(0, 300)
          : result.declined
            ? (result.error ?? '提督没有同意这次修改')
            : '失败：' + (result.error ?? '未知错误');
        this.deps.bus.emit({ type: 'tool.result', name: call.name, ok: result.ok, preview, at: Date.now() });
        if (result.notify) {
          this.deps.bus.emit({
            type: 'module.notify',
            moduleId: this.deps.registry.ownerOf(call.name) ?? 'unknown',
            level: result.notify.level,
            title: result.notify.title,
            body: result.notify.body,
            at: Date.now(),
          });
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id || 'call_unknown',
          name: call.name,
          content: preview,
        });
      }

      // 工具达到上限时没有下一轮了，把这些气泡当作最终结果
      finalBubbles = [...roundBubbles];
      finalText = finalBubbles.join('\n');
      finalRaw = joinBubbles(roundRawBubbles);
      finalLastText = '';
      if (round === MAX_TOOL_ROUNDS - 1) {
        this.deps.log.warn('工具调用达到上限 ' + MAX_TOOL_ROUNDS + ' 轮，强制收尾');
      }
    }

    return {
      text: finalText,
      raw: finalRaw,
      bubbles: finalBubbles,
      lastText: finalLastText,
      emotion,
      promptTokens,
      cacheHitTokens,
      tools: [...usedTools],
    };
  }

  /**
   * 让角色主动开口 —— 给「程序发起的提醒」用（远征到点是最典型的场景）。
   *
   * 与 handleUserMessage 的三点差别，都是刻意的：
   *  1. **只写助手回复**：instruction 只是这一轮的临时 user 消息，会话文件里
   *     绝不会出现"提督没说过的话"（否则他下次翻历史会一脸问号）；
   *  2. **不带工具**：提醒不该反过来去调 list_expeditions 之类，容易变成自问自答；
   *  3. **不触发 onTurnComplete**：提醒不进记忆流水线。这是硬约束，
   *     比"在提示词里叮嘱模型别记"可靠得多。
   *
   * busy 时立刻返回 reason='busy'，重试节奏交给调用方（模块自己退避）——
   * 主程序不替任何模块决定"等多久"。
   */
  async speak(request: SpeakRequest): Promise<SpeakResult> {
    const instruction = (request.instruction ?? '').trim();
    if (!instruction) return { ok: false, reason: 'empty' };

    // 人格在开口前钉死：说一句话要几秒，中途切人格不能把话写进别人名下
    const requested = request.personaId;
    const personaId =
      requested && this.deps.personas.list().some((item) => item.id === requested)
        ? requested
        : this.deps.personas.activeId() || 'default';

    const sessionId = DEFAULT_SESSION_ID;
    const historyKey = this.sessionKeyFor(personaId, sessionId);
    if (this.busy.has(historyKey)) return { ok: false, reason: 'busy', personaId };

    this.busy.add(historyKey);
    try {
      const record = await this.readRecord(historyKey);
      const history = await this.prepareHistory(record, sessionId, historyKey);
      // 指令只活在这一轮的 messages 里；history 是落盘用的那一份，不碰它
      const anchor: ChatMessage = { role: 'user', content: instruction };
      /*
       * 切换后的招呼是一次「刚到场」：不带这个角色的旧会话。
       * 旧会话可能停在完全不同的状态（实测：基林上一段刚被拒「叫 Z16 来」，
       * 她就把这次被叫理解成自己还要去叫人）。招呼本身照常写回真实历史，
       * 下一轮对话仍然带全部上下文。
       */
      const messages = request.source === 'persona-switch' ? [anchor] : [...history, anchor];
      const outcome = await this.runTurn({
        sessionId,
        personaId,
        turnId: `${personaId}-${Date.now().toString(36)}`,
        messages,
        anchor,
        userText: instruction,
        tools: [],
        emitEmotion: request.source !== 'persona-switch',
        skipContext: request.source === 'persona-switch',
        summary: record.summary,
      });

      const said = outcome.text.trim();
      if (said) {
        // 落盘保留 [[bubble]]，刷新后仍是多条气泡
        history.push({ role: 'assistant', content: outcome.raw });
        // persona-switch 的招呼只带 [anchor]，promptTokens 不代表整段历史；
        // 传 undefined 让 saveHistory 重新估算，避免下一轮预压缩低估。
        await this.saveHistory(
          historyKey,
          sessionId,
          history,
          request.source === 'persona-switch' ? undefined : outcome.promptTokens,
          request.source === 'persona-switch' ? undefined : outcome.cacheHitTokens,
        );
      } else {
        this.deps.log.warn('主动开口没有拿到正文（' + (request.source ?? 'module') + '）');
      }

      // 就算一个字没说，也要发一次 done：前端有个 streaming 气泡等着收尾
      this.deps.bus.emit({
        type: 'assistant.done',
        sessionId,
        personaId,
        text: said,
        lastText: outcome.lastText,
        bubbles: outcome.bubbles,
        emotion: outcome.emotion,
        at: Date.now(),
      });

      return said
        ? { ok: true, text: said, emotion: outcome.emotion, personaId }
        : { ok: false, reason: 'empty', personaId };
    } catch (err) {
      this.deps.log.warn('主动开口失败', err);
      return { ok: false, reason: 'error', personaId };
    } finally {
      this.busy.delete(historyKey);
    }
  }
}
