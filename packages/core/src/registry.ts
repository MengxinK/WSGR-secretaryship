import type {
  HttpLike,
  LlmAccess,
  Logger,
  ModuleContext,
  PersonaSource,
  PreferencesSource,
  PromptContext,
  QuitOptions,
  QuitResult,
  QuitStatus,
  RPModule,
  SettingsAccess,
  SpeakPort,
  Storage,
  ToolResult,
  ToolSpec,
  ToolCallContext,
  TurnContext,
} from '@secretaryship/shared';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EventBus } from '@secretaryship/shared';
import type { AppConfig } from './config';

export interface ModuleRegistryDeps {
  bus: EventBus;
  log: Logger;
  storage: Storage;
  config: AppConfig;
  personas: PersonaSource;
  /** 大模型访问入口，供模块做旁路调用（如记忆浓缩） */
  llm: LlmAccess;
  /** 应用设置（历史窗口、记忆偏好…） */
  preferences: PreferencesSource;
  /** 设置写入端口（提案/审批/审计都在主程序里实现） */
  settings?: SettingsAccess;
  /**
   * 主动开口端口。用「延迟取值」的端口对象而不是直接传 Orchestrator：
   * registry.initAll() 跑在 orchestrator 构造之前（见 preset 的 bootApp），
   * 这里拿到的是那个稳定的壳，真正调用时才去取当前实例。
   */
  speak?: SpeakPort;
  /** 是否运行在桌宠壳里；插件通过 runtime.desktop 判断 */
  desktop?: boolean;
}

/**
 * 模块注册表 —— 主程序与所有附属模块之间唯一的桥梁。
 * 主程序只认 RPModule 接口，从不 import 模块内部实现。
 */
export class ModuleRegistry {
  private readonly modules = new Map<string, RPModule>();
  private readonly toolOwner = new Map<string, string>();
  private readonly contexts = new Map<string, ModuleContext>();
  private http?: HttpLike;

  constructor(private readonly deps: ModuleRegistryDeps) {}

  register(module: RPModule): this {
    if (this.modules.has(module.id)) {
      this.deps.log.warn(`模块 ${module.id} 重复注册，已忽略后一个`);
      return this;
    }
    this.modules.set(module.id, module);
    for (const tool of module.tools ?? []) {
      if (this.toolOwner.has(tool.name)) {
        this.deps.log.warn(`工具 ${tool.name} 已被 ${this.toolOwner.get(tool.name)} 占用，${module.id} 的该工具将被忽略`);
        continue;
      }
      this.toolOwner.set(tool.name, module.id);
    }
    return this;
  }

  get(id: string): RPModule | undefined {
    return this.modules.get(id);
  }

  all(): RPModule[] {
    return [...this.modules.values()];
  }

  ids(): string[] {
    return [...this.modules.keys()];
  }

  /**
   * 汇总所有模块暴露给大模型的工具。
   *
   * 注意：`module.tools` 可能是**动态**的（例如设置工具在 off 档要整个消失），
   * 所以这里每次调用都重新求值，不能像早期那样用注册时的快照。
   */
  toolSpecs(): ToolSpec[] {
    const specs: ToolSpec[] = [];
    const seen = new Set<string>();
    for (const [id, module] of this.modules) {
      for (const tool of module.tools ?? []) {
        if (seen.has(tool.name)) continue;
        const owner = this.toolOwner.get(tool.name);
        if (owner && owner !== id) continue;
        if (!owner) this.toolOwner.set(tool.name, id);
        seen.add(tool.name);
        specs.push(tool);
      }
    }
    return specs;
  }

  ownerOf(toolName: string): string | undefined {
    for (const [id, module] of this.modules) {
      if (!(module.tools ?? []).some((tool) => tool.name === toolName)) continue;
      const owner = this.toolOwner.get(toolName);
      if (owner && owner !== id) continue;
      return id;
    }
    return undefined;
  }

  attachHttp(http: HttpLike): void {
    this.http = http;
    for (const module of this.modules.values()) {
      if (!module.onHttp) continue;
      try {
        module.onHttp(http);
      } catch (err) {
        this.deps.log.error(`模块 ${module.id} 注册 HTTP 路由失败`, err);
      }
    }
  }

  async initAll(): Promise<void> {
    const runtime = {
      rootDir: this.deps.config.rootDir,
      configDir: this.deps.config.configDir,
      assetsDir: this.deps.config.assetsDir,
      modelsDir: this.deps.config.modelsDir,
      dataDir: this.deps.config.dataDir,
      desktop: this.deps.desktop === true,
      serverPort: this.deps.config.port,
      modules: this.ids(),
    };

    for (const module of this.modules.values()) {
      const log = this.deps.log.child(module.id);
      const context: ModuleContext = {
        bus: this.deps.bus,
        log,
        storage: this.deps.storage,
        runtime,
        personas: this.deps.personas,
        llm: this.deps.llm,
        preferences: this.deps.preferences,
        settings: this.deps.settings,
        speak: this.deps.speak,
        readConfigJson: async <T>(file: string, fallback: T): Promise<T> => {
          try {
            const raw = await fs.readFile(path.join(this.deps.config.configDir, file), 'utf8');
            return JSON.parse(raw) as T;
          } catch {
            return fallback;
          }
        },
      };
      this.contexts.set(module.id, context);

      if (!module.onInit) continue;
      try {
        await module.onInit(context);
        if (module.status !== 'stub') module.status = 'ready';
        log.info(`✅ 已加载（${module.tools?.length ?? 0} 个工具）`);
      } catch (err) {
        module.status = 'error';
        log.error('❌ 初始化失败', err);
      }
    }
  }

  async callTool(name: string, args: unknown, context?: ToolCallContext): Promise<ToolResult> {
    const owner = this.ownerOf(name);
    if (!owner) return { ok: false, error: `没有模块提供工具 ${name}` };
    const module = this.modules.get(owner);
    if (!module?.callTool) return { ok: false, error: `模块 ${owner} 未实现 callTool` };
    try {
      return await module.callTool(name, args, context);
    } catch (err) {
      this.deps.log.error(`工具 ${name} 执行异常`, err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tick(now: Date): Promise<void> {
    for (const module of this.modules.values()) {
      if (!module.onTick) continue;
      try {
        await module.onTick(now);
      } catch (err) {
        this.deps.log.error(`模块 ${module.id} 定时任务异常`, err);
      }
    }
  }

  /**
   * 切换人格前的收尾（主程序会等它跑完再真正切换）。
   * 顺序很关键：这一刻 activeId 还是旧人格，模块能正确处理"要离开的那个角色"。
   */
  async preparePersonaSwitch(fromId: string, toId: string): Promise<void> {
    for (const module of this.modules.values()) {
      if (!module.onPersonaSwitch) continue;
      try {
        await module.onPersonaSwitch({ fromId, toId, now: new Date() });
      } catch (err) {
        this.deps.log.warn(`模块 ${module.id} 的人格切换收尾失败`, err);
      }
    }
  }

  async dispatchEvent(event: Parameters<NonNullable<RPModule['onEvent']>>[0]): Promise<void> {
    for (const module of this.modules.values()) {
      if (!module.onEvent) continue;
      try {
        await module.onEvent(event);
      } catch (err) {
        this.deps.log.error(`模块 ${module.id} 事件处理异常`, err);
      }
    }
  }

  /**
   * 收集各模块要注入请求的上下文块。
   * 主程序只负责拼接，完全不知道块里是什么内容（记忆、环境信息…）。
   */
  async collectPromptBlocks(ctx: PromptContext): Promise<string[]> {
    const blocks: string[] = [];
    for (const module of this.modules.values()) {
      if (!module.buildPromptBlock) continue;
      try {
        const block = await module.buildPromptBlock(ctx);
        if (block && block.trim()) blocks.push(block.trim());
      } catch (err) {
        this.deps.log.warn(`模块 ${module.id} 的 prompt 块生成失败`, err);
      }
    }
    return blocks;
  }

  /** 一轮对话结束后通知各模块（后台处理，失败不影响对话） */
  async dispatchTurnComplete(ctx: TurnContext): Promise<void> {
    for (const module of this.modules.values()) {
      if (!module.onTurnComplete) continue;
      try {
        await module.onTurnComplete(ctx);
      } catch (err) {
        this.deps.log.warn(`模块 ${module.id} 的 onTurnComplete 失败`, err);
      }
    }
  }

  /**
   * 退出前的收尾：给每个模块一次带截止时间的等待机会（记忆模块就在这里写日记）。
   *
   * 与 disposeAll 的分工：这里可以等、带 deadline 与 signal；disposeAll 只做释放。
   * 返回最能说明问题的那条结果，主进程据此决定界面台词。
   */
  async prepareQuit(opts: QuitOptions): Promise<QuitResult> {
    const results: QuitResult[] = [];
    for (const module of this.modules.values()) {
      if (!module.prepareQuit) continue;
      if (opts.signal.aborted) break;
      try {
        results.push(await module.prepareQuit(opts));
      } catch (err) {
        this.deps.log.error(`模块 ${module.id} 的退出收尾失败`, err);
        results.push({ status: 'error' });
      }
    }
    return mergeQuitResults(results);
  }

  async disposeAll(): Promise<void> {
    for (const module of this.modules.values()) {
      try {
        await module.onDispose?.();
      } catch (err) {
        this.deps.log.error(`模块 ${module.id} 卸载异常`, err);
      }
    }
  }

  /** 供 /api/state 展示 */
  describe(): Array<Record<string, unknown>> {
    return this.all().map((module) => ({
      id: module.id,
      displayName: module.displayName,
      status: module.status ?? (module.callTool ? 'ready' : 'stub'),
      tools: (module.tools ?? []).map((tool) => ({ name: tool.name, description: tool.description })),
      detail: module.describe?.() ?? {},
    }));
  }
}

/** 越靠后越"值得说出口"：写完 > 超时 > 报错 > 没内容 > 跳过 */
const QUIT_RANK: Record<QuitStatus, number> = {
  skipped: 0,
  empty: 1,
  error: 2,
  timeout: 3,
  done: 4,
};

function mergeQuitResults(results: QuitResult[]): QuitResult {
  let best: QuitResult = { status: 'skipped' };
  let pendingTurns = 0;
  for (const result of results) {
    if (QUIT_RANK[result.status] > QUIT_RANK[best.status]) best = result;
    pendingTurns += result.pendingTurns ?? 0;
  }
  return { status: best.status, pendingTurns };
}
