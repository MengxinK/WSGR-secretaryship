import type {
  SettingsApplyContext,
  SettingsApplyResult,
  SettingsDiffRow,
  SettingsKeyDescriptor,
} from '@secretaryship/shared';
import {
  MAX_TEAM_NAME,
  clampAwakeMinutes,
  findTeam,
  nextSixAm,
  normalizeClock,
  parseFleetSpec,
  reminderMode,
  type ExpeditionSettings,
  type ExpeditionState,
  type ExpeditionTeam,
  type QuietHours,
  type ReminderSettings,
  type RunStore,
} from './state';

/**
 * 远征设置域：提醒总开关 / 今天暂停 / 关机补提醒 / 免打扰 / 舰队名。
 *
 * 一个域一次写入、一张卡多行；域内全部字段校验通过才落盘（任一 CAS 失败整批拒绝）。
 * 状态在模块里，所以描述符由模块在 onInit 注册（见 SETTINGS_EXPANSION_PLAN §2.2）。
 */

export interface ExpeditionSettingsValue {
  reminders: ReminderSettings;
  remindMissed: boolean;
  quietHours: QuietHours;
  teams: ExpeditionTeam[];
}

export interface ExpeditionSettingsDeps {
  store: RunStore;
  now: () => number;
  /** 写完让模块重排定时器（关掉提醒时还要清掉现有的） */
  onChange: () => void;
}

function settingsOf(value: ExpeditionSettingsValue): ExpeditionSettings {
  return {
    reminders: value.reminders,
    remindMissed: value.remindMissed,
    quietHours: value.quietHours,
    sync: { enabled: true },
  };
}

export function snapshotValue(state: ExpeditionState): ExpeditionSettingsValue {
  return {
    reminders: { ...state.settings.reminders },
    remindMissed: state.settings.remindMissed,
    quietHours: { ...state.settings.quietHours },
    teams: state.teams.map((team) => ({ ...team })),
  };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function modeText(value: ExpeditionSettingsValue, now: number): string {
  switch (reminderMode(settingsOf(value), now)) {
    case 'off':
      return '关闭';
    case 'muted':
      return '今天暂停（至 06:00）';
    default:
      return '正常';
  }
}

function quietText(quiet: QuietHours): string {
  return quiet.enabled ? `${quiet.start}–${quiet.end}` : '关';
}

/** 提醒模式的三档写法 → 持久化字段 */
function resolveReminders(
  mode: 'on' | 'today' | 'off',
  now: number,
): ReminderSettings {
  if (mode === 'off') return { enabled: false, mutedUntil: 0 };
  if (mode === 'today') return { enabled: true, mutedUntil: nextSixAm(now) };
  return { enabled: true, mutedUntil: 0 };
}

function validateFleetName(
  teams: ExpeditionTeam[],
  fleet: string,
  rawName: string,
): { ok: true; teams: ExpeditionTeam[] } | { ok: false; error: string } {
  const team = findTeam({ teams }, fleet);
  if (!team) {
    return {
      ok: false,
      error: `没有找到「${fleet}」对应的舰队，现有：${teams.map((item) => item.number + ' ' + item.name).join('、')}`,
    };
  }
  const name = rawName.trim();
  if (!name) return { ok: false, error: '舰队名不能为空' };
  if (name.length > MAX_TEAM_NAME) return { ok: false, error: `舰队名最多 ${MAX_TEAM_NAME} 个字` };

  const key = name.replace(/\s+/g, '');
  const clash = teams.find((item) => item.id !== team.id && item.name.replace(/\s+/g, '') === key);
  if (clash) {
    return { ok: false, error: `「${name}」这个名字已经被 ${clash.number} 号用了，换一个吧` };
  }
  const looksLike = parseFleetSpec(name);
  if (looksLike !== undefined && looksLike !== team.number) {
    return {
      ok: false,
      error: `「${name}」会被当成 ${looksLike} 号舰队，${team.number} 号请换个名字`,
    };
  }
  return {
    ok: true,
    teams: teams.map((item) => (item.id === team.id ? { ...item, name } : item)),
  };
}

export function createExpeditionSettingsDescriptor(
  deps: ExpeditionSettingsDeps,
): SettingsKeyDescriptor {
  const read = (): ExpeditionSettingsValue => snapshotValue(deps.store.snapshot());

  return {
    key: 'expedition',
    label: '远征设置',
    revertible: true,

    read,

    normalize(raw) {
      if (!raw || typeof raw !== 'object') {
        return { ok: false, error: '远征设置格式不对' };
      }
      const patch = raw as {
        reminders?: unknown;
        remindMissed?: unknown;
        quietHours?: unknown;
        fleetName?: unknown;
      };
      const before = read();
      const after: ExpeditionSettingsValue = {
        reminders: { ...before.reminders },
        remindMissed: before.remindMissed,
        quietHours: { ...before.quietHours },
        teams: before.teams.map((team) => ({ ...team })),
      };
      let touched = false;

      if (patch.reminders !== undefined) {
        if (patch.reminders !== 'on' && patch.reminders !== 'today' && patch.reminders !== 'off') {
          return { ok: false, error: 'reminders 只能是 on / today / off' };
        }
        after.reminders = resolveReminders(patch.reminders, deps.now());
        touched = true;
      }

      if (patch.remindMissed !== undefined) {
        if (typeof patch.remindMissed !== 'boolean') {
          return { ok: false, error: 'remindMissed 必须是 true / false' };
        }
        after.remindMissed = patch.remindMissed;
        touched = true;
      }

      if (patch.quietHours !== undefined) {
        if (!patch.quietHours || typeof patch.quietHours !== 'object') {
          return { ok: false, error: 'quietHours 格式不对' };
        }
        const quiet = patch.quietHours as Partial<QuietHours>;
        if (quiet.enabled !== undefined) {
          if (typeof quiet.enabled !== 'boolean') return { ok: false, error: 'quietHours.enabled 必须是 true / false' };
          after.quietHours.enabled = quiet.enabled;
        }
        if (quiet.start !== undefined) {
          const start = normalizeClock(quiet.start, '');
          if (!start) return { ok: false, error: '免打扰开始时间要写成 HH:mm，例如 23:00' };
          after.quietHours.start = start;
        }
        if (quiet.end !== undefined) {
          const end = normalizeClock(quiet.end, '');
          if (!end) return { ok: false, error: '免打扰结束时间要写成 HH:mm，例如 07:00' };
          after.quietHours.end = end;
        }
        if (quiet.awakeMinutes !== undefined) {
          after.quietHours.awakeMinutes = clampAwakeMinutes(quiet.awakeMinutes);
        }
        touched = true;
      }

      if (patch.fleetName !== undefined) {
        if (!patch.fleetName || typeof patch.fleetName !== 'object') {
          return { ok: false, error: 'fleetName 格式不对，需要 { fleet, name }' };
        }
        const input = patch.fleetName as { fleet?: unknown; name?: unknown };
        if (typeof input.fleet !== 'string' || typeof input.name !== 'string') {
          return { ok: false, error: 'fleetName 需要 fleet（第几舰队/名字）和 name（新名字）' };
        }
        const renamed = validateFleetName(after.teams, input.fleet, input.name);
        if (!renamed.ok) return { ok: false, error: renamed.error };
        after.teams = renamed.teams;
        touched = true;
      }

      if (!touched) return { ok: false, error: '没有可修改的远征设置' };
      return { ok: true, value: after };
    },

    async apply(value, ctx: SettingsApplyContext): Promise<SettingsApplyResult> {
      const next = value as ExpeditionSettingsValue;
      if (!next || !next.reminders || !next.quietHours || !Array.isArray(next.teams)) {
        return { ok: false, error: '远征设置格式不对' };
      }
      const baseline = (ctx.expectBefore as ExpeditionSettingsValue | undefined) ?? read();
      const now = ctx.now;
      const changeReminders = !same(next.reminders, baseline.reminders);
      const changeMissed = next.remindMissed !== baseline.remindMissed;
      const changeQuiet = !same(next.quietHours, baseline.quietHours);
      const changeTeams = !same(next.teams, baseline.teams);

      if (!changeReminders && !changeMissed && !changeQuiet && !changeTeams) {
        return { ok: true, value: read() };
      }

      let conflict = false;
      await deps.store.mutate((draft) => {
        const current = snapshotValue(draft);
        if (ctx.cas) {
          /*
           * 字段级 CAS：只比对本次要改的字段。
           * 同步在后台更新 lastAt 之类的字段不该让这次修改作废；但同一个开关
           * 在审批期间被另一处改了，就必须整批拒绝并告诉模型是哪一项冲突。
           */
          if (changeReminders && !same(current.reminders, baseline.reminders)) conflict = true;
          if (changeMissed && current.remindMissed !== baseline.remindMissed) conflict = true;
          if (changeQuiet && !same(current.quietHours, baseline.quietHours)) conflict = true;
          if (changeTeams && !same(current.teams, baseline.teams)) conflict = true;
          if (conflict) return;
        }

        const wasOn = reminderMode(draft.settings, now) === 'on';
        if (changeReminders) draft.settings.reminders = { ...next.reminders };
        if (changeMissed) draft.settings.remindMissed = next.remindMissed;
        if (changeQuiet) draft.settings.quietHours = { ...next.quietHours };
        if (changeTeams) draft.teams = next.teams.map((team) => ({ ...team }));

        /*
         * 从「暂停/关闭」切回「正常」时，先把已经结束的远征静默标掉：
         * 恢复是静默的，不该一下子补一串"回来了"（§3.4）。
         */
        const nowOn = reminderMode(draft.settings, now) === 'on';
        if (!wasOn && nowOn) {
          for (const run of draft.runs) {
            if (run.notifiedAt === undefined && run.endsAt <= now) {
              run.notifiedAt = now;
              run.dismissed = true;
            }
          }
        }
      });

      if (conflict) {
        return { ok: false, error: '审批期间远征设置已被改动', current: read() };
      }

      deps.onChange();
      const result = read();
      return {
        ok: true,
        value: result,
        data: {
          提醒: modeText(result, now),
          关机补提醒: result.remindMissed ? '开' : '关',
          免打扰: quietText(result.quietHours),
        },
      };
    },

    diff(before, after): SettingsDiffRow[] {
      const from = before as ExpeditionSettingsValue;
      const to = after as ExpeditionSettingsValue;
      const now = deps.now();
      const rows: SettingsDiffRow[] = [];
      if (!same(from.reminders, to.reminders)) {
        rows.push({ label: '提醒', from: modeText(from, now), to: modeText(to, now) });
      }
      if (from.remindMissed !== to.remindMissed) {
        rows.push({
          label: '关机补提醒',
          from: from.remindMissed ? '开' : '关',
          to: to.remindMissed ? '开' : '关',
        });
      }
      if (!same(from.quietHours, to.quietHours)) {
        rows.push({ label: '免打扰', from: quietText(from.quietHours), to: quietText(to.quietHours) });
      }
      for (const team of to.teams) {
        const previous = from.teams.find((item) => item.id === team.id);
        if (previous && previous.name !== team.name) {
          rows.push({
            label: `舰队名（${team.number} 号）`,
            from: previous.name,
            to: team.name,
          });
        }
      }
      return rows;
    },

    sideEffects(): string[] {
      return ['只停提醒和角色开口；远征记录和接收自动记录都不受影响'];
    },

    equals(a, b): boolean {
      return same(a, b);
    },
  };
}
