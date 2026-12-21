import fs from 'node:fs';
import path from 'node:path';

export type LlmProvider = 'openai' | 'ollama' | 'mock';

/** 可以各自保存一套参数的 provider（mock 是纯离线，不需要） */
export type LlmProfileProvider = 'openai' | 'ollama';

export interface LlmProfileConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
}

export const LLM_PROFILE_PROVIDERS: LlmProfileProvider[] = ['openai', 'ollama'];

/** 没存过时各 provider 的默认地址与模型 */
const PROFILE_DEFAULTS: Record<LlmProfileProvider, { baseUrl: string; model: string }> = {
  openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
};

/** profile 写在 .env 里的键名前缀，例如 LLM_OPENAI_BASE_URL */
export function llmProfileEnvPrefix(provider: LlmProfileProvider): string {
  return `LLM_${provider.toUpperCase()}_`;
}

export interface LlmConfig {
  provider: LlmProvider;
  /** 当前选中的服务商（Key 按服务商分别保存，切换时各用各的） */
  vendor: string;
  /** 服务商 id → API Key；空串表示主动清空 */
  keys: Record<string, string>;
  /** 当前启用 provider 的那一套参数（下游只认这几个字段） */
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  /** 每个 provider 各自记住的一套参数，切换时不用重填 */
  profiles: Record<LlmProfileProvider, LlmProfileConfig>;
}

export interface AppConfig {
  rootDir: string;
  configDir: string;
  assetsDir: string;
  /** 人格目录：models/<id>/{persona.json,persona.md,art/,memory/} */
  modelsDir: string;
  dataDir: string;
  webDistDir: string;
  host: string;
  port: number;
  llm: LlmConfig;
}

const ROOT_MARKER = 'secretaryship';

/** 从任意 cwd 往上找仓库根（package.json 里 name === 'secretaryship'） */
function findRootDir(startDir: string): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 8; i += 1) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8')) as { name?: string };
        if (parsed.name === ROOT_MARKER) return dir;
      } catch {
        /* 忽略损坏的 package.json，继续往上找 */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 兜底：以 cwd 为根，至少能跑起来
  return path.resolve(startDir);
}

/** 极简 .env 解析：不覆盖已存在的真实环境变量 */
export function loadEnvFile(rootDir: string): void {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function envStr(key: string, fallback: string): string {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
}

function envNum(key: string, fallback: number): number {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v !== 0 ? v : fallback;
}

function isLocalUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(url);
}

export interface CreateConfigOptions {
  rootDir?: string;
  cwd?: string;
  port?: number;
  providerOverride?: LlmProvider;
}

export function createConfig(options: CreateConfigOptions = {}): AppConfig {
  const rootDir = options.rootDir ?? findRootDir(options.cwd ?? process.cwd());
  loadEnvFile(rootDir);

  const rawProvider = (options.providerOverride ?? envStr('LLM_PROVIDER', 'openai')).toLowerCase();
  let provider: LlmProvider = 'openai';
  if (rawProvider === 'ollama' || rawProvider === 'mock' || rawProvider === 'openai') {
    provider = rawProvider;
  }

  const defaultBaseUrl =
    provider === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'https://api.deepseek.com/v1';
  const baseUrl = envStr('LLM_BASE_URL', defaultBaseUrl);
  const apiKey = envStr('LLM_API_KEY', '');

  const temperature = Number(process.env.LLM_TEMPERATURE);
  const maxTokens = Number(process.env.LLM_MAX_TOKENS);
  const defaultTemperature = Number.isFinite(temperature) && temperature > 0 ? temperature : 0.7;

  /*
   * 每个 provider 一套参数，优先读 LLM_<PROVIDER>_*。
   * 老版本的 LLM_BASE_URL / LLM_MODEL / LLM_API_KEY 只回填给「它本来属于的那个接口」：
   * 地址是 127.0.0.1 / localhost 的算本地，其余算云端。这样切换 provider 后
   * 不会把 DeepSeek 的地址带进 Ollama，反之亦然。
   */
  const legacyBaseUrl = envStr('LLM_BASE_URL', '');
  const legacyOwner: LlmProfileProvider | undefined = legacyBaseUrl
    ? isLocalUrl(legacyBaseUrl)
      ? 'ollama'
      : 'openai'
    : undefined;

  const profiles = {} as Record<LlmProfileProvider, LlmProfileConfig>;
  for (const item of LLM_PROFILE_PROVIDERS) {
    const prefix = llmProfileEnvPrefix(item);
    const fallback = PROFILE_DEFAULTS[item];
    const legacy = legacyOwner ? legacyOwner === item : provider === item;
    const profileTemperature = Number(process.env[`${prefix}TEMPERATURE`]);
    profiles[item] = {
      baseUrl: envStr(
        `${prefix}BASE_URL`,
        legacy ? envStr('LLM_BASE_URL', fallback.baseUrl) : fallback.baseUrl,
      ),
      model: envStr(`${prefix}MODEL`, legacy ? envStr('LLM_MODEL', fallback.model) : fallback.model),
      /*
       * Key 用「只认 undefined」的读取方式：空串代表用户主动清空，
       * 不能再回退到老的 LLM_API_KEY，否则清完下次启动又冒出来。
       */
      apiKey:
        process.env[`${prefix}API_KEY`] !== undefined
          ? (process.env[`${prefix}API_KEY`] as string)
          : legacy
            ? apiKey
            : '',
      temperature:
        Number.isFinite(profileTemperature) && profileTemperature > 0
          ? profileTemperature
          : legacy
            ? defaultTemperature
            : 0.85,
    };
  }

  // 服务商：Key 按服务商分别保存，切换服务商时各用各的，不会互相覆盖
  const rawVendor = (process.env.LLM_VENDOR ?? '').trim().toLowerCase();
  const vendor = rawVendor || provider;
  const keys: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('LLM_KEY_') && value !== undefined) {
      keys[name.slice('LLM_KEY_'.length).toLowerCase()] = value;
    }
  }
  // 老配置还没有 LLM_KEY_*：把原来那份 Key 先归到当前服务商名下（保存一次就会落盘）
  if (!Object.prototype.hasOwnProperty.call(keys, vendor)) {
    keys[vendor] = provider === 'mock' ? '' : profiles[provider].apiKey;
  }
  const activeKey = keys[vendor] ?? '';

  const activeProfile =
    provider === 'mock'
      ? {
          baseUrl,
          model: envStr('LLM_MODEL', 'deepseek-chat'),
          apiKey: activeKey,
          temperature: defaultTemperature,
        }
      : profiles[provider];

  return {
    rootDir,
    configDir: path.join(rootDir, 'config'),
    assetsDir: path.join(rootDir, 'assets'),
    modelsDir: path.join(rootDir, 'models'),
    dataDir: path.join(rootDir, 'data'),
    webDistDir: path.join(rootDir, 'apps', 'web', 'dist'),
    host: envStr('HOST', '127.0.0.1'),
    port: options.port ?? envNum('PORT', 8787),
    llm: {
      provider,
      vendor,
      keys,
      baseUrl: activeProfile.baseUrl,
      apiKey: activeKey,
      model: activeProfile.model,
      temperature: activeProfile.temperature,
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : 0,
      profiles,
    },
  };
}

/** 建客户端只需要这几个字段；模块自建临时客户端时不必伪造 profiles / keys */
export type LlmClientOptions = Omit<LlmConfig, 'profiles' | 'vendor' | 'keys'>;

/**
 * 决定实际使用哪个 LLM 客户端：
 * - provider=mock 或没配 key 且不是本地地址 → 离线演示模式（保证界面能跑通）
 */
export function shouldFallbackToMock(llm: LlmClientOptions): { mock: boolean; reason?: string } {
  if (llm.provider === 'mock') return { mock: true, reason: '配置指定了 mock 模式' };
  if (!llm.apiKey && !isLocalUrl(llm.baseUrl)) {
    return { mock: true, reason: '未配置 LLM_API_KEY，已自动切换到离线演示模式' };
  }
  return { mock: false };
}

export { isLocalUrl, findRootDir };
