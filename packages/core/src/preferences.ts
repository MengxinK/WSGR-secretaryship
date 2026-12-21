import type {
  AppPreferences,
  LlmRuntimeConfig,
  LocationPreference,
  LocationSource,
  Logger,
  MemoryPreferences,
  SettingsPermissions,
  SettingsPermissionTier,
  Storage,
} from '@secretaryship/shared';

export type Preferences = AppPreferences;
export type { MemoryPreferences } from '@secretaryship/shared';

/**
 * 上下文预算下限。
 *
 * 人设 + 工具 + 首轮上下文块的固定开销约 6K；设成 8K 时 80% 线只有 6.5K，
 * 压缩后的 prompt 仍高于 80%，会变成每轮都裁、历史一直掉。12K 起才有可用的历史空间。
 */
export const MIN_HISTORY_TOKEN_BUDGET = 12288;

export const DEFAULT_PREFERENCES: AppPreferences = {
  historyWindow: 60,
  historyTokenBudget: 16384,
  memory: {
    enabled: true,
    idleMinutes: 60,
    recallTopK: 2,
    recallSkipRecentDays: 0,
    tokenBudget: 600,
    summaryModel: null,
    quitFlush: 'default',
    dayBoundaryHour: 0,
  },
  permissions: { settings: 'ask' },
};

const STORAGE_KEY = 'settings';

const LOCATION_SOURCES: LocationSource[] = ['auto', 'manual', 'model'];
const PERMISSION_TIERS: SettingsPermissionTier[] = ['off', 'ask', 'auto'];

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

/** 坐标必须是有界的有限数：NaN / 越界一律当作"没定位过" */
function finiteInRange(value: unknown, limit: number): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num) || num < -limit || num > limit) return undefined;
  return num;
}

/** 「退出时整理」允许的固定档（秒）；其它值一律回落到 default */
const QUIT_FLUSH_SECONDS = [15, 30, 60, 90, 120];

function normalizeQuitFlush(input: unknown): MemoryPreferences['quitFlush'] {
  if (input === 'never') return 'never';
  if (input === 'default') return 'default';
  const num = Number(input);
  return QUIT_FLUSH_SECONDS.includes(num) ? num : 'default';
}

function normalizeMemory(input: unknown): MemoryPreferences {
  const raw = (input ?? {}) as Partial<MemoryPreferences>;
  const model = raw.summaryModel as LlmRuntimeConfig | null | undefined;
  return {
    enabled: raw.enabled !== false,
    idleMinutes: clampInt(raw.idleMinutes, 5, 24 * 60, DEFAULT_PREFERENCES.memory.idleMinutes),
    recallTopK: clampInt(raw.recallTopK, 0, 8, DEFAULT_PREFERENCES.memory.recallTopK),
    recallSkipRecentDays: clampInt(
      raw.recallSkipRecentDays,
      0,
      7,
      DEFAULT_PREFERENCES.memory.recallSkipRecentDays,
    ),
    tokenBudget: clampInt(raw.tokenBudget, 0, 4000, DEFAULT_PREFERENCES.memory.tokenBudget),
    // 界面只给 0~4，留到 6 是为了以后放进更多档位；超出就按自然日
    dayBoundaryHour: clampInt(raw.dayBoundaryHour, 0, 6, DEFAULT_PREFERENCES.memory.dayBoundaryHour),
    quitFlush: normalizeQuitFlush(raw.quitFlush),
    summaryModel:
      model && typeof model.baseUrl === 'string' && typeof model.model === 'string' && model.model.trim()
        ? {
            provider: typeof model.provider === 'string' ? model.provider : 'openai',
            baseUrl: model.baseUrl,
            apiKey: typeof model.apiKey === 'string' ? model.apiKey : '',
            model: model.model,
            temperature: Number.isFinite(model.temperature) ? Number(model.temperature) : 0.3,
            maxTokens: Number.isFinite(model.maxTokens) ? Number(model.maxTokens) : 800,
          }
        : null,
  };
}

/**
 * 驻地归一化。
 * `load()` 不能直接信任文件内容：坐标必须是有界有限数，否则天气接口会拿到 NaN；
 * 名字缺失就没有显示价值，整个记作"没定位过"。
 */
export function normalizeLocation(input: unknown): LocationPreference | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Partial<LocationPreference>;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
  const latitude = finiteInRange(raw.latitude, 90);
  const longitude = finiteInRange(raw.longitude, 180);
  if (!name || latitude === undefined || longitude === undefined) return undefined;
  return {
    name,
    admin1:
      typeof raw.admin1 === 'string' && raw.admin1.trim() ? raw.admin1.trim().slice(0, 40) : undefined,
    latitude,
    longitude,
    source: LOCATION_SOURCES.includes(raw.source as LocationSource)
      ? (raw.source as LocationSource)
      : 'auto',
    detectedAt: Number.isFinite(raw.detectedAt) ? Number(raw.detectedAt) : 0,
    declinedCity:
      typeof raw.declinedCity === 'string' && raw.declinedCity.trim()
        ? raw.declinedCity.trim().slice(0, 40)
        : undefined,
  };
}

export function normalizePermissions(input: unknown): SettingsPermissions {
  const raw = (input ?? {}) as Partial<SettingsPermissions>;
  return {
    settings: PERMISSION_TIERS.includes(raw.settings as SettingsPermissionTier)
      ? (raw.settings as SettingsPermissionTier)
      : 'ask',
  };
}

/** 两次驻地是否等价（CAS 与"探测结果有没有变"都用它） */
export function sameLocation(
  a: LocationPreference | undefined,
  b: LocationPreference | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.name === b.name &&
    a.admin1 === b.admin1 &&
    a.latitude === b.latitude &&
    a.longitude === b.longitude &&
    a.source === b.source &&
    a.detectedAt === b.detectedAt &&
    a.declinedCity === b.declinedCity
  );
}

export interface LocationWriteOptions {
  /**
   * 乐观锁（CAS）：给出 `before` 时，只有磁盘上的当前值仍等于它才写。
   * 用来防 §11 N1 —— 审批期间用户手改了同一个键，批准不该覆盖掉。
   */
  cas?: { before: LocationPreference | undefined };
}

export type LocationWriteResult =
  | { ok: true; value: LocationPreference | undefined }
  | { ok: false; conflict: true; current: LocationPreference | undefined };

/**
 * 应用设置的唯一读写入口（data/settings.json）。
 * 人格选择、历史窗口、记忆偏好、驻地、权限档位都走这里，避免多个模块各写一份互相覆盖。
 *
 * 两条纪律：
 *  1. 所有写都必须经过 `withWrite` 串行化——模型和用户同时写时，后写覆盖前写会丢改动；
 *  2. `update()` **不允许**写 location：驻地必须走 `writeLocation()`，
 *     否则 /api/preferences 就成了绕过审批与审计的后门（见 SETTINGS_PLAN §2.3）。
 */
export class PreferencesStore {
  private value: AppPreferences = {
    ...DEFAULT_PREFERENCES,
    memory: { ...DEFAULT_PREFERENCES.memory },
    permissions: { ...DEFAULT_PREFERENCES.permissions },
  };

  /** 写队列：每笔写入排队执行，读永远看到"某一笔写完之后"的完整状态 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: Storage,
    private readonly log: Logger,
  ) {}

  private withWrite<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    // 队列本身不能因为某一笔失败就断掉，否则之后所有的写都会跟着 reject
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async persist(next: AppPreferences): Promise<AppPreferences> {
    this.value = next;
    await this.storage.writeJson(STORAGE_KEY, next);
    return next;
  }

  async load(): Promise<AppPreferences> {
    const raw = await this.storage.readJson<Partial<AppPreferences>>(STORAGE_KEY, {});
    this.value = {
      activePersona: typeof raw.activePersona === 'string' ? raw.activePersona : undefined,
      historyWindow: clampInt(raw.historyWindow, 6, 400, DEFAULT_PREFERENCES.historyWindow),
      historyTokenBudget: clampInt(
        raw.historyTokenBudget,
        MIN_HISTORY_TOKEN_BUDGET,
        1048576,
        DEFAULT_PREFERENCES.historyTokenBudget,
      ),
      memory: normalizeMemory(raw.memory),
      location: normalizeLocation(raw.location),
      permissions: normalizePermissions(raw.permissions),
    };
    return this.value;
  }

  current(): AppPreferences {
    return this.value;
  }

  /**
   * 前端/HTTP 用的更新入口，只负责 UI 能改的那几项。
   * location 故意不在其中：它必须经 SettingsService（提案 → 审批 → CAS → 审计）。
   */
  async update(patch: Partial<AppPreferences>): Promise<AppPreferences> {
    return this.withWrite(async () => {
      // 前端不会回传 Key，所以空 Key 视为「沿用已保存的」
      let effective = patch;
      const incoming = patch.memory?.summaryModel;
      const existing = this.value.memory.summaryModel;
      if (patch.memory && incoming && !incoming.apiKey && existing) {
        effective = {
          ...patch,
          memory: { ...patch.memory, summaryModel: { ...incoming, apiKey: existing.apiKey } },
        };
      }

      const next: AppPreferences = {
        ...this.value,
        activePersona:
          effective.activePersona !== undefined
            ? effective.activePersona
            : this.value.activePersona,
        historyWindow:
          effective.historyWindow !== undefined
            ? clampInt(effective.historyWindow, 6, 400, this.value.historyWindow)
            : this.value.historyWindow,
        historyTokenBudget:
          effective.historyTokenBudget !== undefined
            ? clampInt(
                effective.historyTokenBudget,
                MIN_HISTORY_TOKEN_BUDGET,
                1048576,
                this.value.historyTokenBudget,
              )
            : this.value.historyTokenBudget,
        memory: effective.memory
          ? normalizeMemory({ ...this.value.memory, ...effective.memory })
          : this.value.memory,
        permissions: effective.permissions
          ? normalizePermissions({ ...this.value.permissions, ...effective.permissions })
          : this.value.permissions,
        // 显式保留：曾经 update() 是"重新拼一个新对象"，加字段时会静默把 location 抹掉
        location: this.value.location,
      };
      return this.persist(next);
    });
  }

  /** 只改权限档位（设置面板的三档开关走这里，语义比 update 更窄） */
  async setPermissionTier(tier: SettingsPermissionTier): Promise<AppPreferences> {
    return this.withWrite(async () => {
      const next: AppPreferences = {
        ...this.value,
        permissions: { settings: PERMISSION_TIERS.includes(tier) ? tier : 'ask' },
      };
      return this.persist(next);
    });
  }

  async writeLocation(
    next: LocationPreference | undefined,
    options: LocationWriteOptions = {},
  ): Promise<LocationWriteResult> {
    return this.withWrite(async () => {
      const current = this.value.location;
      if (options.cas && !sameLocation(current, options.cas.before)) {
        return { ok: false as const, conflict: true as const, current };
      }
      const normalized = normalizeLocation(next);
      const value: AppPreferences = { ...this.value, location: normalized };
      await this.persist(value);
      return { ok: true as const, value: normalized };
    });
  }

  /** 供 /api/preferences 下发（永不包含 Key 原文） */
  describe(): AppPreferences & {
    defaults: AppPreferences;
    summaryKeySaved: boolean;
  } {
    const model = this.value.memory.summaryModel;
    return {
      ...this.value,
      memory: {
        ...this.value.memory,
        summaryModel: model
          ? { ...model, apiKey: model.apiKey ? '****' : '' }
          : null,
      },
      summaryKeySaved: Boolean(model?.apiKey),
      defaults: DEFAULT_PREFERENCES,
    };
  }
}
