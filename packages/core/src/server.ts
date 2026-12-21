import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  baseEmotionOptions,
  optionsFromPersona,
  resolveEmotion,
  type EmotionStateView,
  type EventBus,
  type Logger,
  type PluginUiEntry,
  type RpEvent,
  type UiSnapshot,
} from '@secretaryship/shared';
import type { AppConfig } from './config';
import { DEFAULT_SESSION_ID, type Orchestrator } from './orchestrator';
import type { PersonaRegistry } from './personas';
import type { Preferences } from './preferences';
import type { PreferencesStore } from './preferences';
import type { ModuleRegistry } from './registry';
import type { LocationProbe } from './settings/location-probe';
import type { SettingsService } from './settings/service';
import type { UiClientRegistry } from './settings/ui-client';

export interface LlmPatch {
  provider?: string;
  /** 服务商 id（deepseek / openai / dashscope / kimi / zhipu / ollama / custom / mock） */
  vendor?: string;
  baseUrl?: string;
  model?: string;
  /** 不传 = 不修改；空串 = 清空当前服务商的 Key */
  apiKey?: string;
  temperature?: number;
}

/** 可以安全下发给前端的模型信息（永远不含 Key 本身） */
export interface LlmPublicInfo {
  provider: string;
  baseUrl: string;
  model: string;
  temperature: number;
  hasKey: boolean;
  label: string;
  mock: boolean;
  warning?: string;
  /** 每个 provider 各自保存的那一套（同样不含 Key，只给 hasKey） */
  profiles: Record<
    string,
    { baseUrl: string; model: string; temperature: number; hasKey: boolean }
  >;
  /** 当前选中的服务商 id */
  vendor: string;
  /** 已经存过 Key 的服务商 id 列表（只给 id，不下发 Key 本身） */
  keyedVendors: string[];
}

export interface ServerDeps {
  config: AppConfig;
  bus: EventBus;
  log: Logger;
  registry: ModuleRegistry;
  orchestrator: Orchestrator;
  /** 人格注册表（列表 / 切换 / 重新扫描） */
  personas: PersonaRegistry;
  /** 应用设置：历史窗口、记忆偏好等 */
  preferences: PreferencesStore;
  /** 设置写入（提案 / 审批 / 审计 / 回滚） */
  settings: SettingsService;
  /** 驻地自动探测（「重新定位」按钮直接调它） */
  locationProbe: LocationProbe;
  /** 当前前端连接的界面快照（UI 设置用） */
  uiClients: UiClientRegistry;
  /** 当前模型信息（热切换后会变，所以用取值函数而不是快照） */
  getLlm(): LlmPublicInfo;
  /** 已加载插件的界面清单；网页版为空，插件路由也不会注册 */
  plugins?: PluginUiEntry[];
  /** 保存并热切换到新模型配置 */
  updateLlm(patch: LlmPatch): Promise<LlmPublicInfo>;
  /** 用给定配置试连一次，不落盘 */
  testLlm(patch: LlmPatch): Promise<{ ok: boolean; message: string; detail?: string; ms?: number }>;
  /** 拉取该接口可用的模型列表（OpenAI 兼容的 GET /models） */
  listModels(
    patch: LlmPatch,
  ): Promise<{ ok: boolean; models: string[]; message?: string; detail?: string }>;
  moduleNotice?: string;
}

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  lanUrls: string[];
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
};

/** `/personas/*` 只放行这些扩展名（立绘）；.md / .json / .jsonl 一律不放行 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function resolveInside(root: string, relative: string): string | undefined {
  const clean = relative.replace(/^[/\\]+/, '').split(/[/\\]+/).filter((part) => part && part !== '.' && part !== '..').join(path.sep);
  const resolved = path.resolve(root, clean);
  const rootResolved = path.resolve(root);
  if (!resolved.startsWith(rootResolved)) return undefined;
  return resolved;
}

/** 回环主机名：dev 模式下 Vite（5273）与后端（8787）端口不同，但都在本机 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * 这个请求是不是「自己人」：本服务的页面、dev 代理、或者非浏览器客户端（侧车 / 脚本 / curl）。
 *
 * 为什么需要：服务端可监听 0.0.0.0（手机局域网访问时）且没有账号鉴权，以前又对所有响应回
 * `Access-Control-Allow-Origin: *`，于是**用户在浏览器里打开的任意网页**都能
 * `fetch('http://127.0.0.1:8787/api/history')` 把对话与记忆读走，甚至 POST 改模型配置。
 * 威胁模型是"浏览器里的陌生网页"，不是本机上的其他程序，所以判据只放在
 * 浏览器一定会带的头（Origin / Sec-Fetch-Site）上：
 *  - 没有 Origin：curl、Node fetch、远征脚本都不带 → 放行；
 *  - Origin 与请求 Host 完全一致（协议+主机+端口）：本服务自己的页面、手机访问 → 放行；
 *  - Origin 是回环地址：dev 模式下 Vite 端口与后端不同但都在本机 → 放行；
 *  - 其余（https://某站.com、file://）→ 拒绝。
 * `Sec-Fetch-Site` 用来挡住不带 Origin 的跨站 `<img>`/`<script>`（它们读不到内容，
 * 但能触发 GET 副作用）；`none`（地址栏直接打开）与 `same-site` 都算自己人。
 */
export function isTrustedRequestHeaders(headers: IncomingHttpHeaders): boolean {
  const site = headers['sec-fetch-site'];
  if (typeof site === 'string' && !['same-origin', 'same-site', 'none'].includes(site)) {
    return false;
  }
  const origin = headers.origin;
  if (typeof origin !== 'string' || origin === '') return true;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const host = typeof headers.host === 'string' ? headers.host.toLowerCase() : '';
  if (host && parsed.host.toLowerCase() === host) return true;
  return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
}

function localIpv4Addresses(): string[] {
  const out: string[] = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
}

export async function createHttpServer(deps: ServerDeps): Promise<RunningServer> {
  const { config, bus, log, registry, orchestrator } = deps;
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });

  /**
   * 手动选表情也要认当前人格的自定义键（calm/smug/…）。
   * 原来的 normalizeEmotion 只认基础 6 个，右键选了自定义表情时后端会静默丢掉，
   * 导致「前端脸变了、后端状态没变」。
   */
  const resolveActiveEmotion = (raw: unknown): string | undefined => {
    const persona = deps.personas.active();
    const options = optionsFromPersona((persona?.emotions ?? []).filter((item) => !item.system));
    return resolveEmotion(raw, options.length > 0 ? options : baseEmotionOptions());
  };

  /*
   * 跨站守卫（替代原来的 `Access-Control-Allow-Origin: *`）。
   *
   * 原来那三行让浏览器里的任意网页都能读走对话与记忆（见 isTrustedRequestHeaders 的注释）。
   * 现在不回复任何 CORS 头：前端与后端同源，本来就不需要 CORS；
   * 跨站请求直接 403，连预检都不放行。Cache-Control 保留原样。
   */
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isTrustedRequestHeaders(req.headers)) {
      log.warn(
        `拒绝跨站请求：${req.method} ${req.url}（origin=${req.headers.origin ?? '-'}，sec-fetch-site=${req.headers['sec-fetch-site'] ?? '-'}）`,
      );
      return reply.code(403).send({ error: '跨站请求被拒绝' });
    }
    if (req.method === 'OPTIONS') {
      await reply.code(204).send();
    }
  });

  // 观测 prompt 缓存是否真的生效（用 LOG_LEVEL=debug 就能看到每一轮的数字）
  bus.on('llm.usage', (event) => {
    const { promptTokens, cacheHitTokens, cacheMissTokens } = event.usage;
    if (cacheHitTokens === undefined && cacheMissTokens === undefined) return;
    const total = (cacheHitTokens ?? 0) + (cacheMissTokens ?? 0);
    const rate = total > 0 ? Math.round(((cacheHitTokens ?? 0) / total) * 100) : 0;
    log.debug(
      `prompt 缓存：命中 ${cacheHitTokens ?? 0} / 未命中 ${cacheMissTokens ?? 0}（命中率 ${rate}%，输入合计 ${promptTokens ?? total} token）`,
    );
  });

  /* ----------------------------- API ----------------------------- */

  app.get('/api/health', async () => ({
    ok: true,
    name: '白雪',
    uptime: Math.round(process.uptime()),
    llm: { label: deps.getLlm().label, mock: deps.getLlm().mock },
    modules: registry.ids(),
  }));

  app.get('/api/state', async () => ({
    llm: deps.getLlm(),
    personas: deps.personas.list(),
    activePersonaId: deps.personas.activeId(),
    // 走 describe() 而不是 current()：后者会把记忆模型的 apiKey 原文一起吐给前端（N6）
    preferences: deps.preferences.describe(),
    modules: registry.describe(),
    notice: deps.moduleNotice,
    rootDir: config.rootDir,
    sessionId: DEFAULT_SESSION_ID,
  }));

  /* --------------------------- 应用设置 --------------------------- */

  app.get('/api/preferences', async () => deps.preferences.describe());

  app.post('/api/preferences', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<Preferences>;
    /*
     * 只放行"界面能自己改"的几项。
     * location **故意不在其中**：驻地必须经 SettingsService（提案 → 审批 → CAS → 审计），
     * 否则这条路由就是一条绕过审批和审计的后门。
     * activePersona 同理：写了它，注册表的内存值不会跟着变，但下次 personas.load()
     * 会按它恢复 —— 于是重启后**静默换人**，旧角色的日记也没人写。
     * 要换人只能走 POST /api/persona（它会先 preparePersonaSwitch）。
     */
    const patch: Partial<Preferences> = { ...body };
    delete (patch as Record<string, unknown>).location;
    delete (patch as Record<string, unknown>).activePersona;
    try {
      const tierBefore = deps.preferences.current().permissions.settings;
      await deps.preferences.update(patch);
      const next = deps.preferences.current();
      // 换档时把还挂在屏幕上的提案作废：改完档位它就不该再能批准（§11 N10）
      if (next.permissions.settings !== tierBefore) {
        if (deps.settings.supersedePending()) {
          log.info(`设置权限改成 ${next.permissions.settings}，已作废待确认的提案`);
        }
      }
      log.info(
        `设置已更新：上下文预算 ${next.historyTokenBudget} token，记忆${next.memory.enabled ? '开启' : '关闭'}，` +
          `设置权限 ${next.permissions.settings}`,
      );
      return { ok: true, preferences: deps.preferences.describe() };
    } catch (err) {
      reply.code(400);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  /* --------------------- 设置写入（提案 / 审批） --------------------- */

  /** 刷新页面/重连后补显示那张卡（N9） */
  app.get('/api/settings/pending', async () => ({
    ok: true,
    pending: deps.settings.pendingView(),
  }));

  app.post('/api/settings/decide', async (req, reply) => {
    const body = (req.body ?? {}) as { id?: unknown; decision?: unknown };
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const decision =
      body.decision === 'approve' || body.decision === 'deny' ? body.decision : undefined;
    if (!id || !decision) {
      reply.code(400);
      return { ok: false, error: '需要 id 与 decision（approve / deny）' };
    }
    const result = await deps.settings.decide(id, decision);
    if (!result.ok) reply.code(409);
    return result;
  });

  /** 「重新定位」：把 source 拉回 auto 并立即探测 */
  app.post('/api/location/refresh', async () => deps.locationProbe.refresh());

  /** 设置面板里手填驻地：人自己点的，不弹确认卡，但要记审计 */
  app.post('/api/location/set', async (req, reply) => {
    const city = String((req.body as { city?: unknown } | undefined)?.city ?? '').trim();
    if (!city) {
      reply.code(400);
      return { ok: false, error: '需要 city' };
    }
    const result = await deps.settings.applyUserLocation(city);
    if (!result.ok) reply.code(400);
    return result;
  });

  app.get('/api/settings/audit', async (req) => {
    const raw = Number((req.query as Record<string, string> | undefined)?.limit);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.round(raw), 1), 100) : 20;
    return { ok: true, records: await deps.settings.recentAudit(limit) };
  });

  app.post('/api/settings/revert', async (req, reply) => {
    const id = String((req.body as { id?: unknown } | undefined)?.id ?? '').trim();
    if (!id) {
      reply.code(400);
      return { ok: false, error: '需要 id' };
    }
    const result = await deps.settings.revert(id);
    if (!result.ok) reply.code(400);
    return result;
  });

  /* --------------------------- 人格切换 --------------------------- */

  const personaPayload = (): Record<string, unknown> => ({
    personas: deps.personas.list(),
    activePersonaId: deps.personas.activeId(),
  });

  app.get('/api/personas', async () => personaPayload());

  app.post('/api/persona', async (req, reply) => {
    const id = String((req.body as { id?: unknown } | undefined)?.id ?? '').trim();
    try {
      const previousId = deps.personas.activeId();

      // 审批期间人手切了角色：那张 persona 卡作废，以手动结果为准（§4.5）
      if (deps.settings.pendingView()?.key === 'persona') {
        deps.settings.supersedePending();
      }

      // 先让各模块把「要离开的这个角色」的收尾做完（记忆模块在这里写日记），
      // 再真正切换 —— 否则换人之后，旧角色的待整理对话就再也轮不到落盘了。
      if (previousId && previousId !== id) {
        await registry.preparePersonaSwitch(previousId, id);
      }

      const view = await deps.personas.setActive(id);
      orchestrator.invalidatePersona();
      bus.emit({ type: 'persona.change', persona: view, previousId, at: Date.now() });
      log.info(`人格已切换：${view.name}（${view.id}）`);
      return { ok: true, persona: view, ...personaPayload() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      reply.code(404);
      return { ok: false, error: message };
    }
  });

  /** 重新扫描 models/ —— 新加的人格文件夹不用重启就能出现 */
  const reloadPersonas = async (): Promise<Record<string, unknown>> => {
    const previousId = deps.personas.activeId();
    await deps.personas.load();
    orchestrator.invalidatePersona();
    const current = deps.personas.active();
    if (current && current.id !== previousId) {
      bus.emit({ type: 'persona.change', persona: current, previousId, at: Date.now() });
    }
    return { ok: true, ...personaPayload() };
  };

  // GET / POST 都支持：无 body 的 POST 会被 Fastify 以 415 拒绝，
  // 调用方（含脚本）用哪种方式都不会踩坑。
  app.get('/api/personas/reload', async () => reloadPersonas());
  app.post('/api/personas/reload', async () => reloadPersonas());

  /** 把 art/ 里新增的表情补进 persona.json（只增不改，写前备份） */
  app.post('/api/personas/generate', async (req, reply) => {
    const body = (req.body ?? {}) as { id?: string };
    const id = body.id?.trim() || deps.personas.activeId();
    try {
      const result = await deps.personas.generateConfig(id);
      const payload = await reloadPersonas();
      log.info(
        `人格「${id}」表情配置已补全：新增 ${result.added.length} 个` +
          (result.added.length > 0 ? `（${result.added.join('、')}）` : '') +
          `，规范字段 ${result.migrated.length} 个` +
          (result.migrated.length > 0 ? `（${result.migrated.join('、')}）` : '') +
          `，补顶层字段 ${result.filled.length} 个` +
          (result.filled.length > 0 ? `（${result.filled.join('、')}）` : ''),
      );
      return { ...result, ...payload };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`补全表情配置失败：${message}`);
      reply.code(400);
      return { ok: false, error: message };
    }
  });

  /* ------------------------- 大模型配置 ------------------------- */

  app.get('/api/llm', async () => deps.getLlm());

  app.post('/api/llm', async (req, reply) => {
    const patch = (req.body ?? {}) as LlmPatch;
    try {
      const info = await deps.updateLlm(patch);
      log.info(`模型配置已更新：${info.label}`);
      return { ok: true, llm: info };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error('更新模型配置失败', err);
      reply.code(400);
      return { ok: false, error: message };
    }
  });

  app.post('/api/llm/test', async (req) => {
    const patch = (req.body ?? {}) as LlmPatch;
    return deps.testLlm(patch);
  });

  app.post('/api/llm/models', async (req) => {
    const patch = (req.body ?? {}) as LlmPatch;
    return deps.listModels(patch);
  });

  app.get('/api/history', async (req) => {
    const sessionId = (req.query as Record<string, string> | undefined)?.sessionId ?? DEFAULT_SESSION_ID;
    return { sessionId, messages: await orchestrator.getHistory(sessionId) };
  });

  app.post('/api/session/reset', async (req) => {
    const body = (req.body ?? {}) as { sessionId?: string };
    await orchestrator.resetSession(body.sessionId ?? DEFAULT_SESSION_ID);
    return { ok: true };
  });

  /* --------------------- 上下文用量 / 会话摘要 --------------------- */

  app.get('/api/context/status', async (req) => {
    const sessionId = (req.query as Record<string, string> | undefined)?.sessionId ?? DEFAULT_SESSION_ID;
    return await orchestrator.contextStatus(sessionId);
  });

  app.get('/api/session/summary', async (req) => {
    const sessionId = (req.query as Record<string, string> | undefined)?.sessionId ?? DEFAULT_SESSION_ID;
    return await orchestrator.getSummary(sessionId);
  });

  app.post('/api/session/summary', async (req) => {
    const body = (req.body ?? {}) as { sessionId?: string; summary?: string };
    await orchestrator.setSummary(body.summary ?? '', body.sessionId ?? DEFAULT_SESSION_ID);
    return { ok: true };
  });

  app.post('/api/emotion', async (req) => {
    const body = (req.body ?? {}) as { emotion?: string };
    const emotion = resolveActiveEmotion(body.emotion);
    if (!emotion) return { ok: false, error: `无法识别的表情：${body.emotion ?? ''}` };
    const personaId = deps.personas.activeId();
    bus.emit({
      type: 'emotion.change',
      emotion,
      source: 'ui',
      ...(personaId ? { personaId } : {}),
      at: Date.now(),
    });
    return { ok: true, emotion };
  });

  app.post('/api/reload-persona', async () => {
    orchestrator.invalidatePersona();
    return { ok: true };
  });

  /* --------------------- 模块自定义路由 --------------------- */

  registry.attachHttp({
    get: (routePath, handler) => {
      app.get(routePath, handler as never);
    },
    post: (routePath, handler) => {
      app.post(routePath, handler as never);
    },
  });

  /* ----------------------- 静态资源 ----------------------- */

  const sendFile = async (reply: any, root: string, relative: string): Promise<unknown> => {
    const file = resolveInside(root, relative);
    if (!file) return reply.code(400).send({ error: '非法路径' });
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return reply.code(404).send({ error: '文件不存在', file: relative });
    }
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    /*
     * 入口页**绝不能缓存**。
     *
     * index.html 的文件名是固定的，而它引用的 js/css 带内容 hash —— 一旦它被缓存，
     * 换了构建产物也只会继续加载旧 hash，表现就是「重启了还是旧界面」，要等 max-age
     * 过期才恢复（实测踩过：改了刷新频率，桌宠里还是旧节奏）。
     * 带 hash 的静态资源照旧缓存 5 分钟即可，它们换了名字就等于换了 URL。
     */
    const cacheControl = file.toLowerCase().endsWith('.html') ? 'no-store' : 'public, max-age=300';
    return reply.header('Cache-Control', cacheControl).type(type).send(fs.createReadStream(file));
  };

  /*
   * 插件界面（仅桌宠版）：清单 + 静态文件。
   *
   * 只从插件的 ui/ 目录读，且只放行前端资源扩展名 —— plugin.json、index.mjs
   * 和插件自己的数据文件都不在这条路由的可达范围内。
   */
  const pluginUis = deps.plugins ?? [];
  if (pluginUis.length > 0) {
    app.get('/api/plugins', async () => ({
      plugins: pluginUis.map((plugin) => ({ id: plugin.id, name: plugin.name, url: plugin.url })),
    }));

    const PLUGIN_EXTENSIONS = new Set([
      '.html', '.js', '.mjs', '.css', '.json',
      '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico',
      '.woff2', '.woff', '.ttf',
    ]);

    app.get('/plugins/*', async (req, reply) => {
      const relative = (req.params as Record<string, string>)['*'] ?? '';
      const segments = relative.split(/[/\\]+/).filter(Boolean);
      const id = segments.shift();
      const plugin = pluginUis.find((item) => item.id === id);
      if (!plugin) return reply.code(404).send({ error: 'not found' });

      const file = segments.join('/') || 'index.html';
      if (!PLUGIN_EXTENSIONS.has(path.extname(file).toLowerCase())) {
        return reply.code(404).send({ error: 'not found' });
      }
      return sendFile(reply, plugin.uiDir, file);
    });
  }

  /*
   * 人格立绘：/personas/<人格 id>/<人格目录内的相对路径>
   *
   * 只放行**图片**：这条路由以前把 models/<id>/ 整个目录托管出去，
   * 于是 `/personas/<id>/memory/profile.md`、`/diary/2026-xx-xx.md`、
   * `/.pending.jsonl`、`/persona.md` 全都能直接下载——记忆和对话原文等于对外公开。
   * 现在按「图片扩展名 + 不进 memory/ + 不碰隐藏文件」放行：
   * persona.json 的 file 允许写 art/ 之外的路径，所以不硬编码 art/。
   */
  app.get('/personas/*', async (req, reply) => {
    const relative = (req.params as Record<string, string>)['*'] ?? '';
    const segments = relative.split(/[/\\]+/).filter(Boolean);
    const blocked =
      segments.length < 2 ||
      segments.some((part) => part.startsWith('.') || part.toLowerCase() === 'memory') ||
      !IMAGE_EXTENSIONS.has(path.extname(segments[segments.length - 1] ?? '').toLowerCase());
    if (blocked) {
      return reply.code(404).send({ error: 'not found' });
    }
    return sendFile(reply, config.modelsDir, relative);
  });

  // 前端构建产物（有就托管，没有则给出提示）
  const indexHtml = path.join(config.webDistDir, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.get('/*', async (req, reply) => {
      const urlPath = req.url.split('?')[0] ?? '/';
      if (
        urlPath.startsWith('/api') ||
        urlPath.startsWith('/personas') ||
        urlPath.startsWith('/plugins')
      ) {
        return reply.code(404).send({ error: 'not found' });
      }
      if (urlPath === '/' || urlPath === '') return sendFile(reply, config.webDistDir, 'index.html');
      const file = resolveInside(config.webDistDir, urlPath);
      if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
        return sendFile(reply, config.webDistDir, urlPath);
      }
      // SPA 回退
      return sendFile(reply, config.webDistDir, 'index.html');
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply.type('text/html; charset=utf-8').send(
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>白雪</title>
<body style="font-family:system-ui;background:#12131a;color:#e8e8f0;padding:40px">
<h1>白雪 · 后端已启动</h1>
<p>前端还没有构建产物。开发模式请访问 <b>http://127.0.0.1:5273</b>（<code>npm run dev</code>），
或先执行 <code>npm run build:web</code> 再用当前端口访问。</p>
<p>健康检查：<a style="color:#8cc8ff" href="/api/health">/api/health</a> · 状态：<a style="color:#8cc8ff" href="/api/state">/api/state</a></p>
</body></html>`,
      ),
    );
  }

  /* ------------------------- WebSocket ------------------------- */

  /*
   * 握手阶段就挡跨站：浏览器连 WS 一定会带 Origin，而 welcome 包里是整段对话历史，
   * 放进来等于把 HTTP 那道守卫绕过去。verifyClient 返回 false 时 ws 直接回 401。
   */
  const wss = new WebSocketServer({
    server: app.server,
    path: '/ws',
    verifyClient: (info: { req: IncomingMessage }) => {
      if (isTrustedRequestHeaders(info.req.headers)) return true;
      log.warn(
        `拒绝跨站 WebSocket：origin=${info.req.headers.origin ?? '-'}，sec-fetch-site=${info.req.headers['sec-fetch-site'] ?? '-'}`,
      );
      return false;
    },
  });

  const send = (socket: WebSocket, payload: unknown): void => {
    if (socket.readyState !== socket.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch (err) {
      log.warn('WS 发送失败', err);
    }
  };

  wss.on('connection', (socket) => {
    let sessionId = DEFAULT_SESSION_ID;
    /** 当前连接的身份令牌：UI 快照只认最近一次 hello 的那一端（单客户端） */
    const clientToken = {};
    log.info(`前端已连接（session=${sessionId}）`);

    const unsubscribe = bus.onAny((event: RpEvent) => {
      const scoped = 'sessionId' in event ? (event as { sessionId?: string }).sessionId : undefined;
      if (scoped && scoped !== sessionId) return;
      send(socket, { type: 'event', event });
    });

    const greet = async (): Promise<void> => {
      const modules = registry.describe();
      const art = modules.find((item) => item.id === 'art');
      // 立绘模块把当前表情（含手动钉住）放在 describe().emotionState；
      // 刷新页面/重连时靠它把脸接回来，而不是一律回到默认表情。
      const emotionState = (art?.detail as { emotionState?: EmotionStateView } | undefined)?.emotionState;

      send(socket, {
        type: 'welcome',
        sessionId,
        llm: deps.getLlm(),
        personas: deps.personas.list(),
        activePersonaId: deps.personas.activeId(),
        modules,
        notice: deps.moduleNotice,
        history: await orchestrator.getHistory(sessionId),
        emotionState,
      });
    };
    void greet();

    socket.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        send(socket, { type: 'error', message: '无法解析的消息' });
        return;
      }
      const requested = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
      if (requested) sessionId = requested;

      switch (msg.type) {
        case 'hello': {
          /*
           * hello 扩展（v1 单客户端）：报上"我是桌面还是网页"和当前 UI 快照。
           * 老前端不带这些字段时按 web 处理——它确实没有窗口大小的能力。
           */
          const client = msg.client === 'desktop' ? 'desktop' : 'web';
          const snapshot = (msg.ui ?? {}) as UiSnapshot;
          deps.uiClients.set(clientToken, {
            client,
            capabilities: {
              // 老桌面端没报 capabilities 也按支持处理；明确 false 才拒绝
              windowSize: client === 'desktop' && msg.capabilities?.windowSize !== false,
            },
            snapshot,
          });
          void greet();
          break;
        }
        case 'ui.state': {
          // 前端手动改了气泡/立绘/窗口：只更新快照，供卡片显示正确的旧值
          deps.uiClients.patch(clientToken, (msg.ui ?? {}) as UiSnapshot);
          break;
        }
        case 'user.message':
          void orchestrator.handleUserMessage(sessionId, String(msg.text ?? ''), msg.images);
          break;
        case 'session.reset':
          void orchestrator.resetSession(sessionId).then(() => send(socket, { type: 'session.reset', sessionId }));
          break;
        case 'emotion.set': {
          const emotion = resolveActiveEmotion(msg.emotion);
          if (emotion) {
            const personaId = deps.personas.activeId();
            bus.emit({
              type: 'emotion.change',
              emotion,
              source: 'ui',
              ...(personaId ? { personaId } : {}),
              at: Date.now(),
            });
          }
          break;
        }
        case 'ping':
          send(socket, { type: 'pong', at: Date.now() });
          break;
        default:
          send(socket, { type: 'error', message: `未知消息类型：${msg.type}` });
      }
    });

    socket.on('close', () => {
      unsubscribe();
      deps.uiClients.clear(clientToken);
      log.info('前端已断开');
    });
  });

  /* --------------------------- 定时器 --------------------------- */

  // 注意：端口被占用时 listen 会失败，这里先挂一个 error 监听，
  // 否则裸 socket 的 'error' 事件会变成 uncaughtException 把进程打死。
  const onServerError = (err: Error): void => {
    log.warn(`HTTP 服务错误：${err.message}`);
  };
  app.server.on('error', onServerError);

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    wss.close();
    await app.close().catch(() => undefined);
    throw err;
  }

  const tickTimer = setInterval(() => {
    const now = new Date();
    bus.emit({ type: 'tick', at: now.getTime() });
    void registry.tick(now);
  }, 30_000);
  tickTimer.unref?.();

  const lanUrls = localIpv4Addresses().map((ip) => `http://${ip}:${config.port}`);
  const url = `http://127.0.0.1:${config.port}`;

  /** 只关一次，重复调用直接返回同一个 Promise */
  let closing: Promise<void> | undefined;

  return {
    app,
    url,
    lanUrls,
    close: () => {
      if (closing) return closing;
      closing = (async () => {
        clearInterval(tickTimer);

        /*
         * 关键：必须先主动断开所有前端连接，再关 Fastify。
         *
         * `app.close()` 会等所有连接结束，而桌宠窗口/浏览器标签页持有的
         * WebSocket 与 keep-alive 连接是不会自己断开的 —— 实测退出时
         * `app.close()` 会一直悬着（30 秒都没返回），表现为「点了退出，
         * 程序半天不退，只能去任务栏 / 关 CMD」。这里显式终结它们。
         */
        try {
          wss.close();
          for (const client of wss.clients) client.terminate();
          app.server.closeAllConnections?.();
          app.server.closeIdleConnections?.();
        } catch (err) {
          log.warn(`关闭前端连接时出错：${err instanceof Error ? err.message : String(err)}`);
        }

        await app.close();
      })();
      return closing;
    },
  };
}

export async function ensureDataDirs(config: AppConfig): Promise<void> {
  await fsp.mkdir(config.dataDir, { recursive: true });
  await fsp.mkdir(path.join(config.dataDir, 'sessions'), { recursive: true });
}
