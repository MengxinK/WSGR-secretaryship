import type { Emotion } from './emotion';

/* ------------------------------------------------------------------ */
/* 大模型                                                              */
/* ------------------------------------------------------------------ */

export interface ToolCall {
  id: string;
  name: string;
  /** 原始 JSON 字符串（流式拼接完成后解析） */
  argumentsText: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /**
   * 用户随消息发送的图片（data URL，目前最多 1 张）。
   * 只有 role = 'user' 会带；历史重放时旧图片会被替换成文字说明，避免每轮重发。
   */
  images?: string[];
  /** 程序为图片生成的客观描述（写入记忆/旧图重放时用，不展示在气泡里） */
  imageCaption?: string;
  /** assistant 发起工具调用时携带 */
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  /** role = tool 时对应哪个调用 */
  tool_call_id?: string;
  name?: string;
}

/** 一次调用的用量（缓存命中数只在服务商支持时才有） */
export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** 思维链占用的 completion token（用来确认「关思考」是否真的生效） */
  reasoningTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface LlmChunk {
  text?: string;
  toolCallDelta?: {
    index: number;
    id?: string;
    name?: string;
    argumentsText?: string;
  };
  finishReason?: string;
  /** 服务商在流末尾给出的用量统计 */
  usage?: LlmUsage;
}

export interface LlmClient {
  readonly provider: string;
  readonly model: string;
  /** 供 UI 展示的说明，例如「云端 · deepseek-chat」 */
  readonly label: string;
  /** 接口是否在本机（本地单槽不适合后台摘要）；未实现时按云端处理 */
  readonly isLocal?: boolean;
  chat(messages: ChatMessage[], opts?: LlmChatOptions): AsyncGenerator<LlmChunk, void, unknown>;
}

export interface LlmChatOptions {
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  /**
   * 思考模式：不传 = 用服务端默认。
   * 整理 / 摘要这类格式化任务传 'disabled'，省掉 reasoning token；
   * 各家参数不同，由客户端按地址与模型名适配。
   */
  thinking?: 'enabled' | 'disabled';
  signal?: AbortSignal;
  /**
   * 调试追踪标识（仅在 LLM_TRACE=1 时落盘）。
   * tag 区分用途（chat/caption/memory/preset-test），meta 里放 turnId 等归组信息。
   */
  trace?: {
    tag?: string;
    meta?: Record<string, unknown>;
  };
}

/** 供模块创建旁路客户端（例如记忆浓缩）用的完整配置 */
export interface LlmRuntimeConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
}

export interface LlmAccess {
  /** 当前对话用的模型（运行中热切换后会变，所以每次都要重新取） */
  current(): LlmClient;
  /** 用给定配置临时建一个客户端 */
  create(config: LlmRuntimeConfig): LlmClient;
}

/* ------------------------------------------------------------------ */
/* 工具（function calling）                                            */
/* ------------------------------------------------------------------ */

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema（object） */
  parameters: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  /** 回灌给模型的内容，务必是短文本或可序列化对象 */
  data?: unknown;
  error?: string;
  /** 是否同时向 UI 推送一条提示 */
  /** true = 提督自己没同意（拒绝 / 超时），不是系统出错；orchestrator 不加「失败：」前缀 */
  declined?: boolean;
  notify?: { level: 'info' | 'warn' | 'alert'; title: string; body?: string };
}

/* ------------------------------------------------------------------ */
/* 人格（角色）                                                        */
/* ------------------------------------------------------------------ */

export interface PersonaEmotionView {
  emotion: Emotion;
  label: string;
  /** 可直接用于 <img src> 的 URL（多张时是其中第一张，方便旧代码继续用） */
  url: string;
  /**
   * 这个表情所有可用立绘的 URL（含第一张）。
   * 同一表情可以有多张：`art/<表情>/` 下的每一张都会算进来，切换表情时前端随机抽一张。
   */
  urls: string[];
  exists: boolean;
  /**
   * 系统表情：只给界面临时过渡用（例如工具调用期间的「搜索中」）。
   * 不进模型可用的表情表，也不出现在右键菜单里 —— 它不是角色的一种"语气"。
   */
  system?: boolean;
  /**
   * 额外的基线表情：和 defaultEmotion 一样属于「平常状态」，不参与自动回落。
   * 例如白雪同时有「微笑」和「平静」两张常驻脸。
   */
  resting?: boolean;
  /**
   * 这个表情算「犹豫 / 停顿」：作为第二泡的表情时，间隔拉长到 2.5~5s。
   * 由 persona.json 的 pause 字段声明；没写就是普通表情。
   */
  pause?: boolean;
  /**
   * 这个表情作为第一泡时，额外多停留多久（毫秒）。
   * 由 persona.json 的 beat 字段声明；没写就是 0。
   */
  beat?: number;
}

/** 立绘模块对外的当前表情快照（welcome 用它把刷新后的脸接回来） */
export interface EmotionStateView {
  personaId: string;
  /** 当前实际显示的表情（已经考虑手动钉住） */
  emotion: Emotion;
  /** true = 右键/菜单手动选的，不自动回落，也不跨人格/重启保留 */
  pinned: boolean;
  /** 自然状态下当前阶段结束的绝对时间；基线或钉住时没有 */
  expiresAt?: number;
}

/**
 * 角色与提督的交流媒介（persona.json 的 medium）。
 * 目前只有隔屏预设：她有自己的世界，和提督不在同一个物理空间，只通过屏幕对话。
 * 缺省或未知值按 screen 处理。
 */
export type PersonaMedium = 'screen';

/** 一个人格对外的只读视图（模块与前端都只看这个） */
export interface PersonaView {
  id: string;
  name: string;
  description?: string;
  /** 交流媒介预设；省略或未知时按 screen */
  medium: PersonaMedium;
  defaultEmotion: Emotion;
  scale: number;
  anchor: 'bottom' | 'center';
  emotions: PersonaEmotionView[];
  /**
   * 显式配置模式下，art/ 里有、persona.json 的 emotions 里还没登记的键。
   * 设置面板用它提示「补全表情配置」；零配置模式恒为空。
   */
  unregistered?: string[];
  /** 人设正文是否存在 */
  hasPrompt: boolean;
  /** （可选）摘要等第三人称叙述里怎么称呼对方；没写时用「提督」。 */
  userTitle?: string;
  /**
   * （可选）「程序发起的提醒」该用什么口吻，例如「轻声提醒就好，别像播报」。
   *
   * 只对远征到点这类主动开口生效，**不写进 system prompt**：那是每轮都发的前缀，
   * 把提醒口吻塞进去会让角色平时聊天也带上那股劲儿。见 EXPEDITION_PLAN §6.3。
   */
  reminderVoice?: string;
}

/** 模块通过它读取人格清单，不需要知道磁盘结构 */
export interface PersonaSource {
  list(): PersonaView[];
  active(): PersonaView | undefined;
  activeId(): string;
}

/* ------------------------------------------------------------------ */
/* 事件总线                                                            */
/* ------------------------------------------------------------------ */

export type RpEvent =
  | { type: 'user.message'; sessionId: string; text: string; images?: string[]; at: number }
  /**
   * 回复相关的三个事件都带 personaId：这一轮**属于哪个角色**。
   * 生成过程中用户可能切换人格，前端据此丢弃"不属于当前角色"的增量，
   * 否则白雪讲到一半的话会接着显示在雪见的对话框里。
   */
  | { type: 'assistant.delta'; sessionId: string; personaId?: string; text: string; at: number }
  /**
   * 一条气泡说完了（模型用了 [[bubble]] 分隔）。
   * text 是这条的完整可见文本（已剥掉表情标记），前端据此收尾当前气泡；
   * 下一条 delta 到来时会自动新建气泡。
   */
  | {
      type: 'assistant.bubble';
      sessionId: string;
      personaId?: string;
      text: string;
      emotion?: Emotion;
      at: number;
    }
  | {
      type: 'assistant.done';
      sessionId: string;
      personaId?: string;
      /** 整轮纯文本（气泡之间用换行，不含 [[bubble]]），给 TTS/通知用 */
      text: string;
      /** 最后一条气泡的文本：前端只替换最后一条，避免把整轮塞进一个气泡 */
      lastText?: string;
      /** 最后一轮的可见气泡数组，仅作元数据/TTS 预留，前端不用它批量追加 */
      bubbles?: string[];
      emotion?: Emotion;
      at: number;
    }
  | { type: 'assistant.error'; sessionId: string; personaId?: string; message: string; at: number }
  /**
   * 立绘表情变化。source 的含义：
   *  - tag     模型回复开头的 [[emo:xxx]]
   *  - tool    模型调用 set_emotion
   *  - ui      右键/托盘手动选择（钉住，不自动回落）
   *  - decay   计时器自然降温的下一阶段
   *  - persona 切人格后恢复该人格当前的自然表情
   *
   * decay 事件带 from（离开的那个表情），前端用它丢弃迟到/不属于当前阶段的降温；
   * personaId 让多客户端/非当前人格主动开口时不把脸记到别人头上。
   */
  | {
      type: 'emotion.change';
      emotion: Emotion;
      source: 'tag' | 'tool' | 'ui' | 'decay' | 'persona';
      personaId?: string;
      from?: Emotion;
      at: number;
    }
  | { type: 'persona.change'; persona: PersonaView; previousId?: string; at: number }
  /**
   * 角色切换的中间态：true = 正在收尾旧角色 / 让新角色开口，前端应禁用输入。
   * 手动切换不发这个事件（它是同步接口，按钮自己管 loading）。
   */
  | {
      type: 'persona.switching';
      switching: boolean;
      from?: string;
      to?: string;
      name?: string;
      at: number;
    }
  | { type: 'tool.call'; name: string; args: unknown; at: number }
  | {
      type: 'tool.result';
      name: string;
      ok: boolean;
      preview: string;
      at: number;
    }
  | {
      type: 'module.notify';
      moduleId: string;
      level: 'info' | 'warn' | 'alert';
      title: string;
      body?: string;
      /**
       * 静默提示：系统通知照弹，但不响、不震动。
       * 目前只有远征模块的「夜间免打扰」会传 true；不传 = 正常提示音。
       */
      silent?: boolean;
      at: number;
    }
  | { type: 'tick'; at: number }
  /** 一次大模型调用的用量（用来观察 prompt 缓存到底有没有生效） */
  | { type: 'llm.usage'; sessionId: string; model: string; usage: LlmUsage; at: number }
  /** 历史超出窗口、旧对话即将被丢弃（模块可借此先落盘） */
  | { type: 'history.truncated'; sessionId: string; dropped: number; kept: number; at: number }
  /** 模块更新了自己的持久化内容（例如写完日记），提示前端刷新 */
  | { type: 'memory.updated'; moduleId: string; personaId: string; summary?: string; at: number }
  /**
   * 有待确认的设置修改。
   * 不带 sessionId：所有客户端都要收到（手机批了桌面也要关掉那张卡）。
   */
  | { type: 'settings.pending'; proposal: SettingsProposalView; at: number }
  /** 某张提案的结局；卡片按 id 关闭，多端同步靠它 */
  | {
      type: 'settings.resolved';
      id: string;
      /** conflict = 用户批了，但审批期间值已被别人改动，所以没写进去 */
      decision: 'approve' | 'deny' | 'timeout' | 'superseded' | 'conflict';
      applied: boolean;
      location?: LocationPreference;
      at: number;
    }
  /**
   * 角色/模型改了窗口与立绘（只影响当前设备）。
   * 桌面主进程据此应用窗口大小/气泡透明度；渲染进程应用气泡与立绘。
   */
  | {
      type: 'app.ui';
      windowSize?: UiWindowSize;
      bubbleOpacity?: number;
      /** 立绘大小百分比：100 = 原图，50–200 */
      artZoom?: number;
      artX?: number;
      artY?: number;
      at: number;
    }
  /**
   * 胶囊提示：程序自己要说一句话时用（IP 猜你住哪、自动改了设置…）。
   * **永远不进 messages 数组**——它会切断流式续写（见 SETTINGS_PLAN §10 P2）。
   */
  | {
      type: 'app.toast';
      level: 'info' | 'warn' | 'alert';
      title: string;
      body?: string;
      /** 自动消失时间，默认 4000ms */
      ttlMs?: number;
      /**
       * 同一批「直接修改」的设置提示合并成一条（「本次共修改 N 项」）。
       * 只给 auto 档的 applied toast 打标；普通通知/报错不合并。
       */
      group?: 'settings-auto';
      /** 可撤销时给：点击后走 POST /api/settings/revert */
      action?: { kind: 'undo'; id: string; label: string };
      at: number;
    };

export type RpEventType = RpEvent['type'];
export type RpEventOf<T extends RpEventType> = Extract<RpEvent, { type: T }>;

export interface EventBus {
  on<T extends RpEventType>(type: T, handler: (event: RpEventOf<T>) => void | Promise<void>): () => void;
  /** 订阅全部事件（WS 广播用），返回取消订阅函数 */
  onAny(handler: (event: RpEvent) => void): () => void;
  emit(event: RpEvent): void;
}

/* ------------------------------------------------------------------ */
/* 存储                                                                */
/* ------------------------------------------------------------------ */

export interface Storage {
  readJson<T>(key: string, fallback: T): Promise<T>;
  writeJson<T>(key: string, value: T): Promise<void>;
  /**
   * 追加一行 JSONL（审计日志用）。
   * 为什么不用 writeJson 反复读写整个数组：审计是只增不改的流水，
   * 整体重写既浪费又会在"写到一半进程被杀"时把历史一起弄坏。
   */
  appendLine(key: string, value: unknown): Promise<void>;
  /** 按行读回 JSONL（解析失败的行直接跳过，坏一行不影响其余） */
  readLines<T>(key: string): Promise<T[]>;
  remove(key: string): Promise<void>;
  /** 返回 data 目录下的绝对路径，便于模块自己存文件 */
  resolve(key: string): string;
}

/* ------------------------------------------------------------------ */
/* 应用设置（类型放 shared，读写实现放 core）                            */
/* ------------------------------------------------------------------ */

export interface MemoryPreferences {
  /** 关掉后不再读写记忆 */
  enabled: boolean;
  /** 空闲多久写一次日记（分钟） */
  idleMinutes: number;
  /** 关键词命中时最多注入几条 */
  recallTopK: number;
  recallSkipRecentDays: number;
  /** 注入记忆块的 token 预算（按字符估算） */
  tokenBudget: number;
  /** null = 复用当前对话模型 */
  summaryModel: LlmRuntimeConfig | null;
  /** 退出时整理：default = 按端点判断，never = 不等待，数字 = 等待秒数 */
  quitFlush: QuitFlushPolicy;
  /** 日记换日时间（0 = 自然日）。设 2 时，凌晨 2 点前算前一天 */
  dayBoundaryHour: number;
}

/** 「退出时整理」的档位；数字单位是秒 */
export type QuitFlushPolicy = 'default' | 'never' | number;

export interface AppPreferences {
  activePersona?: string;
  /** 已废弃：由 historyTokenBudget 取代，保留只为读取旧设置 */
  historyWindow: number;
  /** 上下文预算（token）：一次请求允许的最大 prompt 大小，超过 80% 触发批量压缩 */
  historyTokenBudget: number;
  memory: MemoryPreferences;
  /** 驻地；缺失 = 还没定位过（见 LocationPreference） */
  location?: LocationPreference;
  /** 权限档位（只管"模型发起的写入"，程序自己的自动探测不受它管） */
  permissions: SettingsPermissions;
}

/** 驻地来源：auto = IP 探测，manual = 用户拍的，model = 角色改的 */
export type LocationSource = 'auto' | 'manual' | 'model';

export interface LocationPreference {
  /** 城市名，例如「杭州」；存名字是为了显示与提示词，不靠它查天气 */
  name: string;
  /** 省级行政区（可选），只用于显示「杭州（浙江省）」 */
  admin1?: string;
  latitude: number;
  longitude: number;
  /** 用户点过「保持」之后变成 manual，自动探测就此停下 */
  source: LocationSource;
  /** 上次探测成功的时间（manual 时保留历史值） */
  detectedAt: number;
  /** 用户拒绝过的探测结果，避免同一个错误结果天天问 */
  declinedCity?: string;
}

/**
 * 三档开关：
 *  - off  → 工具不注册，模型根本不知道有这功能
 *  - ask  → 每次写都要人点头（默认）
 *  - auto → 直接写，只发一条可撤销的胶囊
 */
export type SettingsPermissionTier = 'off' | 'ask' | 'auto';

export interface SettingsPermissions {
  settings: SettingsPermissionTier;
}

/** 模块读取设置的最小接口 */
export interface PreferencesSource {
  current(): AppPreferences;
}

/* ------------------------------------------------------------------ */
/* 设置写入（提案 / 审批，只允许模型通过专用工具表达意图）                */
/* ------------------------------------------------------------------ */

export interface SettingsDiffRow {
  label: string;
  from: string;
  to: string;
}

/**
 * 设置域。一个域 = 一张卡 + 一份域内快照，域内原子生效。
 * 以后加「记忆」等域时只扩展这个联合类型，不改提案 / 审计的主流程。
 */
export type SettingsKey = 'location' | 'expedition' | 'persona' | 'ui';

/** 描述符 apply 时拿到的上下文（由主程序填，模块不接触审批细节） */
export interface SettingsApplyContext {
  /** true = 这是用户点了「允许」之后落的盘，需要 CAS 防审批期间被改 */
  cas?: boolean;
  /** CAS 的期望旧值（只在 cas=true 时有意义） */
  expectBefore?: unknown;
  tool?: string;
  reason?: string;
  now: number;
}

export interface SettingsApplyResult {
  ok: boolean;
  error?: string;
  /** 实际写进去的值（可能与 normalize 后的略不同，例如补了时间戳） */
  value?: unknown;
  /** CAS 冲突时磁盘上的当前值 */
  current?: unknown;
  /** 回灌给模型的可读结果 */
  data?: Record<string, unknown>;
}

/** 桌宠窗口尺寸档；只有桌面端有效 */
export type UiWindowSize = 'small' | 'medium' | 'large';

/** 当前设备的界面快照（不含窗口尺寸时为浏览器 / 手机） */
export interface UiSnapshot {
  windowSize?: UiWindowSize;
  /** 气泡底色不透明度 0–1 */
  bubbleOpacity?: number;
  /** 立绘大小百分比：100 = 原图，50–200 */
  artZoom?: number;
  /** 立绘左右位移 -250–250，正数向右 */
  artX?: number;
  /** 立绘上下位移 -250–250，正数向上 */
  artY?: number;
}

/**
 * 一个设置域的读写适配器。
 *
 * 为什么把「域」抽象出来：提案 / 审批 / CAS / 审计 / 批量只有一套实现，
 * 各域只描述"怎么读、怎么校验、怎么写、怎么显示 diff"，加域时不用再动主流程。
 */
export interface SettingsKeyDescriptor {
  key: SettingsKey;
  /** 卡片上的「改什么」，例如「驻地」「远征设置」 */
  label: string;
  read(): unknown;
  normalize(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string };
  /**
   * 档位相关的前置校验（persona 的边界在这里做）。
   * 在 normalize 之后、决定"直接写还是弹卡"之前调用；失败时**不弹卡**，直接把话回给模型。
   */
  precheck?(value: unknown, tier: SettingsPermissionTier): { ok: true } | { ok: false; error: string };
  apply(value: unknown, ctx: SettingsApplyContext): Promise<SettingsApplyResult>;
  /** 多行 diff；批量修改时每项一行 */
  diff(before: unknown, after: unknown): SettingsDiffRow[];
  /** 卡片上固定的「副作用」行 */
  sideEffects(before: unknown, after: unknown): string[];
  /** CAS 与「值没变就不打扰」的比较；默认 JSON 深比较 */
  equals?(a: unknown, b: unknown): boolean;
  /** false = 这个域在 auto 档也不直接写（persona 用） */
  autoAllowed?: boolean;
  /** false = 不写服务端审计（UI 设置的值在客户端，服务端不拥有） */
  audit?: boolean;
  /** false = 不提供撤销（persona / ui 用） */
  revertible?: boolean;
  /** 卡上「允许」之后的结果文案，默认「已生效」 */
  resultLabel?: string;
  /** true = auto 档不弹通用胶囊（persona 自己弹「正在叫…来」） */
  suppressAutoToast?: boolean;
  /**
   * 程序发起（origin=program）时的按钮文案。
   * 驻地是「保持杭州 / 改用上海」；不实现就用通用的「拒绝 / 允许」。
   */
  programLabels?(before: unknown, after: unknown): { approve: string; deny: string };
  /** 程序发起的提案被用户拒绝时的额外收尾（驻地用来记住 declinedCity） */
  onDenied?(before: unknown, after: unknown): Promise<Record<string, unknown> | void>;
  /**
   * 提督拒绝 / 确认卡超时之后，回灌给模型的那句话。
   * 只说「人没同意」，不要出现「失败」「拒绝」，也不要说成系统故障；
   * 不实现就用通用文案（四个域共用）。
   */
  denialHint?(decision: 'denied' | 'timeout', before: unknown, after: unknown): string;
}

/** 下发给前端的提案视图：**不含 before/after 的值**（防 TOCTOU） */
export interface SettingsProposalView {
  id: string;
  createdAt: number;
  expiresAt: number;
  /** program = 程序自己发起的（IP 探测结果变了），model = 角色发起的 */
  origin: 'model' | 'program';
  tool?: string;
  key: SettingsKey;
  /** 显示名，例如「驻地」 */
  label: string;
  diff: SettingsDiffRow[];
  /** 卡片上固定的「副作用」一行；没有就写「无」 */
  sideEffects: string[];
  /** 模型填的依据，或程序给的说明 */
  reason?: string;
  /** 按钮文案由服务端给：program 是「保持杭州 / 改用上海」，model 是「拒绝 / 允许」 */
  approveLabel: string;
  denyLabel: string;
  /** 「允许」之后显示的结果文案（persona 是「已安排」） */
  resultLabel?: string;
  /** 这张卡写出来的记录能不能撤销 */
  revertible?: boolean;
}

/** 模块能拿到的设置写入端口（由主程序实现，模块不碰 settings.json） */
export interface SettingsChangeRequest {
  key: SettingsKey;
  /** 域内 patch；由对应 descriptor.normalize 校验（驻地是整个 LocationPreference） */
  value: unknown;
  /** 必填：确认卡上唯一能让人判断"它是不是听错了"的线索，也是审计里最有价值的一列 */
  reason: string;
  tool?: string;
  /** 边界校验证据（persona 用）：本轮提督原话，不能只信模型转述 */
  evidence?: { userText: string; turnId?: string };
}

export interface SettingsChangeOutcome {
  /** 是否真的落盘了 */
  ok: boolean;
  /** ok 时：这次写是哪来的（直接写 / 提督确认） */
  appliedBy?: 'auto' | 'approve';
  /** true = 提督没同意（拒绝 / 超时），不是系统出错；工具层原样透传 */
  declined?: boolean;
  /** 回灌给模型的可读结果 */
  data?: Record<string, unknown>;
  error?: string;
}

/**
 * 模块侧的设置写入端口。
 * 模块只负责"把口语变成结构化值"（例如把「滨江」解析成坐标），
 * 之后的校验、审批、CAS、审计全在主程序里——这样白名单与审计只有一处实现。
 */
export interface SettingsAccess {
  /** 当前档位，模块据此决定要不要把工具暴露给模型 */
  tier(): SettingsPermissionTier;
  /** 请求写入；内部走 校验 → 提案 → 审批 → CAS → 审计，返回值可直接回灌模型 */
  propose(request: SettingsChangeRequest): Promise<SettingsChangeOutcome>;
  /**
   * 注册一个设置域（远征这类"状态在模块里"的域由模块自己注册）。
   * 同一个 key 重复注册以最后一次为准，方便热重载与测试。
   */
  register(descriptor: SettingsKeyDescriptor): void;
}

/* ------------------------------------------------------------------ */
/* 主动开口（模块让角色自己说一句话）                                    */
/* ------------------------------------------------------------------ */

/**
 * 一次「让角色开口」的请求。
 *
 * 与普通对话的区别：`instruction` 是**程序给角色的指令**（例如「第5舰队到点了」），
 * 不是提督说的话。主程序把它当作临时 user 消息塞进这一轮请求，但**不写进会话文件**，
 * 否则提督下次翻历史会看见一串自己没说过的话。
 */
export interface SpeakRequest {
  /** 事实性指令：说清"发生了什么"，台词由角色自己组织 */
  instruction: string;
  /** 指定由谁说；省略 = 当前人格。人格在开口前钉死，中途切换不会写串 */
  personaId?: string;
  /** 发起方，只用于日志（例如 'expedition'） */
  source?: string;
}

export interface SpeakResult {
  ok: boolean;
  /**
   * busy  = 提督正在对话，这一轮不能说（模块自己退避重试）
   * empty = 模型没给出正文（只有表情标签之类）
   * error = 调用失败
   * unavailable = 端口没接上（调试时只跑部分模块）
   */
  reason?: 'busy' | 'empty' | 'error' | 'unavailable';
  /** 真正说出来的那句话（已剥离表情标签） */
  text?: string;
  emotion?: Emotion;
  /** 实际说话的角色的 id */
  personaId?: string;
}

/** 模块侧的主动开口端口（由主程序实现，见 ModuleContext.speak） */
export interface SpeakPort {
  speak(request: SpeakRequest): Promise<SpeakResult>;
}
/* ------------------------------------------------------------------ */
/* 模块                                                                */
/* ------------------------------------------------------------------ */

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  child(scope: string): Logger;
}

/** 避免 shared 依赖 fastify：只暴露模块真正需要的最小 HTTP 能力 */
export interface HttpLike {
  get(path: string, handler: (req: any, reply: any) => unknown): void;
  post(path: string, handler: (req: any, reply: any) => unknown): void;
}

/** 一个已加载插件的界面信息（由主程序扫描 plugins/ 后生成） */
export interface PluginUiEntry {
  id: string;
  name: string;
  /** 插件 UI 目录的绝对路径，服务端只从这里读文件 */
  uiDir: string;
  /** iframe 访问地址 */
  url: string;
}

export interface ModuleRuntimeInfo {
  /** 模块可读的全局信息 */
  rootDir: string;
  configDir: string;
  assetsDir: string;
  /** 人格目录 models/（每个角色一个子目录，内含 art/ 与 memory/） */
  modelsDir: string;
  dataDir: string;
  /** 是否运行在桌宠壳里；网页版为 false。插件据此决定要不要启动本机辅助进程 */
  desktop: boolean;
  /**
   * 当前主服务的实际监听端口（桌宠会从一组端口里挑空闲的那个）。
   * 需要把本机旁路进程的数据交回当前主服务的插件用它拼本机回环地址。
   */
  serverPort: number;
  /** 当前注册的全部模块 id */
  modules: string[];
}

export interface ModuleContext {
  bus: EventBus;
  log: Logger;
  storage: Storage;
  runtime: ModuleRuntimeInfo;  /** 可供切换的人格清单（立绘模块据此出图） */
  personas: PersonaSource;
  /** 大模型访问入口：当前对话模型 + 临时建客户端（记忆浓缩等旁路任务） */
  llm: LlmAccess;
  /** 应用设置（历史窗口、记忆偏好…） */
  preferences: PreferencesSource;
  /**
   * 设置写入端口（提案/审批/审计都在主程序里）。
   * 可选：调试时可能只跑部分模块，模块侧必须容忍它不存在。
   */
  settings?: SettingsAccess;
  /**
   * 主动开口：让角色自己说一句话（远征到点提醒这类"程序发起、角色执行"的场景）。
   * 可选：调试时可能只跑部分模块；拿不到就安静地不说话，别让模块崩。
   */
  speak?: SpeakPort;
  /** 读取 config/ 下的 JSON 配置，找不到返回 fallback */
  readConfigJson<T>(file: string, fallback: T): Promise<T>;
}

/* ------------------------------------------------------------------ */
/* 模块与主程序之间的两个扩展钩子                                       */
/* ------------------------------------------------------------------ */

/** 组装请求时传给 buildPromptBlock 的上下文 */
export interface PromptContext {
  personaId: string;
  userText: string;
  /** 最近若干轮对话（只读，供模块判断相关性） */
  recent: ChatMessage[];
  now: Date;
}

/** 一轮对话结束后传给 onTurnComplete 的上下文 */
export interface TurnContext {
  personaId: string;
  sessionId: string;
  userText: string;
  assistantText: string;
  at: Date;
  /**
   * 这一轮实际调用过的工具名（去重，按调用顺序）。
   * 记忆整理用它判断「这轮发生了操作副作用」，但工具本身绝不进日记。
   */
  tools?: string[];
  /**
   * 这一轮是不是离线演示（mock）生成的。
   * 记忆模块据此**不写** pending —— 假对话不该变成真记忆。
   */
  mock?: boolean;
}

/**
 * 切换人格**之前**的收尾钩子。
 * 这一刻 activeId 还是旧人格，模块可以安心处理"要离开的这个角色"的收尾工作
 * （记忆模块就在这里把还没整理的对话先写成日记，避免换人以后再也轮不到它）。
 */
export interface PersonaSwitchContext {
  fromId: string;
  toId: string;
  now: Date;
}

/**
 * 退出前收尾的结果。
 * done/timeout/error 是"尝试过"，skipped/empty 是"没尝试 / 没内容"，气泡台词分开抽样。
 */
export type QuitStatus = 'done' | 'skipped' | 'timeout' | 'empty' | 'error';

export interface QuitOptions {
  /** 绝对时刻戳：到这个时间必须停手（不是"还能跑多久"） */
  deadline: number;
  /** 到点或用户点了「强制退出」时触发；模块必须把它透传给模型调用 */
  signal: AbortSignal;
  /**
   * 这次退出明确不整理（用户选了「不等待」，或按端点判断该跳过）。
   * 模块收到后要**立刻返回**，并且不要再在 onDispose 里补一次 ——
   * 否则界面上说着"今天不写了"，后台却还在偷偷调模型。
   */
  skip?: boolean;
}

export interface QuitResult {
  status: QuitStatus;
  /** 还没整理完的轮数，供日志与台账使用 */
  pendingTurns?: number;
}

/**
 * 工具调用上下文：本轮提督原话、当前角色、会话与轮次。
 * 只有需要"按用户原话做硬校验"的工具（persona 切换）会用到，其它模块忽略。
 * 关键：模型转述可以用来理解意图，但边界判断必须看这里的原话。
 */
export interface ToolCallContext {
  userText: string;
  personaId: string;
  sessionId: string;
  turnId?: string;
  /**
   * 本轮之前最后一条助手回复（原文）。
   * 用来判断「上一句问要不要切、这一句答是」这种跟随确认；
   * 只在这一种场景使用，不能当成通用上下文。
   */
  lastAssistantText?: string;
  /**
   * 程序已经消费掉的「待确认切换」目标 id。
   * 助手上一句用「她」而不是名字提问时，工具凭这个也能认出提督答的「好」。
   */
  confirmedTargetId?: string;
  /** 「问是谁」之后提督点名的那位：工具据此放行一句只有名字的回答 */
  clarifiedTargetId?: string;
  /** 最近 8 个用户回合内唯一被点名的角色（排除当前角色），代词校验用 */
  focusPersonaId?: string;
  focusPersonaName?: string;
}

export interface RPModule {
  id: string;
  displayName: string;
  /** ready = 已实现；stub = 预留接口；error = 初始化失败 */
  status?: 'ready' | 'stub' | 'error';
  /** 暴露给大模型的工具 */
  tools?: ToolSpec[];
  onInit?(ctx: ModuleContext): Promise<void>;
  /** 主程序每隔 N 秒调用一次，远征提醒 / 天气刷新挂这里 */
  onTick?(now: Date): Promise<void>;
  onEvent?(event: RpEvent): Promise<void>;
  /** 主程序按名字把 LLM 的 tool_call 转发到这里 */
  callTool?(name: string, args: unknown, context?: ToolCallContext): Promise<ToolResult>;
  onHttp?(http: HttpLike): void;
  /**
   * 组装请求时被调用，返回要注入的文字块（null = 本轮不参与）。
   * 主程序只负责把各模块的块拼起来，完全不知道块里是什么内容。
   */
  buildPromptBlock?(ctx: PromptContext): Promise<string | null>;
  /** 一轮对话结束后调用（后台跑，不阻塞回复） */
  onTurnComplete?(ctx: TurnContext): Promise<void>;
  /**
   * 切换人格之前调用（主程序会 await 它再切）。
   * 用于把「即将离开的这个角色」的收尾工作做完。
   */
  onPersonaSwitch?(ctx: PersonaSwitchContext): Promise<void>;
  /**
   * 退出前的收尾（要花时间的整理放这里，例如记忆模块写日记）。
   * 与 onDispose 的分工：这里**可以等**、有截止时间与中断信号；onDispose 只做纯粹的释放。
   * 返回结果让主进程决定界面该说什么，失败也由模块自己保留数据。
   */
  prepareQuit?(opts: QuitOptions): Promise<QuitResult>;
  /** 供 /api/health 展示的自述信息 */
  describe?(): Record<string, unknown>;
  onDispose?(): Promise<void>;
}
