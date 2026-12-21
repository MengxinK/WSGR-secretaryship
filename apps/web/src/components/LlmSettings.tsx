import { useCallback, useEffect, useState } from 'react';
import { useAppStore } from '../store';
import { Hint } from './Hint';

interface LlmInfo {
  provider: string;
  baseUrl: string;
  model: string;
  temperature: number;
  hasKey: boolean;
  label: string;
  mock: boolean;
  warning?: string;
  /** 每个接口各自保存的一套参数（不含 Key） */
  profiles?: Record<
    string,
    { baseUrl: string; model: string; temperature: number; hasKey: boolean }
  >;
  /** 当前选中的服务商 id */
  vendor?: string;
  /** 已经存过 Key 的服务商 id */
  keyedVendors?: string[];
}

interface Notice {
  ok: boolean;
  message: string;
  detail?: string;
}

interface ModelsResult {
  ok: boolean;
  models: string[];
  message?: string;
  detail?: string;
}

interface VendorOption {
  id: string;
  label: string;
  provider: 'openai' | 'ollama' | 'mock';
  baseUrl: string;
  model: string;
}

/**
 * 服务商清单：选中后地址和模型自动填好，只需要粘 API Key。
 * id 会写进 .env 的 LLM_KEY_<ID>，只能是小写字母、数字、下划线。
 */
const VENDORS: VendorOption[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    id: 'dashscope',
    label: '通义千问（百炼）',
    provider: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  {
    id: 'kimi',
    label: 'Kimi（月之暗面）',
    provider: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-plus',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
  },
  {
    id: 'custom',
    label: '自定义（中转站 / 其他兼容接口）',
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  { id: 'mock', label: '离线演示模式（不联网）', provider: 'mock', baseUrl: '', model: '' },
];

const MANUAL = '__manual__';
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:|\/|$)/i;

function NoticeBox({ notice }: { notice: Notice | null }): JSX.Element | null {
  if (!notice) return null;
  return (
    <div className={`form-result${notice.ok ? ' is-ok' : ' is-bad'}`}>
      <span>
        {notice.ok ? '✅ ' : '⚠️ '}
        {notice.message}
      </span>
      {notice.detail && (
        <details>
          <summary>查看接口原始返回</summary>
          <code>{notice.detail}</code>
        </details>
      )}
    </div>
  );
}

export function LlmSettings(): JSX.Element {
  const setLlm = useAppStore((s) => s.setLlm);
  const usage = useAppStore((s) => s.usage);

  const [info, setInfo] = useState<LlmInfo | null>(null);
  const [vendor, setVendor] = useState('deepseek');
  const [provider, setProvider] = useState('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');

  const [models, setModels] = useState<string[]>([]);
  const [modelsNotice, setModelsNotice] = useState<Notice | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [manualModel, setManualModel] = useState(false);

  const [busy, setBusy] = useState<null | 'test' | 'save' | 'clear'>(null);
  const [result, setResult] = useState<Notice | null>(null);

  const patchBody = useCallback(
    (
      overrides?: Partial<{
        provider: string;
        vendor: string;
        baseUrl: string;
        model: string;
        apiKey: string;
      }>,
    ) => {
      const key = overrides?.apiKey ?? apiKey;
      return {
        provider: overrides?.provider ?? provider,
        vendor: overrides?.vendor ?? vendor,
        baseUrl: overrides?.baseUrl ?? baseUrl,
        model: overrides?.model ?? model,
        ...(key.trim() ? { apiKey: key.trim() } : {}),
      };
    },
    [apiKey, baseUrl, model, provider, vendor],
  );

  const applyInfo = useCallback(
    (data: LlmInfo) => {
      setInfo(data);
      setVendor(data.vendor ?? data.provider);
      setProvider(data.provider);
      setBaseUrl(data.baseUrl);
      setModel(data.model);
      setLlm({ label: data.label, mock: data.mock, provider: data.provider, model: data.model });
    },
    [setLlm],
  );

  /**
   * 拉取可选模型。
   * 云端接口没 Key 时必然 401，所以这里先在本地拦下，不去打扰接口。
   */
  const refreshModels = useCallback(
    async (
      overrides?: Partial<{ provider: string; baseUrl: string; model: string; hasKey: boolean }>,
    ) => {
      const targetProvider = overrides?.provider ?? provider;
      const targetBaseUrl = overrides?.baseUrl ?? baseUrl;

      if (targetProvider === 'mock') {
        setModels([]);
        setModelsNotice(null);
        setManualModel(true);
        return;
      }

      const isCloud = !LOCAL_URL.test(targetBaseUrl);
      // 注意：不能用闭包里的 info —— 挂载时 setInfo 还没生效，会误判成「没 Key」，
      // 于是每次打开设置都弹「还没有填写 API Key」。已知的 hasKey 优先用参数传进来。
      const hasKey = overrides?.hasKey ?? Boolean(apiKey.trim() || info?.hasKey);
      if (isCloud && !hasKey) {
        setModels([]);
        setManualModel(true);
        setModelsNotice({
          ok: false,
          message: '还没有填写 API Key —— 先粘贴 Key，再点「刷新列表」',
        });
        return;
      }

      setLoadingModels(true);
      setModelsNotice(null);
      try {
        const res = await fetch('/api/llm/models', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patchBody(overrides)),
        });
        const data = (await res.json()) as ModelsResult;
        if (data.ok && data.models.length > 0) {
          setModels(data.models);
          setManualModel(false);
          // 当前模型不在清单里是常见情况：服务商往往保留旧名做兼容别名，
          // 这里如实说明，不擅自替换用户正在用的模型。
          const effectiveModel = (overrides?.model ?? model).trim();
          const missing = Boolean(effectiveModel) && !data.models.includes(effectiveModel);
          setModelsNotice({
            ok: true,
            message: missing
              ? `接口返回 ${data.models.length} 个模型，当前使用的 ${effectiveModel} 不在其中——这类多为服务商保留的兼容别名，可以继续用，也可以从下拉框换成清单里的新模型`
              : `拉到 ${data.models.length} 个可用模型`,
          });
        } else {
          setModels([]);
          setManualModel(true);
          setModelsNotice({
            ok: false,
            message: data.message ?? '拿不到模型列表，请手动填写模型名',
            detail: data.detail,
          });
        }
      } catch (err) {
        setModels([]);
        setManualModel(true);
        setModelsNotice({
          ok: false,
          message: err instanceof Error ? err.message : '拿不到模型列表',
        });
      } finally {
        setLoadingModels(false);
      }
    },
    [apiKey, baseUrl, info?.hasKey, model, patchBody, provider],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/llm');
        if (!res.ok) return;
        const data = (await res.json()) as LlmInfo;
        if (cancelled) return;
        applyInfo(data);
        void refreshModels({
          provider: data.provider,
          baseUrl: data.baseUrl,
          model: data.model,
          hasKey: data.hasKey,
        });
      } catch {
        /* 后端没起来时保持空表单 */
      }
    })();
    return () => {
      cancelled = true;
    };
    // 只在挂载时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runTest = async (): Promise<void> => {
    setBusy('test');
    setResult(null);
    try {
      const res = await fetch('/api/llm/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patchBody()),
      });
      const data = (await res.json()) as Notice;
      setResult(data);
      if (data.ok) void refreshModels();
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const save = async (): Promise<void> => {
    setBusy('save');
    setResult(null);
    try {
      const res = await fetch('/api/llm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patchBody()),
      });
      const data = (await res.json()) as { ok: boolean; llm?: LlmInfo; error?: string };
      if (!data.ok || !data.llm) {
        setResult({ ok: false, message: data.error ?? '保存失败' });
        return;
      }
      applyInfo(data.llm);
      setApiKey('');
      setResult({
        ok: true,
        message: data.llm.mock
          ? '已保存，但当前配置仍会回退到离线演示模式（检查 API Key）'
          : `已保存并生效：${data.llm.label}`,
      });
      void refreshModels({
        provider: data.llm.provider,
        baseUrl: data.llm.baseUrl,
        model: data.llm.model,
        hasKey: data.llm.hasKey,
      });
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const clearKey = async (): Promise<void> => {
    setBusy('clear');
    setResult(null);
    try {
      const res = await fetch('/api/llm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: '' }),
      });
      const data = (await res.json()) as { ok: boolean; llm?: LlmInfo; error?: string };
      if (data.ok && data.llm) {
        applyInfo(data.llm);
        setModels([]);
        setManualModel(true);
        setModelsNotice({ ok: false, message: 'Key 已清除，模型列表需要重新填写 Key 后再刷新' });
        setResult({ ok: true, message: '已清除保存的 API Key' });
      } else {
        setResult({ ok: false, message: data.error ?? '清除失败' });
      }
    } finally {
      setBusy(null);
    }
  };

  const isMock = provider === 'mock';
  const hitRate =
    usage.cacheHitTokens + usage.cacheMissTokens > 0
      ? Math.round((usage.cacheHitTokens / (usage.cacheHitTokens + usage.cacheMissTokens)) * 100)
      : null;
  /** 上万的 token 直接写全数字会太长，k 一位小数就够看 */
  const tokens = (value: number): string => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));

  return (
    <div className="llm-form">
      <p className="kv">
        <span>当前生效</span>
        <b>{info?.label ?? '读取中…'}</b>
      </p>

      <label className="field">
        <span>
          服务商
          <Hint label="选完还要做什么">
            选好服务商，接口地址和模型名会自动填好，粘贴对应的 API Key 就能用。每个服务商的 Key 分开保存，切回来会自动带出。
          </Hint>
        </span>
        <select
          value={vendor}
          onChange={(e) => {
            const next = VENDORS.find((item) => item.id === e.target.value);
            if (!next) return;
            const saved = info?.profiles?.[next.provider];
            let nextBaseUrl = next.baseUrl;
            let nextModel = next.model;
            if (next.id === 'custom') {
              // 自定义保留已经填过的地址，别把用户输入冲掉
              nextBaseUrl = baseUrl || next.baseUrl;
              nextModel = model || next.model;
            } else if (next.provider === 'ollama') {
              // 本地只有一家，沿用上次保存的模型名（比如 qwen3-rp）
              nextBaseUrl = saved?.baseUrl || next.baseUrl;
              nextModel = saved?.model || next.model;
            }
            setVendor(next.id);
            setProvider(next.provider);
            setApiKey('');
            setBaseUrl(nextBaseUrl);
            setModel(nextModel);
            setManualModel(false);
            setResult(null);
            void refreshModels({
              provider: next.provider,
              baseUrl: nextBaseUrl,
              model: nextModel,
              hasKey: info?.keyedVendors?.includes(next.id),
            });
          }}
        >
          {VENDORS.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>

      <label className="field">
        <span>接口地址</span>
        <input
          type="text"
          value={baseUrl}
          spellCheck={false}
          disabled={isMock}
          placeholder={info?.baseUrl ?? 'https://api.deepseek.com/v1'}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>

      <div className="field">
        <span className="field__row">
          模型名
          <button
            type="button"
            className="link-btn"
            disabled={loadingModels || isMock}
            onClick={() => void refreshModels()}
          >
            {loadingModels ? '读取中…' : '刷新列表'}
          </button>
        </span>
        {models.length > 0 && !manualModel ? (
          <select
            value={model}
            onChange={(e) => {
              if (e.target.value === MANUAL) {
                setManualModel(true);
                return;
              }
              setModel(e.target.value);
            }}
          >
            {/* 当前模型不在列表里（例如刚换了服务商）时也要能显示出来 */}
            {model && !models.includes(model) && <option value={model}>{model}（当前）</option>}
            {models.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
            <option value={MANUAL}>手动输入…</option>
          </select>
        ) : (
          <div className="field__row">
            <input
              type="text"
              value={model}
              spellCheck={false}
              disabled={isMock}
              placeholder={info?.model ?? 'deepseek-chat'}
              onChange={(e) => setModel(e.target.value)}
            />
            {models.length > 0 && (
              <button type="button" className="btn btn--chip" onClick={() => setManualModel(false)}>
                用列表选
              </button>
            )}
          </div>
        )}
        <NoticeBox notice={modelsNotice} />
      </div>

      <label className="field">
        <span>
          API Key
          <Hint label="API Key 存在哪里">
            API Key 只保存在本机后端的 <code>.env</code>；对话时由本机直接请求你选的模型服务，不会上传到别处。每个接口各存一份，切换接口时会自动恢复，不会互相覆盖。
          </Hint>
        </span>
        <input
          type="password"
          value={apiKey}
          spellCheck={false}
          autoComplete="off"
          placeholder={
            info?.keyedVendors?.includes(vendor)
              ? '已保存（留空表示不修改）'
              : '粘贴你的 API Key'
          }
          onChange={(e) => setApiKey(e.target.value)}
        />
      </label>

      <div className="preset-row">
        <button type="button" className="btn" disabled={busy !== null} onClick={() => void runTest()}>
          {busy === 'test' ? '测试中…' : '测试连接'}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy !== null}
          onClick={() => void save()}
        >
          {busy === 'save' ? '保存中…' : '保存并应用'}
        </button>
        {(info?.keyedVendors?.includes(vendor) ?? info?.hasKey) && (
          <button
            type="button"
            className="btn btn--chip"
            disabled={busy !== null}
            onClick={() => void clearKey()}
          >
            {busy === 'clear' ? '清除中…' : '清除已存 Key'}
          </button>
        )}
      </div>

      <NoticeBox notice={result} />

      {usage.calls > 0 && (
        <p className="muted">
          本会话 · {usage.calls} 次调用 · 输入 {tokens(usage.promptTokens)} / 输出{' '}
          {tokens(usage.completionTokens)}
          {hitRate !== null && ` · 缓存命中 ${hitRate}%`}
        </p>
      )}
    </div>
  );
}
