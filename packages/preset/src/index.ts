import type { Logger, RPModule, SpeakPort } from '@secretaryship/shared';
import { formatPlace } from '@secretaryship/shared';
import path from 'node:path';
import { loadPlugins } from './plugins';
import {
  JsonFileStorage,
  LocationProbe,
  ModuleRegistry,
  Orchestrator,
  PersonaRegistry,
  PreferencesStore,
  SettingsAudit,
  SettingsService,
  SimpleEventBus,
  SecretVault,
  acquireInstanceLock,
  applyToProcessEnv,
  createConfig,
  createHttpServer,
  createLlmClient,
  createLogger,
  configureLlmTrace,
  ensureDataDirs,
  isLocalUrl,
  isTraceEnabled,
  llmProfileEnvPrefix,
  llmTraceDir,
  loadSecretDescriptor,
  LLM_PROFILE_PROVIDERS,
  updateEnvFile,
  type AppConfig,
  type LlmConfig,
  type LlmPatch,
  type LlmProvider,
  type LlmPublicInfo,
  type RunningServer,
} from '@secretaryship/core';
import { createArtModule } from '@secretaryship/module-art';
import { createInfoModule } from '@secretaryship/module-info';
import { createMemoryModule } from '@secretaryship/module-memory';
import { createTtsModule } from '@secretaryship/module-tts';
import { createVoiceInputModule } from '@secretaryship/module-voice-input';
import { createExpeditionModule } from '@secretaryship/module-expedition';
import { createSettingsModule } from '@secretaryship/module-settings';
import {
  PersonaSwitcher,
  UiClientRegistry,
  createPersonaDescriptor,
  createUiDescriptor,
} from '@secretaryship/core';

export interface BootOptions {
  rootDir?: string;
  port?: number;
  provider?: LlmProvider;
  /** 是否由桌宠壳启动；决定是否加载 plugins/ 与开放插件界面 */
  desktop?: boolean;
  /** 只启动指定模块（调试用） */
  modules?: string[];
  /** 测试用：关掉驻地自动探测（否则测试会真的联网写数据） */
  probeLocation?: boolean;
  /** 测试用：覆盖提案确认的超时时间 */
  proposalTtlMs?: number;
}

export interface BootedApp {
  config: AppConfig;
  log: Logger;
  bus: SimpleEventBus;
  registry: ModuleRegistry;
  orchestrator: Orchestrator;
  /** 人格注册表（列表 / 当前 / 切换） */
  personas: PersonaRegistry;
  /** 应用设置 */
  preferences: PreferencesStore;
  /** 设置写入（提案 / 审批 / 审计 / 回滚） */
  settings: SettingsService;
  /** 驻地自动探测 */
  locationProbe: LocationProbe;
  /** 当前角色切换（pending / 执行） */
  personaSwitcher: PersonaSwitcher;
  /** 彩蛋封印（config/secret.json 不存在时为 undefined） */
  secretVault?: SecretVault;
  server: RunningServer;
  llmLabel: string;
  llmMock: boolean;
}

/** 全量模块清单 —— 新增模块只要在这里加一行 */
export function createAllModules(): RPModule[] {
  return [
    createArtModule(),
    createInfoModule(),
    createMemoryModule(),
    createTtsModule(),
    createVoiceInputModule(),
    createExpeditionModule(),
    createSettingsModule(),
  ];
}

const PROVIDERS: LlmProvider[] = ['openai', 'ollama', 'mock'];

/** 把接口返回的 HTTP 错误翻译成一句人话，原始内容放进 detail 供折叠查看 */
function describeHttpError(status: number, raw: string): { message: string; detail?: string } {
  const detail = raw.trim().slice(0, 400) || undefined;
  if (status === 401 || status === 403) {
    return {
      message: `认证失败（HTTP ${status}）：接口拒绝了这次请求，请检查 API Key 是否填对、是否已过期`,
      detail,
    };
  }
  if (status === 404) {
    return {
      message: '找不到接口（HTTP 404）：确认「接口地址」是否填对，通常要以 /v1 结尾',
      detail,
    };
  }
  if (status === 429) return { message: '请求太频繁（HTTP 429），等一会儿再试', detail };
  if (status >= 500) return { message: `服务端出错（HTTP ${status}），稍后再试`, detail };
  return { message: `接口返回 HTTP ${status}`, detail };
}

/** 从客户端抛出的错误里提取 HTTP 状态码（格式：大模型接口返回 401 xxx：{...}） */
function describeThrownError(raw: string): { message: string; detail?: string } {
  const matched = /大模型接口返回\s*(\d{3})/.exec(raw);
  if (matched) {
    const status = Number(matched[1]);
    const body = raw.split('：').slice(1).join('：');
    return describeHttpError(status, body);
  }
  return { message: raw.slice(0, 240) };
}

function normalizePatch(patch: LlmPatch): Partial<LlmConfig> {
  const out: Partial<LlmConfig> = {};
  if (typeof patch.provider === 'string' && (PROVIDERS as string[]).includes(patch.provider)) {
    out.provider = patch.provider as LlmProvider;
  }
  // 服务商 id 要能安全拼进环境变量名，只允许小写字母、数字、下划线
  if (typeof patch.vendor === 'string' && /^[a-z0-9_]{1,32}$/.test(patch.vendor.trim().toLowerCase())) {
    out.vendor = patch.vendor.trim().toLowerCase();
  }
  if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
    out.baseUrl = patch.baseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof patch.model === 'string' && patch.model.trim()) {
    out.model = patch.model.trim();
  }
  if (typeof patch.apiKey === 'string') {
    out.apiKey = patch.apiKey.trim();
  }
  if (typeof patch.temperature === 'number' && patch.temperature >= 0 && patch.temperature <= 2) {
    out.temperature = patch.temperature;
  }
  return out;
}

/**
 * 把 patch 合进「目标 provider + 目标服务商」的配置上，得到一份完整的临时配置。
 * 试连 / 拉模型列表都走这里，避免切到别家时还带着上一家的地址或 Key。
 */
function mergePatch(base: LlmConfig, patch: LlmPatch): LlmConfig {
  const normalized = normalizePatch(patch);
  const target = (normalized.provider ?? base.provider) as LlmProvider;
  const vendor = normalized.vendor ?? base.vendor;
  const profile =
    target === 'mock'
      ? {
          baseUrl: base.baseUrl,
          model: base.model,
          apiKey: base.apiKey,
          temperature: base.temperature,
        }
      : base.profiles[target];
  const apiKey =
    normalized.apiKey !== undefined ? normalized.apiKey : (base.keys[vendor] ?? '');
  return { ...base, ...profile, ...normalized, provider: target, vendor, apiKey };
}

/** 组装并启动整个应用（Web 服务 + 模块 + 编排层） */
export async function bootApp(options: BootOptions = {}): Promise<BootedApp> {
  const config = createConfig({
    rootDir: options.rootDir,
    port: options.port,
    providerOverride: options.provider,
  });

  const log = createLogger('secretaryship');
  await ensureDataDirs(config);
  // 调试追踪：LLM_TRACE=1 才启用（见 core/src/llm/trace.ts）
  configureLlmTrace(config.dataDir);
  if (isTraceEnabled()) log.info(`LLM trace 已开启：${llmTraceDir() ?? ''}`);
  /*
   * 单写者锁：两个后端同时写 data/ 会互相覆盖（见 core/instance-lock.ts 的注释）。
   * 放在模块初始化之前——模块的 onInit 就可能落盘。
   */
  const instanceLock = acquireInstanceLock(config.dataDir, log);

  const bus = new SimpleEventBus(log);
  const storage = new JsonFileStorage(config.dataDir);
  const preferences = new PreferencesStore(storage, log);
  await preferences.load();

  /*
   * 白雪彩蛋：config/secret.json 存在才启用。封印文件默认在 data/.secrets/，
   * 锁定时 models/ 里没有她，解锁时才解到 models/shirayuki。
   */
  const secretDescriptor = loadSecretDescriptor(path.join(config.configDir, 'secret.json'), log);
  const secretVault = secretDescriptor
    ? new SecretVault({
        rootDir: config.rootDir,
        modelsDir: config.modelsDir,
        descriptor: secretDescriptor,
        log,
      })
    : undefined;

  /*
   * 设置写入链路：审计 → 审批服务 → 驻地探测。
   * 必须在模块注册之前建好，模块上下文里要注入 `settings` 端口；
   * 也必须在人格加载之前，因为探测结果会进提示词块。
   */
  const settingsAudit = new SettingsAudit(storage, log);
  const settings = new SettingsService({
    preferences,
    audit: settingsAudit,
    bus,
    log,
    proposalTtlMs: options.proposalTtlMs,
  });
  const locationProbe = new LocationProbe({ service: settings, preferences, log });

  // 人格必须先于模块加载：立绘模块在 onInit 里就要读人格清单
  const personas = new PersonaRegistry({
    modelsDir: config.modelsDir,
    preferences,
    log,
  });
  await personas.load();

  let selection = createLlmClient(config.llm, log);

  // 模块拿到的是一个「访问入口」而不是快照：对话模型热切换后它们自动跟随
  let orchestratorRef: Orchestrator | undefined;
  const llmAccess = {
    current: () => orchestratorRef?.llm ?? selection.client,
    create: (override: {
      provider: string;
      baseUrl: string;
      apiKey: string;
      model: string;
      temperature: number;
      maxTokens: number;
    }) =>
      createLlmClient(
        {
          provider: (PROVIDERS as string[]).includes(override.provider)
            ? (override.provider as LlmProvider)
            : 'openai',
          baseUrl: override.baseUrl,
          apiKey: override.apiKey,
          model: override.model,
          temperature: Number.isFinite(override.temperature) ? override.temperature : 0.3,
          maxTokens: Number.isFinite(override.maxTokens) ? override.maxTokens : 800,
        },
        log,
      ).client,
  };

  /*
   * 主动开口的端口：同样是"延迟取值"的壳。
   * registry.initAll() 在下面先跑（模块 onInit 需要上下文），orchestrator 后构造，
   * 所以这里必须先有一个稳定的对象，真正调用时才去取当前实例。
   */
  const speakPort: SpeakPort = {
    speak: (request) =>
      orchestratorRef
        ? orchestratorRef.speak(request)
        : Promise.resolve({ ok: false, reason: 'unavailable' }),
  };

  const registry = new ModuleRegistry({
    bus,
    log,
    storage,
    config,
    personas,
    llm: llmAccess,
    preferences,
    settings,
    speak: speakPort,
    desktop: options.desktop === true,
  });

  /*
   * 当前角色切换：core 拥有 pending 与执行时序，模块只负责传 target 与原话。
   * 必须在 registry.initAll 之前注册 persona 域，否则设置面板/工具会看不到它。
   */
  const personaSwitcher = new PersonaSwitcher({
    personas,
    registry,
    bus,
    log,
    speak: (request) => speakPort.speak(request),
    invalidate: () => orchestratorRef?.invalidatePersona(),
    vault: secretVault,
  });
  settings.register(createPersonaDescriptor({ personas, switcher: personaSwitcher }));

  // UI 设置：值在客户端，服务端只记当前连接报上来的快照（单客户端）
  const uiClients = new UiClientRegistry();
  settings.register(createUiDescriptor({ ui: uiClients, bus }));

  const modules = createAllModules().filter(
    (module) => !options.modules || options.modules.includes(module.id),
  );
  for (const module of modules) registry.register(module);

  /*
   * 插件只在桌宠版加载：网页版（含手机浏览器）连清单接口和 UI 目录都不开放，
   * 这样浏览器侧完全看不到插件存在。
   */
  const plugins =
    options.desktop === true
      ? await loadPlugins(config.rootDir, log)
      : { modules: [] as RPModule[], uis: [] };
  for (const module of plugins.modules) registry.register(module);

  await registry.initAll();

  const orchestrator = new Orchestrator({
    bus,
    log,
    llm: selection.client,
    registry,
    storage,
    config,
    personas,
    preferences,
    switcher: personaSwitcher,
  });
  orchestratorRef = orchestrator;

  /* ------------------- 大模型配置的读取 / 保存 / 试连 ------------------- */

  const publicInfo = (): LlmPublicInfo => ({
    provider: config.llm.provider,
    vendor: config.llm.vendor,
    baseUrl: config.llm.baseUrl,
    model: config.llm.model,
    temperature: config.llm.temperature,
    hasKey: config.llm.apiKey.length > 0,
    label: selection.client.label,
    mock: selection.mock,
    warning: selection.warning,
    profiles: Object.fromEntries(
      LLM_PROFILE_PROVIDERS.map((item) => {
        const profile = config.llm.profiles[item];
        return [
          item,
          {
            baseUrl: profile.baseUrl,
            model: profile.model,
            temperature: profile.temperature,
            hasKey: profile.apiKey.length > 0,
          },
        ];
      }),
    ),
    // 只告诉前端「哪些服务商存过 Key」，Key 本身永远不下发
    keyedVendors: Object.entries(config.llm.keys)
      .filter(([, value]) => value.length > 0)
      .map(([vendor]) => vendor),
  });

  const updateLlm = async (patch: LlmPatch): Promise<LlmPublicInfo> => {
    const normalized = normalizePatch(patch);
    const target = (normalized.provider ?? config.llm.provider) as LlmProvider;
    const vendor = normalized.vendor ?? config.llm.vendor;

    // 只写入本次真正改动过的键，避免把已有 Key 抹掉
    const envUpdates: Record<string, string | undefined> = {};
    if (normalized.provider !== undefined) envUpdates.LLM_PROVIDER = normalized.provider;
    if (vendor !== config.llm.vendor) envUpdates.LLM_VENDOR = vendor;

    // Key 按服务商分开存：谁被选中就改谁，互不影响
    if (normalized.apiKey !== undefined) {
      config.llm.keys[vendor] = normalized.apiKey;
    }
    config.llm.vendor = vendor;
    config.llm.apiKey = config.llm.keys[vendor] ?? '';

    if (target === 'mock') {
      config.llm.provider = target;
      if (normalized.baseUrl !== undefined) {
        config.llm.baseUrl = normalized.baseUrl;
        envUpdates.LLM_BASE_URL = normalized.baseUrl;
      }
      if (normalized.model !== undefined) {
        config.llm.model = normalized.model;
        envUpdates.LLM_MODEL = normalized.model;
      }
      if (normalized.temperature !== undefined) {
        config.llm.temperature = normalized.temperature;
        envUpdates.LLM_TEMPERATURE = String(normalized.temperature);
      }
    } else {
      // 把当前服务商的 Key 固化下来（空串也写），避免老的 LLM_API_KEY 下次启动又被回填
      envUpdates[`LLM_KEY_${vendor.toUpperCase()}`] = config.llm.apiKey;
      const prefix = llmProfileEnvPrefix(target);
      const profile = config.llm.profiles[target];
      if (normalized.baseUrl !== undefined) {
        profile.baseUrl = normalized.baseUrl;
        envUpdates[`${prefix}BASE_URL`] = normalized.baseUrl;
      }
      if (normalized.model !== undefined) {
        profile.model = normalized.model;
        envUpdates[`${prefix}MODEL`] = normalized.model;
      }
      if (normalized.apiKey !== undefined) {
        // 兼容老键：同时写一份 provider 级 Key，方便回退到旧版本
        profile.apiKey = normalized.apiKey;
        envUpdates[`${prefix}API_KEY`] = normalized.apiKey;
      }
      if (normalized.temperature !== undefined) {
        profile.temperature = normalized.temperature;
        envUpdates[`${prefix}TEMPERATURE`] = String(normalized.temperature);
      }
      // 切换后当前生效的就是目标 provider 的那一套
      config.llm.provider = target;
      config.llm.baseUrl = profile.baseUrl;
      config.llm.model = profile.model;
      config.llm.temperature = profile.temperature;
    }

    updateEnvFile(path.join(config.rootDir, '.env'), envUpdates);
    applyToProcessEnv(envUpdates);

    selection = createLlmClient(config.llm, log);
    orchestrator.setLlm(selection.client);
    return publicInfo();
  };

  const testLlm = async (
    patch: LlmPatch,
  ): Promise<{ ok: boolean; message: string; detail?: string; ms?: number }> => {
    const merged: LlmConfig = mergePatch(config.llm, patch);
    if (merged.provider === 'mock') {
      return { ok: false, message: '当前是离线演示模式，不需要测试连接' };
    }
    if (!merged.apiKey && !isLocalUrl(merged.baseUrl)) {
      return { ok: false, message: '还没有填写 API Key —— 先粘贴 Key 再点「测试连接」' };
    }
    const candidate = createLlmClient(merged, undefined);
    if (candidate.mock) {
      return {
        ok: false,
        message: candidate.warning ?? '当前配置会回退到离线演示模式，请检查 API Key 与接口地址',
      };
    }

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      let text = '';
      for await (const chunk of candidate.client.chat(
        [{ role: 'user', content: '只回复两个字：可以' }],
        { maxTokens: 16, temperature: 0, signal: controller.signal, trace: { tag: 'preset-test' } },
      )) {
        if (chunk.text) text += chunk.text;
      }
      const ms = Date.now() - started;
      const preview = text.trim().slice(0, 30);
      if (!preview) {
        return {
          ok: true,
          message: `连接成功（${ms}ms），但模型没有返回正文——推理类模型可能把 16 token 的测试预算用在了思考阶段，实际对话不受影响`,
          ms,
        };
      }
      return { ok: true, message: `连接成功（${ms}ms）：${preview}`, ms };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (err instanceof Error && err.name === 'AbortError') {
        return { ok: false, message: '连接超时（20 秒）：接口没有响应，检查地址或网络' };
      }
      return { ok: false, ...describeThrownError(raw) };
    } finally {
      clearTimeout(timer);
    }
  };

  const listModels = async (
    patch: LlmPatch,
  ): Promise<{ ok: boolean; models: string[]; message?: string; detail?: string }> => {
    const merged: LlmConfig = mergePatch(config.llm, patch);
    if (merged.provider === 'mock') {
      return { ok: false, models: [], message: '离线演示模式不需要选择模型' };
    }
    // 云端接口没 Key 必然 401，没必要真发这一趟
    if (!merged.apiKey && !isLocalUrl(merged.baseUrl)) {
      return { ok: false, models: [], message: '还没有填写 API Key —— 先粘贴 Key 再点「刷新列表」' };
    }

    const url = `${merged.baseUrl.replace(/\/+$/, '')}/models`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (merged.apiKey) headers.authorization = `Bearer ${merged.apiKey}`;
    else if (isLocalUrl(merged.baseUrl)) headers.authorization = 'Bearer local';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { ok: false, models: [], ...describeHttpError(res.status, body) };
      }
      const data = (await res.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string; model?: string }>;
      };
      // OpenAI / DeepSeek 用 data[].id；Ollama 原生格式用 models[].name
      const ids = [
        ...(data.data ?? []).map((item) => item.id),
        ...(data.models ?? []).map((item) => item.name ?? item.model),
      ].filter((id): id is string => typeof id === 'string' && id.length > 0);

      const models = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
      if (models.length === 0) {
        return { ok: false, models: [], message: '接口连通了，但没有返回任何模型，请手动填写模型名' };
      }
      return { ok: true, models };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { ok: false, models: [], message: '拉取模型列表超时（12 秒）' };
      }
      const raw = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        models: [],
        message: /fetch failed|ENOTFOUND|ECONNREFUSED/i.test(raw)
          ? '连不上这个接口地址，检查地址与网络'
          : raw.slice(0, 240),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const stubs = registry
    .all()
    .filter((module) => module.status === 'stub')
    .map((module) => module.displayName);

  const server = await createHttpServer({
    config,
    bus,
    log,
    registry,
    orchestrator,
    personas,
    preferences,
    settings,
    locationProbe,
    uiClients,
    getLlm: publicInfo,
    updateLlm,
    testLlm,
    listModels,
    plugins: plugins.uis,
    moduleNotice: stubs.length > 0 ? `待实现模块：${stubs.join('、')}` : undefined,
  });

  // 关闭时释放写锁：桌面端/命令行都走 server.close()，统一在这里收口
  const closeServer = server.close.bind(server);
  server.close = async () => {
    try {
      await closeServer();
    } finally {
      instanceLock.release();
    }
  };

  /*
   * 驻地在后台探测：不 await，启动速度不被网络拖住；
   * 之后挂到 30 秒的 tick 上，由 LocationProbe 自己做 24 小时节流与失败退避。
   */
  if (options.probeLocation !== false) {
    locationProbe.scheduleStartup();
    bus.on('tick', () => {
      void locationProbe.maybeProbe();
    });
  }

  log.info('─'.repeat(56));
  log.info(`🌸 白雪已就绪   本机访问 ${server.url}`);
  for (const lan of server.lanUrls) log.info(`📱 局域网（手机） ${lan}`);
  log.info(`🧠 模型：${selection.client.label}`);
  log.info(
    `🎭 人格：${personas.list().map((p) => p.name).join('、')}（当前 ${personas.active()?.name ?? '无'}）`,
  );
  const located = preferences.current().location;
  log.info(
    `📍 驻地：${located ? formatPlace(located) : '未定位'}　设置权限：${preferences.current().permissions.settings}`,
  );
  if (selection.warning) log.warn(`⚠️  ${selection.warning}——用设置面板或 .env 填好即可切换`);
  log.info(`🧩 模块：${registry.ids().join('、')}`);
  log.info('─'.repeat(56));

  return {
    config,
    log,
    bus,
    registry,
    orchestrator,
    personas,
    preferences,
    settings,
    locationProbe,
    personaSwitcher,
    secretVault,
    server,
    llmLabel: selection.client.label,
    llmMock: selection.mock,
  };
}

export { createConfig, createLogger } from '@secretaryship/core';
