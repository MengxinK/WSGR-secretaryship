import { useCallback, useEffect, useState } from 'react';
import { Hint } from './Hint';
import { useAppStore } from '../store';

interface SummaryModelConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
}

interface MemoryPrefs {
  enabled: boolean;
  idleMinutes: number;
  recallTopK: number;
  recallSkipRecentDays: number;
  tokenBudget: number;
  summaryModel: SummaryModelConfig | null;
  /** 'default' | 'never' | 秒数 */
  quitFlush: 'default' | 'never' | number;
  /** 0 = 自然日；2 = 凌晨 2 点前算前一天 */
  dayBoundaryHour: number;
}

interface Preferences {
  historyWindow: number;
  historyTokenBudget: number;
  memory: MemoryPrefs;
  summaryKeySaved?: boolean;
}

interface ContextStatus {
  usedTokens?: number;
  budget: number;
  exact: boolean;
  cacheHitTokens?: number;
  messageCount: number;
  summaryUpdatedAt?: number;
  pending: boolean;
  updatedAt: number;
}

interface SessionSummary {
  summary?: string;
  summaryUpdatedAt?: number;
}

interface MemoryStatus {
  enabled: boolean;
  personaId: string;
  memoryDir: string;
  entries: number;
  diaries: number;
  profileChars: number;
  pendingTurns: number;
  lastDiaryAt?: string;
  summaryModel: { model: string; baseUrl: string } | null;
}

const IDLE_OPTIONS = [30, 60, 120, 180];

/** 退出时整理：值统一用字符串，'default' / 'never' / '15'… */
const QUIT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'default', label: '默认' },
  { value: 'never', label: '不等待' },
  { value: '15', label: '15 秒' },
  { value: '30', label: '30 秒' },
  { value: '60', label: '60 秒' },
  { value: '90', label: '90 秒' },
  { value: '120', label: '120 秒' },
];

/** 换日时间：界面只到 4 点，后端允许到 6 点（留余量） */
const BOUNDARY_OPTIONS = [0, 1, 2, 3, 4];

function quitValueOf(policy: MemoryPrefs['quitFlush']): string {
  return typeof policy === 'number' ? String(policy) : policy;
}

function parseQuitValue(value: string): MemoryPrefs['quitFlush'] {
  if (value === 'default' || value === 'never') return value;
  const num = Number(value);
  return Number.isFinite(num) ? num : 'default';
}

const BUDGET_MIN = 12288;
const BUDGET_MAX = 1024 * 1024;

/**
 * 预算输入：支持 32768、32k、128K、1.5m、1M。
 * k / M 按 1024 进制，和模型的上下文大小一致。
 */
function parseBudget(raw: string): number | null {
  const text = raw.trim().toLowerCase().replace(/[,\s]/g, '');
  if (!text) return null;
  const match = /^(\d+(?:.\d+)?)([km]?)$/.exec(text);
  if (!match) return null;
  const value = Number(match[1] ?? '');
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2] ?? '';
  const scale = unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1;
  return Math.round(value * scale);
}

function formatTokens(value: number): string {
  if (value >= 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(value % (1024 * 1024) === 0 ? 0 : 1)}M`;
  }
  if (value >= 1024) return `${(value / 1024).toFixed(value % 1024 === 0 ? 0 : 1)}K`;
  return String(value);
}

function ContextMeter({ context, budget }: { context: ContextStatus; budget: number }): JSX.Element {
  const used = context.usedTokens;
  const ratio = used !== undefined && budget > 0 ? used / budget : 0;
  const pct = Math.round(ratio * 100);
  const fill = Math.min(100, Math.max(0, pct));
  const tone = pct >= 95 ? 'is-danger' : pct >= 80 ? 'is-warn' : pct >= 60 ? 'is-near' : 'is-ok';
  const cachePct =
    used && context.cacheHitTokens !== undefined
      ? Math.round((context.cacheHitTokens / used) * 100)
      : undefined;

  return (
    <div className="context-meter">
      <div className="context-meter__head">
        <span>上下文用量</span>
        <b>
          {used === undefined
            ? '尚未请求'
            : `${context.exact ? '' : '约 '}${formatTokens(used)} / ${formatTokens(budget)}（${pct}%）`}
        </b>
      </div>
      <div className="context-meter__track">
        <div className={`context-meter__fill ${tone}`} style={{ width: `${fill}%` }} />
        <i className="context-meter__mark" style={{ left: '50%' }} />
        <i className="context-meter__mark" style={{ left: '80%' }} />
        <i className="context-meter__mark" style={{ left: '95%' }} />
      </div>
      <p className="muted context-meter__meta">
        {context.pending
          ? '摘要整理中…'
          : context.summaryUpdatedAt
            ? `上次摘要：${new Date(context.summaryUpdatedAt).toLocaleString('zh-CN', { hour12: false })}`
            : '还没有会话摘要'}
        {' · '}
        {context.messageCount} 条消息
        {cachePct !== undefined ? ` · 缓存命中 ${cachePct}%` : ''}
        {' · '}
        <Hint label="进度条怎么算的">
          这是最后一次请求的 prompt token 占「上下文预算」的比例，包含人设、工具、摘要、历史对话和本轮记忆块。
          预算要低于模型实际上下文；到 80% 会压缩，到 95% 会强制裁剪。
        </Hint>
      </p>
    </div>
  );
}

export function MemorySettings(): JSX.Element {
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [context, setContext] = useState<ContextStatus | null>(null);
  const [summaryText, setSummaryText] = useState('');
  const [summaryNotice, setSummaryNotice] = useState<string | null>(null);
  const [budgetDraft, setBudgetDraft] = useState('');
  const usageCalls = useAppStore((s) => s.usage.calls);

  const [useCustomModel, setUseCustomModel] = useState(false);
  const [draft, setDraft] = useState({ baseUrl: '', model: '', apiKey: '' });

  const load = useCallback(async (): Promise<void> => {
    try {
      const [prefRes, statusRes] = await Promise.all([
        fetch('/api/preferences'),
        fetch('/api/memory/status'),
      ]);
      if (prefRes.ok) {
        const data = (await prefRes.json()) as Preferences;
        setPrefs(data);
        setBudgetDraft(String(data.historyTokenBudget ?? 16384));
        const custom = data.memory.summaryModel;
        setUseCustomModel(Boolean(custom));
        setDraft({
          baseUrl: custom?.baseUrl ?? '',
          model: custom?.model ?? '',
          apiKey: '',
        });
      }
      if (statusRes.ok) setStatus((await statusRes.json()) as MemoryStatus);
    } catch {
      /* 后端未就绪时保持空态 */
    }
  }, []);

  const loadContext = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/context/status?sessionId=main');
      if (res.ok) setContext((await res.json()) as ContextStatus);
    } catch {
      /* 后端未就绪时保持空态 */
    }
  }, []);

  const loadSummary = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/session/summary?sessionId=main');
      if (res.ok) {
        const data = (await res.json()) as SessionSummary;
        setSummaryText(data.summary ?? '');
      }
    } catch {
      /* 后端未就绪时保持空态 */
    }
  }, []);

  useEffect(() => {
    void load();
    void loadSummary();
  }, [load, loadSummary]);

  useEffect(() => {
    void loadContext();
  }, [usageCalls, loadContext]);

  const patchMemory = async (patch: Partial<MemoryPrefs> & { historyTokenBudget?: number }): Promise<void> => {
    setBusy('save');
    setNotice(null);
    try {
      const { historyTokenBudget, ...memoryPatch } = patch;
      const body: Record<string, unknown> = { memory: memoryPatch };
      if (historyTokenBudget !== undefined) body.historyTokenBudget = historyTokenBudget;
      const res = await fetch('/api/preferences', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { ok: boolean; preferences?: Preferences; error?: string };
      if (data.ok && data.preferences) {
        setPrefs(data.preferences);
        setNotice('已保存');
      } else {
        setNotice(data.error ?? '保存失败');
      }
      void load();
    } finally {
      setBusy(null);
    }
  };

  const flushNow = async (): Promise<void> => {
    setBusy('flush');
    setNotice(null);
    try {
      const res = await fetch('/api/memory/flush', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const data = (await res.json()) as {
        ok: boolean;
        entries?: number;
        pendingTurns?: number;
        error?: string;
      };
      setNotice(
        !data.ok
          ? `整理失败：${data.error ?? '未知原因'}`
          : data.pendingTurns === 0
            ? '已整理（此前没有待整理的对话）'
            : `已整理，当前共 ${data.entries ?? 0} 条记忆`,
      );
      void load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '整理失败');
    } finally {
      setBusy(null);
    }
  };

  const saveSummaryModel = async (): Promise<void> => {
    if (useCustomModel && (!draft.model.trim() || !draft.baseUrl.trim())) {
      setNotice('自定义浓缩模型需要填写接口地址与模型名');
      return;
    }
    await patchMemory({
      summaryModel: useCustomModel
        ? {
            provider: 'openai',
            baseUrl: draft.baseUrl.trim(),
            model: draft.model.trim(),
            apiKey: draft.apiKey.trim(),
            temperature: 0.3,
            maxTokens: 800,
          }
        : null,
    });
    setDraft((prev) => ({ ...prev, apiKey: '' }));
  };

  const saveSummary = async (): Promise<void> => {
    setBusy('summary');
    setSummaryNotice(null);
    try {
      const res = await fetch('/api/session/summary', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'main', summary: summaryText }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      setSummaryNotice(data.ok ? '摘要已保存；下一轮会重新计算一次前缀' : (data.error ?? '保存失败'));
      if (data.ok) void loadContext();
    } catch (err) {
      setSummaryNotice(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(null);
    }
  };

  if (!prefs) return <p className="muted">读取中…</p>;

  const memory = prefs.memory;

  return (
    <div className="llm-form">
      <p className="kv">
        <span>当前人格的记忆</span>
        <b>
          {status?.entries ?? 0} 条 · {status?.diaries ?? 0} 篇日记
        </b>
      </p>
      <p className="muted">
        {status?.lastDiaryAt ? `最近一篇：${status.lastDiaryAt}` : '还没有写过日记'}
        {status?.pendingTurns ? ` · 待整理 ${status.pendingTurns} 轮对话` : ''}
        {status?.profileChars ? (
          <>
            {` · 画像 ${status.profileChars} 字`}
            <Hint label="画像是什么">
              画像：从日记里提炼的长期备注（称呼、所在地、作息这类），每轮对话都会带上；字数越多，占用的上下文越多。
            </Hint>
          </>
        ) : (
          ''
        )}
      </p>

      {context && <ContextMeter context={context} budget={prefs.historyTokenBudget} />}

      <div className="field">
        <span>
          上下文预算（token）
          <Hint label="预算是怎么算的">
            支持 32768、32k、128k、1M（1k = 1024 token）。包含人设、工具定义、历史对话和本轮记忆块。
            到 80% 会把最老的一半整理成会话摘要；本地模型直接裁剪，长期事实仍在日记里。
          </Hint>
        </span>
        <input
          type="text"
          aria-label="上下文预算（token）"
          value={budgetDraft}
          placeholder="例如 32768 / 32k / 128k / 1M"
          spellCheck={false}
          disabled={busy !== null}
          onChange={(e) => setBudgetDraft(e.target.value)}
          onBlur={() => {
            const parsed = parseBudget(budgetDraft);
            if (parsed === null) {
              setBudgetDraft(String(prefs.historyTokenBudget));
              setNotice('预算格式看不懂：可以写 32768、32k 或 1M（1k = 1024 token）');
              return;
            }
            const clamped = Math.min(Math.max(parsed, BUDGET_MIN), BUDGET_MAX);
            if (clamped !== prefs.historyTokenBudget) {
              void patchMemory({ historyTokenBudget: clamped });
            } else {
              setBudgetDraft(String(clamped));
            }
            if (clamped !== parsed) setNotice(`已按范围保存为 ${clamped} token（12K~1M）`);
          }}
        />
        <p className="muted">
          本地建议 12K~16K；云端建议 32K~64K，不要贴着模型上限（给生成留 20%~30%）。
          人设和工具本身约占 6K，低于 12K 会每轮都压缩历史，失去长上下文的意义。
          可写 32k / 128k / 1M；预算越大，费用越高，角色也越容易被过长的历史带偏。
        </p>
      </div>

      <div className="field">
        <span>
          当前会话摘要
          <Hint label="摘要是什么">
            压缩上下文时，被裁掉的部分会合并成这段摘要，固定放在人设之后。
            手动修改会取消正在生成的自动摘要，也会让下一次请求重新计算一次前缀。
          </Hint>
        </span>
        <textarea
          value={summaryText}
          onChange={(e) => setSummaryText(e.target.value)}
          rows={6}
          maxLength={4000}
          placeholder="还没有会话摘要。到预算 80% 会自动生成，也可以在这里手动写。"
          disabled={busy !== null}
          spellCheck={false}
        />
        <div className="preset-row">
          <button type="button" className="btn btn--chip" disabled={busy !== null} onClick={() => void saveSummary()}>
            保存摘要
          </button>
          <button type="button" className="btn btn--chip" disabled={busy !== null} onClick={() => void loadSummary()}>
            读取最新
          </button>
          <span className="muted">{summaryText.length} / 4000</span>
        </div>
        {summaryNotice && <p className="form-result is-ok">{summaryNotice}</p>}
      </div>

      <div className="field">
        <span>
          回忆时跳过最近几天
          <Hint label="为什么要跳过">
            最近几天的对话还在上下文里，日记再召回一遍只会重复占 token。
            上下文预算大（云端）可以设 1~2 天；本地小预算建议 0~1。
          </Hint>
        </span>
        <select
          value={memory.recallSkipRecentDays}
          aria-label="回忆时跳过最近几天"
          disabled={busy !== null}
          onChange={(e) => void patchMemory({ recallSkipRecentDays: Number(e.target.value) })}
        >
          {[0, 1, 2, 3, 7].map((days) => (
            <option key={days} value={days}>
              {days === 0 ? '不跳过' : `最近 ${days} 天`}
            </option>
          ))}
        </select>
      </div>

      <div className="field">
        <span>空闲多久写一次日记</span>
        <select
          value={memory.idleMinutes}
          aria-label="空闲多久写一次日记"
          disabled={busy !== null}
          onChange={(e) => void patchMemory({ idleMinutes: Number(e.target.value) })}
        >
          {IDLE_OPTIONS.map((minutes) => (
            <option key={minutes} value={minutes}>
              {minutes} 分钟
            </option>
          ))}
        </select>
      </div>

      <div className="field">
        <span>
          退出时整理
          <Hint label="退出时整理是什么">
            默认：用云端模型时最多等 15 秒；用本地模型时直接留到下次启动。
            整理不完不会丢内容，下次启动会自动补上。选了具体秒数后就按你选的等，不再区分云端和本地。
          </Hint>
        </span>
        <select
          value={quitValueOf(memory.quitFlush)}
          aria-label="退出时整理"
          disabled={busy !== null}
          onChange={(e) => void patchMemory({ quitFlush: parseQuitValue(e.target.value) })}
        >
          {QUIT_OPTIONS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      </div>

      <div className="field">
        <span>
          日记按几点换日
          <Hint label="换日时间是什么意思">
            凌晨 2 点前聊的，算前一天的日记。熬夜到两点还在聊，第二天翻日记时那一段会跟着前一篇文章走。
            改了之后只影响还没整理的对话，已经写好的日记不会改动。
          </Hint>
        </span>
        <select
          value={memory.dayBoundaryHour}
          aria-label="日记按几点换日"
          disabled={busy !== null}
          onChange={(e) => void patchMemory({ dayBoundaryHour: Number(e.target.value) })}
        >
          {BOUNDARY_OPTIONS.map((hour) => (
            <option key={hour} value={hour}>
              {hour === 0 ? '0 点（自然日）' : `${hour} 点`}
            </option>
          ))}
        </select>
      </div>

      <div className="field">
        <span className="field__row">
          浓缩用模型
          <label className="switch">
            <input
              type="checkbox"
              checked={useCustomModel}
              onChange={(e) => {
                setUseCustomModel(e.target.checked);
                setNotice(null);
              }}
            />
            <span>自定义</span>
          </label>
        </span>
        {!useCustomModel ? (
          <p className="muted">
            复用当前对话模型 —— 优点是可以吃到 prompt 前缀缓存，成本更低。
          </p>
        ) : (
          <>
            <input
              type="text"
              placeholder="接口地址，例如 https://api.deepseek.com/v1"
              value={draft.baseUrl}
              spellCheck={false}
              onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
            />
            <input
              type="text"
              placeholder="模型名，例如 deepseek-flash"
              value={draft.model}
              spellCheck={false}
              onChange={(e) => setDraft({ ...draft, model: e.target.value })}
            />
            <input
              type="password"
              placeholder={prefs.summaryKeySaved ? 'API Key 已保存（留空不修改）' : 'API Key'}
              value={draft.apiKey}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
            />
            <p className="muted">
              建议选一个便宜的小模型。注意：换模型会失去前缀缓存，两者成本接近；
              某段时间聊得特别多时，小模型更划算。没填 Key 会自动退回当前对话模型。
            </p>
          </>
        )}
        <div className="preset-row">
          <button type="button" className="btn btn--chip" disabled={busy !== null} onClick={() => void saveSummaryModel()}>
            保存浓缩模型设置
          </button>
        </div>
      </div>

      <div className="preset-row">
        <button type="button" className="btn" disabled={busy !== null} onClick={() => void flushNow()}>
          {busy === 'flush' ? '整理中…' : '立即整理一次'}
        </button>
        <button
          type="button"
          className={`btn btn--chip${memory.enabled ? ' is-active' : ''}`}
          disabled={busy !== null}
          onClick={() => void patchMemory({ enabled: !memory.enabled })}
        >
          {memory.enabled ? '记忆已开启' : '记忆已关闭'}
        </button>
        {window.secretaryship && (
          <button
            type="button"
            className="btn btn--chip"
            onClick={() => void window.secretaryship?.openMemoryFolder()}
          >
            打开记忆文件夹
          </button>
        )}
      </div>

      {notice && <p className="form-result is-ok">{notice}</p>}

      <p className="warning">请勿轻易修改记忆文件，可能导致记忆丢失。</p>
    </div>
  );
}
