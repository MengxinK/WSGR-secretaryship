import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';
import { Hint } from './Hint';

/** 队伍草稿：编号跟游戏锁死，只有名字可改 */
interface TeamDraft {
  id: string;
  number: number;
  name: string;
}

interface QuietDraft {
  enabled: boolean;
  start: string;
  end: string;
  awakeMinutes: number;
}

interface RunInfo {
  teamId: string;
  chapter: string | null;
  endsAt: number;
}

type ReminderMode = 'on' | 'today' | 'off';

interface TeamsPayload {
  ok: boolean;
  teams: Array<{ id: string; number: number; name: string }>;
  remindMissed: boolean;
  quietHours: QuietDraft;
  reminders?: { enabled: boolean; mutedUntil: number };
  reminderMode?: ReminderMode;
  sync?: { enabled: boolean };
  error?: string;
}

interface StatusPayload {
  ok: boolean;
  active: number;
  runs?: RunInfo[];
  /** 最近一次真正写进来的来源（manual / protocol / login / ocr） */
  source?: string;
  reminderMode?: ReminderMode;
  sync?: {
    enabled: boolean;
    lastAt?: number;
    lastSource?: string;
    lastError?: string;
    loginAt?: number;
  };
  /** 已弃用：抓包进程状态已迁到插件接口；主程序固定返回 null，保留字段兼容旧前端 */
  sidecar?: { state: 'starting' | 'running' | 'error'; message?: string; at: number } | null;
  /** 提供自动记录的插件是否已加载；null = 没装或没加载，只可手动记录 */
  autoProvider?: string | null;
}

interface SavePayload {
  teams: Array<{ id: string; number: number; name: string }>;
  remindMissed: boolean;
  quietHours: QuietDraft;
  reminders: { mode: ReminderMode };
  sync: { enabled: boolean };
}


/** 剩余时间：超过 1 小时只说时/分，最后 1 小时把秒数也带上（否则每秒刷新看不出变化） */
function remainingText(endsAt: number, now: number): string {
  const ms = endsAt - now;
  if (ms <= 0) return '已返回';
  const total = Math.max(1, Math.round(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (days) parts.push(days + ' 天');
  if (hours) parts.push(hours + ' 小时');
  if (minutes) parts.push(minutes + ' 分');
  if (seconds && total < 3600) parts.push(seconds + ' 秒');
  return '还有 ' + parts.join(' ');
}

/**
 * 名字留空就用默认名。
 *
 * 为什么是"自动填"而不是"报错"：从界面出发，唯一能触发的校验失败就是空名字
 * （编号只读、数量固定、长度有 maxLength）；与其让整个保存失败、还要在行内画红色错误，
 * 不如直接给出可控的默认值 —— 保存永远合法，用户也一眼看得出会被存成什么。
 */
function normalizeName(name: string, number: number): string {
  const trimmed = name.trim();
  return trimmed || '第' + number + '舰队';
}

/**
 * 保存一次配置（整份替换）。
 *
 * 之所以放在组件外面：关闭抽屉时要 flush 还没发出去的改动，那时组件已经卸载，
 * 结果只能走全局的胶囊 / 「最近的提示」，不能依赖组件自己的状态。
 */
type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/** 自动记录状态：只说明主程序有没有接收插件的数据，不把抓包进程状态混进来 */
function syncStatusText(status: StatusPayload | null): string {
  if (!status) return '还没读到同步状态';
  if (!status.autoProvider) return '自动记录插件未加载，仍可通过对话手动记录远征。';
  if (!status.sync?.enabled) return '已关闭自动记录，仍可通过对话手动记录远征。';
  if (!status.sync.lastAt) return '自动记录插件已加载，还没收到抓包数据。';
  const last = status.sync.lastAt
    ? ' · 上次同步 ' + new Date(status.sync.lastAt).toLocaleTimeString('zh-CN', { hour12: false })
    : '';
  return '正在接收插件提供的自动记录' + last;
}

async function saveTeams(payload: SavePayload): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const res = await fetch('/api/expedition/teams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data: { ok?: boolean; error?: string } | null = null;
    try {
      data = (await res.json()) as { ok?: boolean; error?: string };
    } catch {
      // 5xx 时可能不是 JSON（错误页），别让 JSON 解析把真正的原因盖掉
      data = null;
    }
    if (res.ok && data?.ok) return { ok: true };
    return { ok: false, message: data?.error ?? (res.ok ? '响应异常' : 'HTTP ' + res.status) };
  } catch (err) {
    return { ok: false, message: '连不上后端（' + (err instanceof Error ? err.message : String(err)) + '）' };
  }
}

/**
 * 设置抽屉里的「远征」小节。
 *
 * 只放**配置**；唯一的例外是每支舰队那一行下面的剩余时间 —— 那是配置对象自身的状态，
 * 拆到别处看反而不直观（提督明确要求过）。
 *
 * 改动**自动保存**（开关/时间/滑条 300ms 去抖，名字失焦保存），不再有「保存」按钮：
 * 与记忆小节、窗口尺寸那些即时生效的控件保持一致。失败才需要人管，所以走顶部胶囊 +
 * 「最近的提示」，成功只留一行小字。
 */
export function ExpeditionSettings(): JSX.Element {
  const [teams, setTeams] = useState<TeamDraft[]>([]);
  const [remindMissed, setRemindMissed] = useState(false);
  const [quiet, setQuiet] = useState<QuietDraft>({ enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 });
  const [syncEnabled, setSyncEnabled] = useState(true);
  const [reminderMode, setReminderMode] = useState<ReminderMode>('on');
  // 角色通过审批改了远征设置：抽屉开着时重拉一次
  const settingsVersion = useAppStore((s) => s.settingsVersion);
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [now, setNow] = useState<number>(() => Date.now());
  const [loaded, setLoaded] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [savedAt, setSavedAt] = useState<number | undefined>(undefined);
  const isElectron = Boolean(window.secretaryship);

  /** 发送时取这一份：改完立刻连点两下时，不能拿"上一次渲染"的旧值拼请求 */
  const latest = useRef<{
    teams: TeamDraft[];
    remindMissed: boolean;
    quiet: QuietDraft;
    syncEnabled: boolean;
    reminderMode: ReminderMode;
  }>({
    teams: [],
    remindMissed: false,
    quiet: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 },
    syncEnabled: true,
    reminderMode: 'on',
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 有还没写进后端的改动 */
  const dirty = useRef(false);
  /** 组件是否还挂着：卸载后不再 setState，但保存照样要发 */
  const alive = useRef(true);

  /*
   * 剩余时间每秒走一格：后端只在请求那一刻给 endsAt，面板开着不重算就会一直
   * 显示"还有 2 小时"。这个组件只在抽屉打开时挂载，关掉就卸载、定时器一起清掉。
   */
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    latest.current = { teams, remindMissed, quiet, syncEnabled, reminderMode };
  }, [teams, remindMissed, quiet, syncEnabled, reminderMode]);

  const flush = useCallback(async (): Promise<void> => {
    if (!dirty.current) return;
    const snapshot = latest.current;
    if (snapshot.teams.length === 0) return;
    dirty.current = false;
    if (alive.current) setSaveState('saving');

    // 发送前再收一次空名：关闭抽屉时也可能走到这里，不能指望 blur 已经处理过
    const payload: SavePayload = {
      teams: snapshot.teams.map((team) => ({
        id: team.id,
        number: team.number,
        name: normalizeName(team.name, team.number),
      })),
      remindMissed: snapshot.remindMissed,
      quietHours: snapshot.quiet,
      reminders: { mode: snapshot.reminderMode },
      sync: { enabled: snapshot.syncEnabled },
    };

    const result = await saveTeams(payload);
    if (result.ok) {
      if (alive.current) {
        setSaveState('saved');
        setSavedAt(Date.now());
      }
      return;
    }

    // 留着 dirty：下次任何改动都会把整份配置重发一次
    dirty.current = true;
    if (alive.current) setSaveState('error');
    useAppStore.getState().pushError('保存远征设置失败', result.message);
  }, []);

  const schedule = useCallback(
    (delay: number): void => {
      dirty.current = true;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        void flush();
      }, delay);
    },
    [flush],
  );

  /* 关抽屉/切走时把还没发出去的改动送走，否则"改完名字立刻关抽屉"会丢 */
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      void flush();
    };
  }, [flush]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [teamsRes, statusRes] = await Promise.all([
        fetch('/api/expedition/teams'),
        fetch('/api/expedition/status'),
      ]);
      if (teamsRes.ok) {
        const data = (await teamsRes.json()) as TeamsPayload;
        setTeams(data.teams.map((team) => ({ id: team.id, number: team.number, name: team.name })));
        setRemindMissed(data.remindMissed);
        setQuiet(data.quietHours);
        setSyncEnabled(data.sync?.enabled !== false);
        if (data.reminderMode) setReminderMode(data.reminderMode);
      }
      if (statusRes.ok) {
        const data = (await statusRes.json()) as StatusPayload;
        setRuns(data.runs ?? []);
        setStatus(data);
        if (data.reminderMode) setReminderMode(data.reminderMode);
      }
      setNow(Date.now());
      setLoaded(true);
    } catch {
      /* 后端没起来就保持空态，和其它小节一致 */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, settingsVersion]);

  /*
   * 数据源状态要"活着"：同步可能中途停、登录全量可能刚到。
   * 抽屉开着的时候每 10 秒刷一次状态，比让提督自己关掉再打开体面。
   */
  useEffect(() => {
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch('/api/expedition/status');
          if (!res.ok) return;
          const data = (await res.json()) as StatusPayload;
          setRuns(data.runs ?? []);
          setStatus(data);
        } catch {
          /* 网络抖动忽略，下一轮再来 */
        }
      })();
    }, 10_000);
    return () => clearInterval(timer);
  }, []);

  const patchName = (index: number, name: string): void => {
    setTeams(teams.map((team, i) => (i === index ? { ...team, name } : team)));
  };


  if (!loaded) return <p className="muted">读取中…</p>;

  return (
    <div className="llm-form">

      <div className="field">
        <span className="field__row">
          <span>
            远征提醒
            <Hint label="「今天暂停」和「关闭」的区别">
              「今天暂停」到下一个 06:00 自动恢复；「关闭」会一直记住，直到你或角色重新打开。
              两种情况都只停提醒和开口，远征记录与自动记录的接收照常。
            </Hint>
          </span>
          <label className="switch">
            <input
              type="checkbox"
              checked={reminderMode !== 'off'}
              onChange={(e) => {
                setReminderMode(e.target.checked ? 'on' : 'off');
                schedule(300);
              }}
            />
            <span>{reminderMode === 'off' ? '关' : '开'}</span>
          </label>
        </span>
        <p className="muted">
          {reminderMode === 'off'
            ? '已关闭：不再弹提醒、也不主动开口；到点的远征不会补提醒。'
            : reminderMode === 'today'
              ? '已暂停至 06:00：期间到点的远征静默跳过，恢复后不补。'
              : '正常提醒：到点会弹胶囊并让角色说一句。'}
        </p>
        {reminderMode !== 'off' && (
          <div className="preset-row">
            <button
              type="button"
              className="btn btn--chip"
              onClick={() => {
                setReminderMode(reminderMode === 'today' ? 'on' : 'today');
                schedule(50);
              }}
            >
              {reminderMode === 'today' ? '取消暂停' : '今天暂停'}
            </button>
          </div>
        )}
      </div>

      <div className="field">
        <span>
          舰队
          <Hint label="舰队编号是怎么来的">
            编号就是游戏里的第 5–8 舰队。
            <br />
            留空默认为「第 N 舰队」。
          </Hint>
        </span>
        <div className="exp-teams">
          {teams.map((team, index) => {
            const run = runs.find((item) => item.teamId === team.id);
            return (
              <div className="exp-team" key={team.id}>
                <div className="exp-team__head">
                  <span className="exp-team__no" title={'舰队编号 ' + team.number + '（和游戏一致，不可修改）'}>
                    {team.number}
                  </span>
                  <input
                    className="exp-team__name"
                    type="text"
                    value={team.name}
                    placeholder={'第' + team.number + '舰队'}
                    maxLength={16}
                    aria-label={'第' + team.number + '舰队的名称'}
                    onChange={(e) => patchName(index, e.target.value)}
                    onBlur={() => {
                      const fixed = normalizeName(team.name, team.number);
                      if (fixed !== team.name) patchName(index, fixed);
                      schedule(400);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                    }}
                  />
                  <span className={'exp-team__state' + (run ? ' is-running' : '')}>
                    {run ? (run.chapter ? run.chapter + ' · ' : '') + remainingText(run.endsAt, now) : '空闲'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
        <p className="muted">桌宠只提醒，不会代收取或代派遣。</p>
      </div>

      <div className="field">
        <span className="field__row">
          自动记录（由远征插件提供）
          <label className="switch">
            <input
              type="checkbox"
              checked={syncEnabled}
              onChange={(e) => {
                setSyncEnabled(e.target.checked);
                schedule(300);
              }}
            />
            <span>{syncEnabled ? '开' : '关'}</span>
          </label>
        </span>
        <p className="muted">{syncStatusText(status)}</p>
        {status?.autoProvider && (
          <p className="muted">关闭只停止接收自动记录；对话里的手动记录和已有提醒都不受影响。</p>
        )}
        {status?.sync?.lastError && <p className="muted">最近一次失败：{status.sync.lastError}</p>}
      </div>

      <label className="field">
        <span className="field__row">
          <span>
            开机后补提醒关机期间的远征
            <Hint label="补提醒的范围">
              打开后，远征在程序未运行期间返回的，会在下次启动时提醒；超过 24 小时的不再补。
            </Hint>
          </span>
          <label className="switch">
            <input
              type="checkbox"
              checked={remindMissed}
              onChange={(e) => {
                setRemindMissed(e.target.checked);
                schedule(300);
              }}
            />
            <span>{remindMissed ? '开' : '关'}</span>
          </label>
        </span>
      </label>

      {/*
       * 外层用 div 而不是 label：这一块里有开关、两个时间框、一条滑条四个控件，
       * 用 label 包住会让点文字时激活到不该激活的那个。
       */}
      <div className="field">
        <span className="field__row">
          <span>
            夜间免打扰
            <Hint label="免打扰期间会怎样">
              期间只弹静默通知（不响），提醒合并，免打扰结束后统一回复。起止时刻相同视为不生效。
            </Hint>
          </span>
          <label className="switch">
            <input
              type="checkbox"
              checked={quiet.enabled}
              onChange={(e) => {
                setQuiet({ ...quiet, enabled: e.target.checked });
                schedule(300);
              }}
            />
            <span>{quiet.enabled ? '开' : '关'}</span>
          </label>
        </span>
        {/* 阈值只对免打扰有意义，跟着开关一起出现/消失 */}
        {quiet.enabled && (
          <>
            <div className="slider-row">
              <input
                type="time"
                value={quiet.start}
                aria-label="免打扰开始时间"
                onChange={(e) => {
                  setQuiet({ ...quiet, start: e.target.value });
                  schedule(300);
                }}
              />
              <span className="slider-row__label">到</span>
              <input
                type="time"
                value={quiet.end}
                aria-label="免打扰结束时间"
                onChange={(e) => {
                  setQuiet({ ...quiet, end: e.target.value });
                  schedule(300);
                }}
              />
            </div>

            <span className="field__row quiet-awake">
              <span>
                最近 N 分钟内说过话就照常提醒
                <Hint label="在场是怎么判断的">
                  仅以用户是否发言作为判断依据：只挂着立绘而不发言时，仍按免打扰处理。
                </Hint>
              </span>
            </span>
            <div className="slider-row">
              <input
                type="range"
                min={1}
                max={30}
                step={1}
                value={quiet.awakeMinutes}
                aria-label="在场判断阈值（分钟）"
                onChange={(e) => {
                  setQuiet({ ...quiet, awakeMinutes: Number(e.target.value) });
                  schedule(300);
                }}
              />
              <span className="slider-row__value">{quiet.awakeMinutes} 分钟</span>
            </div>
          </>
        )}
      </div>

      <p className="muted exp-save-state">
        {saveState === 'saving'
          ? '保存中…'
          : saveState === 'error'
            ? '上次保存没成功，改任意一项会重试'
            : savedAt
              ? '已保存 ' + new Date(savedAt).toLocaleTimeString('zh-CN', { hour12: false })
              : '改动会自动保存'}
      </p>
    </div>
  );
}
