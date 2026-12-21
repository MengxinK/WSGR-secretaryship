/**
 * 表情词汇表。
 *
 * 基础表情是「没有自定义表情的角色」回落到的那一套；
 * 每个角色可以在自己的 models/<id>/persona.json 里声明任意多个表情
 * （`emotions` 的键就是表情名，值可以是图片路径，也可以是 { file, label }）。
 */

/** 基础表情键 */
export const EMOTIONS = [
  'smile',
  'reluctant',
  'disappointed',
  'worried',
  'teasing',
  'angry',
] as const;

/** 表情键：现在允许任意字符串（每个角色可自定义） */
export type Emotion = string;

export const DEFAULT_EMOTION: Emotion = 'smile';

/** 给人和模型看的中文名（基础集的默认标签） */
export const EMOTION_LABELS: Record<string, string> = {
  smile: '微笑',
  reluctant: '勉强',
  disappointed: '失望',
  worried: '担心',
  teasing: '玩味',
  angry: '生气',
};

/** 一个表情的规范附加字段；生成 persona.json 和零配置运行时共用 */
export interface EmotionDefaults {
  /** 界面过渡用的系统表情（搜索中 / 写日记中），不进模型可选列表 */
  system?: boolean;
  /** 和 defaultEmotion 一样算「平常脸」，不参与自动回落 */
  resting?: boolean;
  /** 作为第二泡时拉长间隔 */
  pause?: boolean;
  /** 作为第一泡时额外停留的毫秒数 */
  beat?: number;
}

/**
 * 已知表情的规范值，来自现有几个人格的实测配置。
 *
 * 只用于「零配置自动扫描」和「生成配置」；手写 persona.json 里的值永远优先。
 */
const EMOTION_DEFAULTS: Record<string, EmotionDefaults> = {
  smile: { resting: true },
  calm: { resting: true },
  laugh: { beat: 300 },
  shy: { pause: true, beat: 300 },
  dazed: { pause: true, beat: 400 },
  crying: { pause: true, beat: 500 },
  puzzled: { pause: true, beat: 200 },
  reluctant: { pause: true, beat: 200 },
  wry: { pause: true, beat: 200 },
  angry: { beat: 500 },
  shocked: { beat: 300 },
  search: { system: true },
  diary: { system: true },
};

/** 中文文件夹名 / 标签 → 规范键 */
const EMOTION_ALIASES: Record<string, string> = {
  微笑: 'smile',
  平静: 'calm',
  笑: 'laugh',
  大笑: 'laugh',
  害羞: 'shy',
  又气又羞: 'shy',
  恍惚: 'dazed',
  困倦: 'dazed',
  哭泣: 'crying',
  困惑: 'puzzled',
  考虑: 'puzzled',
  为难: 'reluctant',
  无奈: 'wry',
  苦笑: 'wry',
  生气: 'angry',
  惊讶: 'shocked',
  错愕: 'shocked',
  搜索: 'search',
  搜索中: 'search',
  日记: 'diary',
  写日记: 'diary',
  写日记中: 'diary',
};

/**
 * 按表情键或中文标签取规范字段。
 * 未知表情返回 undefined（生成时只写 label / 文件路径）。
 */
export function emotionDefaults(name: string): EmotionDefaults | undefined {
  const raw = String(name ?? '').trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  const key = EMOTION_DEFAULTS[lower] ? lower : (EMOTION_ALIASES[raw] ?? EMOTION_ALIASES[lower]);
  return key ? EMOTION_DEFAULTS[key] : undefined;
}

/**
 * 把系统表情的键或中文标签归一到规范类型。
 *
 * 配置可能写成 `search` / `diary`，也可能直接用中文键（搜索中 / 写日记）。
 * 前端切换过渡立绘时按这个归一值找当前人格实际使用的键。
 */
export function systemEmotionOf(name: string): 'search' | 'diary' | undefined {
  const raw = String(name ?? '').trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === 'search' || lower === 'diary') return lower;
  const alias = EMOTION_ALIASES[raw] ?? EMOTION_ALIASES[lower];
  return alias === 'search' || alias === 'diary' ? alias : undefined;
}

/** 一个角色可用的表情 */
export interface EmotionOption {
  /** 模型要在 [[emo:xxx]] 里写的键 */
  key: string;
  /** 界面上显示的中文名 */
  label: string;
}

/** 基础表情的选项列表 */
export function baseEmotionOptions(): EmotionOption[] {
  return EMOTIONS.map((key) => ({ key, label: EMOTION_LABELS[key] ?? key }));
}

/** 从人格视图的表情列表取出「模型可用表情」选项 */
export function optionsFromPersona(
  emotions: Array<{ emotion: string; label: string }>,
): EmotionOption[] {
  return emotions.map((item) => ({ key: item.emotion, label: item.label }));
}

/** 取某个表情的显示名（优先用角色自定义的标签） */
export function labelOf(key: string, options?: EmotionOption[]): string {
  return options?.find((item) => item.key === key)?.label ?? EMOTION_LABELS[key] ?? key;
}

/** 模型可能吐出的各种写法 → 基础表情键 */
const ALIASES: Record<string, string> = {
  smile: 'smile',
  happy: 'smile',
  joy: 'smile',
  neutral: 'smile',
  normal: 'smile',
  gentle: 'smile',
  grin: 'smile',
  微笑: 'smile',
  开心: 'smile',
  高兴: 'smile',
  平静: 'smile',

  reluctant: 'reluctant',
  awkward: 'reluctant',
  embarrassed: 'reluctant',
  troubled: 'reluctant',
  勉强: 'reluctant',
  为难: 'reluctant',
  尴尬: 'reluctant',

  disappointed: 'disappointed',
  sad: 'disappointed',
  depressed: 'disappointed',
  sigh: 'disappointed',
  失望: 'disappointed',
  难过: 'disappointed',
  伤心: 'disappointed',

  worried: 'worried',
  worry: 'worried',
  anxious: 'worried',
  concerned: 'worried',
  担心: 'worried',
  担忧: 'worried',
  焦虑: 'worried',

  teasing: 'teasing',
  playful: 'teasing',
  smug: 'teasing',
  smirk: 'teasing',
  mischievous: 'teasing',
  玩味: 'teasing',
  戏谑: 'teasing',
  坏笑: 'teasing',
  调皮: 'teasing',

  angry: 'angry',
  mad: 'angry',
  annoyed: 'angry',
  angry_face: 'angry',
  生气: 'angry',
  愤怒: 'angry',
  恼怒: 'angry',
};

function canonical(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

export function isEmotion(value: unknown): value is string {
  return typeof value === 'string' && (EMOTIONS as readonly string[]).includes(value);
}

/** 任意写法 → 基础表情键；无法识别返回 undefined */
export function normalizeEmotion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = canonical(raw);
  if (!key) return undefined;
  return ALIASES[key] ?? ALIASES[key.replace(/_/g, '')] ?? undefined;
}

/**
 * 在「某个角色可用的表情集」里解析一个表情。
 *
 * 优先按角色的键与标签匹配（这样 13 个自定义表情都能被认出来），
 * 匹配不到再退回基础别名表；都没有就返回 undefined（调用方保持当前立绘）。
 */
export function resolveEmotion(raw: unknown, options: EmotionOption[]): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = canonical(raw);
  if (!key) return undefined;

  const exact = options.find((item) => canonical(item.key) === key);
  if (exact) return exact.key;

  const byLabel = options.find((item) => canonical(item.label) === key);
  if (byLabel) return byLabel.key;

  // 角色自定义了同名标签但键不同（例如 label「得意」key「smug」）
  const loose = options.find(
    (item) => canonical(item.label).includes(key) || key.includes(canonical(item.key)),
  );
  if (loose) return loose.key;

  const base = normalizeEmotion(key);
  if (base && options.some((item) => item.key === base)) return base;
  return undefined;
}

/**
 * 写进 system prompt 的说明文本（按角色实际可用的表情生成）。
 *
 * 三次踩坑的记录：
 *  1. 早先写「表情和上一条一样就省略」——模型并不知道屏幕上现在是哪张脸，
 *     于是「一样就省略」被理解成「拿不准就省略」，整条不写，立绘一直挂着旧脸。
 *  2. 后来只留一个 `[[emo:calm]]` 示例——模型直接把示例的键抄走了，14 条探针里
 *     8 条 calm，10 种表情一次都没出现。所以现在给两条**对照**示例（一羞一生气），
 *     并且明确说「语气稳不等于脸平」。
 *  3. 长会话里历史消息保存时剥掉了表情标记，模型照着「历史都不写」模仿，标记率
 *     随历史长度下降（60+ 条时实测 0/11）。所以删掉「只用来判断要不要省略」，
 *     改成「即使一样也要写」，不再留可以省略的口子。
 */
export function emotionPromptHint(options: EmotionOption[]): string {
  const table = options.map((item) => `${item.key}=${item.label}`).join('、');
  /*
   * 示例里的键必须真的在角色可选列表里。
   * 以前写死 shy / angry：零配置角色用中文文件夹名时会给出不存在的键，
   * 模型照着示例写反而换不了表情。优先找 shy / 害羞、angry / 生气，
   * 找不到就退到列表里的前两个键。
   */
  const pick = (key: string, label: string): string | undefined =>
    options.find((item) => item.key === key || item.label === label)?.key;
  const shy = pick('shy', '害羞') ?? options[1]?.key ?? options[0]?.key ?? 'shy';
  const angry = pick('angry', '生气') ?? options[options.length - 1]?.key ?? shy;
  return [
    '【表情约定】每条气泡开头都要写一个表情标记，格式为 [[emo:xxx]]，紧接着才是正文。',
    '每条都要写。语气可以稳，脸上不必跟着平淡——平静的句子配一张害羞、郁闷或生气的脸，很正常。',
    '表情按这一句的内容选；即使和当前立绘一样也要写，不要照着它写。',
    '表情标记只写在气泡最前面。换行不会拆出新的气泡，要停一下必须用 [[bubble]]。',
    '拿不准的时候，选更接近你当下心情的那张，不要选最安全的那张。',
    '正文里绝对不要解释或复述这个标记。',
    `可选表情（只能用这些键）：${table}。`,
    '只能从上面的键里选，不要发明不存在的键；拿不准就选列表里最接近的一个。',
    '不要在正文里解释或讨论表情标记（例如「用某某吧」），那类话会被原样展示给对方。',
    `示例（被夸）：[[emo:${shy}]]……是吗。`,
    `示例（被冒犯）：[[emo:${angry}]]谁说的。`,
  ].join('\n');
}
