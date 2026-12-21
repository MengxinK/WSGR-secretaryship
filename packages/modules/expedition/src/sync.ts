/**
 * 把外部同步事件落到本地状态。
 *
 * 这里是「合流点」：不管事件来自图像识别还是手动记录，都是一个 payload，
 * 走同一套校验和优先级规则。
 *
 * 优先级：手动 > 自动同步 > 过期。具体两条规则：
 *  1. 10 分钟内的人工记录不被覆盖（提督刚说完「第5队还有 2 小时」，同步不能马上改口）；
 *  2. 同步说某队空闲时，同样只清「非人工」或「已经过了保护期」的记录。
 */
import { newRunId, type ExpeditionRun, type ExpeditionState } from './state';

/** 章节 id 编码：章节 × 10000 + 节点。10001 = 1-1、90003 = 9-3 */
function chapterOf(id: number): string | undefined {
  if (!Number.isInteger(id) || id < 10001 || id > 99999) return undefined;
  const chapter = Math.floor(id / 10000);
  const node = id % 10000;
  if (chapter < 1 || node < 1) return undefined;
  return chapter + '-' + node;
}

function isExpeditionId(value: number): boolean {
  return chapterOf(value) !== undefined;
}

/** 人工记录的保护期：这段时间里同步不覆盖它 */
export const MANUAL_HOLD_MS = 10 * 60_000;
/** 收取事件只清「已经到点」的记录；给一点冗余，防止本地时钟略慢 */
const FINISH_TOLERANCE_MS = 60_000;
/** 同步时间最多比本机早这么多；再早说明上游积压了，宁可丢掉也别写错状态 */
const MAX_CAPTURE_AGE_MS = 10 * 60_000;
const MAX_CAPTURE_SKEW_MS = 2 * 60_000;
/** 结束时间允许的范围：过去 24 小时（补收）到未来 7 天（最长远征约 4 小时，留足余量） */
const MIN_END_OFFSET_MS = -24 * 60 * 60_000;
const MAX_END_OFFSET_MS = 7 * 24 * 60 * 60_000;

export type SyncSource = 'protocol' | 'login' | 'ocr';

export interface SyncTeam {
  fleet: number;
  id: number;
  endsAt: number;
}

export type SyncEvent =
  | { kind: 'full'; at: number; teams: SyncTeam[] }
  /** 批量快照：只 upsert；"没出现的队"不代表空闲（同步只发正在跑的） */
  | { kind: 'snapshot'; at: number; teams: SyncTeam[] }
  /** 只表示"这次登录同步过了"，用来清界面提示 */
  | { kind: 'loginSeen'; at: number }
  | { kind: 'state'; at: number; fleet: number; id: number; endsAt: number }
  | { kind: 'start'; at: number; fleet: number; id: number }
  /** 取消（7134）：只有章节 id，没有队号 */
  | { kind: 'cancel'; at: number; id: number }
  | { kind: 'finish'; at: number; id: number };

export interface SyncPayload {
  source: SyncSource;
  capturedAt: number;
  events: SyncEvent[];
}

export interface SyncOutcome {
  /** 真正写进状态的事件数 */
  applied: number;
  /** 认了但没写（重复、被保护期挡住、7132 这种缺结束时间的） */
  skipped: number;
  /** 给人看的说明，最多 20 条，进日志与界面 */
  notes: string[];
}

const SOURCES: SyncSource[] = ['protocol', 'login', 'ocr'];

/** 校验整个 payload；宁可整包拒绝，也不要把一半垃圾写进去 */
export function parseSyncPayload(
  raw: unknown,
  now: number,
): { ok: true; payload: SyncPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '需要 JSON 对象' };
  const body = raw as Partial<SyncPayload>;
  if (!body.source || !SOURCES.includes(body.source)) {
    return { ok: false, error: 'source 只能是 protocol / login / ocr' };
  }
  const capturedAt = Number(body.capturedAt);
  if (!Number.isFinite(capturedAt)) return { ok: false, error: 'capturedAt 必须是毫秒时间戳' };
  if (capturedAt < now - MAX_CAPTURE_AGE_MS) {
    return { ok: false, error: '同步数据超过 10 分钟，已过期（上游是不是积压了？）' };
  }
  if (capturedAt > now + MAX_CAPTURE_SKEW_MS) {
    return { ok: false, error: '同步时间比本机快太多，检查一下系统时钟' };
  }
  const list = body.events;
  if (!Array.isArray(list)) return { ok: false, error: 'events 必须是数组' };
  if (list.length > 200) return { ok: false, error: '一次最多 200 个事件' };

  const events: SyncEvent[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') return { ok: false, error: '事件格式不对' };
    const event = item as Record<string, unknown>;
    const kind = event.kind;
    const at = Number(event.at);
    if (!Number.isFinite(at)) return { ok: false, error: '事件缺少 at' };

    if (kind === 'full' || kind === 'snapshot') {
      if (!Array.isArray(event.teams)) return { ok: false, error: kind + ' 事件缺少 teams' };
      if (event.teams.length > 8) return { ok: false, error: kind + ' 事件里队伍太多了' };
      const teams: SyncTeam[] = [];
      for (const rawTeam of event.teams) {
        const checked = checkTeam(rawTeam, now);
        if (!checked) return { ok: false, error: kind + ' 事件里有非法的队伍记录' };
        teams.push(checked);
      }
      events.push({ kind, at, teams });
      continue;
    }

    if (kind === 'loginSeen') {
      events.push({ kind: 'loginSeen', at });
      continue;
    }

    if (kind === 'state') {
      const checked = checkTeam(event, now);
      if (!checked) return { ok: false, error: 'state 事件里有非法的队伍记录' };
      events.push({ kind: 'state', at, ...checked });
      continue;
    }

    if (kind === 'start') {
      const fleet = Number(event.fleet);
      const id = Number(event.id);
      if (!isFleetNo(fleet) || !isExpeditionId(id)) return { ok: false, error: 'start 事件字段不对' };
      events.push({ kind: 'start', at, fleet, id });
      continue;
    }

    if (kind === 'cancel') {
      const id = Number(event.id);
      if (!isExpeditionId(id)) return { ok: false, error: 'cancel 事件的 id 不对' };
      events.push({ kind: 'cancel', at, id });
      continue;
    }

    if (kind === 'finish') {
      const id = Number(event.id);
      if (!isExpeditionId(id)) return { ok: false, error: 'finish 事件的 id 不对' };
      events.push({ kind: 'finish', at, id });
      continue;
    }

    return { ok: false, error: '未知事件类型：' + String(kind) };
  }

  return { ok: true, payload: { source: body.source, capturedAt, events } };
}

function isFleetNo(value: number): boolean {
  return Number.isInteger(value) && value >= 5 && value <= 8;
}

function checkTeam(raw: unknown, now: number): SyncTeam | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const team = raw as Record<string, unknown>;
  const fleet = Number(team.fleet);
  const id = Number(team.id);
  const endsAt = Number(team.endsAt);
  if (!isFleetNo(fleet) || !isExpeditionId(id)) return undefined;
  if (!Number.isFinite(endsAt)) return undefined;
  if (endsAt < now + MIN_END_OFFSET_MS || endsAt > now + MAX_END_OFFSET_MS) return undefined;
  return { fleet, id, endsAt };
}

/**
 * 应用一次同步。调用方负责加锁（module 的 store.mutate 已经串行化）。
 * 返回的 notes 是给提督看的人话，别塞 JSON。
 */
export function applySyncEvents(
  state: ExpeditionState,
  payload: SyncPayload,
  now: number,
): SyncOutcome {
  const outcome: SyncOutcome = { applied: 0, skipped: 0, notes: [] };
  const note = (text: string): void => {
    if (outcome.notes.length < 20) outcome.notes.push(text);
  };
  const source: ExpeditionRun['source'] =
    payload.source === 'login' ? 'login' : payload.source === 'ocr' ? 'ocr' : 'protocol';

  for (const event of payload.events) {
    if (event.kind === 'full' || event.kind === 'snapshot') {
      /*
       * 空快照不当成「所有队都空闲」：更可能是解析漏了。
       * 而且实测快照**只包含正在跑的队伍**（已结束未收的不在里面），
       * 所以这里一律只 upsert，不做「没出现就删」——删错一条会丢提醒。
       */
      if (event.teams.length === 0) {
        outcome.skipped += 1;
        note('收到空的全量快照，已忽略（可能是解析漏了）');
        continue;
      }
      for (const team of event.teams) {
        if (upsert(state, team, event.at, now, source, note)) outcome.applied += 1;
        else outcome.skipped += 1;
      }
      state.settings.sync.loginAt = Math.max(state.settings.sync.loginAt ?? 0, event.at);
      continue;
    }

    if (event.kind === 'state') {
      if (upsert(state, event, event.at, now, source, note)) outcome.applied += 1;
      else outcome.skipped += 1;
      continue;
    }

    if (event.kind === 'start') {
      /*
       * 派遣事件只有 {team, id}，没有结束时间；结束时间由同批的状态事件补上。
       * 这里只做一件事：把这个队已经到点的旧记录清掉，避免「派新的、旧的还在提醒」。
       */
      const removed = dropFinished(state, event.id, now);
      if (removed) outcome.applied += 1;
      else outcome.skipped += 1;
      note('第 ' + event.fleet + ' 队派出（' + (chapterOf(event.id) ?? '?') + '），等状态包补结束时间');
      continue;
    }

    if (event.kind === 'loginSeen') {
      state.settings.sync.loginAt = Math.max(state.settings.sync.loginAt ?? 0, event.at);
      continue;
    }

    if (event.kind === 'cancel') {
      const removed = dropCancelled(state, event.id, now);
      if (removed.removed) outcome.applied += 1;
      else outcome.skipped += 1;
      note(
        '第 ' + (chapterOf(event.id) ?? '?') + ' 的远征被取消' +
          (removed.removed ? '' : '，但本地没有对得上的记录') +
          (removed.ambiguous ? '（同章有多队，删的是最早结束的那条）' : ''),
      );
      continue;
    }

    // finish：只有章节 id，没有队号，按 externalId 找已到点的那条
    const removed = dropFinished(state, event.id, now);
    if (removed) outcome.applied += 1;
    else {
      outcome.skipped += 1;
      note('收到收 ' + (chapterOf(event.id) ?? event.id) + '，但没有对得上的进行中记录');
    }
  }

  return outcome;
}

type Note = (text: string) => void;

/** 新增或改期；返回是否真的改了状态 */
function upsert(
  state: ExpeditionState,
  team: SyncTeam,
  at: number,
  now: number,
  source: ExpeditionRun['source'],
  note: Note,
): boolean {
  const found = state.teams.find((item) => item.number === team.fleet);
  if (!found) return false;
  const existing = state.runs.find((run) => run.teamId === found.id && run.endsAt > now);

  if (existing) {
    const sameEnd = existing.endsAt === team.endsAt;
    const sameId = existing.externalId === String(team.id);
    if (sameEnd && sameId) return false; // 重复包，别把 updatedAt 刷来刷去
    if (existing.source === 'manual' && now - (existing.updatedAt ?? existing.startedAt) < MANUAL_HOLD_MS) {
      note(found.name + ' 刚由提督手动记过，同步这次不覆盖');
      return false;
    }
    existing.endsAt = team.endsAt;
    existing.externalId = String(team.id);
    existing.chapter = chapterOf(team.id) ?? existing.chapter;
    existing.source = source;
    existing.updatedAt = at;
    if (!sameEnd && existing.endsAt > now) {
      // 改期等于一次新的到点：旧的提醒闸门必须清掉，否则新时间到了不会响
      delete existing.notifiedAt;
      delete existing.spokenAt;
      delete existing.deferredAt;
      delete existing.missed;
      delete existing.dismissed;
    }
    return true;
  }

  /*
   * 只有"还没结束"的才值得新建一条：同步补发一条早已到点的状态时，
   * 新建出来只会立刻进 sweep 变成一条莫名其妙的"错过提醒"。
   */
  if (team.endsAt <= now - FINISH_TOLERANCE_MS) {
    note(found.name + ' 的状态已经结束，未新建记录');
    return false;
  }

  state.runs.push({
    id: newRunId(found.id, at),
    teamId: found.id,
    teamNameSnapshot: found.name,
    chapter: chapterOf(team.id),
    startedAt: at,
    endsAt: team.endsAt,
    durationMs: Math.max(0, team.endsAt - at),
    source,
    externalId: String(team.id),
    updatedAt: at,
    createdBy: '',
  });
  return true;
}

/**
 * 取消：按章节 id 删一条。取消请求同样不带队号（实测 7134 的 payload 只有 `08 <id>`），
 * 同章多队时只能猜——删最早结束的那条，并让调用方记一条说明。
 */
function dropCancelled(
  state: ExpeditionState,
  id: number,
  now: number,
): { removed: boolean; ambiguous: boolean } {
  const candidates = state.runs
    .filter((run) => run.externalId === String(id) && run.endsAt > now - FINISH_TOLERANCE_MS)
    .sort((a, b) => a.endsAt - b.endsAt);
  const target = candidates[0];
  if (!target) return { removed: false, ambiguous: false };
  state.runs = state.runs.filter((run) => run.id !== target.id);
  return { removed: true, ambiguous: candidates.length > 1 };
}

/**
 * 收取：按章节 id 找已经到点的记录删一条。
 * 同一章可能两队同时在跑，同步这里不带队号 —— 先删最早结束的那条（最可能被收的就是它）。
 */
function dropFinished(state: ExpeditionState, id: number, now: number): boolean {
  const candidates = state.runs
    .filter((run) => run.externalId === String(id) && run.endsAt <= now + FINISH_TOLERANCE_MS)
    .sort((a, b) => a.endsAt - b.endsAt);
  const target = candidates[0];
  if (!target) return false;
  state.runs = state.runs.filter((run) => run.id !== target.id);
  return true;
}
