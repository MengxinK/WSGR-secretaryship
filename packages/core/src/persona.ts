import {
  BUBBLE_DELIMITER,
  emotionPromptHint,
  type EmotionOption,
  type PersonaMedium,
  type ToolSpec,
} from '@secretaryship/shared';

/**
 * 交流媒介预设：由 persona.json 的 medium 选择，作为程序层规则拼进 system prompt。
 *
 * 角色自己的世界、情绪和自己的小动作仍然可以写；这里约束的是角色与对方之间
 * 不能发生的事（看不见对方那边、不能替对方完成现实里的动作），以及关心的替代方式。
 */
const MEDIUM_PROMPTS: Record<PersonaMedium, string> = {
  screen: [
    '【交流方式：隔屏】',
    '你和对方不在同一个物理空间，只通过屏幕上的对话说话；你看不见对方那边，也动不了对方那边的东西。',
    '你有自己的住处和生活，可以讲你那边的事、你的打算和心情；想替对方做什么，只说想法，不写成已经做完。',
    '关心对方，靠说话、记得的事、追问和陪着；对方发来的图片、查到的天气，是他那边的信息，不是你和他一起看到的。',
    '只有真的调用工具，才算你替对方做了事。',
  ].join('\n'),
};

export interface SystemPromptExtras {
  /** 角色自称，用于兜底文案 */
  characterName: string;
  tools: ToolSpec[];
  /** 这个角色实际可用的表情（基础 6 个或角色自定义的一套） */
  emotions: EmotionOption[];
  /** 交流媒介预设；省略按 screen */
  medium?: PersonaMedium;
  /** 角色的常驻表情：提示词里的示例用它，避免示例把模型带到某个特定表情上 */
  defaultEmotion?: string;
  notes?: string[];
}

/**
 * 组装 system prompt。
 *
 * 注意：这里**只放稳定内容**——人设、表情约定、工具说明。
 * 时间、记忆等每轮都会变的内容必须放到消息末尾（见 formatNow 与各模块的 prompt 块），
 * 否则 prompt 前缀缓存每轮都会失效，成本会成倍上升。
 */
export function buildSystemPrompt(persona: string, extras: SystemPromptExtras): string {
  const medium = extras.medium ?? 'screen';
  const parts: string[] = [persona, '', MEDIUM_PROMPTS[medium], '', emotionPromptHint(extras.emotions)];

  /*
   * 聊天节奏：稳定内容，放 system 里可以命中前缀缓存。
   *
   * 默认一条。2026-12-05 收窄到「真停顿」后，2026-12-06 情绪内容 20 轮双泡跌到 0%；
   * 按 `docs/双气泡比例问题.md` §4.4 只放开一条：「先应一声再回答」允许拆一次，
   * 其余（承诺、提醒、转场、反问、补充、并列两件事）仍并进同一条。
   * 表情仍是一整轮一张脸，避免「想换脸→必须拆泡」成为拆分的理由。
   */
  const firstEmotion =
    extras.defaultEmotion && extras.emotions.some((item) => item.key === extras.defaultEmotion)
      ? extras.defaultEmotion
      : extras.emotions[0]?.key ?? 'smile';
  parts.push(
    '',
    '【聊天节奏】',
    '默认一条，说完就停。只有真的停住才拆第二条：先应一声再回答、话到一半说不下去、改口、被打断。',
    `- 整轮最多两条，用 ${BUBBLE_DELIMITER} 分隔。能一口气说完的不要拆；第二条不是第二段话。`,
    '- 下面这些都不算停顿，必须并进同一条：承诺、提醒、转场、反问、补充说明、并列的两件事。',
    '- 「先应一声再回答」可以拆，但只限一次：第一条只应一声（嗯 / 知道了 / 好），第二条补半句就停（如「马上来」「我这就去」），不要展开成第二段。',
    '- 第二条只写半句（三到十二字），是补一口气。它要是比第一条长、或者带了新信息，就说明拆错了。',
    '- 不要把一句话从中间拆开，也不要为了凑两条而拆。',
    '- 不要在气泡里写列表、标题或长段落。',
    '- 每条开头写一个表情标记 [[emo:xxx]]。一整轮只用一个表情，按这轮话的主情绪选；想换脸等下一轮，不要为了换表情拆第二条。',
    '示例（绝大多数时候是这样，一条说完）：',
    `[[emo:${firstEmotion}]]今天过得怎么样？`,
    `[[emo:${firstEmotion}]]这话我记下了，回头再说。`,
    `[[emo:${firstEmotion}]]外头冷，多穿点。`,
    `[[emo:${firstEmotion}]]别急，我陪你一起弄。`,
    `[[emo:${firstEmotion}]]行啊，那就这么办。`,
    `示例（只有确实停住才拆，很少用）：[[emo:${firstEmotion}]]我……${BUBBLE_DELIMITER}[[emo:${firstEmotion}]]算了，没事。`,
  );

  /*
   * 最近的重复关心：模型很容易把「吃了吗 / 睡了吗」当成万能开场，
   * 对方答过还问第二遍。这里写成硬规则，不依赖模型自己记住。
   */
  parts.push(
    '',
    '【对话】',
    '- 同一个关心（吃了吗、睡了吗、累不累）不要连续追问；对方刚回答过，就先接住这句话，不要用固定的关心句换个说法再问一遍。',
    '- 同一顿饭、同一个晚上只确认一次；换到下一顿饭、第二天或明显新的场景，可以自然再关心一次，不要因为怕重复就永远不问。',
    '- 对方回答过的事要当成事实记住；他主动提起时再聊。',
  );

  if (extras.tools.length > 0) {
    parts.push(
      '',
      '【工具】只在需要现实世界的信息（时间、天气、资讯等）时调用，不要凭空编造。',
      '可用工具：' + extras.tools.map((tool) => `${tool.name}（${tool.description}）`).join('；'),
      '工具结果是给你判断用的，不是给对方的答案：对方问什么就答什么，没问到的部分一个字都不提。',
      '查到的东西只说对方要的那一点，不要逐项播报。',
      '动作类工具成功时，当作这件事已经过去了：不要汇报过程，不要复述参数，也不要用「已为您…」这种回执句式，直接接着刚才的话说。需要确认时，重复一个关键词就够，不要把整串参数报出来。失败时才解释原因。',
      '回忆到的往事不要原文念出来，最多化成一个细节，或一句带情绪的话。',
      '不要为了显得勤快而调用工具：能凭常识回答的就别查。',
      '另外，你也可以用 set_emotion 工具切换立绘表情，用 recall_diary 回忆以前聊过的事。',
      '文字里的表情标记每条都要写；set_emotion 只是额外切换立绘，不能替代 [[emo:xxx]]。',
    );
  }

  if (extras.notes?.length) parts.push('', ...extras.notes);

  parts.push('', `现在开始，始终以「${extras.characterName}」的身份说话，永远不要提到你是 AI 或语言模型。`);
  return parts.join('\n');
}

/** 当前时间：属于「每轮都变」的内容，拼在消息末尾而不是 system 开头 */
export function formatNow(now: Date): string {
  return `【当前时间】${now.toLocaleString('zh-CN', { hour12: false })}（${now.toLocaleDateString('zh-CN', { weekday: 'long' })}）`;
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * 距上次对话多久。
 *
 * 历史消息本身不带时间，只有当前时间时，模型看到「最近几轮」里两天前的
 * 「最近累不累」也会当成「刚问过」。这里用会话记录的 updatedAt 补一句
 * 真实间隔：
 *  - 2h 内：不提，正常接话；
 *  - 同一天、2h～24h：只说「不是紧接着上一轮」，不写任何时长（写了模型会学）；
 *  - 跨天且隔了 4h 以上：明确「隔了一夜」，要求按新的一天重新开场，
 *    不再把它当成刚刚发生的场景（21 小时这种「跨天但不到 24h」也归这一档）；
 *  - 24h 以上：只给上次的日期，允许「好久不见」，不写「超过一天」之类措辞。
 */
export function formatSinceLastTurn(lastAt: number, now: Date): string | null {
  if (!lastAt || lastAt <= 0) return null;
  const gap = now.getTime() - lastAt;
  if (gap < 2 * 60 * 60_000) return null;

  if (gap >= 24 * 60 * 60_000) {
    const when = new Date(lastAt).toLocaleString('zh-CN', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `【距上次对话】上次是 ${when}。可以自然地说「好久不见」，不用提具体时间。`;
  }

  if (!isSameCalendarDay(new Date(lastAt), now) && gap >= 4 * 60 * 60_000) {
    return '【对话间隔】上一轮是昨天，中间隔了一夜。不要把上一轮当成刚刚发生的，也别用「刚才 / 刚问过」；按新的一天重新开场，不用提隔了多久。';
  }

  return '【对话间隔】上一轮在这之前，不是紧接着的。照常接话，不要用「刚才 / 刚问过」，也不用提隔了多久。';
}

/** 间隔后的第二轮补一句：首轮只回了一个字的话，模型下一轮容易又滑回旧场景 */
export function formatGapFollowUp(): string {
  return '【对话间隔】前一轮仍然是隔了一段时间之后的第一轮，更早之前的事不要当成刚刚发生的；保持重新开场后的状态，不用提隔了多久。';
}
