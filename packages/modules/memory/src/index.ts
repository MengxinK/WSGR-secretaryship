import path from 'node:path';
import { isLocalEndpoint, stripEmotionTags } from '@secretaryship/shared';
import type {
  AppPreferences,
  ChatMessage,
  LlmClient,
  ModuleContext,
  PromptContext,
  QuitOptions,
  QuitResult,
  RPModule,
  ToolResult,
  TurnContext,
} from '@secretaryship/shared';
import { MemoryStore, type DiaryEntry, type PendingBatch, type PendingTurn } from './store';
import {
  SMALL_MEMORY_THRESHOLD,
  orderForFallback,
  recentEntries,
  renderEntries,
  selectEntries,
} from './recall';

export const RECALL_TOOL = 'recall_diary';

/** 约等于 token 数 × 1.5（中文） */
const CHARS_PER_TOKEN = 1.5;
const MAX_DIARY_LINES = 40;
/** 一批最多整理多少轮：条目的输出上限是 40 行，喂太多会撞满被截断 */
const BATCH_TURNS = 20;

/**
 * 最近几轮原文：给模型一个高显著度的接话锚点。
 *
 * 背景：日记整理有 60 分钟空闲延迟，而模型在长对话里又容易把「刚答过」这件事
 * 丢在中间。这里把最近两轮（不含当前这句）原样放到上下文块末尾，让「对方刚说过
 * 什么」始终紧挨着当前提问。它只活在这个窗口里，滚出去就自然过期。
 */
function renderRecentTurns(recent: ChatMessage[]): string | null {
  const past = recent.filter((message) => message.role === 'user' || message.role === 'assistant');
  // pctx.recent 的最后一条就是当前这句用户消息；它由调用方紧跟着插入，别重复
  if (past.length > 0 && past[past.length - 1]?.role === 'user') past.pop();
  const picked = past.slice(-4);
  const lines: string[] = [];
  for (const message of picked) {
    const text = stripEmotionTags(String(message.content ?? ''))
      .replace(/\[\[\s*bubble\s*\]\]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    const clipped = text.length > 80 ? `${text.slice(0, 80)}…` : text;
    lines.push(`- ${message.role === 'user' ? '对方' : '你'}：${clipped}`);
  }
  return lines.length > 0 ? `【最近几轮】\n${lines.join('\n')}` : null;
}
/** 最近这么久之内说过话，就让整理让一让（别和对话抢模型） */
const ACTIVE_QUIET_MS = 60_000;
/** 后台整理的总预算：没人在等，可以放宽 */
const FLUSH_TOTAL_MS = 5 * 60_000;
/** 模型多久没吐第一个字就认为卡住 */
const FIRST_TOKEN_MS = 60_000;
/** 吐字之后停顿多久就认为断流 */
const STALL_MS = 20_000;

/** 给一次流式调用装看门狗：到点就中断 controller */
function armWatchdog(controller: AbortController, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return timer;
}

/**
 * 日记用角色的第一人称写。
 *
 * 第三人称（「用户下周三要出差三天」）读起来像会议纪要：召回这些往事时，
 * 模型拿到的是一串关于提督的事实，没有「她」的视角，回话自然只剩信息回应。
 * 换成人称之后，召回的才是她自己的记忆，立场和语气都跟着回来。
 *
 * 画像不走这条路——画像是状态表，给模型查事实用的，仍然保持第三人称。
 */
function summarySystem(characterName: string, userTitle: string): string {
  return [
    '你是一个记忆整理助手。把给定的一段对话整理成两部分，只输出下面这个格式，不要任何解释：',
    '',
    '## 日记要点',
    '- 每行一条，以 "- " 开头，一条不超过 40 字；',
    '- 涉及关系变化、承诺约定、重大事件、偏好与禁忌的行，在 "- " 之后加 "★ "；',
    '- 过滤寒暄、一次性问答、工具查询结果等没有长期价值的内容；',
    '- 一条只写一个事实/事件/承诺，不要把一段对话复述成故事；',
    '- 不写“我们聊了…”“他说…我又说…”这类过程，只留下以后还会用到的结果；',
    '- 重复的日常（吃饭、睡觉、打招呼）不写。',
    '【关于操作】带「【本轮工具】」的轮次只是说明程序执行了什么，不是事实：',
    '- 工具名称、参数、执行结果、界面数值与位置都不写日记，也不写画像；',
    `- 对话里的关系、情绪、承诺、生活事件仍可写：例如「${userTitle}让我靠近些」可以记成一句，但不要写 artZoom / 百分比 / px；`,
    '- 一次性的玩笑、日常打趣不记；第一次出现或明显变化才记一条；',
    `- ${userTitle}明确说「记住 / 以后都 / 我喜欢」时，即使这轮调了工具，也要记一条偏好；`,
    `- 以「${characterName}」的第一人称来写：自称「我」，称呼对方用「${userTitle}」；`,
    `- 例：「${userTitle}说下周三要出差三天，我记在本子上了」；`,
    '- 可以带一句当时的心境，但不要抒情，也不要编造没发生的事；',
    `- 角色在对话里说替${userTitle}端茶、做饭、收碗、关灯这类没实际工具执行的动作，只是话不是事实，不要写成「我做了…」；`,
    '- 如果这次对话推翻了以前说过的信息，直接写下新的说法。',
    '',
    '## 画像更新',
    '只写「当前仍然有效、需要长期记住」的稳定信息：称呼、口味、作息、禁忌、正在进行的事。',
    '- 一次吃饭、一次玩笑、一次临时选择不算习惯或性格；只有本人明确说出的长期偏好、规律才写进画像，',
    '  单次事件留在日记里就够（例如「今晚吃了面」不写成「习惯吃面」）；',
    `- 这一节仍然用第三人称写事实（例如「${userTitle}……」），不要写心情；`,
    '- 称呼、关系类条目必须写清主语和对象，明确「谁称呼谁」「谁让谁怎么称呼」：',
    `  例如「称呼：${userTitle}称${characterName}为「老婆」」或「称呼：${userTitle}让${characterName}称呼他为「……」」；`,
    `  不要写成「${userTitle}让我叫他……」这种带「我」且方向不明的句子，`,
    '  拿不准时以对话原文里这句话是谁对谁说的为准；',
    `- 只写「${userTitle}」本人的事实；角色自己的表态、喜好、承诺不写进画像`,
    '  （例如角色说「那我以后也喝这个」不算），最多在日记里记成角色说了什么；',
    '- 以 "+ " 开头表示新增或更新（例如：+ 口味：现在吃香菜了）；',
    '- 以 "- " 开头表示作废，请照抄要作废的那条原文（例如：- 口味：不吃香菜）；',
    '- 与「已知画像」里已经正确的内容不要重复输出；',
    '- 没有任何变化就留空（这一节可以什么都不写）。',
    '',
    '另外：写入「画像更新」的信息，也要在「日记要点」里出现一次 ——',
    '日记是历史记录（只追加），画像是当前状态（会覆盖），两者各司其职。',
    '',
    `【重要】日记只记录「${userTitle}」明确说出的内容，以及实际调用工具造成的变化。`,
    `角色自己的话只写${characterName}当场说了什么；没实际执行的动作（端茶、做饭、收碗等）不是事实，不要写成「我做了…」，也不要拿它给${characterName}新增设定 ——`,
    '角色的即兴发挥一旦被记成事实，之后就会越记越偏。',
    `角色讲的知识、规则、教程、数据也不是事实：可以记「${characterName}提议教${userTitle}打花牌」这类事件，`,
    '但不要把讲解内容、规则本身写进日记或画像 —— 角色讲的可能是错的。',
    '',
    `【关于图片】以「[图片]」开头的段落是程序对${userTitle}发送图片的客观描述，`,
    `不是${userTitle}说的话，也不是${characterName}说的话：`,
    `- 不要把图片描述识别出的内容当成${userTitle}说出口的话（例如不能把图里看到的衣物写成「${userTitle}问我那件……」），`,
    '  也不要当成角色自己的陈述；',
    `- 写进日记时必须标明是图片里的内容，并与${userTitle}的文字分开，`,
    `  例如「${userTitle}发来一张我穿……的插画，问我那身衣服还在不在」；`,
    '- 图片描述只是程序识别结果，可能不准，不要据此编造细节；',
    '- 可以把图片内容写进日记要点（以后好回忆）；',
    `- 但不要仅凭图片描述推断${userTitle}的稳定信息；只有${userTitle}文字明确说明时，才写进「画像更新」。`,
    '',
    '【关于游戏】游戏进度、远征安排、抽卡/建造结果不是日记素材：',
    '- 不要写进「画像更新」，不要加 ★；',
    `- 不要写进「日记要点」；只有${userTitle}明确说「记住这次远征 / 以后都这样安排」时，`,
    `  才一行带过（例如「${userTitle}派第5舰队去 3-4」），不展开。`,
  ].join('\n');
}

/** 只标注「会改变状态」的工具；查询类（时间 / 天气 / 资讯 / 召回 / 列表）不标 */
const QUERY_TOOLS = new Set([
  'get_time',
  'get_weather',
  'get_news',
  'recall_diary',
  'list_expeditions',
]);

const TOOL_NOTE_LABELS: Record<string, string> = {
  set_ui: '界面调整',
  set_location: '驻地',
  switch_persona: '角色安排',
  start_expedition: '游戏操作',
  stop_expedition: '游戏操作',
  set_expedition: '游戏操作',
};

/**
 * 给整理模型的一行提示：这一轮有操作副作用。
 * 它只用来告诉模型「工具做了什么不是事实」，不改变「人话可以记」。
 */
function renderToolNote(tools?: string[]): string | null {
  const notes: string[] = [];
  for (const name of tools ?? []) {
    if (QUERY_TOOLS.has(name)) continue;
    const label = TOOL_NOTE_LABELS[name] ?? name;
    if (!notes.includes(label)) notes.push(label);
  }
  return notes.length > 0 ? `【本轮工具】${notes.join('、')}` : null;
}

/** 从模型输出里拆出「日记要点」与「画像更新」 */
export function parseSummary(text: string): {
  diary: string[];
  add: string[];
  remove: string[];
} {
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current = { title: '', lines: [] as string[] };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const heading = /^#{1,6}\s*(.+)$/.exec(line);
    if (heading) {
      if (current.title || current.lines.length > 0) sections.push(current);
      current = { title: (heading[1] ?? '').trim(), lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  if (current.title || current.lines.length > 0) sections.push(current);

  const diary: string[] = [];
  const add: string[] = [];
  const remove: string[] = [];

  for (const section of sections) {
    const isProfile = /画像|当前状态|状态/.test(section.title);
    for (const line of section.lines) {
      if (!line) continue;
      if (isProfile) {
        if (line.startsWith('+')) {
          const item = line.slice(1).replace(/^[-*•]\s*/, '').trim();
          if (item) add.push(item);
        } else if (line.startsWith('-')) {
          const item = line.slice(1).replace(/^[-*•]\s*/, '').trim();
          if (item) remove.push(item);
        }
        continue;
      }
      const item = line.replace(/^[-*•]\s*/, '').trim();
      if (!item) continue;
      diary.push(item.length > 120 ? `${item.slice(0, 120)}…` : item);
    }
  }

  return { diary: diary.slice(0, MAX_DIARY_LINES), add, remove };
}

/**
 * 输出里是否同时有「日记要点」「画像更新」两个小节标题。
 * 用来区分「模型确认这轮没什么可记」和「输出为空 / 截断 / 跑题」——前者不该重试。
 */
export function hasSummarySections(text: string): boolean {
  return /^#{1,6}\s*日记/m.test(text) && /^#{1,6}\s*(?:画像|当前状态|状态)/m.test(text);
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

/** 从模型输出里提取条目行（旧格式兜底：没有分节时整段当日记要点） */
export function extractDiaryLines(text: string): string[] {
  return parseSummary(text).diary.map((line) => `- ${line}`);
}

/** 整理失败的原因：offline = 环境不可用；empty = 输出不是约定格式（保留重试） */
class FlushError extends Error {
  constructor(
    readonly code: 'offline' | 'empty',
    message: string,
  ) {
    super(message);
    this.name = 'FlushError';
  }
}

/** 把待整理队列按「日记日期键」切成批：同一天的连续对话进同一批，单批不超过 BATCH_TURNS 轮 */
function groupBatches(pending: PendingTurn[], boundaryHour: number): PendingBatch[] {
  const batches: PendingBatch[] = [];
  for (const turn of pending) {
    const date = MemoryStore.dateKey(new Date(turn.at), boundaryHour);
    const last = batches[batches.length - 1];
    if (last && last.date === date && last.turns.length < BATCH_TURNS) {
      last.turns.push(turn);
    } else {
      batches.push({ date, turns: [turn] });
    }
  }
  return batches;
}

/**
 * 小节标题。
 *
 * 「是否跨天」必须用**自然日**（boundary = 0）判断：熬夜到 01:30 在日记里仍算同一天，
 * 标题要写成「23:50 - 次日 01:30」才读得通；用日记日期键判断就永远是"同一天"了。
 */
function sectionTitle(first: PendingTurn, last: PendingTurn): string {
  const start = MemoryStore.clock(first.at);
  const end = MemoryStore.clock(last.at);
  const sameCalendarDay =
    MemoryStore.dateKey(new Date(first.at), 0) === MemoryStore.dateKey(new Date(last.at), 0);
  return sameCalendarDay ? `${start} - ${end}` : `${start} - 次日 ${end}`;
}

/**
 * 记忆模块。
 *
 * 存放位置：models/<人格 id>/memory/
 *   profile.md       长期画像（每轮注入）
 *   diary/*.md       每天一篇日记（检索来源）
 *   .pending.jsonl   还没整理的对话（程序写，模型挂了也不丢）
 *
 * 主程序只知道两个钩子：buildPromptBlock / onTurnComplete。
 */
export function createMemoryModule(): RPModule {
  let ctx: ModuleContext | undefined;
  let store: MemoryStore | undefined;
  let entries: DiaryEntry[] = [];
  let stats: Record<string, { hits: number; lastHitAt: number }> = {};
  let loadedFor = '';
  let lastActivityAt = 0;
  let lastFlushAt = 0;
  let running: { promise: Promise<void>; abort: AbortController } | null = null;
  let lastScanAt = 0;
  /** 桌面端已经通过 prepareQuit 整理过：onDispose 不再重复发起模型调用 */
  let quitHandled = false;
  /** 连续失败次数与下次可重试时间（只在内存里，重启就重置） */
  let failureCount = 0;
  let nextRetryAt = 0;

  /** 重新扫描日记（节流：手改文件后最多 5 秒生效，不至于每轮都扫盘） */
  const SCAN_INTERVAL_MS = 5000;
  async function refreshEntries(force = false): Promise<void> {
    if (!store) return;
    const now = Date.now();
    if (!force && now - lastScanAt < SCAN_INTERVAL_MS) return;
    lastScanAt = now;
    entries = await store.loadEntries();
  }

  const prefs = (): AppPreferences | undefined => ctx?.preferences.current();
  const memoryPrefs = () => prefs()?.memory;

  /** 切换到指定人格的记忆目录（人格变了就重新载入） */
  async function activate(personaId: string): Promise<void> {
    if (!ctx) return;
    if (store && loadedFor === personaId) return;
    store = new MemoryStore(path.join(ctx.runtime.modelsDir, personaId, 'memory'), ctx.log);
    await store.ensure();
    entries = await store.loadEntries();
    stats = await store.readStats();
    loadedFor = personaId;
    lastFlushAt = lastFlushAt || 0;
  }

  async function activePersonaId(): Promise<string> {
    const id = ctx?.personas.activeId() || 'default';
    await activate(id);
    return id;
  }

  /** 选浓缩用的模型：自定义优先，缺 Key 或离线演示时退回对话模型 */  function pickClient(): LlmClient | undefined {
    if (!ctx) return undefined;
    const custom = memoryPrefs()?.summaryModel;
    if (custom && custom.model.trim() && (custom.apiKey.trim() || isLocalEndpoint(custom.baseUrl))) {
      try {
        const client = ctx.llm.create(custom);
        if (client.provider !== 'mock') return client;
      } catch (err) {
        ctx.log.warn('创建记忆浓缩模型失败，改用当前对话模型', err);
      }
    }
    return ctx.llm.current();
  }

  async function summarize(
    pending: PendingTurn[],
    signal?: AbortSignal,
  ): Promise<{
    diary: string[];
    add: string[];
    remove: string[];
    usedModel: string;
  }> {
    const client = pickClient();
    if (!client || client.provider === 'mock') {
      throw new FlushError('offline', '当前是离线演示模式，不生成日记');
    }

    // 日记要用角色的第一人称，先取当前人格的显示名与对提督的称呼（切换人格时 loadedFor 已指向新角色）
    const personaView = ctx?.personas.list().find((item) => item.id === loadedFor);
    const personaName = personaView?.name || '角色';
    const userTitle = personaView?.userTitle?.trim() || '提督';

    const transcript = pending
      .map((turn) => {
        const clock = MemoryStore.clock(turn.at);
        const lines = [
          `[${clock}] ${userTitle}：${turn.user}`,
          `[${clock}] 角色：${turn.assistant}`,
        ];
        const note = renderToolNote(turn.tools);
        if (note) lines.push(note);
        return lines.join('\n');
      })
      .join('\n');

    // 把「已知画像」一起给它，这样它知道哪些不用重复、哪些需要作废
    const knownProfile = (await store?.readProfile()) || '（还没有记录）';

    /*
     * 看门狗：首字 60 秒、吐字后停顿 20 秒就中断。
     * 模型接口没有自带超时，卡住的连接会让后台整理一直挂着（并且一直占着串行锁）。
     */
    const controller = new AbortController();
    const forward = (): void => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', forward, { once: true });
    }
    let watchdog = armWatchdog(controller, FIRST_TOKEN_MS);

    let text = '';
    let reasoningTokens = 0;
    try {
      for await (const chunk of client.chat(
        [
          { role: 'system', content: summarySystem(personaName, userTitle) },
          {
            role: 'user',
            content: `【已知画像】\n${knownProfile}\n\n【本次对话】\n${transcript}\n\n请按格式输出两部分。`,
          },
        ],
        {
          temperature: 0.3,
          /*
           * 整理是格式化任务，不需要思考。关掉 reasoning 后 900 也够；
           * 给到 2000 是兜底：万一服务商不认「关思考」的字段，别又出现
           * 「预算全被思考吃掉、正文为空」。
           */
          maxTokens: 2000,
          thinking: 'disabled',
          signal: controller.signal,
          trace: { tag: 'memory' },
        },
      )) {
        if (chunk.usage?.reasoningTokens) reasoningTokens = chunk.usage.reasoningTokens;
        if (!chunk.text) continue;
        text += chunk.text;
        clearTimeout(watchdog);
        watchdog = armWatchdog(controller, STALL_MS);
      }
    } finally {
      clearTimeout(watchdog);
      signal?.removeEventListener('abort', forward);
    }

    if (reasoningTokens > 0) {
      ctx?.log.warn(
        `整理模型仍在思考（${reasoningTokens} tokens）—— 当前服务商可能不支持关闭思考，已用 2000 预算兜底`,
      );
    }

    const parsed = parseSummary(text);
    if (parsed.diary.length === 0 && parsed.add.length === 0 && parsed.remove.length === 0) {
      /*
       * 模型按格式写了两个小节、但都是空的 = 这段对话确实没有值得长期记的内容
       * （寒暄、一次性问答）。这是正常结果，原样返回，让调用方把这批 pending 清掉；
       * 否则每次退出都会重试同一批，界面上还会说「没写完」。
       *
       * 只有输出为空 / 不是约定格式（截断、跑题、纯解释）才算失败，保留重试。
       */
      if (!hasSummarySections(text)) throw new FlushError('empty', '模型没有返回可用的整理结果');
    }
    return { ...parsed, usedModel: client.model };
  }

  async function doFlush(
    reason: string,
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!ctx || !store) return;
    if (memoryPrefs()?.enabled === false) return;

    const pending = await store.readPending();
    if (pending.length === 0) return;

    const boundary = memoryPrefs()?.dayBoundaryHour ?? 0;

    /*
     * 先摘掉「日记里已经写过」的轮次。
     *
     * 上一次可能写完日记、却在删 pending 之前被杀；重试时如果又聊了几句，
     * 候选批次就和上次不一样了，按"整批哈希"判断会漏掉、导致重复写。
     * 所以按轮比对：日记里的批次标记逐条记了写过哪些轮（见 MemoryStore.turnToken）。
     */
    const recorded = new Map<string, Set<string>>();
    const fresh: PendingTurn[] = [];
    const alreadyWritten: string[] = [];
    for (const turn of pending) {
      const date = MemoryStore.dateKey(new Date(turn.at), boundary);
      let tokens = recorded.get(date);
      if (!tokens) {
        tokens = MemoryStore.recordedTokens((await store.readDiary(date)) ?? '');
        recorded.set(date, tokens);
      }
      if (tokens.has(MemoryStore.turnToken(turn.id))) alreadyWritten.push(turn.id);
      else fresh.push(turn);
    }
    if (alreadyWritten.length > 0) {
      await store.consumePending(alreadyWritten);
      ctx.log.info(`补删待整理：${alreadyWritten.length} 轮已写在日记里`);
    }
    if (fresh.length === 0) {
      entries = await store.loadEntries();
      return;
    }

    const batches = groupBatches(fresh, boundary);

    let written = 0;
    let profileTouched = false;

    for (const batch of batches) {
      if (signal?.aborted) throw new DOMException('整理被中断', 'AbortError');
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new DOMException('整理超时', 'AbortError');
      }

      const ids = batch.turns.map((turn) => turn.id);
      const marker = MemoryStore.batchMarker(batch.date, ids);

      const { diary, add, remove, usedModel } = await summarize(batch.turns, signal);
      const first = batch.turns[0] as PendingTurn;
      const last = batch.turns[batch.turns.length - 1] as PendingTurn;
      const title = sectionTitle(first, last);

      if (diary.length > 0) {
        await store.appendDiarySection(
          batch.date,
          title,
          diary.map((line) => `- ${line}`),
          marker,
        );
      }
      // 画像走「增量更新」：只应用变更，不动你手写的内容
      const changed = await store.applyProfileUpdate(add, remove);
      profileTouched ||= changed;
      // 只摘掉本次整理过的这几条；整理期间新进来的对话必须留下
      await store.consumePending(ids);

      written += diary.length;
      if (diary.length === 0 && !changed) {
        // 模型按格式确认「这轮没什么可记」：pending 已清，不再反复重试
        ctx.log.debug(`本批没有可记内容（${reason}）：${batch.date} ${title}`);
        continue;
      }
      ctx.log.info(
        `日记已写入 ${batch.date} ${title}（${diary.length} 条${changed ? `，画像更新 ${add.length} 增 / ${remove.length} 删` : ''}，` +
          `来源：${usedModel}，触发：${reason}）`,
      );
    }

    if (written === 0 && !profileTouched) {
      // 全都命中"已写过"时也会走到这里，属于正常情况
      ctx.log.debug(`本次整理没有新内容（${reason}）`);
    }

    entries = await store.loadEntries();
    lastFlushAt = Date.now();

    if (written > 0 || profileTouched) {
      ctx.bus.emit({
        type: 'memory.updated',
        moduleId: 'memory',
        personaId: loadedFor,
        summary: `写入 ${written} 条记忆${profileTouched ? '，并更新了画像' : ''}`,
        at: Date.now(),
      });
    }
  }

  /**
   * 串行化：同一时刻只跑一次整理。
   *
   * 带 `signal` 的调用（退出）是"抢占式"的 —— 如果空闲整理正卡在模型调用上，
   * 先把它中断再重新跑。中断时 summarize 还没返回，不会写盘，所以安全。
   */
  async function flush(reason: string, opts: { deadline?: number; signal?: AbortSignal } = {}): Promise<void> {
    while (running) {
      if (!opts.signal) return running.promise;
      running.abort.abort();
      await running.promise.catch(() => undefined);
    }

    const controller = new AbortController();
    const forward = (): void => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', forward, { once: true });
    }
    const timer =
      opts.deadline === undefined
        ? undefined
        : setTimeout(() => controller.abort(), Math.max(0, opts.deadline - Date.now()));

    const token = { abort: controller, promise: Promise.resolve() };
    token.promise = doFlush(reason, opts.deadline, controller.signal).finally(() => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', forward);
      if (running === token) running = null;
    });
    running = token;
    return token.promise;
  }

  /** 后台触发用：失败只记日志，不往上抛（避免 onTick 把异常打到注册表） */
  async function flushQuietly(reason: string): Promise<void> {
    try {
      await flush(reason, { deadline: Date.now() + FLUSH_TOTAL_MS });
    } catch (err) {
      ctx?.log.warn(`写日记失败（${reason}）`, err);
    }
  }

  function bumpHits(picked: DiaryEntry[]): void {
    const now = Date.now();
    for (const entry of picked) {
      const current = stats[entry.id] ?? { hits: 0, lastHitAt: 0 };
      stats[entry.id] = { hits: current.hits + 1, lastHitAt: now };
    }
    void store?.writeStats(stats);
  }

  async function statusPayload(): Promise<Record<string, unknown>> {
    const personaId = await activePersonaId();
    // 重新扫描一遍：你可能刚手改过日记文件，索引必须跟上
    await refreshEntries(true);
    const base = store ? await store.stats(entries) : undefined;
    const custom = memoryPrefs()?.summaryModel;
    return {
      enabled: memoryPrefs()?.enabled !== false,
      personaId,
      memoryDir: store?.root ?? '',
      ...base,
      idleMinutes: memoryPrefs()?.idleMinutes ?? 60,
      lastFlushAt: lastFlushAt || undefined,
      summaryModel: custom ? { model: custom.model, baseUrl: custom.baseUrl } : null,
    };
  }

  return {
    id: 'memory',
    displayName: '记忆模块',
    status: 'ready',

    tools: [
      {
        name: RECALL_TOOL,
        description:
          '回忆以前聊过的事情。当对方提到过去发生的事、你记不清的约定/偏好，或需要确认"上次说过什么"时调用。不要每轮都调用。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要回忆的关键词，例如"出差""口味""上次那个项目"' },
            limit: { type: 'number', description: '最多返回几条，默认 2，最多 5' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    ],

    async onInit(context) {
      ctx = context;
      const personaId = await activePersonaId();
      const statsNow = store ? await store.stats(entries) : undefined;
      context.log.info(
        `记忆目录 models/${personaId}/memory/ · ${statsNow?.entries ?? 0} 条记忆 / ${statsNow?.diaries ?? 0} 篇日记` +
          `（空闲 ${memoryPrefs()?.idleMinutes ?? 60} 分钟整理一次）`,
      );
    },

    async buildPromptBlock(pctx: PromptContext): Promise<string | null> {
      if (!ctx) return null;
      if (memoryPrefs()?.enabled === false) return null;
      await activate(pctx.personaId);
      // 手改过日记的话，这里也要能立刻用上（内部有 5 秒节流）
      await refreshEntries();

      const budget = Math.max(0, memoryPrefs()?.tokenBudget ?? 600);
      const charBudget = Math.round(budget * CHARS_PER_TOKEN);
      const profile = (await store?.readProfile()) ?? '';
      const topK = memoryPrefs()?.recallTopK ?? 2;

      // 最近几天的日记和上下文重复，按设置跳过；0 = 全量召回
      const skipDays = Math.max(0, memoryPrefs()?.recallSkipRecentDays ?? 0);
      const boundary = memoryPrefs()?.dayBoundaryHour ?? 0;
      const cutoffDate =
        skipDays > 0 ? new Date(pctx.now.getTime() - (skipDays - 1) * 86_400_000) : undefined;
      const cutoff = cutoffDate ? MemoryStore.dateKey(cutoffDate, boundary) : '';
      const candidates = cutoff ? entries.filter((entry) => entry.date < cutoff) : entries;

      const picked = selectEntries(candidates, pctx.userText, {
        topK,
        charBudget: Math.max(120, Math.round(charBudget * 0.6)),
        now: pctx.now.getTime(),
        stats,
      });

      // 关键词存在字面鸿沟（"不吃什么" 匹配不到 "讨厌吃香菜"）。
      // 记忆总量还少的时候，只要没凑满配额就用最近的条目补齐；
      // 攒多了以后不再兜底，避免每轮都白烧 token。
      let title = '可能相关的往事';
      let chosen = picked;
      if (candidates.length <= SMALL_MEMORY_THRESHOLD && chosen.length < topK) {
        const chosenIds = new Set(chosen.map((item) => item.entry.id));
        const extras = recentEntries(
          orderForFallback(candidates).filter((entry) => !chosenIds.has(entry.id)),
          topK - chosen.length,
          charBudget,
        );
        if (extras.length > 0) {
          chosen = [...chosen, ...extras];
          title = picked.length > 0 ? '相关往事 + 最近的往事' : '最近的往事';
        }
      }

      if (chosen.length > 0) bumpHits(chosen.map((item) => item.entry));
      const memories = renderEntries(chosen, charBudget);

      const parts: string[] = [];
      if (profile) parts.push(`【关于对方】\n${profile}`);
      if (memories) parts.push(`【${title}】\n${memories}`);
      const recentBlock = renderRecentTurns(pctx.recent);
      if (recentBlock) parts.push(recentBlock);
      if (parts.length === 0) return null;
      ctx.log.debug(`注入记忆：画像 ${profile.length} 字，往事 ${chosen.length} 条（${title}）`);
      return parts.join('\n\n');
    },

    async onTurnComplete(turn: TurnContext): Promise<void> {
      if (!ctx) return;
      if (memoryPrefs()?.enabled === false) return;
      // 离线演示的假对话不该变成真记忆：在源头就不入队，而不是等整理时再拦
      if (turn.mock) {
        ctx.log.debug('离线演示对话，不写入待整理');
        return;
      }
      await activate(turn.personaId);
      if (!turn.assistantText.trim() && !turn.userText.trim()) return;

      await store?.appendPending({
        at: turn.at.getTime(),
        user: turn.userText,
        assistant: turn.assistantText,
        tools: turn.tools,
      });
      lastActivityAt = Date.now();
      // 有了新对话，之前的退避立刻作废：可能只是模型一时抽风
      failureCount = 0;
      nextRetryAt = 0;
    },

    /**
     * 切换人格**之前**调用（主程序会等它跑完再切）。
     *
     * 这一刻 activeId 还是旧角色，所以能把它名下还没整理的对话写成日记；
     * 否则换人之后 store 指向新角色，旧角色的缓冲就再也轮不到落盘了。
     */
    async onPersonaSwitch({ fromId }): Promise<void> {
      if (!ctx) return;
      if (memoryPrefs()?.enabled === false) return;
      if (!fromId) return;

      await activate(fromId);
      await flushQuietly('切换人格');

      // 交棒：清掉缓存，下一次访问时重新指向新角色
      loadedFor = '';
      store = undefined;
      entries = [];
    },

    async onEvent(event): Promise<void> {
      if (event.type === 'history.truncated') {
        // 旧对话即将被丢弃 —— 先落进日记，避免记忆凭空消失
        await flushQuietly('历史截断');
        return;
      }
      if (event.type === 'persona.change') {
        // 换角色 = 换一套记忆，重新载入
        loadedFor = '';
        store = undefined;
        entries = [];
        await activate(event.persona.id);
      }
    },

    /**
     * 空闲整理 + 启动补齐。
     *
     * 不再要求 `lastActivityAt !== 0`：那个早退条件让"上次退出没写完、这次启动"
     * 的 pending 永远轮不到自动整理，只能等用户手动点。
     * 启动补齐就等价于 tick 的第一次运行（最多晚 30 秒），不需要额外的延时器。
     */
    async onTick(now: Date): Promise<void> {
      if (!ctx || !store) return;
      if (memoryPrefs()?.enabled === false) return;
      if (loadedFor !== (ctx.personas.activeId() || 'default')) return;

      const pendingCount = (await store.readPending()).length;
      if (pendingCount === 0) return;

      // 失败退避：离线时不要每 30 秒打一次模型
      if (now.getTime() < nextRetryAt) return;
      // 用户刚说完话（或正在等回复）：让一让，别和对话抢同一个模型
      if (lastActivityAt > 0 && now.getTime() - lastActivityAt < ACTIVE_QUIET_MS) return;

      const idleMinutes = memoryPrefs()?.idleMinutes ?? 60;
      // 启动后还没有任何对话：不用等空闲时长，直接补上次遗留的
      const startupCatchUp = lastActivityAt === 0;
      if (!startupCatchUp && now.getTime() - lastActivityAt < idleMinutes * 60_000) return;

      try {
        await flush(startupCatchUp ? '启动补齐' : '空闲', { deadline: Date.now() + FLUSH_TOTAL_MS });
        failureCount = 0;
        nextRetryAt = 0;
      } catch (err) {
        failureCount += 1;
        const delay = failureCount <= 1 ? 10 * 60_000 : 30 * 60_000;
        nextRetryAt = Date.now() + delay;
        ctx.log.warn(
          `写日记失败（第 ${failureCount} 次），${Math.round(delay / 60_000)} 分钟后重试`,
          err,
        );
      }
    },

    async callTool(name, args): Promise<ToolResult> {
      if (name !== RECALL_TOOL) return { ok: false, error: `记忆模块不支持工具 ${name}` };
      if (!ctx) return { ok: false, error: '记忆模块未就绪' };
      if (memoryPrefs()?.enabled === false) return { ok: false, error: '记忆功能已关闭' };

      await activePersonaId();
      const params = (args ?? {}) as { query?: string; limit?: number };
      const query = String(params.query ?? '').trim();
      if (!query) return { ok: false, error: '请给出要回忆的关键词' };

      const limit = clamp(params.limit, 1, 5, memoryPrefs()?.recallTopK ?? 2);
      const picked = selectEntries(entries, query, {
        topK: limit,
        charBudget: 700,
        now: Date.now(),
        stats,
      });
      if (picked.length === 0) {
        // 模型是主动来问的，就算关键词没命中，也把最近的记忆给它，
        // 否则它只会回一句"我不记得"，而记忆其实就在文件里躺着。
        const recent = recentEntries(orderForFallback(entries), limit, 700);
        if (recent.length === 0) {
          return { ok: true, data: { 结果: '还没有任何记忆', 关键词: query } };
        }
        return {
          ok: true,
          data: {
            结果: '没有找到直接相关的记忆，以下是最近的几条',
            记忆: recent.map((item) => `${item.entry.date}：${item.entry.text}`),
          },
        };
      }
      bumpHits(picked.map((item) => item.entry));
      return {
        ok: true,
        data: {
          回忆: picked.map((item) => `${item.entry.date}：${item.entry.text}`),
        },
      };
    },

    onHttp(http) {
      http.get('/api/memory/status', async () => ({ ok: true, ...(await statusPayload()) }));

      http.post('/api/memory/flush', async () => {
        await activePersonaId();
        try {
          await flush('手动', { deadline: Date.now() + FLUSH_TOTAL_MS });
          failureCount = 0;
          nextRetryAt = 0;
          return { ok: true, ...(await statusPayload()) };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            ...(await statusPayload()),
          };
        }
      });

      http.get('/api/memory/entries', async (req: { query?: Record<string, string> }) => {
        await activePersonaId();
        const query = String(req.query?.q ?? '').trim();
        const limit = clamp(req.query?.limit, 1, 20, 5);
        if (!query) {
          return {
            ok: true,
            total: entries.length,
            entries: entries.slice(0, limit).map((entry) => ({
              date: entry.date,
              text: entry.text,
              important: entry.important,
            })),
          };
        }
        const picked = selectEntries(entries, query, {
          topK: limit,
          charBudget: 2000,
          now: Date.now(),
          stats,
        });
        return {
          ok: true,
          total: entries.length,
          matches: picked.map((item) => ({
            date: item.entry.date,
            text: item.entry.text,
            score: Number(item.score.toFixed(2)),
            important: item.entry.important,
          })),
        };
      });

      http.get('/api/memory/profile', async () => ({
        ok: true,
        profile: (await store?.readProfile()) ?? '',
      }));
    },

    /**
     * 退出前的整理（主进程会等这个结果再决定界面说什么）。
     *
     * 与 onDispose 的分工：这里带截止时间和中断信号，是唯一会"等到超时"的地方；
     * onDispose 只负责在没跑过这里时兜底（独立 server 模式 Ctrl+C）。
     */
    async prepareQuit({ deadline, signal, skip }: QuitOptions): Promise<QuitResult> {
      if (!ctx) return { status: 'skipped' };
      quitHandled = true;
      // 用户明确不整理：连 pending 都不用读，更不能在 onDispose 里补一次
      if (skip) return { status: 'skipped' };
      /*
       * 记忆功能关着：没有"明天补"这回事，所以返回 empty 而不是 skipped ——
       * skipped 会让主进程说「今天不写了，明天补」，那是骗人的。
       * empty 的语义就是"没有内容可写"，主进程直接退，不出台词。
       */
      if (memoryPrefs()?.enabled === false) return { status: 'empty' };

      try {
        await activePersonaId();
        const pending = (await store?.readPending()) ?? [];
        if (pending.length === 0) return { status: 'empty', pendingTurns: 0 };
      } catch (err) {
        ctx.log.warn('退出整理：读取待整理队列失败', err);
        return { status: 'error' };
      }

      try {
        await flush('退出', { deadline, signal });
        return { status: 'done', pendingTurns: 0 };
      } catch (err) {
        let remaining = 0;
        try {
          remaining = (await store?.readPending())?.length ?? 0;
        } catch {
          /* 读不到就按 0 报，不影响退出 */
        }
        const timedOut = signal.aborted || Date.now() >= deadline;
        if (!timedOut) ctx.log.warn('退出整理失败', err);
        return { status: timedOut ? 'timeout' : 'error', pendingTurns: remaining };
      }
    },

    async onDispose(): Promise<void> {
      // 桌面端已经通过 prepareQuit 整理过（成功或超时）：再 flush 一次只会把模型重新等一遍
      if (quitHandled) return;
      try {
        await activePersonaId().catch(() => 'default');
        await flush('关闭程序', { deadline: Date.now() + 8_000 });
      } catch (err) {
        ctx?.log.warn('关闭前整理失败', err);
      }
    },

    describe() {
      return {
        记忆条数: entries.length,
        日记篇数: [...new Set(entries.map((entry) => entry.date))].length,
        待整理: undefined,
        当前人格: loadedFor,
        记忆目录: store?.root ?? '',
      };
    },
  };
}
