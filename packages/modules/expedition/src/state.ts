/**
 * 远征的记录、队伍与设置 —— 全部落在 data/expedition.json（全局，不跟人格走）。
 *
 * 为什么跟人格无关：舰队是提督的、不是角色各自的；换个人格去问「还剩多久」，
 * 答的必须是同一批舰队。人格只决定「谁来说这句话」。
 */
import type { Logger, Storage } from '@secretaryship/shared';

/** 存储 key：JsonFileStorage 会落到 <data>/expedition.json */
export const STATE_KEY = 'expedition';
/** 最多留 20 条历史记录：够排查"昨晚到底提醒了没"，又不会让文件越滚越大 */
export const MAX_RUNS = 20;
/** 名字上限：再长就塞不进胶囊和通知的标题行了 */
export const MAX_TEAM_NAME = 16;
/** 关机补提醒的宽限期：到点超过这么久才算"错过"，短暂休眠走正常的到点提醒 */
export const MISSED_GRACE_MS = 10 * 60_000;
/** 押后开口最多留 24 小时，再久就没意义了（只留 activity 供回看） */
export const DEFERRED_MAX_AGE_MS = 24 * 60 * 60_000;

export interface ExpeditionTeam {
  /** 稳定 id：改编号/改名字都不变，记录挂在它上面 */
  id: string;
  number: number;
  name: string;
}

export interface ExpeditionRun {
  id: string;
  teamId: string;
  /** 记下当时的名字：之后改名，旧记录仍然读得通 */
  teamNameSnapshot: string;
  chapter?: string;
  startedAt: number;
  /** 唯一权威时间（epoch ms）：到点判断只看它 */
  endsAt: number;
  durationMs: number;
  /**
   * 数据来源：
   *  manual   提督口述 / 手动录入
   *  login    打开游戏时的整份状态
   *  protocol 运行期增量
   *  ocr      图像识别兜底
   *  sync     通用同步源
   */
  source: 'manual' | 'sync' | 'login' | 'protocol' | 'ocr';
  /** 二期同步/同步用的外部 id：章节 id（90003 = 9-3），一期恒为 undefined */
  externalId?: string;
  /** 最近一次被写入/改期的时刻：10 分钟内的人工记录不会被同步覆盖 */
  updatedAt?: number;
  /** 记录时的人格 id，仅用于溯源 */
  createdBy: string;
  /** 已提醒闸门：先落它再发通知，保证至多一次 */
  notifiedAt?: number;
  /** 角色真的开口成功的时间（收窄"有胶囊没说话"的窗口） */
  spokenAt?: number;
  /** 属于关机补提醒 */
  missed?: boolean;
  /** 免打扰期间到点：已提醒但开口押后 */
  deferredAt?: number;
  /**
   * 静默丢弃：关机期间到点、但提督没开「补提醒」。
   * 记这一位是为了让补说逻辑认得它 —— 这条记录不需要任何人开口。
   */
  dismissed?: boolean;
}

export interface QuietHours {
  enabled: boolean;
  /** HH:mm，支持跨零点（23:00–07:00） */
  start: string;
  end: string;
  /** 在场阈值：最近 N 分钟说过话就算醒着，1–30 */
  awakeMinutes: number;
}

/** 二期数据源（同步 / OCR）的状态。只存"最近一次"，历史走日志 */
export interface SyncSettings {
/** 自动记录总开关；关了之后接口仍应答，但自动事件一律不落盘 */
  enabled: boolean;
  lastAt?: number;
  lastSource?: 'protocol' | 'login' | 'ocr';
  lastError?: string;
  /** 最近一次拿到整份状态的时刻；没有它就只能靠增量慢慢补 */
  loginAt?: number;
}

/** 提醒开关。与 `sync.enabled` 无关：关提醒只停通知/开口，同步照常记录 */
export interface ReminderSettings {
  /** false = 以后都别提醒（持久化，直到模型或手动重新打开） */
  enabled: boolean;
  /** > now = 今天暂停；到下一个 06:00 自动恢复。0 = 没暂停 */
  mutedUntil: number;
}

export interface ExpeditionSettings {
  /** 开机后补提醒关机期间的远征，默认关闭 */
  remindMissed: boolean;
  quietHours: QuietHours;
  sync: SyncSettings;
  reminders: ReminderSettings;
}

export interface ExpeditionState {
  version: 1;
  updatedAt: number;
  teams: ExpeditionTeam[];
  runs: ExpeditionRun[];
  settings: ExpeditionSettings;
}

export const QUIET_DEFAULTS: QuietHours = {
  enabled: false,
  start: '23:00',
  end: '07:00',
  awakeMinutes: 10,
};

/**
 * 游戏里的远征舰队就是固定的这 4 支（第 5–8 舰队）。
 * 编号写死、界面不允许改：编错了就会和游戏里对不上，提醒也就失去了意义。
 */
export const FLEET_NUMBERS = [5, 6, 7, 8] as const;
/** 最多 4 支，和游戏一致 */
export const MAX_TEAMS = FLEET_NUMBERS.length;

/** 一期固定 4 支：5–8，默认名「第N舰队」 */
export function defaultTeams(): ExpeditionTeam[] {
  return FLEET_NUMBERS.map((number) => ({
    id: 'team_' + number,
    number,
    name: '第' + number + '舰队',
  }));
}

export function defaultState(): ExpeditionState {
  return {
    version: 1,
    updatedAt: Date.now(),
    teams: defaultTeams(),
    runs: [],
    settings: {
      remindMissed: false,
      quietHours: { ...QUIET_DEFAULTS },
      sync: { enabled: true },
      reminders: { enabled: true, mutedUntil: 0 },
    },
  };
}

/* ------------------------------------------------------------------ */
/* 提醒模式                                                            */
/* ------------------------------------------------------------------ */

/**
 * 下一个 06:00 的时间戳。
 * 已过 06:00 → 明天 06:00；00:00–06:00 → 当天 06:00。
 * 「今天暂停」用它作边界，跨零点也不会在午夜突然恢复。
 */
export function nextSixAm(now: number): number {
  const d = new Date(now);
  d.setHours(6, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export type ReminderMode = 'on' | 'muted' | 'off';

/** 派生模式：off 优先，其次 muted，否则 on */
export function reminderMode(settings: ExpeditionSettings, now: number): ReminderMode {
  if (!settings.reminders.enabled) return 'off';
  if (settings.reminders.mutedUntil > now) return 'muted';
  return 'on';
}

/** 给设置面板用的可编辑档位：muted 映射成 today（面板只认 on/today/off） */
export function reminderEditMode(settings: ExpeditionSettings, now: number): 'on' | 'today' | 'off' {
  switch (reminderMode(settings, now)) {
    case 'off':
      return 'off';
    case 'muted':
      return 'today';
    default:
      return 'on';
  }
}

/** 设置面板与 describe 用的一句话 */
export function reminderModeText(settings: ExpeditionSettings, now: number): string {
  switch (reminderMode(settings, now)) {
    case 'off':
      return '已关闭';
    case 'muted':
      return '已暂停至 06:00';
    default:
      return '正常';
  }
}

function asInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/** 来源白名单：坏值一律当手动，避免界面显示出一个不认识的来源 */
function normalizeSource(value: unknown): ExpeditionRun['source'] {
  if (value === 'login' || value === 'protocol' || value === 'ocr' || value === 'sync') return value;
  return 'manual';
}

export function clampAwakeMinutes(value: unknown): number {
  const n = asInt(value);
  if (n === undefined) return QUIET_DEFAULTS.awakeMinutes;
  return Math.min(30, Math.max(1, n));
}

/** '23:00' 这种写法才收；写坏了退回默认值，不让一个错字让整份设置作废 */
export function normalizeClock(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const matched = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!matched) return fallback;
  const hour = Number(matched[1]);
  const minute = Number(matched[2]);
  if (hour > 23 || minute > 59) return fallback;
  return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}

/**
 * 读入校验：坏条目丢掉并 warn，绝不因为一个字段报废整份文件。
 * 提督可能手改过 json，也可能被上次的崩溃写坏了一半 —— 能救多少算多少。
 */
export function normalizeState(raw: unknown, log?: Logger): ExpeditionState {
  const base = defaultState();
  if (!raw || typeof raw !== 'object') return base;
  const input = raw as Partial<ExpeditionState>;

  const teams: ExpeditionTeam[] = [];
  const seen = new Set<number>();
  for (const item of Array.isArray(input.teams) ? input.teams : []) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as ExpeditionTeam;
    const number = asInt(entry.number);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const id = typeof entry.id === 'string' && entry.id ? entry.id : '';
    if (number === undefined || number <= 0) {
      log?.warn('远征队伍条目编号非法，已丢弃：' + JSON.stringify(item));
      continue;
    }
    // 老版本允许自定义编号；现在编号跟游戏锁死，5–8 之外的条目直接丢掉（空出来会回默认）
    if (!(FLEET_NUMBERS as readonly number[]).includes(number)) {
      log?.warn('远征队伍编号 ' + number + ' 不在 5–8 之内（游戏里只有这 4 支），已丢弃');
      continue;
    }
    if (!name || name.length > MAX_TEAM_NAME) {
      log?.warn('远征队伍「' + number + '」名称非法，已丢弃');
      continue;
    }
    if (seen.has(number)) {
      log?.warn('远征队伍编号 ' + number + ' 重复，只保留第一个');
      continue;
    }
    seen.add(number);
    teams.push({ id: id || 'team_' + number, number, name });
  }
  // 一支都不剩说明文件坏得太厉害：直接回默认 4 支，别让模块空转
  base.teams = teams.length > 0 ? teams : defaultTeams();

  /*
   * 老数据里可能有重名、或者名字撞了别的舰队编号（旧版本允许）。
   * 这类名字会让「按名字找」变成掷骰子，而且之后的每一次保存都会被校验拒掉 ——
   * 读入时就换成默认名，比让设置面板一直报错体面。
   */
  const seenNames = new Map<string, string>();
  for (const team of base.teams) {
    const key = team.name.replace(/\s+/g, '');
    const fakeNumber = parseFleetSpec(team.name);
    const clash = seenNames.has(key);
    if (clash || (fakeNumber !== undefined && fakeNumber !== team.number)) {
      log?.warn(
        '队伍「' + team.name + '」' + (clash ? '重名' : '撞了 ' + fakeNumber + ' 号编号') + '，已改用默认名',
      );
      team.name = '第' + team.number + '舰队';
    }
    seenNames.set(team.name.replace(/\s+/g, ''), team.id);
  }

  const teamIds = new Set(base.teams.map((team) => team.id));
  const runs: ExpeditionRun[] = [];
  for (const item of Array.isArray(input.runs) ? input.runs : []) {
    if (!item || typeof item !== 'object') continue;
    const run = item as ExpeditionRun;
    if (typeof run.teamId !== 'string' || !teamIds.has(run.teamId)) {
      log?.warn('远征记录指向不存在的队伍，已丢弃：' + (run.teamId ?? '?'));
      continue;
    }
    const endsAt = asInt(run.endsAt);
    const startedAt = asInt(run.startedAt) ?? Date.now();
    if (endsAt === undefined) {
      log?.warn('远征记录结束时间非法，已丢弃');
      continue;
    }
    runs.push({
      id: typeof run.id === 'string' && run.id ? run.id : 'run_' + run.teamId + '_' + startedAt.toString(36),
      teamId: run.teamId,
      teamNameSnapshot:
        typeof run.teamNameSnapshot === 'string' && run.teamNameSnapshot
          ? run.teamNameSnapshot
          : base.teams.find((team) => team.id === run.teamId)?.name ?? '?',
      chapter: typeof run.chapter === 'string' && run.chapter ? run.chapter : undefined,
      startedAt,
      endsAt,
      durationMs: asInt(run.durationMs) ?? Math.max(0, endsAt - startedAt),
      source: normalizeSource(run.source),
      externalId: typeof run.externalId === 'string' ? run.externalId : undefined,
      updatedAt: asInt(run.updatedAt),
      createdBy: typeof run.createdBy === 'string' ? run.createdBy : '',
      notifiedAt: asInt(run.notifiedAt),
      spokenAt: asInt(run.spokenAt),
      missed: run.missed === true ? true : undefined,
      deferredAt: asInt(run.deferredAt),
      dismissed: run.dismissed === true ? true : undefined,
    });
  }
  base.runs = runs;

  const quiet = (input.settings?.quietHours ?? {}) as Partial<QuietHours>;
  const sync = (input.settings?.sync ?? {}) as Partial<SyncSettings>;
  const reminders = (input.settings?.reminders ?? {}) as Partial<ReminderSettings>;
  base.settings = {
    remindMissed: input.settings?.remindMissed === true,
    quietHours: {
      enabled: quiet.enabled === true,
      start: normalizeClock(quiet.start, QUIET_DEFAULTS.start),
      end: normalizeClock(quiet.end, QUIET_DEFAULTS.end),
      awakeMinutes: clampAwakeMinutes(quiet.awakeMinutes),
    },
    // 同步开关默认开：它只读不写游戏，真正不想要的人自己关掉即可
    sync: {
      enabled: sync.enabled !== false,
      lastAt: asInt(sync.lastAt),
      lastSource:
        sync.lastSource === 'protocol' || sync.lastSource === 'login' || sync.lastSource === 'ocr'
          ? sync.lastSource
          : undefined,
      lastError: typeof sync.lastError === 'string' ? sync.lastError.slice(0, 200) : undefined,
      loginAt: asInt(sync.loginAt),
    },
    // 缺字段（旧文件）默认「开」；非法值回落默认，不让一个坏字段把提醒永久关掉
    reminders: {
      enabled: reminders.enabled !== false,
      mutedUntil: Math.max(0, asInt(reminders.mutedUntil) ?? 0),
    },
  };
  base.updatedAt = asInt(input.updatedAt) ?? Date.now();
  return base;
}

/** 清理：24 小时前的记录没用了；再多也只留 20 条（按结束时间从近到远） */
export function pruneRuns(state: ExpeditionState, now: number): void {
  const alive = state.runs.filter((run) => run.endsAt >= now - 24 * 60 * 60_000);
  alive.sort((a, b) => b.endsAt - a.endsAt);
  state.runs = alive.slice(0, MAX_RUNS);
}

/** 去掉空白与「舰队」后缀、再剥掉开头的「第」：提督说「第5队」时也能对上 */
function normalizeTeamKey(input: string): string {
  return input.replace(/\s+/g, '').replace(/舰队$/, '').replace(/^第/, '');
}

/**
 * 把「第5舰队」「5队」解析成舰队编号；其它写法（包括纯数字「5」、「第5」、「第六舰队」）一律不认。
 *
 * 为什么要收紧到这三种：之前只认纯数字，于是「第5舰队」被当成**名字**去找 ——
 * 一旦有人把 5 号改名，「第5舰队」就再也指不到 5 号；而重名时 find() 还会静默选中
 * 数组里第一支（实测把 5 号记成了 6 号的名字）。编号优先之后，这三个写法永远指编号。
 *
 * **纯数字故意不认**：提督随口发个「5」（数数、开玩笑）不该被当成 5 号舰队——
 * 实测她真的把「5、4、3、2、1」当成了「第5舰队还有 N 分钟」。要编号就写全「第5舰队」或「5队」。
 */
export function parseFleetSpec(input: string): number | undefined {
  const text = input.trim();
  if (!text) return undefined;
  const patterns = [/^第\s*(\d+)\s*舰队$/, /^(\d+)\s*队$/];
  for (const pattern of patterns) {
    const matched = pattern.exec(text);
    if (!matched) continue;
    const number = Number(matched[1] ?? matched[0]);
    return Number.isInteger(number) && number > 0 ? number : undefined;
  }
  return undefined;
}

/** 编号优先（第5舰队 / 5队 / 5），解析不出编号才按名字找（忽略空格与「舰队」后缀） */
export function findTeam(
  state: Pick<ExpeditionState, 'teams'>,
  input: string | number,
): ExpeditionTeam | undefined {
  const rawText = String(input ?? '').trim();
  if (!rawText) return undefined;
  const byNumber = parseFleetSpec(rawText);
  if (byNumber !== undefined) {
    return state.teams.find((team) => team.number === byNumber);
  }
  const key = normalizeTeamKey(rawText);
  if (!key) return undefined;
  return state.teams.find((team) => normalizeTeamKey(team.name) === key);
}

export function teamLabel(team: ExpeditionTeam): string {
  return team.number + ' ' + team.name;
}

export function teamListText(state: ExpeditionState): string {
  return state.teams.map(teamLabel).join('、');
}

/** 未到点的记录，按结束时间升序 */
export function activeRuns(state: ExpeditionState, now: number): ExpeditionRun[] {
  return state.runs.filter((run) => run.endsAt > now).sort((a, b) => a.endsAt - b.endsAt);
}

export function newRunId(teamId: string, now: number): string {
  return 'run_' + teamId + '_' + now.toString(36) + Math.random().toString(36).slice(2, 6);
}

/**
 * 保存队伍与开关（设置抽屉的「保存」）。
 *
 * 为什么校验放在服务端：界面是提督能随便改的东西，编号重复、名字空、
 * 把正在跑远征的队伍删掉，这些都必须由这边拦住并给出人话。
 */
export function validateTeamsPayload(
  raw: unknown,
  state: ExpeditionState,
  now: number,
): { ok: true; teams: ExpeditionTeam[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: '需要 teams 数组' };
  if (raw.length === 0) return { ok: false, error: '至少要留一支队伍' };
  if (raw.length > MAX_TEAMS) {
    return { ok: false, error: '游戏里最多 ' + MAX_TEAMS + ' 支远征舰队，不能更多' };
  }

  const teams: ExpeditionTeam[] = [];
  const numbers = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { ok: false, error: '队伍条目格式不对' };
    const entry = item as Partial<ExpeditionTeam>;
    const number = asInt(entry.number);
    if (number === undefined || number <= 0) return { ok: false, error: '队伍编号必须是正整数' };
    if (!(FLEET_NUMBERS as readonly number[]).includes(number)) {
      return { ok: false, error: '舰队编号只能是 5、6、7、8（和游戏里一致），不能自定义' };
    }
    if (numbers.has(number)) return { ok: false, error: '队伍编号 ' + number + ' 重复了' };
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) return { ok: false, error: '队伍 ' + number + ' 的名称不能为空' };
    if (name.length > MAX_TEAM_NAME) {
      return { ok: false, error: '队伍名称最多 ' + MAX_TEAM_NAME + ' 个字' };
    }
    numbers.add(number);
    const id = typeof entry.id === 'string' && entry.id ? entry.id : 'team_' + number;
    teams.push({ id, number, name });
  }

  /*
   * 名字必须唯一，而且不能长得像「别的舰队编号」。
   *
   * 重名会让「按名字找」变成掷骰子（find 取数组里第一支 —— 实测把 5 号当成了 6 号）；
   * 名字写成「第6舰队」而自己是 5 号，则会被编号优先规则永远盖住，等于这个名字用不上。
   * 两个都在保存时拦住，比事后猜"你到底说的是哪支"便宜得多。
   */
  const seenNames = new Map<string, ExpeditionTeam>();
  for (const team of teams) {
    const key = team.name.replace(/\s+/g, '');
    const clash = seenNames.get(key);
    if (clash) {
      return { ok: false, error: '「' + team.name + '」这个名字已经被 ' + clash.number + ' 号用了，换一个吧' };
    }
    seenNames.set(key, team);
    const looksLikeNumber = parseFleetSpec(team.name);
    if (looksLikeNumber !== undefined && looksLikeNumber !== team.number) {
      return {
        ok: false,
        error: '「' + team.name + '」会被当成 ' + looksLikeNumber + ' 号舰队，' + team.number + ' 号请换个名字',
      };
    }
  }

  // 删队伍可以，但正在跑远征的那支不许删：它的记录会变成孤儿
  const kept = new Set(teams.map((team) => team.id));
  const running = activeRuns(state, now);
  for (const team of state.teams) {
    if (kept.has(team.id)) continue;
    if (running.some((run) => run.teamId === team.id)) {
      return { ok: false, error: team.name + ' 还有进行中的远征，先等它到点或取消再删' };
    }
  }

  return { ok: true, teams };
}

export interface RunStore {
  load(): Promise<void>;
  snapshot(): ExpeditionState;
  mutate<T>(fn: (state: ExpeditionState) => T | Promise<T>): Promise<T>;
}

/**
 * 串行化的读写壳。
 *
 * 为什么要排队：工具调用与 30 秒 tick 完全可能同时改状态（提督刚说"第5队收完了"，
 * 同一瞬间定时器也在扫）。两边各读一份、各写一次，后写的会把先写的覆盖掉。
 */
export function createRunStore(storage: Storage, log: Logger, now: () => number): RunStore {
  let state: ExpeditionState = defaultState();
  let chain: Promise<unknown> = Promise.resolve();

  return {
    async load() {
      const raw = await storage.readJson<unknown>(STATE_KEY, null);
      if (raw === null || raw === undefined) {
        // 首次启动：写入 4 支默认队伍，让界面一打开就有东西可看
        state = defaultState();
        await storage.writeJson(STATE_KEY, state);
        log.info('首次启动，已生成默认队伍：' + teamListText(state));
        return;
      }
      state = normalizeState(raw, log);
      pruneRuns(state, now());
    },

    snapshot() {
      return structuredClone(state);
    },

    mutate<T>(fn: (draft: ExpeditionState) => T | Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        const result = await fn(state);
        pruneRuns(state, now());
        state.updatedAt = now();
        await storage.writeJson(STATE_KEY, state);
        return result;
      });
      // 失败也要把链交出去，否则一次写坏会让后面所有写入永远排队
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
