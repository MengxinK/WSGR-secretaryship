import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { LocationPreference, SettingsPermissionTier } from '@secretaryship/shared';
import { formatPlace } from '@secretaryship/shared';
import { useAppStore } from '../store';
import { refreshLocation, setLocation } from '../ws';
import { Hint } from './Hint';

/** 三档权限。文案写「点了会发生什么」，而不是 off / ask / auto 这种内部代号 */
const TIERS: Array<{
  value: SettingsPermissionTier;
  label: string;
  desc: string;
  recommended?: boolean;
}> = [
  { value: 'off', label: '关闭', desc: '角色完全不能改设置' },
  { value: 'ask', label: '每次问我', desc: '改之前弹一张确认卡，Esc 就拒绝', recommended: true },
  { value: 'auto', label: '直接改', desc: '改完只弹一条可撤销的胶囊' },
];

/** 提交成功后回显用：让用户看到服务端最终采纳的是哪一档 */
const TIER_LABEL: Record<SettingsPermissionTier, string> = {
  off: '关闭',
  ask: '每次问我',
  auto: '直接改',
};

/** 驻地来源。徽章颜色不同，是为了让人一眼分清"这个城市是谁写的" */
const SOURCE_LABEL: Record<LocationPreference['source'], string> = {
  auto: '自动定位',
  manual: '手动',
  model: '角色修改',
};

type AuditOrigin = 'model' | 'program' | 'user';
type AuditDecision = 'approved' | 'denied' | 'timeout' | 'superseded' | 'auto' | 'revert';

const ORIGIN_LABEL: Record<AuditOrigin, string> = {
  program: '程序',
  model: '角色',
  user: '用户',
};

const DECISION_LABEL: Record<AuditDecision, string> = {
  approved: '已生效',
  denied: '被拒绝',
  timeout: '超时取消',
  superseded: '被新请求顶掉',
  auto: '自动写入',
  revert: '回滚',
};

/** 后端给的行内提示：ok 决定用 is-ok 还是 is-bad */
interface Notice {
  ok: boolean;
  message: string;
}

interface PreferencesSlice {
  permissions?: { settings?: SettingsPermissionTier };
  location?: LocationPreference;
}

/** 面板自己用的那一小片设置：整份 preferences 里带着脱敏的 apiKey，不适合到处传 */
interface PrefsState {
  permissions: { settings: SettingsPermissionTier };
  location?: LocationPreference;
}

interface AuditItem {
  key: string;
  before: unknown;
  after: unknown;
}

interface AuditRecord {
  id: string;
  at: number;
  origin: AuditOrigin;
  tool?: string;
  key: string;
  /** 新格式：一次修改的域快照 */
  items?: AuditItem[];
  /** 旧格式（只有驻地） */
  before?: LocationPreference;
  after?: LocationPreference;
  decision: AuditDecision;
  reason?: string;
  meta?: Record<string, unknown>;
}

/** 旧记录没有 items，只有驻地 before/after —— 统一成一种形状 */
function recordItems(record: AuditRecord): AuditItem[] {
  if (record.items && record.items.length > 0) return record.items;
  if (record.before !== undefined || record.after !== undefined) {
    return [{ key: record.key, before: record.before, after: record.after }];
  }
  return [];
}

/** 远征审计快照：只列真正变化的行 */
function expeditionDiffText(before: unknown, after: unknown, at: number): string {
  const from = (before ?? {}) as Record<string, any>;
  const to = (after ?? {}) as Record<string, any>;
  const rows: string[] = [];
  const mode = (value: Record<string, any>): string => {
    const reminders = value.reminders ?? {};
    if (reminders.enabled === false) return '关闭';
    if (Number(reminders.mutedUntil) > at) return '今天暂停';
    return '正常';
  };
  if (JSON.stringify(from.reminders) !== JSON.stringify(to.reminders)) {
    rows.push(`提醒 ${mode(from)} → ${mode(to)}`);
  }
  if (from.remindMissed !== to.remindMissed) {
    rows.push(`关机补提醒 ${from.remindMissed ? '开' : '关'} → ${to.remindMissed ? '开' : '关'}`);
  }
  if (JSON.stringify(from.quietHours) !== JSON.stringify(to.quietHours)) {
    const quiet = (value: Record<string, any>): string => {
      const input = value.quietHours ?? {};
      return input.enabled ? `${input.start}–${input.end}` : '关';
    };
    rows.push(`免打扰 ${quiet(from)} → ${quiet(to)}`);
  }
  const fromTeams = Array.isArray(from.teams) ? from.teams : [];
  const toTeams = Array.isArray(to.teams) ? to.teams : [];
  for (const team of toTeams) {
    const previous = fromTeams.find((item: any) => item.id === team.id);
    if (previous && previous.name !== team.name) {
      rows.push(`${team.number} 号 ${previous.name} → ${team.name}`);
    }
  }
  return rows.length > 0 ? rows.join('；') : '未改动';
}

/** 角色审计：id → 名字（拿不到就显示 id，不要把一行留空） */
function personaDiffText(before: unknown, after: unknown): string {
  const personas = useAppStore.getState().personas;
  const nameOf = (id: unknown): string => {
    const key = String(id ?? '');
    return personas.find((item) => item.id === key)?.name ?? key ?? '未设置';
  };
  return `当前角色 ${nameOf(before)} → ${nameOf(after)}`;
}

/** 审计列表按域选渲染器；UI 不显示（服务端不拥有那些值） */
function auditText(record: AuditRecord): string {
  const item = recordItems(record)[0];
  if (!item) return '';
  switch (item.key) {
    case 'location':
      return `驻地 ${placeText(item.before as LocationPreference | undefined)} → ${placeText(
        item.after as LocationPreference | undefined,
      )}`;
    case 'expedition':
      return expeditionDiffText(item.before, item.after, record.at);
    case 'persona':
      return personaDiffText(item.before, item.after);
    default:
      return '';
  }
}

function toState(data: PreferencesSlice): PrefsState {
  // 老后端 / 字段缺失时按默认档处理，别让整节变成空白
  return {
    permissions: { settings: data.permissions?.settings ?? 'ask' },
    location: data.location,
  };
}

/** 审计里的旧值 / 新值：缺失就明说「未设置」，不要留空让人自己猜 */
function placeText(place?: LocationPreference): string {
  return place ? formatPlace(place) : '未设置';
}

/*
 * 审计是磁盘上的历史流水，可能比前端代码旧（或被人手改过）。
 * 认不出来的值原样显示成一个代号，总比留一格空白让人以为"没记"好。
 */
function originText(origin: AuditOrigin): string {
  return ORIGIN_LABEL[origin] ?? origin;
}

function decisionText(decision: AuditDecision): string {
  return DECISION_LABEL[decision] ?? decision;
}

/**
 * 拉一次 `/api/preferences`。
 *
 * 「角色能改什么」和「驻地」现在是两个小节、各拿一份：它们只关心自己那片字段，
 * 拆开之后一边保存不会把另一边刚改的值覆盖回去。多一次 GET 可以忽略。
 */
function usePreferences(): {
  prefs: PrefsState | null;
  loadFailed: boolean;
  load: () => Promise<void>;
  setPrefs: Dispatch<SetStateAction<PrefsState | null>>;
} {
  const [prefs, setPrefs] = useState<PrefsState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // 设置被角色改过（批准/自动）后重拉：面板一直在打开时也能立即看到新值
  const settingsVersion = useAppStore((s) => s.settingsVersion);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/preferences');
      if (!res.ok) {
        setLoadFailed(true);
        return;
      }
      setPrefs(toState((await res.json()) as PreferencesSlice));
      setLoadFailed(false);
    } catch {
      /*
       * 后端没起来 / 断网。不留一个永远转的「读取中…」：
       * 那样用户只会以为面板坏了，连重试的入口都没有。
       */
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, settingsVersion]);

  return { prefs, loadFailed, load, setPrefs };
}

/** 读不到设置时的统一占位：给一个能点的重试，而不是永远转圈 */
function LoadFailed({ onRetry }: { onRetry: () => void }): JSX.Element {
  return (
    <p className="form-result is-bad">
      读不到设置（后端没起来？）。
      <button type="button" className="link-btn" onClick={onRetry}>
        重试
      </button>
    </p>
  );
}

/**
 * 「角色能改什么」——只管权限档位。
 *
 * 驻地已经从这一节搬出去了：后面要让角色能改大部分设置，驻地只是其中之一，
 * 留在权限里会越堆越像「本版的临时清单」。scope 列表先留着，提醒还有哪些没做。
 */
export function SettingsAccess(): JSX.Element {
  const { prefs, loadFailed, load, setPrefs } = usePreferences();

  const [tierBusy, setTierBusy] = useState(false);
  const [tierNotice, setTierNotice] = useState<Notice | null>(null);

  /** 本地先改档位（乐观更新）；失败时用调用方给的原值退回去 */
  const applyLocalTier = (tier: SettingsPermissionTier): void => {
    setPrefs((prev) => (prev ? { ...prev, permissions: { ...prev.permissions, settings: tier } } : prev));
  };

  const changeTier = async (next: SettingsPermissionTier): Promise<void> => {
    if (!prefs || tierBusy) return;
    const previous = prefs.permissions.settings;
    if (next === previous) return;

    setTierBusy(true);
    setTierNotice(null);
    // POST 往返期间如果还显示旧档，用户会以为没点上，所以先本地点亮
    applyLocalTier(next);

    try {
      const res = await fetch('/api/preferences', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        /*
         * 只提交 permissions。
         * GET 回来的 memory.summaryModel.apiKey 是脱敏的 "****"，
         * 把整份 preferences 原样回传会把已保存的 Key 覆盖成四个星号。
         */
        body: JSON.stringify({ permissions: { settings: next } }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        preferences?: PreferencesSlice;
        error?: string;
      };
      if (data.ok && data.preferences) {
        // 以服务端返回为准：非法值会被它归一到 ask，本地不能自己说了算
        setPrefs(toState(data.preferences));
        const applied = data.preferences.permissions?.settings ?? next;
        setTierNotice({
          ok: true,
          message: `已切换为「${TIER_LABEL[applied]}」，下一轮对话就生效`,
        });
      } else {
        applyLocalTier(previous);
        setTierNotice({ ok: false, message: data.error ?? '保存失败，已恢复原来的档位' });
      }
    } catch (err) {
      applyLocalTier(previous);
      setTierNotice({
        ok: false,
        message: err instanceof Error ? `保存失败：${err.message}` : '保存失败，已恢复原来的档位',
      });
    } finally {
      setTierBusy(false);
    }
  };

  if (!prefs) {
    if (loadFailed) return <LoadFailed onRetry={() => void load()} />;
    return <p className="muted">读取中…</p>;
  }

  const current = prefs.permissions.settings;

  return (
    <div className="llm-form">
      <div className="tier-group" role="radiogroup" aria-label="角色能改什么">
        {TIERS.map((tier) => (
          <label
            key={tier.value}
            className={`tier${tier.value === current ? ' is-active' : ''}${tierBusy ? ' is-disabled' : ''}`}
          >
            <input
              type="radio"
              name="settings-tier"
              value={tier.value}
              checked={tier.value === current}
              disabled={tierBusy}
              onChange={() => void changeTier(tier.value)}
            />
            <span className="tier__body">
              <span className="tier__title">
                {tier.label}
                {tier.recommended && <span className="tier__badge">推荐</span>}
              </span>
              <span className="tier__desc">{tier.desc}</span>
            </span>
          </label>
        ))}
      </div>
      {tierNotice && (
        <p className={`form-result ${tierNotice.ok ? 'is-ok' : 'is-bad'}`}>{tierNotice.message}</p>
      )}
      <p className="muted">
        这一档只管<strong>角色发起</strong>的修改；程序自己的自动定位不受它影响（结果变了仍会问你一句）。
      </p>

      <ul className="scope-list">
        <li>
          <b>驻地</b>
          <span>只影响天气与提示词里的一行</span>
        </li>
        <li>
          <b>远征提醒</b>
          <span>今天暂停 / 总开关 / 免打扰 / 舰队名</span>
        </li>
        <li>
          <b>窗口与立绘</b>
          <span>窗口大小 / 气泡透明度 / 立绘缩放与位移（只影响当前设备）</span>
        </li>
        <li>
          <b>当前角色</b>
          <span>本轮回复结束后切换；每次问我时弹卡，直接改时靠明确句式</span>
        </li>
      </ul>
    </div>
  );
}

/**
 * 「驻地」——当前城市、重新定位、手动填、修改记录。
 *
 * 驻地单独成一节：它现在既是用户自己改的设置，也是角色（在权限允许时）能改的第一项。
 * 目前仍只走 `/api/location/*`，不走 `POST /api/preferences` —— 所有驻地写入都要经过
 * 服务端的解析 / 审计 / 提案流程（见 SETTINGS_PLAN §2.3）。
 */
export function LocationSettings(): JSX.Element {
  const { prefs, loadFailed, load, setPrefs } = usePreferences();

  const [refreshing, setRefreshing] = useState(false);
  const [savingCity, setSavingCity] = useState(false);

  /** 两块驻地相关控件各留一个提示位：消息贴着触发它的按钮显示，不会串台 */
  const [refreshNotice, setRefreshNotice] = useState<Notice | null>(null);
  const [cityNotice, setCityNotice] = useState<Notice | null>(null);

  const [city, setCity] = useState('');
  /**
   * 防连点：按钮的 disabled 要等下一次渲染才生效，而输入框里按 Enter 是另一条入口，
   * 连按两下会在同一个事件循环里发两次请求（会多记一条审计）。用 ref 当场拦住。
   */
  const savingCityRef = useRef(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [audit, setAudit] = useState<AuditRecord[] | null>(null);

  /** 修改记录：只在展开时拉一次，不占抽屉打开时的请求 */
  const loadAudit = async (): Promise<void> => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      const res = await fetch('/api/settings/audit?limit=10');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { ok?: boolean; records?: AuditRecord[] };
      // 接口给的是旧→新；列表里最新的放最上面才符合"查看最近改了什么"的用法
      setAudit([...(data.records ?? [])].reverse());
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : '读不到修改记录');
    } finally {
      setAuditLoading(false);
    }
  };

  // 角色刚改了设置：记录面板开着就立刻补一条
  const auditVersion = useAppStore((s) => s.settingsVersion);
  useEffect(() => {
    if (auditOpen) void loadAudit();
    // loadAudit 每渲染都会变，这里只关心"设置变了"
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auditVersion]);

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    // 两个按钮都会改驻地：先清掉另一处残留的提示，免得看到"上一轮"的结论
    setRefreshNotice(null);
    setCityNotice(null);
    try {
      // 成功与失败都用服务端那句话：它分得清「没变」和「这次没探测到」
      const result = await refreshLocation();
      setRefreshNotice({ ok: result.ok, message: result.message });
      const next = result.location;
      if (result.ok && next) {
        setPrefs((prev) => (prev ? { ...prev, location: next } : prev));
      } else {
        /*
         * 失败也要重读一次：refresh 是"先把来源改回 auto 再探测"，
         * 探测失败时来源已经变了，不重读徽章就会一直显示「手动」。
         */
        await load();
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveCity = async (): Promise<void> => {
    const value = city.trim();
    if (!value || savingCityRef.current) return;
    savingCityRef.current = true;
    setSavingCity(true);
    setRefreshNotice(null);
    setCityNotice(null);
    try {
      const result = await setLocation(value);
      const next = result.location;
      if (result.ok && next) {
        setPrefs((prev) => (prev ? { ...prev, location: next } : prev));
        setCity('');
        setCityNotice({ ok: true, message: `驻地已设为 ${formatPlace(next)}` });
        // 记录面板开着时立刻补上这一条，免得"刚改完却查不到"
        if (auditOpen) void loadAudit();
      } else {
        // 解析不到城市时后端给的是中文原因，原样显示比一句「保存失败」有用得多
        setCityNotice({ ok: false, message: result.error ?? '保存失败' });
      }
    } catch (err) {
      setCityNotice({
        ok: false,
        message: err instanceof Error ? `保存失败：${err.message}` : '保存失败',
      });
    } finally {
      savingCityRef.current = false;
      setSavingCity(false);
    }
  };

  const toggleAudit = (): void => {
    const next = !auditOpen;
    setAuditOpen(next);
    // 每次展开都重新拉：刚改完驻地就想确认一下有没有记上
    if (next) void loadAudit();
  };

  if (!prefs) {
    if (loadFailed) return <LoadFailed onRetry={() => void load()} />;
    return <p className="muted">读取中…</p>;
  }

  const location = prefs.location;
  const canSaveCity = city.trim().length > 0 && !savingCity;
  // UI 设置不记服务端审计，旧数据里若混进来也不显示
  const visibleAudit = (audit ?? []).filter((record) => record.key !== 'ui');

  return (
    <div className="llm-form">
      <div className="field">
        <span>当前驻地</span>
        <div className="location-now">
          {location ? (
            <>
              <span className="location-now__place">{formatPlace(location)}</span>
              <span className={`tag tag--loc-${location.source}`}>{SOURCE_LABEL[location.source]}</span>
            </>
          ) : (
            <span className="location-now__empty">还没定位过</span>
          )}
          <button
            type="button"
            className="btn btn--chip"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? '定位中…' : '重新定位'}
          </button>
        </div>
      </div>
      {refreshNotice && (
        <p className={`form-result ${refreshNotice.ok ? 'is-ok' : 'is-bad'}`}>{refreshNotice.message}</p>
      )}

      <label className="field">
        <span>
          手动填城市
          <Hint label="手动填城市之后">
            按你填的名字重新解析坐标并记住；自动定位会就此停下，直到点「重新定位」。
          </Hint>
        </span>
        <input
          type="text"
          placeholder="例如：杭州"
          value={city}
          maxLength={40}
          disabled={savingCity}
          spellCheck={false}
          onChange={(e) => setCity(e.target.value)}
          onKeyDown={(e) => {
            // 中文输入法选词时也会按 Enter，isComposing 为真就不算提交
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleSaveCity();
          }}
        />
      </label>
      <div className="preset-row">
        <button
          type="button"
          className="btn btn--chip"
          disabled={!canSaveCity}
          onClick={() => void handleSaveCity()}
        >
          {savingCity ? '保存中…' : '保存驻地'}
        </button>
      </div>
      {cityNotice && (
        <p className={`form-result ${cityNotice.ok ? 'is-ok' : 'is-bad'}`}>{cityNotice.message}</p>
      )}

      <div>
        <button
          type="button"
          className="link-btn"
          aria-expanded={auditOpen}
          onClick={toggleAudit}
        >
          {auditOpen ? '收起修改记录' : '查看修改记录'}
        </button>
        {auditOpen && (
          <div>
            {auditLoading && <p className="muted">读取中…</p>}
            {!auditLoading && auditError && (
              <p className="form-result is-bad">读不到修改记录：{auditError}</p>
            )}
            {!auditLoading && !auditError && audit && visibleAudit.length === 0 && (
              <p className="muted">还没有修改记录。</p>
            )}
            {!auditLoading && !auditError && visibleAudit.length > 0 && (
              <ul className="audit-list">
                {visibleAudit.map((record) => {
                  const text = auditText(record);
                  return (
                    <li key={record.id}>
                      <div className="audit-list__head">
                        <time>{new Date(record.at).toLocaleTimeString()}</time>
                        <span className="tag">{originText(record.origin)}</span>
                        <span className="tag">{decisionText(record.decision)}</span>
                      </div>
                      {text && <p className="audit-list__diff">{text}</p>}
                      {record.reason && (
                        <p className="audit-list__reason">依据：{record.reason}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
      <p className="muted">最近 10 条，只读。这版不给回滚按钮。</p>
    </div>
  );
}
