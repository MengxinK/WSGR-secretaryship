import type {
  HttpLike,
  ModuleContext,
  PromptContext,
  RPModule,
  ToolResult,
  ToolSpec,
} from '@secretaryship/shared';
import {
  DEFERRED_MAX_AGE_MS,
  MISSED_GRACE_MS,
  activeRuns,
  clampAwakeMinutes,
  createRunStore,
  defaultState,
  findTeam,
  newRunId,
  nextSixAm,
  normalizeClock,
  reminderEditMode,
  reminderMode,
  reminderModeText,
  teamListText,
  validateTeamsPayload,
  type ExpeditionRun,
  type ExpeditionState,
  type QuietHours,
  type RunStore,
} from './state';
import { createExpeditionSettingsDescriptor } from './settings';
import {
  MAX_LEAD_MS,
  MIN_LEAD_MS,
  describeRemaining,
  formatClock,
  formatFull,
  humanDuration,
  resolveEndsAt,
} from './time';
import { applySyncEvents, parseSyncPayload } from './sync';

/** 主动开口最多试 3 次 */
const SPEAK_ATTEMPT_LIMIT = 3;
/** 3 次必须发生在 10 分钟内；再久就不是"被打断"而是"出问题"了，别一直骚扰模型 */
const SPEAK_WINDOW_MS = 10 * 60_000;
/** 工具 schema 允许的最长时长（48 小时） */
const MAX_DURATION_SECONDS = 48 * 60 * 60;
/** 章节/备注上限，和 schema 的 maxLength 对齐 */
const MAX_CHAPTER_CHARS = 20;

/*
 * 「关心」的节奏档位。
 *
 * 提醒本身该说，但"每次都关心一句"在短时间连发时很像复读——
 * 判断依据不是单纯的时间，而是**上次提醒之后提督说了几句话**：
 * 一直在聊，那条提醒早就被推远了，再关心是自然的；没怎么说话，它就还在眼前。
 */
/** 上次提醒之后说满这么多条，算「聊了不少」 */
const CHATTY_MESSAGES = 6;
/** stale 双门控：提醒和「提督最后一次发言」都得过了这么久，才算真冷落 */
const STALE_MINUTES = 30;
/** 少于这么多条消息、且在这个时长内，算「刚刚才说过」 */
const FRESH_MESSAGES = 2;
const FRESH_MINUTES = 10;

/*
 * 静默时长的语气档位（只用于选语气，不写进提示词）。
 *
 * 为什么不把真实分钟数交给模型：提示里出现「45 分钟前」，模型最省力的做法
 * 就是原样说成「你已经 45 分钟没理我了」——那不是惦记，是报数。
 * 所以程序内部按真实时长选档，提示里只给模糊的强度和场景，台词仍由人设决定。
 */
const GAP_SHORT_MAX_MINUTES = 60; // 30–60 分钟
const GAP_MEDIUM_MAX_MINUTES = 4 * 60; // 1–4 小时
const GAP_LONG_MAX_MINUTES = 12 * 60; // 4–12 小时

export type ReminderRhythm = 'first' | 'overnight' | 'chatty' | 'stale' | 'light' | 'just-now';
export type StaleGapBand = 'short' | 'medium' | 'long' | 'very-long';

/** 静默越久，语气越重；纯函数方便单测 */
export function describeStaleGapBand(minutesSinceUser: number): StaleGapBand {
  if (minutesSinceUser < GAP_SHORT_MAX_MINUTES) return 'short';
  if (minutesSinceUser < GAP_MEDIUM_MAX_MINUTES) return 'medium';
  if (minutesSinceUser < GAP_LONG_MAX_MINUTES) return 'long';
  return 'very-long';
}

/**
 * 纯判定，方便单测；minutesSince 为 undefined 表示今天还没提醒过。
 *
 * minutesSinceUser 是「提督最后一次发言距现在多久」。undefined 表示**不知道**
 * （例如上次提醒来自重启前的进程，本次进程又还没收到任何 user.message）——
 * 不知道就不判 stale：宁可少一次惦记，也不把刚聊过说成冷落。
 */
export function describeReminderRhythm(
  minutesSince: number | undefined,
  messagesSince: number,
  minutesSinceUser?: number,
): ReminderRhythm {
  if (minutesSince === undefined) return 'first';
  if (messagesSince >= CHATTY_MESSAGES) return 'chatty';
  /*
   * stale 必须同时满足「提醒放了有一阵」和「提督确实有一阵没说话」。
   * 只看提醒间隔会出问题：刚聊完、隔半小时又来一支队伍时，间隔是到了，
   * 但他两分钟前还在说话——这句「你都不理我了」是假的，
   * 模型还会顺着档位把 30 分钟夸成「一整天」。
   */
  if (
    minutesSince >= STALE_MINUTES &&
    minutesSinceUser !== undefined &&
    minutesSinceUser >= STALE_MINUTES
  ) {
    return 'stale';
  }
  if (messagesSince < FRESH_MESSAGES && minutesSince < FRESH_MINUTES) return 'just-now';
  return 'light';
}

/**
 * 把档位翻成给模型的一句话。
 *
 * 这几句话必须**自带语气**：走档位提示的场合会撤掉「口吻」行（两人同场会打架），
 * 如果只写"场景"不写语气，模型就会退回「到点了 / 收一下」那种播报腔。
 *
 * first / overnight 不返回提示 —— 那两种情况用角色自己的口吻（reminderVoice）。
 */
export function reminderRhythmHint(
  rhythm: ReminderRhythm,
  minutesSince?: number,
  minutesSinceUser?: number,
): string {
  const tone = '用你平时说话的样子，别用「到点」「收取」这类播报词。';
  /*
   * 时间一律只说模糊的。
   *
   * 一是不给具体数字（避免被复述成「你已经 45 分钟没理我了」）；
   * 二是**不点名**「一整天 / 好几天」——负面提示里举例，弱模型反而容易照抄。
   * "怎么说"仍交回人设：档位只规定强度和模糊场景，不给整句台词。
   */
  const noExaggerate =
    '不要报具体分钟数、小时数，也不要把间隔往长了说；具体怎么说由你的人设决定。';
  switch (rhythm) {
    case 'chatty':
      return '你们刚聊了不少：从最近聊到的具体内容里挑一个点接上去，让提醒像接着刚才的话，而不是另起一句；' + tone;
    case 'stale': {
      const mood: Record<StaleGapBand, string> = {
        short: '对方有一会儿没动静了：轻轻提一句就好，不要抱怨。',
        medium: '对方已经有一阵子没搭话了：可以带一点小情绪，别过头。',
        long: '对方好一阵子没怎么说话了：可以明显惦记，小声抱怨一句。',
        'very-long': '对方已经很久没说话了：可以带点小脾气，但还是一句话说完。',
      };
      const gap = describeStaleGapBand(Math.max(0, minutesSinceUser ?? minutesSince ?? 0));
      return mood[gap] + '顺带把舰队回来了说清楚。' + noExaggerate + tone;
    }
    case 'light':
      return '换个角度，别重复上一条的句式和关心点；' + noExaggerate + tone;
    case 'just-now':
      return '刚刚才提醒过一轮：只报一句事实（哪支舰队回来了），不要关心、不要安慰，也别重复上一条；' + noExaggerate + tone;
    default:
      return '';
  }
}

export interface ExpeditionModuleOptions {
  /** 测试注入时钟：到点判断、顺延明天这类逻辑不用真的等 */
  now?: () => number;
  /**
   * 工具允许的最短时长（秒），默认 60。
   * 只给测试开小口子：1 秒的远征能把"精确定时器"在秒级真正跑一遍，而不是等 30 秒 tick。
   */
  minDurationSeconds?: number;
}

/** 到点的一条（sweep 认领之后的数据快照，通知与开口都只认它） */
interface DueRun {
  runId: string;
  teamName: string;
  chapter?: string;
  endsAt: number;
  missed: boolean;
}

/** 同步接口只接受本机：服务端可监听 0.0.0.0（手机局域网访问时），同网设备也能访问这个端口 */
function isLocalRequest(req: any): boolean {
  const ip = String(req?.ip ?? req?.socket?.remoteAddress ?? '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/**
 * 只有临近回港时，才把远征写进提示词。
 *
 * 每轮都注入「第6舰队将于 23:32 结束」的后果：那是上下文里唯一精确到分钟、
 * 又每轮都变的具体事实，模型会把它当万能接话素材 —— 提督只说了「你好」，
 * 它也能接成「还有七分钟」。平时让模型走 list_expeditions 工具按需查，
 * 只有快到点（或提督真的问起）才把时刻表递上去。
 */
const PROMPT_LEAD_MS = 3 * 60_000;
/** 远征抓包插件注册到运行时的模块 id；主程序只认这个能力标识，不 import 插件 */
const AUTO_PROVIDER_MODULE_ID = 'expedition-capture';

const TOOLS: ToolSpec[] = [
  {
    name: 'start_expedition',
    description:
      '记录/更新一支舰队的远征，到点会主动提醒对方。对方说「第5舰队还有 2 小时」「22:30 结束」' +
      '「4 小时 20 分 15 秒」时调用。同一队伍再次调用表示改期。把对方的话换算成 ' +
      'durationSeconds（还剩多少秒）或 endsAt（几点结束），二者只填一个；对方没说时间就先问，不要编。' +
      '注意：「2 小时」默认按「还剩 2 小时」记；如果是总共 2 小时，请对方确认出发时间。' +
      '对方只是随口发了个数字（数数、开玩笑）、没说哪支舰队也没说时间时，**不要调用本工具**，先问一句。',
    parameters: {
      type: 'object',
      properties: {
        team: {
          type: 'string',
          description:
            '哪一支舰队：写「第5舰队」或「5队」，也可以直接写对方给它的名字。' +
            '**只发一个数字（例如 5）不算舰队号**，必须带上「第几舰队」或「几队」。',
        },
        chapter: {
          type: 'string',
          maxLength: MAX_CHAPTER_CHARS,
          description: '章节或备注，如 "3-4"；没有就省略',
        },
        durationSeconds: {
          type: 'integer',
          minimum: 60,
          maximum: MAX_DURATION_SECONDS,
          description: '还剩多少秒：「2 小时」=7200，「4 小时 20 分 15 秒」=15615',
        },
        endsAt: {
          type: 'string',
          description: '「HH:mm」「HH:mm:ss」「YYYY-MM-DD HH:mm[:ss]」或 ISO；已过的时刻顺延到明天',
        },
      },
      required: ['team'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_expeditions',
    description: '查看进行中的远征与剩余时间。对方问「还有多久」「几队在外面」时调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'stop_expedition',
    description:
      '取消还没到点的远征提醒。对方说「收完了」「第5舰队取消了」「都别提醒了」时调用 —— ' +
      '这些是取消，不是重新记录（别用 start_expedition）。',
    parameters: {
      type: 'object',
      properties: {
        team: { type: 'string', description: '取消哪一队：写「第5舰队」「5队」或它的名字' },
        all: { type: 'boolean', description: 'true = 取消全部进行中的远征' },
      },
      additionalProperties: false,
    },
  },
];

const SET_EXPEDITION_TOOL: ToolSpec = {
  name: 'set_expedition',
  description:
    '修改远征提醒的设置：提醒开关、关机补提醒、免打扰时段、舰队名。' +
    '对方说「以后别提醒我远征了」用 reminders=off；说「今天就别提醒」用 reminders=today；' +
    '说「继续提醒」用 reminders=on。一次可以改多项，但必须填 reason（对方原话依据）。' +
    '只有本工具返回成功才能说"改好了"。',
  parameters: {
    type: 'object',
    properties: {
      reminders: {
        type: 'string',
        enum: ['on', 'today', 'off'],
        description:
          'on = 正常提醒；today = 今天暂停（到下一个 06:00 自动恢复）；off = 以后都不提醒（持久保存）',
      },
      remindMissed: {
        type: 'boolean',
        description: '开机后是否补提醒关机期间到点的远征',
      },
      quietHours: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: '免打扰开关' },
          start: { type: 'string', description: '开始时间 HH:mm，例如 23:00' },
          end: { type: 'string', description: '结束时间 HH:mm，例如 07:00' },
          awakeMinutes: {
            type: 'integer',
            minimum: 1,
            maximum: 30,
            description: '最近 N 分钟说过话就算醒着（免打扰不生效）',
          },
        },
        additionalProperties: false,
      },
      fleetName: {
        type: 'object',
        properties: {
          fleet: { type: 'string', description: '哪支舰队：第5舰队 / 5队 / 它的名字' },
          name: { type: 'string', description: '新名字，最多 16 字，不能和别的舰队重名' },
        },
        required: ['fleet', 'name'],
        additionalProperties: false,
      },
      reason: { type: 'string', description: '对方原话的依据，一句话' },
    },
    required: ['reason'],
    additionalProperties: false,
  },
};

/**
 * 找不到舰队时的统一文案。提督只发了个纯数字时补一句 ——
 * 否则模型会拿着「5」反复重试（实测她把它当成了「第5舰队还有 N 分钟」）。
 */
function notFoundFleet(state: ExpeditionState, raw: unknown): string {
  const text = String(raw ?? '').trim();
  const hint = /^\d+$/.test(text) ? '；单个数字不算舰队号，要写「第5舰队」或「5队」' : '';
  return '没有找到「' + text + '」对应的舰队，现有：' + teamListText(state) + hint;
}

/** 「HH:mm」转成当天的分钟数，只用来比较免打扰窗口 */function clockMinutes(text: string): number | undefined {
  const matched = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!matched) return undefined;
  const hour = Number(matched[1]);
  const minute = Number(matched[2]);
  if (hour > 23 || minute > 59) return undefined;
  return hour * 60 + minute;
}

/**
 * 现在是不是在免打扰时段里。
 * 用分钟数比较、并且支持跨零点：23:00–07:00 是 (now >= start || now < end)，
 * 直接拿时间戳比大小会在跨零点那段彻底失效（这正是夜里静音最常见的场景）。
 */
export function isQuietNow(quiet: QuietHours, at: number): boolean {
  if (!quiet.enabled) return false;
  const start = clockMinutes(quiet.start);
  const end = clockMinutes(quiet.end);
  if (start === undefined || end === undefined) return false;
  // start === end 视为「不生效」：24 小时全静音对谁都不是个好默认值
  if (start === end) return false;
  const date = new Date(at);
  const current = date.getHours() * 60 + date.getMinutes();
  return start < end ? current >= start && current < end : current >= start || current < end;
}

/**
 * 下一次需要醒来还有多久（毫秒）。
 * 上限 24 小时：setTimeout 超过 2^31-1 毫秒会立刻触发，干脆分片重排。
 */
export function nextDueDelay(runs: ExpeditionRun[], now: number): number | undefined {
  const pending = runs.filter((run) => !run.notifiedAt).map((run) => run.endsAt);
  if (pending.length === 0) return undefined;
  const earliest = Math.min(...pending);
  return Math.max(0, Math.min(earliest - now, 24 * 60 * 60_000));
}

export function createExpeditionModule(options: ExpeditionModuleOptions = {}): RPModule {
  const clock = options.now ?? ((): number => Date.now());
  const minDurationSeconds = Math.max(1, Math.round(options.minDurationSeconds ?? 60));

  let ctxRef: ModuleContext | undefined;
  let store: RunStore | undefined;
  /** 精确到秒的一次性定时器（见 EXPEDITION_PLAN §5.1：30 秒 tick 作兜底，它负责准点） */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sweeping = false;
  /** 最近一次提督说话的时刻：免打扰期间靠它判断"人其实醒着" */
  let lastUserMessageAt: number | undefined;
  /** 上次开口成功之后，提督又说了几句话（决定这次要不要关心） */
  let messagesSinceSpeak = 0;
  /**
   * 本次进程启动的时刻。
   * 启动前就该到点的远征，一律算「关机期间到点」—— 那段时间程序根本没在跑，
   * 不可能把提醒送到人眼前。
   */
  let bootAt = 0;
  let unsubscribeUser: (() => void) | undefined;
  /** 开口退避：runId → 试了几次、第一次是什么时候 */
  const speakTries = new Map<string, { attempts: number; firstAt: number }>();

  function stateNow(): ExpeditionState {
    // store 一定在 onInit 之后才被用到；兜底给一份默认值，避免调试形态直接崩
    return store ? store.snapshot() : defaultState();
  }

  function isAwake(at: number, quiet: QuietHours): boolean {
    if (lastUserMessageAt === undefined) return false;
    return at - lastUserMessageAt <= quiet.awakeMinutes * 60_000;
  }

  /** 提醒是否处于「正常」（暂停/关闭时连精确定时器都不该排） */
  function reminderOn(at = clock()): boolean {
    return reminderMode(stateNow().settings, at) === 'on';
  }

  /**
   * 排下一次精确唤醒。
   *
   * 只在"还有没提醒的记录"时挂定时器：没有远征的时候进程里不该躺着任何计时器。
   * unref 是必须的 —— 它不该把进程钉住不放（桌宠退出不能被一个闹钟拖住）。
   */
  function scheduleNext(): void {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!store) return;
    // 暂停/关闭期间不排精确定时器：靠 30 秒 tick 把到点的记录静默标掉
    if (!reminderOn()) return;
    const delay = nextDueDelay(store.snapshot().runs, clock());
    if (delay === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sweep(clock());
    }, delay);
    timer.unref?.();
  }

  async function startExpedition(args: Record<string, unknown>): Promise<ToolResult> {
    const at = clock();
    const state = stateNow();
    const rawTeam = args.team;
    if (rawTeam === undefined || rawTeam === null || String(rawTeam).trim() === '') {
      return { ok: false, error: '要说是哪一支舰队，例如「第5舰队」或 5。现有：' + teamListText(state) };
    }
    const team = findTeam(state, String(rawTeam));
    if (!team) {
      return { ok: false, error: notFoundFleet(state, rawTeam) };
    }

    const hasDuration = args.durationSeconds !== undefined && args.durationSeconds !== null;
    const rawEndsAt = typeof args.endsAt === 'string' ? args.endsAt.trim() : '';
    const hasEndsAt = rawEndsAt.length > 0;
    if (hasDuration === hasEndsAt) {
      return {
        ok: false,
        error:
          '时间不够明确：durationSeconds（还剩多少秒）和 endsAt（几点结束）只能填一个，也可以先问对方。',
      };
    }

    let endsAt: number;
    let note: string | undefined;
    if (hasDuration) {
      const seconds = Number(args.durationSeconds);
      if (!Number.isFinite(seconds)) {
        return { ok: false, error: '时长必须是一个数字（秒）' };
      }
      if (seconds < minDurationSeconds || seconds > MAX_DURATION_SECONDS) {
        return {
          ok: false,
          error: '时长要在 ' + minDurationSeconds + ' 秒到 48 小时之间，先跟对方确认一下。',
        };
      }
      endsAt = at + Math.round(seconds * 1000);
    } else {
      const resolved = resolveEndsAt(rawEndsAt, at);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      endsAt = resolved.endsAt;
      const lead = endsAt - at;
      if (lead < MIN_LEAD_MS || lead > MAX_LEAD_MS) {
        return { ok: false, error: '结束时间要在 1 分钟后、48 小时内，先跟对方确认一下。' };
      }
      if (resolved.tomorrow) {
        note = '这个时刻今天已经过了，按明天 ' + formatClock(endsAt) + ' 记的';
      }
    }

    const chapter =
      typeof args.chapter === 'string' && args.chapter.trim()
        ? args.chapter.trim().slice(0, MAX_CHAPTER_CHARS)
        : undefined;

    const outcome = await store!.mutate((draft) => {
      const overwritten = draft.runs.some((run) => run.teamId === team.id && run.endsAt > at);
      // 同一队再记一次就是改期：旧记录直接让位，别在同一支队上堆两条
      draft.runs = draft.runs.filter((run) => !(run.teamId === team.id && run.endsAt > at));
      draft.runs.push({
        id: newRunId(team.id, at),
        teamId: team.id,
        teamNameSnapshot: team.name,
        chapter,
        startedAt: at,
        endsAt,
        durationMs: Math.max(0, endsAt - at),
        source: 'manual',
        // 自动同步靠这个时间判断「10 分钟内的人工记录不要覆盖」
        updatedAt: at,
        createdBy: ctxRef?.personas.activeId() ?? '',
      });
      return { overwritten };
    });
    scheduleNext();

    return {
      ok: true,
      data: {
        队伍: team.name,
        编号: team.number,
        章节: chapter ?? '未记',
        结束: formatClock(endsAt),
        剩余: humanDuration(endsAt - at),
        覆盖: outcome.overwritten,
        ...(note ? { 备注: note } : {}),
      },
    };
  }

  function listExpeditions(): ToolResult {
    const at = clock();
    const runs = activeRuns(stateNow(), at);
    if (runs.length === 0) {
      return { ok: true, data: { 总数: 0, 说明: '现在没有在跑的远征' } };
    }
    return {
      ok: true,
      data: {
        总数: runs.length,
        远征: runs.map((run) => ({
          队伍: run.teamNameSnapshot,
          章节: run.chapter ?? '未记',
          结束: formatClock(run.endsAt),
          剩余: describeRemaining(run.endsAt, at),
          补提醒: run.missed === true,
        })),
      },
    };
  }

  async function stopExpedition(args: Record<string, unknown>): Promise<ToolResult> {
    const at = clock();
    const state = stateNow();
    const all = args.all === true;
    const rawTeam = args.team;
    const hasTeam = rawTeam !== undefined && rawTeam !== null && String(rawTeam).trim() !== '';
    if (!all && !hasTeam) {
      return { ok: false, error: '给 team（哪一队），或 all=true（全部取消）' };
    }

    let targets: string[] = [];
    let labelText = '';
    if (all) {
      targets = activeRuns(state, at).map((run) => run.id);
      labelText = '全部';
    } else {
      const team = findTeam(state, String(rawTeam));
      if (!team) {
        return { ok: false, error: notFoundFleet(state, rawTeam) };
      }
      const run = state.runs.find((item) => item.teamId === team.id && item.endsAt > at);
      if (!run) {
        return {
          ok: false,
          error:
            team.name + ' 没有进行中的远征，可能已经到点或已取消，用 list_expeditions 看一眼',
        };
      }
      targets = [run.id];
      labelText = team.name;
    }

    if (targets.length === 0) {
      return { ok: true, data: { 已取消: 0, 说明: '本来就没有在跑的远征' } };
    }

    await store!.mutate((draft) => {
      draft.runs = draft.runs.filter((run) => !targets.includes(run.id));
    });
    for (const id of targets) speakTries.delete(id);
    scheduleNext();
    return { ok: true, data: { 已取消: targets.length, 队伍: labelText } };
  }

  /**
   * 模型改远征设置：只转成域内 patch，校验/审批/审计全在主程序。
   * 关闭状态下 `start_expedition` 照常记录，这里也不提示"要不要打开"。
   */
  async function setExpeditionSettings(args: Record<string, unknown>): Promise<ToolResult> {
    const settings = ctxRef?.settings;
    if (!settings) return { ok: false, error: '设置写入端口不可用' };
    const value: Record<string, unknown> = {};
    for (const key of ['reminders', 'remindMissed', 'quietHours', 'fleetName'] as const) {
      if (args[key] !== undefined) value[key] = args[key];
    }
    if (Object.keys(value).length === 0) {
      return { ok: false, error: '没有要改的项：reminders / remindMissed / quietHours / fleetName 至少给一个' };
    }
    const outcome = await settings.propose({
      key: 'expedition',
      value,
      reason: typeof args.reason === 'string' ? args.reason : '',
      tool: 'set_expedition',
    });
    return { ok: outcome.ok, data: outcome.data, error: outcome.error, declined: outcome.declined };
  }

  /**
   * 到点扫描。三条路径都会走到这里：30 秒 tick、精确定时器、启动时补一次。
   * 靠 notifiedAt 保证至多提醒一次，靠 sweeping 挡重入（两条路径可能同时进来）。
   */
  async function sweep(at: number): Promise<void> {
    if (!store || sweeping) return;
    sweeping = true;
    try {
      /*
       * 暂停 / 关闭：只把到点的记录静默标掉，不发胶囊、不开口、不押后。
       * 先落盘再返回，保证"恢复后不补提醒"——恢复时这些 run 已经有 dismissed。
       */
      if (!reminderOn(at)) {
        await store.mutate((draft) => {
          for (const run of draft.runs) {
            if (run.notifiedAt !== undefined || run.endsAt > at) continue;
            run.notifiedAt = at;
            run.dismissed = true;
          }
        });
        return;
      }

      const interested = stateNow();
      const quiet = interested.settings.quietHours;
      // 免打扰：只对「人确实在被窝里」生效；夜里还在聊天的提督不算
      const silent = isQuietNow(quiet, at) && !isAwake(at, quiet);

      const claimed = await store.mutate((draft): DueRun[] => {
        const out: DueRun[] = [];
        const quietNow = draft.settings.quietHours;
        const silentNow = isQuietNow(quietNow, at) && !isAwake(at, quietNow);
        for (const run of draft.runs) {
          if (run.notifiedAt) continue;
          if (run.endsAt > at) continue;
          /*
           * 「关机期间到点」有两个来源：
           *  1. 本次进程启动之前就该到点的（关着桌宠、机器关着）；
           *  2. 运行中被休眠/挂起拖晚、超过宽限期的。
           *
           * 早先只判第 2 条，结果是「关掉桌宠两分钟再打开」会落进 10 分钟宽限期，
           * 被当成正常到点 —— 开关关着也照样开口（提督实测踩到）。
           */
          const missed = run.endsAt < bootAt || run.endsAt < at - MISSED_GRACE_MS;
          if (missed && !draft.settings.remindMissed) {
            // 开关关着：静默标记，等下一次 prune 清掉，不打扰
            run.notifiedAt = at;
            run.dismissed = true;
            continue;
          }
          // 先落盘再通知：进程在两步之间退出，最多是"有胶囊没开口"，不会重复轰炸
          run.notifiedAt = at;
          if (missed) run.missed = true;
          if (silentNow) run.deferredAt = at;
          out.push({
            runId: run.id,
            teamName: run.teamNameSnapshot,
            chapter: run.chapter,
            endsAt: run.endsAt,
            missed,
          });
        }
        return out;
      });

      const handled = new Set<string>();
      if (claimed.length > 0) {
        /*
         * 程序口吻固定、不跟人格走：胶囊和系统通知是「程序在说话」，
         * 用「回来了 / 已返回」这种中性说法就够；角色怎么说由她自己定（见 deliverSpeak）。
         */
        const lines = claimed.map(
          (run) =>
            run.teamName +
            (run.chapter ? ' ' + run.chapter : '') +
            ' 已返回' +
            (run.missed ? '（你不在的时候）' : ''),
        );
        ctxRef?.bus.emit({
          type: 'module.notify',
          moduleId: 'expedition',
          level: 'info',
          title:
            claimed.length === 1
              ? claimed[0]!.teamName + ' 回来了'
              : claimed.length + ' 支舰队回来了',
          body: lines.join('；'),
          // 免打扰期间照弹，但不响：信息不能丢，人也别被吵醒
          silent,
          at,
        });
        ctxRef?.log.info('远征返回：' + lines.join('；'));
        if (!silent) {
          await deliverSpeak(claimed, at, handled);
        }
      }

      await flushDeferred(at, handled);
    } finally {
      sweeping = false;
      scheduleNext();
    }
  }

  /**
   * 让角色说一句。合并成一次：同一秒到点的 4 支队不该换来 4 句唠叨。
   * 失败按 runId 记退避，最多 3 次 / 10 分钟；胶囊已经发过了，说话失败不丢信息。
   */
  async function deliverSpeak(
    runs: DueRun[],
    at: number,
    handled: Set<string>,
    /** due = 正常到点；deferred = 免打扰期间攒下、现在补说 */
    mode: 'due' | 'deferred' = 'due',
  ): Promise<void> {
    const speak = ctxRef?.speak;
    if (!speak) return;
    const ready = runs.filter((run) => {
      if (handled.has(run.runId)) return false;
      const tried = speakTries.get(run.runId);
      if (!tried) return true;
      if (tried.attempts >= SPEAK_ATTEMPT_LIMIT) return false;
      if (at - tried.firstAt > SPEAK_WINDOW_MS) return false;
      return true;
    });
    if (ready.length === 0) return;
    for (const run of ready) handled.add(run.runId);

    /*
     * 指令只给**事实**，不给动词。
     *
     * 以前写的是「已经到点。请用一句话提醒提督去游戏里收取」，模型最省力的做法
     * 就是照抄这两个词，于是每个角色都说成同一句「到点了，去收一下吧」——
     * 那不是她不会说话，是我们在替她说话。现在只说「回来了 / 你不在的时候回来了」，
     * 称呼与语气交给 persona.md 里那套人设。
     */
    /*
     * 提醒的正文必须真的提到「舰队回来了」这件事。
     *
     * 实测（Z-16，2026-11-30）：口吻里的「先关心吃饭没，再说舰队」让模型只说了
     * 「长官，您吃饭没」，正事被吞掉。这里做一个宽松检查：只要句子里出现舰队/
     * 队伍/远征/她们，或带了具体队名/章节，就算说到；完全没提才补一句。
     */
    const mentionsFleet = (text: string): boolean =>
      /(?:舰队|队伍|编队|远征|她们|他们)/.test(text) ||
      /(?:都|全部|全)\s*(?:回来|回港|返航)/.test(text) ||
      ready.some(
        (run) => text.includes(run.teamName) || (run.chapter ? text.includes(run.chapter) : false),
      );

    const facts = ready
      .map(
        (run) =>
          run.teamName +
          (run.chapter ? '（' + run.chapter + '）' : '') +
          // 隔夜补说也走「不在的时候」：它们确实是夜里回来的，说「已经回来了」容易以为是刚到的
          (run.missed || mode === 'deferred' ? '在你不在的时候回来了' : '已经回来了'),
      )
      .join('；');
    /*
     * 取「将要说话的那个角色」的口吻，并把 personaId 一起钉进请求。
     * 分开读两次当前人格的话，切人格的那一秒会出现「用 A 的口吻、由 B 来说」。
     */
    const personaId = ctxRef?.personas.activeId() || undefined;
    const voice = personaId
      ? ctxRef?.personas.list().find((item) => item.id === personaId)?.reminderVoice
      : undefined;

    /*
     * 节奏：首次 / 隔夜 → 用角色自己的口吻（这一段对话重新开始，口吻最能体现人设）；
     *       同一场对话里的重复提醒 → 用档位提示（自带语气），此时**不带口吻行**：
     *       口吻里那句"关心一下"会和"只报一句"直接打架。
     */
    const lastSpokenAt = store
      ? store.snapshot().runs.reduce((max, run) => (run.spokenAt && run.spokenAt > max ? run.spokenAt : max), 0)
      : 0;
    const minutesSince =
      lastSpokenAt > 0 ? Math.max(0, Math.round((at - lastSpokenAt) / 60_000)) : undefined;
    /*
     * 提督最后一次发言距现在多久（stale 的第二个门）。
     *
     * 光看「距上次提醒」会误判：刚聊完、隔半小时又来一支队伍时，间隔够了，
     * 但他两分钟前还在说话。本次进程里上次提醒之后一句 user.message 都没收到时
     * （lastUserMessageAt 为空），才敢拿提醒间隔当下界兜底：从那以后总线一直在听，
     * 他最后一次发言不可能晚于提醒。上次提醒来自更早的进程（lastSpokenAt < bootAt）
     * 则中间说过什么无从得知，留 undefined —— 判定会因此避开 stale，
     * 宁可少一次惦记，也不编一句冷落。
     */
    let minutesSinceUser: number | undefined;
    if (lastUserMessageAt !== undefined) {
      minutesSinceUser = Math.max(0, Math.round((at - lastUserMessageAt) / 60_000));
    } else if (lastSpokenAt >= bootAt && minutesSince !== undefined) {
      minutesSinceUser = minutesSince;
    }
    const rhythm: ReminderRhythm =
      mode === 'deferred'
        ? 'overnight'
        : describeReminderRhythm(minutesSince, messagesSinceSpeak, minutesSinceUser);
    const hint = reminderRhythmHint(rhythm, minutesSince, minutesSinceUser);

    /*
     * 提醒只转告事实：舰队是自己回港的，不是她收的。
     * 实测（白雪，2026-12-19）：只说「回来了」时模型自行脑补成「两队都收完了，您放心」，
     * 还劝对方「早收完了，不用跑」——对方真的可能不去收。必须把「你没做、也做不了」说死。
     */
    const handoff =
      '你只是转告：舰队是自己回港的，你没有去收，也收不了。不要说「收完了」「已经收好」「不用去」之类的话，要不要去收由对方自己决定。';

    const instruction =
      '【系统提醒，不是对方说的话】' +
      facts +
      '。跟对方讲一声就行：一句话，用你平时说话的样子，别用「到点」「收取」这类播报词。不要调用任何工具。' +
      handoff +
      (hint ? '\n' + hint : voice ? '\n口吻：' + voice : '') +
      /*
       * 把事实再钉在最后一行。
       *
       * 实测（Z-16，2026-11-30）：口吻里写的是「先关心一句吃饭没，再说哪支舰队
       * 回来了」，模型只说了「长官，您吃饭没」，把正事吞了。口吻离生成更近，
       * 必须在它后面再明确一次：这句话的核心是事实，关心只是附带。
       */
      '\n必须说到：' + facts + '。关心或逗趣只能作为附带，不能代替这件事。';

    let result;
    try {
      result = await speak.speak({ instruction, personaId, source: 'expedition' });
    } catch (err) {
      ctxRef?.log.warn('主动开口异常', err);
      result = { ok: false, reason: 'error' as const };
    }

    /*
     * 第一句完全没提舰队 → 立刻补一句。
     * 不重发整段口吻，只让它把正事补上；第一句仍然保留在历史里，像一次自然的更正。
     */
    const firstText = (result as { text?: string }).text ?? '';
    if (result.ok && !mentionsFleet(firstText)) {
      const retryInstruction =
        '【系统提醒，不是对方说的话】' +
        facts +
        '。刚才那句没有说到舰队回来的事。请补一句，只补这件事，用你平时的口吻，不要重复刚才的关心。不要调用任何工具。' +
        handoff;
      try {
        const retry = await speak.speak({ instruction: retryInstruction, personaId, source: 'expedition' });
        if (retry.ok) result = retry;
        else ctxRef?.log.warn('提醒补说没成功（' + (retry.reason ?? 'unknown') + '）');
      } catch (err) {
        ctxRef?.log.warn('提醒补说异常', err);
      }
    }

    if (result.ok) {
      await store!.mutate((draft) => {
        for (const run of ready) {
          const target = draft.runs.find((item) => item.id === run.runId);
          if (target) target.spokenAt = at;
        }
      });
      for (const run of ready) speakTries.delete(run.runId);
      // 说过话就把节奏计数清零：下一次判断「有没有继续聊」从这一刻算起
      messagesSinceSpeak = 0;
      return;
    }

    for (const run of ready) {
      const tried = speakTries.get(run.runId) ?? { attempts: 0, firstAt: at };
      tried.attempts += 1;
      speakTries.set(run.runId, tried);
    }
    ctxRef?.log.debug('主动开口没成功（' + (result.reason ?? 'unknown') + '），下次扫描再试');
  }

  /**
   * 免打扰结束后把押后的那些**合并成一句**补说。
   * 还压在免打扰段里就什么也不做（tick 会再来问一次）。
   */
  async function flushDeferred(at: number, handled: Set<string>): Promise<void> {
    const state = stateNow();
    /*
     * 暂停/关闭期间攒下的押后补说一律作废：恢复后不补。
     * 标 dismissed 而不是删除，保留"这条确实到过点"的痕迹。
     */
    if (reminderMode(state.settings, at) !== 'on') {
      await store!.mutate((draft) => {
        for (const run of draft.runs) {
          if (run.notifiedAt === undefined || run.spokenAt !== undefined) continue;
          run.dismissed = true;
        }
      });
      return;
    }
    const quiet = state.settings.quietHours;
    if (isQuietNow(quiet, at) && !isAwake(at, quiet)) return;

    const pending: DueRun[] = state.runs
      .filter(
        (run) =>
          run.notifiedAt !== undefined &&
          run.spokenAt === undefined &&
          run.dismissed !== true &&
          run.endsAt >= at - DEFERRED_MAX_AGE_MS,
      )
      .map((run) => ({
        runId: run.id,
        teamName: run.teamNameSnapshot,
        chapter: run.chapter,
        endsAt: run.endsAt,
        missed: run.missed === true,
      }));
    if (pending.length === 0) return;
    await deliverSpeak(pending, at, handled, 'deferred');
  }

  return {
    id: 'expedition',
    displayName: '远征提醒',
    status: 'ready',
    /**
     * 设置工具按档位动态出现：off 档模型根本不该知道有这个能力。
     * 每次求值而不是注册时快照，档位切换后下一轮就生效。
     */
    get tools(): ToolSpec[] {
      return ctxRef?.settings && ctxRef.settings.tier() !== 'off'
        ? [...TOOLS, SET_EXPEDITION_TOOL]
        : TOOLS;
    },

    async onInit(ctx) {
      ctxRef = ctx;
      bootAt = clock();
      const injectedClock = options.now !== undefined;
      /*
       * 订阅 user.message 记「最近说话时间」。
       *
       * 为什么直接订阅 bus、不用 onEvent：主程序目前没有任何地方调用
       * registry.dispatchEvent()，onEvent 是条还没接线的路。免打扰要靠这个时间
       * 判断「人醒着」，走一条确定会触发的通道才靠谱。
       */
      unsubscribeUser?.();
      unsubscribeUser = ctx.bus.on('user.message', () => {
        lastUserMessageAt = clock();
        messagesSinceSpeak += 1;
      });
      store = createRunStore(ctx.storage, ctx.log, clock);
      await store.load();
      ctx.settings?.register(
        createExpeditionSettingsDescriptor({ store, now: clock, onChange: scheduleNext }),
      );

      /*
       * 跨重启的暂停/关闭：启动时先把"暂停期内或关闭期间已经到点"的记录标掉，
       * 再进入正常流程。恢复是静默的，不该在开机时补一串"回来了"（§3.4）。
       */
      const state = store.snapshot();
      const mode = reminderMode(state.settings, clock());
      const at = clock();
      const pausedUntil = state.settings.reminders.mutedUntil;
      let cutoff = 0;
      if (mode !== 'on') {
        cutoff = Math.max(at, pausedUntil);
      } else if (pausedUntil > 0 && pausedUntil <= at) {
        // 暂停期已在关机期间结束：只把暂停期内到点的标掉，正常的 missed 仍按开关处理
        cutoff = pausedUntil;
      }
      if (cutoff > 0) {
        await store.mutate((draft) => {
          for (const run of draft.runs) {
            if (run.notifiedAt !== undefined || run.endsAt > cutoff) continue;
            run.notifiedAt = at;
            run.dismissed = true;
          }
        });
      }
      ctx.log.info(
        '队伍 ' +
          teamListText(state) +
          '；进行中 ' +
          activeRuns(state, clock()).length +
          ' 支；关机补提醒 ' +
          (state.settings.remindMissed ? '开' : '关') +
          '；免打扰 ' +
          (state.settings.quietHours.enabled
            ? state.settings.quietHours.start + '–' + state.settings.quietHours.end
            : '关') +
          '；提醒 ' +
          reminderModeText(state.settings, clock()) +
          (injectedClock ? '（测试时钟）' : ''),
      );
      scheduleNext();
    },

    async onTick(now) {
      await sweep(now.getTime());
    },

    async callTool(name, args) {
      const params = (args ?? {}) as Record<string, unknown>;
      try {
        switch (name) {
          case 'start_expedition':
            return await startExpedition(params);
          case 'list_expeditions':
            return listExpeditions();
          case 'stop_expedition':
            return await stopExpedition(params);
          case 'set_expedition':
            return await setExpeditionSettings(params);
          default:
            return { ok: false, error: '远征模块不支持工具 ' + name };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctxRef?.log.warn('工具 ' + name + ' 失败：' + message);
        return { ok: false, error: message };
      }
    },

    /**
     * 只注入**绝对结束时刻**，绝不注入倒计时。
     * 原因：倒计时是"上一次组请求时"的数字，模型可能拿着它推算半天；
     * 绝对时刻加上系统时间，它自己就能算，而且换一轮对话也不会前后矛盾。
     */
    async buildPromptBlock(ctx: PromptContext): Promise<string | null> {
      if (!store) return null;
      const now = ctx.now.getTime();
      // 暂停/关闭期间不注入远征背景：模型不该在提督说"别提醒"之后还惦记着时刻表
      if (reminderMode(store.snapshot().settings, now) !== 'on') return null;
      // 只在大约三分钟内要回港时才提；其余时间不递时刻表，免得它拿去当聊天素材
      const runs = activeRuns(store.snapshot(), now).filter((run) => run.endsAt - now <= PROMPT_LEAD_MS);
      if (runs.length === 0) return null;
      const parts = runs.map(
        (run) =>
          run.teamNameSnapshot +
          (run.chapter ? '（' + run.chapter + '）' : '') +
          ' 将于 ' +
          formatClock(run.endsAt) +
          ' 结束',
      );
      return (
        '【远征·背景，不是话题】' +
        parts.join('；') +
        '。除非对方问起，不要主动提；到点程序会自己提醒。'
      );
    },

    onHttp(http: HttpLike) {
      http.get('/api/expedition/teams', async () => {
        const state = stateNow();
        return {
          ok: true,
          teams: state.teams,
          remindMissed: state.settings.remindMissed,
          quietHours: state.settings.quietHours,
          reminders: state.settings.reminders,
          reminder: reminderModeText(state.settings, clock()),
          reminderMode: reminderEditMode(state.settings, clock()),
          reminderState: reminderMode(state.settings, clock()),
          sync: state.settings.sync,
        };
      });

      /**
       * 全量替换队伍与开关（设置抽屉保存时调）。
       * 为什么是 POST 而不是 PUT：HttpLike 只暴露了 get/post（沿用主程序的最小接口）。
       */
      http.post('/api/expedition/teams', async (req: any, reply: any) => {
        if (!store) {
          reply.code(503);
          return { ok: false, error: '远征模块还没准备好' };
        }
        const body = (req.body ?? {}) as {
          teams?: unknown;
          remindMissed?: unknown;
          quietHours?: Partial<QuietHours>;
          sync?: unknown;
          reminders?: { mode?: unknown; enabled?: unknown; mutedUntil?: unknown };
        };
        const at = clock();
        const checked = validateTeamsPayload(body.teams, stateNow(), at);
        if (!checked.ok) {
          reply.code(400);
          return { ok: false, error: checked.error };
        }

        /*
         * 提醒开关的手动入口：面板传 mode（on/today/off），也容忍 enabled/mutedUntil。
         * 手动路径直接写、不强制审计；模型路径才必须走 SettingsService。
         */
        let nextReminders: { enabled: boolean; mutedUntil: number } | undefined;
        if (body.reminders !== undefined) {
          if (!body.reminders || typeof body.reminders !== 'object') {
            reply.code(400);
            return { ok: false, error: 'reminders 格式不对' };
          }
          const input = body.reminders;
          if (input.mode !== undefined) {
            if (input.mode !== 'on' && input.mode !== 'today' && input.mode !== 'off') {
              reply.code(400);
              return { ok: false, error: 'reminders.mode 只能是 on / today / off' };
            }
            nextReminders =
              input.mode === 'off'
                ? { enabled: false, mutedUntil: 0 }
                : input.mode === 'today'
                  ? { enabled: true, mutedUntil: nextSixAm(at) }
                  : { enabled: true, mutedUntil: 0 };
          } else {
            const current = stateNow().settings.reminders;
            const enabled =
              typeof input.enabled === 'boolean' ? input.enabled : current.enabled;
            const rawMuted = Number(input.mutedUntil);
            const mutedUntil = Number.isFinite(rawMuted)
              ? Math.max(0, Math.round(rawMuted))
              : current.mutedUntil;
            nextReminders = { enabled, mutedUntil };
          }
        }

        const quietInput = body.quietHours ?? {};
        const syncInput = (body.sync ?? {}) as { enabled?: unknown };
        await store.mutate((draft) => {
          const wasOn = reminderMode(draft.settings, at) === 'on';
          draft.teams = checked.teams;
          if (typeof body.remindMissed === 'boolean') {
            draft.settings.remindMissed = body.remindMissed;
          }
          if (nextReminders) {
            draft.settings.reminders = { ...nextReminders };
          }
          if (typeof syncInput.enabled === 'boolean') {
            draft.settings.sync.enabled = syncInput.enabled;
          }
          if (typeof quietInput.enabled === 'boolean') {
            draft.settings.quietHours.enabled = quietInput.enabled;
          }
          if (typeof quietInput.start === 'string') {
            draft.settings.quietHours.start = normalizeClock(
              quietInput.start,
              draft.settings.quietHours.start,
            );
          }
          if (typeof quietInput.end === 'string') {
            draft.settings.quietHours.end = normalizeClock(
              quietInput.end,
              draft.settings.quietHours.end,
            );
          }
          if (quietInput.awakeMinutes !== undefined) {
            draft.settings.quietHours.awakeMinutes = clampAwakeMinutes(quietInput.awakeMinutes);
          }
          // 重新打开提醒：先把打开前已到点的记录标掉，不补 backlog
          if (!wasOn && reminderMode(draft.settings, at) === 'on') {
            for (const run of draft.runs) {
              if (run.notifiedAt !== undefined || run.endsAt > at) continue;
              run.notifiedAt = at;
              run.dismissed = true;
            }
          }
        });
        scheduleNext();

        const state = stateNow();
        return {
          ok: true,
          teams: state.teams,
          remindMissed: state.settings.remindMissed,
          quietHours: state.settings.quietHours,
          reminders: state.settings.reminders,
          reminder: reminderModeText(state.settings, clock()),
          reminderMode: reminderEditMode(state.settings, clock()),
          reminderState: reminderMode(state.settings, clock()),
          sync: state.settings.sync,
        };
      });

      /**
       * 外部识别程序 → 主程序的同步入口。
       *
       * 为什么必须校验本机：服务端可监听 0.0.0.0（手机端也要连），
       * 这个口要是敞着，局域网里任何人都能改提督的远征状态。
       */
      http.post('/api/expedition/sync', async (req: any, reply: any) => {
        if (!isLocalRequest(req)) {
          reply.code(403);
          return { ok: false, error: '只接受本机请求' };
        }
        if (!store) {
          reply.code(503);
          return { ok: false, error: '远征模块还没准备好' };
        }
        const at = clock();
        const checked = parseSyncPayload(req.body, at);
        if (!checked.ok) {
          // 失败也落一条，界面上要能看到「上游在报错」而不是干等
          await store.mutate((draft) => {
            draft.settings.sync.lastAt = at;
            draft.settings.sync.lastError = checked.error.slice(0, 200);
          });
          reply.code(400);
          return { ok: false, error: checked.error };
        }
        if (!stateNow().settings.sync.enabled) {
          reply.code(409);
          return { ok: false, error: '自动记录已关闭（设置 → 游戏 → 自动记录）' };
        }

        const payload = checked.payload;
        const outcome = await store.mutate((draft) => {
          const result = applySyncEvents(draft, payload, at);
          draft.settings.sync.lastAt = at;
          draft.settings.sync.lastSource = payload.source;
          draft.settings.sync.lastError = undefined;
          return result;
        });
        // 新记录可能比现有记录更早到点，定时器要重排
        scheduleNext();

        const state = stateNow();
        if (outcome.applied > 0) {
          ctxRef?.log.info(
            '远征同步（' + payload.source + '）：应用 ' + outcome.applied + ' 条' +
              (outcome.notes.length ? '；' + outcome.notes.join('；') : ''),
          );
        }
        return {
          ok: true,
          applied: outcome.applied,
          skipped: outcome.skipped,
          notes: outcome.notes,
          active: activeRuns(state, at).length,
          loginAt: state.settings.sync.loginAt,
        };
      });

      http.get('/api/expedition/status', async () => {
        const at = clock();
        const state = stateNow();
        const runs = activeRuns(state, at);
        const next = runs[0];
        return {
          ok: true,
          active: runs.length,
          updatedAt: state.updatedAt,
          nextAt: next ? next.endsAt : undefined,
          nextText: next ? formatFull(next.endsAt) : undefined,
          /*
           * 每支舰队各自的进度。设置面板按队伍逐行显示剩余时间 ——
           * 顶部只汇总一个「最近的一条」看不出其余几队在干什么（提督明确要求改掉）。
           */
          runs: runs.map((run) => ({
            teamId: run.teamId,
            chapter: run.chapter ?? null,
            endsAt: run.endsAt,
          })),
          // 最近一次真正把数据写进来的来源；没同步过就是手动
          source: state.settings.sync.lastSource ?? 'manual',
          sync: state.settings.sync,
          reminders: state.settings.reminders,
          reminder: reminderModeText(state.settings, at),
          reminderMode: reminderEditMode(state.settings, at),
          reminderState: reminderMode(state.settings, at),
          sidecar: null,
          // 自动记录是否有人供给：插件装了并成功注册才会出现这个标识。
          // 抓包进程心跳在插件自己的状态接口里，不混进主程序的远征账本。
          autoProvider: ctxRef?.runtime.modules.includes(AUTO_PROVIDER_MODULE_ID)
            ? AUTO_PROVIDER_MODULE_ID
            : null,
          teams: state.teams.length,
          settings: state.settings,
        };
      });
    },

    describe() {
      const at = clock();
      const state = stateNow();
      const runs = activeRuns(state, at);
      return {
        队伍: teamListText(state),
        进行中: runs.length,
        下次到点: runs[0] ? formatFull(runs[0].endsAt) : '无',
        关机补提醒: state.settings.remindMissed,
        提醒: reminderModeText(state.settings, at),
        免打扰: state.settings.quietHours.enabled
          ? state.settings.quietHours.start + '–' + state.settings.quietHours.end
          : '关',
        自动记录:
          (state.settings.sync.enabled ? '接收中（' + (state.settings.sync.lastSource ?? '还没收到') + '）' : '关闭') +
          (state.settings.sync.loginAt ? '，有登录全量' : '，还没拿到登录全量'),
      };
    },

    async onDispose() {
      unsubscribeUser?.();
      unsubscribeUser = undefined;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
