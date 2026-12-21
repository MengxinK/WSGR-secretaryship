import { create } from 'zustand';
import {
  DEFAULT_EMOTION,
  splitBubbles,
  systemEmotionOf,
  type Emotion,
  type EmotionStateView,
  type PersonaView,
  type RpEvent,
  type SettingsProposalView,
} from '@secretaryship/shared';

/** 与 styles.css 的 `.stage__inner`（min(84vh, 1000px)）一致；Node 测试里没有 window */
function stageHeightPx(): number {
  return typeof window === 'undefined' ? 800 : Math.min(window.innerHeight * 0.84, 1000);
}

/**
 * 立绘大小变化时，为把焦点留在脸部而自动附加的 Y 位移（px，正数向上）。
 *
 * >100%：底边不动、顶边被裁掉，人物往下移约 (zoom-1)*(1-face) 个舞台高度；
 * <100%：顶边不动、底边上抬，脸反而更靠上，人物往下移约 (1-zoom)*face 个舞台高度。
 * 两个方向都是负值（向下）。它只作为派生量叠在手动 artY 上，不覆盖用户调过的位移。
 */
export function artFocusOffset(zoomPercent: number): number {
  const height = stageHeightPx();
  const face = 0.15;
  const zoom = zoomPercent / 100;
  const raw =
    zoom > 1
      ? -Math.round((zoom - 1) * (1 - face) * height)
      : zoom < 1
        ? -Math.round((1 - zoom) * face * height)
        : 0;
  // 2 倍时理论值可能到 -800px，夹到滑条能显示的范围内，免得滑条顶死还继续跑
  return Math.max(-500, Math.min(500, raw));
}

export interface ModuleInfo {
  id: string;
  displayName: string;
  status: 'ready' | 'stub' | 'error';
  tools: Array<{ name: string; description: string }>;
  detail: Record<string, unknown>;
}

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice' | 'error';
  text: string;
  /** 用户随消息发送的图片（data URL，MVP 最多 1 张） */
  image?: string;
  emotion?: Emotion;
  streaming?: boolean;
  at: number;
}

export interface ActivityEntry {
  id: string;
  kind: 'tool-call' | 'tool-result' | 'notify' | 'error';
  title: string;
  detail?: string;
  ok?: boolean;
  at: number;
}

/** 胶囊上可点的动作：本期只有「撤销」（auto 档写坏了能立刻救回来） */
export interface ToastAction {
  kind: 'undo';
  id: string;
  label: string;
}

/** 合并胶囊里的一条明细（一次设置修改 = 一条） */
export interface ToastItem {
  id: string;
  title: string;
  body?: string;
  action?: ToastAction;
}

/**
 * 顶部胶囊提示。
 *
 * 为什么单开一个数组、而不是往 messages 里塞一条 `role: 'notice'`：
 * 流式续写只在「最后一条是 streaming 的 assistant」时成立（见 assistant.delta），
 * 中间插一条会把一次回复劈成两段 —— 第一段永远卡在「输入中」、正文出现两份
 * （SETTINGS_PLAN §10 P2 记的就是这个）。胶囊、常驻可回看的 activity 与对话正文
 * 三者互不干扰。文案由后端给出客观事实，前端不做角色口吻的改写。
 */
export interface Toast {
  id: string;
  level: 'info' | 'warn' | 'alert';
  title: string;
  body?: string;
  /** 自动消失时间（毫秒）；缺省值在各自的 applyEvent 分支里定 */
  ttlMs: number;
  action?: ToastAction;
  /**
   * 合并后的明细（≥2 项时存在）。标题变成「本次共修改 N 项」，点开才展开，
   * 展开期间暂停倒计时；撤销按条进行，最后一条撤掉时整条收起。
   */
  items?: ToastItem[];
  /** 同一批「直接修改」的设置提示共用一个组，相邻的会被合并 */
  group?: 'settings-auto';
}

export interface LlmInfo {
  label: string;
  mock: boolean;
  provider?: string;
  model?: string;
}

/** 退出流程的阶段（与 preload 的 QuitPhaseEvent 对齐） */
export type QuitPhase = 'preparing' | 'working' | 'done' | 'timeout' | 'skip';

export interface UsageStats {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}

/**
 * 设置抽屉里可被直达的小节。
 *
 * 底栏的状态点 / 角色名胶囊点进来时不是「从头看设置」，而是直接落到对应小节；
 * 值必须和 SettingsDrawer 里各 section 的 data-settings-section 一致。
 */
export type SettingsSectionKey =
  | 'llm'
  | 'memory'
  | 'expedition'
  | 'persona'
  | 'access'
  | 'location'
  | 'window'
  | 'artSize'
  | 'artOffset'
  | 'artTest'
  | 'shortcuts'
  | 'notices'
  | 'plugins'
  | 'session';

interface AppState {
  connected: boolean;
  connectionText: string;
  llm?: LlmInfo;
  modules: ModuleInfo[];
  notice?: string;

  personas: PersonaView[];
  activePersonaId?: string;

  emotion: Emotion;
  /**
   * 手动换表情的计数器：每次从设置/右键菜单选表情都 +1。
   * 表情没变（重复点同一张）时也要让立绘舞台重新抽一次变体，
   * 所以 CharacterStage 把它放进 effect 依赖里。
   */
  emotionEpoch: number;
  /**
   * 本轮里表情是否已经因为模型换了脸。
   * 换过 → 表情事件那一刻已经重抽过，收尾时不再抽；
   * 没换过（模型重复写了同一个表情）→ 收尾时补抽一次，让「再来一个」能换图。
   */
  emotionChangedInTurn: boolean;
  /**
   * 切到「搜索中」之前是什么表情（收尾时还原用）。
   * 只在工具调用的过渡期间有值，其余时刻保持 undefined。
   */
  emotionBeforeTool?: Emotion;
  messages: UiMessage[];
  activity: ActivityEntry[];
  /** 顶部胶囊队列（不进 messages，见 Toast 的注释） */
  toasts: Toast[];
  /**
   * 待确认的设置提案。非 null 时审批卡盖住对话输入行；
   * 同一时刻后端最多只维持一张，所以这里用单值而不是数组。
   */
  pending: SettingsProposalView | null;
  /** prompt 缓存命中统计（来自 llm.usage 事件） */
  usage: UsageStats;
  busy: boolean;
  /**
   * 正在切换角色（旧角色收尾 → 新角色开口 → persona.change）。
   * true 时输入框与发送键禁用，显示「请稍后……」。
   */
  switchingPersona: boolean;
  /** 正在切换到的角色名，只用于占位文案 */
  switchingTo?: string;
  /**
   * 设置被批准/自动应用后自增：面板据此重拉驻地与远征状态。
   * （角色靠 persona.change、UI 靠 app.ui，不走这个计数。）
   */
  settingsVersion: number;
  /**
   * 对话区高度（px）。`null` = 自动（内容驱动，上限 min(38vh,340px)）。
   * 一旦用户拖过抓手就变成固定高度，右键「恢复自动」/ 双击抓手会回到 null。
   */
  dialogueHeight: number | null;
  /** 气泡底色不透明度（0–1）：右键菜单/托盘菜单可调，只影响底色不影响文字 */
  bubbleOpacity: number;
  /** 立绘大小百分比：100 = 原图，50–200；小于 100 时同时抬高底边 */
  artZoom: number;
  /** 立绘左右位移（px，正数向右） */
  artX: number;
  /**
   * 立绘上下位移（px，**正数向上**）。
   *
   * 与 CSS 变量 `--art-y` 同一语义（都"向上为正"），取反只发生在 styles.css 的
   * `.stage__art` translate 里。这样拖动预览、落盘、启动读取三处写的都是同一个值，
   * 不会再出现"预览取了反、落盘没取反"导致松手跳位置的问题。
   */
  artY: number;
  settingsOpen: boolean;
  /**
   * 打开设置抽屉时要直达的小节；null = 从顶部开始。
   * 抽屉滚到位后会由 SettingsDrawer 清空，避免后续重渲染又跳一次。
   */
  settingsTarget: SettingsSectionKey | null;
  /**
   * 退出流程的当前阶段。非 null 时：输入锁死、表情切「写日记中」（这个角色没有
   * 那张图就退到「搜索中」）、显示系统台词。
   * 这条链路只走展示层 —— 不进 messages、不发模型、不参与 TTS。
   */
  quitPhase: QuitPhase | null;
  quitText?: string;

  setConnected(connected: boolean, text?: string): void;
  setQuitPhase(phase: QuitPhase | null, text?: string): void;
  setLlm(llm: LlmInfo): void;
  setWelcome(payload: {
    llm?: LlmInfo;
    modules: ModuleInfo[];
    notice?: string;
    history: Array<{ role: string; content: string; images?: string[] }>;
    personas?: PersonaView[];
    activePersonaId?: string;
    /** 后端立绘模块的当前表情（刷新/重连时恢复，含手动钉住） */
    emotionState?: EmotionStateView;
  }): void;
  setHistory(history: Array<{ role: string; content: string; images?: string[] }>): void;
  setPersonas(personas: PersonaView[], activeId?: string): void;
  setEmotion(emotion: Emotion): void;
  setBubbleOpacity(opacity: number): void;
  /** 设对话区高度；传 null 恢复"自动" */
  setDialogueHeight(pixels: number | null): void;
  setArtZoom(percent: number): void;
  setArtX(pixels: number): void;
  setArtY(pixels: number): void;
  setSettingsOpen(open: boolean): void;
  /** 打开设置并直达某个小节（不传 = 从顶部开始） */
  openSettingsAt(target?: SettingsSectionKey): void;
  setSettingsTarget(target: SettingsSectionKey | null): void;
  appendUser(text: string, image?: string): void;
  pushToast(toast: Omit<Toast, 'id'>): void;
  /**
   * 程序侧的错误（不是对话内容）：**胶囊 + 「最近的提示」双写**。
   * 只弹胶囊的话，6 秒后就没地方可查了；只写 activity 又错过了即时提醒。
   */
  pushError(title: string, detail?: string): void;
  dismissToast(id: string): void;
  /** 合并胶囊里撤掉一条明细；只剩一条时恢复成普通胶囊，撤完则整条收起 */
  removeToastItem(toastId: string, itemId: string): void;
  setPending(pending: SettingsProposalView | null): void;
  applyEvent(event: RpEvent): void;
  clearMessages(): void;
}

let seq = 0;
const nextId = (): string => `m${Date.now().toString(36)}${(seq += 1)}`;

/**
 * 普通胶囊最多同时挂 3 条，第 4 条来了就挤掉**最早**的一条。
 *
 * 没有选「合并成『还有 N 条提示』」的理由：折叠起来的那几条已经自动过期了，
 * 用户点开时看到的可能只是一堆过期事件；而胶囊本身只是「刚刚发生了什么」的即时
 * 提示，同一批事件（比如一次巡检连发几条）里最早那条信息量最低。直接挤掉还能让
 * 每条可见胶囊只维护自己的计时器，不用为看不见的条目再养一套生命周期。
 *
 * 例外：**可撤销的设置修改**（auto 档）按「本次共修改 N 项」合并，见 pushToast ——
 * 撤销入口是操作，挤掉就等于救不回来，所以宁可折叠也不丢。
 */
export const MAX_TOASTS = 3;

export function activePersonaOf(state: Pick<AppState, 'personas' | 'activePersonaId'>): PersonaView | undefined {
  return state.personas.find((item) => item.id === state.activePersonaId) ?? state.personas[0];
}

/**
 * 当前人格里某类系统表情实际使用的键。
 *
 * 配置可能写成 `search` / `diary`，也可能直接用中文键（搜索中 / 写日记）。
 * 只按语义找、不要求键名固定，否则中文配置的角色永远切不到过渡立绘。
 */
export function systemEmotionKeyOf(
  persona: PersonaView | undefined,
  kind: 'search' | 'diary',
): string | undefined {
  const match = persona?.emotions.find(
    (item) =>
      item.exists &&
      (systemEmotionOf(item.emotion) === kind || systemEmotionOf(item.label) === kind),
  );
  return match?.emotion;
}

function toUiMessages(history: Array<{ role: string; content: string; images?: string[] }>): UiMessage[] {
  const messages: UiMessage[] = [];
  for (const message of history) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (message.role === 'user') {
      messages.push({
        id: nextId(),
        role: 'user',
        text: message.content,
        image: message.images?.[0],
        at: Date.now(),
      });
      continue;
    }
    /*
     * 一轮 assistant 消息里可能用 [[bubble]] 拆了多条。
     * 回放时拆回多条气泡；纯工具轮（content 空/全空白）拆出来是空数组，自然跳过，
     * 保存到磁盘的内容不动 —— 只是显示层拆分。
     */
    for (const text of splitBubbles(message.content ?? '')) {
      messages.push({ id: nextId(), role: 'assistant', text, at: Date.now() });
    }
  }
  return messages;
}

function autoScroll(): void {
  requestAnimationFrame(() => {
    const el = document.getElementById('message-scroll');
    if (el) el.scrollTop = el.scrollHeight;
  });
}

/** 「搜索中」过渡表情的延迟：快查询（get_time 之类）不切图，避免闪一下 */
const SEARCH_DELAY_MS = 200;

/**
 * 只有这些「查询 / 读取」类工具在等结果时切「搜索中」。
 *
 * 窗口、气泡、立绘、表情、换角色、读时间都是即时动作：工具几十毫秒就返回，
 * 切图只会在模型组织回复时挂着一张「搜索中」，看起来像卡住了。
 * 新增查询类工具时记得加到这里；不在表里的默认不切。
 */
const SEARCH_EMOTION_TOOLS = new Set([
  'get_weather',
  'get_news',
  'set_location',
  'start_expedition',
  'list_expeditions',
  'recall_diary',
]);

let searchTimer: ReturnType<typeof setTimeout> | undefined;

function clearSearchTimer(): void {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = undefined;
  }
}

/**
 * 过渡表情的收尾：把进「搜索中」之前的表情还回去。
 * 返回空对象表示"当前不是过渡状态"，调用方可以无脑展开。
 */
function afterSearch(
  state: Pick<AppState, 'emotion' | 'emotionBeforeTool' | 'personas' | 'activePersonaId'>,
): Partial<AppState> {
  const searchKey = systemEmotionKeyOf(activePersonaOf(state), 'search');
  if (!searchKey || state.emotion !== searchKey) return {};
  return { emotion: state.emotionBeforeTool ?? DEFAULT_EMOTION, emotionBeforeTool: undefined };
}

export const useAppStore = create<AppState>((set, get) => ({
  connected: false,
  connectionText: '连接中…',
  modules: [],
  personas: [],
  emotion: DEFAULT_EMOTION,
  emotionEpoch: 0,
  emotionChangedInTurn: false,
  messages: [],
  activity: [],
  toasts: [],
  pending: null,
  usage: { calls: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
  busy: false,
  switchingPersona: false,
  settingsVersion: 0,
  bubbleOpacity: 1,
  dialogueHeight: null,
  /* 与 styles.css `:root` 的默认值保持一致：100% = 原图、0 位移 */
  artZoom: 100,
  artX: 0,
  artY: 0,
  settingsOpen: false,
  settingsTarget: null,
  quitPhase: null,

  setConnected(connected, text) {
    set({ connected, connectionText: text ?? (connected ? '已连接' : '连接断开，重试中…') });
  },

  setQuitPhase(phase, text) {
    /*
     * 换「写日记中」的脸只走本地 state：不写 emotion-state.json，也不通知主进程，
     * 否则下次启动角色会保持着"写日记"的表情。
     * 「不写了」那档不换脸 —— 嘴上说今天不写、脸上还是"正在写"，很别扭。
     *
     * 不是每个角色都画了「写日记中」：没有就退到「搜索中」（低头翻东西，和"在写"
     * 最接近），再没有才保持当前表情。以前这里写死 diary，舞台查不到就落到立绘表
     * 第一张，会出现"台词在写日记、脸在微笑"的错位。
     */
    set((state) => {
      const persona =
        state.personas.find((item) => item.id === state.activePersonaId) ?? state.personas[0];
      const diaryKey = systemEmotionKeyOf(persona, 'diary');
      const searchKey = systemEmotionKeyOf(persona, 'search');
      const face = diaryKey ?? searchKey ?? state.emotion;
      return {
        quitPhase: phase,
        quitText: text,
        emotion: phase && phase !== 'skip' ? face : state.emotion,
      };
    });
  },

  setLlm(llm) {
    set({ llm });
  },

  setWelcome({ llm, modules, notice, history, personas, activePersonaId, emotionState }) {
    const messages = toUiMessages(history);
    set((state) => {
      const nextPersonas = personas && personas.length > 0 ? personas : state.personas;
      const nextActiveId =
        activePersonaId || state.activePersonaId || nextPersonas[0]?.id;
      const persona = nextPersonas.find((item) => item.id === nextActiveId) ?? nextPersonas[0];
      /*
       * 刷新/重连优先用后端恢复的表情：
       * 自然降温中的脸、手动钉住的脸都要接回来，不能一律回默认。
       * personaId 对不上（欢迎包发出后恰好切了人）就退回默认。
       */
      const restored =
        emotionState && emotionState.personaId === nextActiveId ? emotionState.emotion : undefined;
      return {
        llm: llm ?? state.llm,
        modules: modules ?? state.modules,
        notice: notice ?? state.notice,
        personas: nextPersonas,
        activePersonaId: nextActiveId,
        emotion: restored ?? persona?.defaultEmotion ?? state.emotion,
        emotionBeforeTool: undefined,
        /*
         * 空历史就是空：以前写成 `messages.length > 0 ? messages : state.messages`，
         * 换人/清空后重连拿到空历史时，旧角色的气泡会留在界面上。
         */
        messages,
      };
    });
    autoScroll();
  },

  setHistory(history) {
    set({ messages: toUiMessages(history), activity: [] });
    autoScroll();
  },

  setPersonas(personas, activeId) {
    set((state) => {
      const nextActiveId = activeId || state.activePersonaId || personas[0]?.id;
      const persona = personas.find((item) => item.id === nextActiveId) ?? personas[0];
      /*
       * 只有真的换了人才重置表情。
       * welcome 刚用 emotionState 把刷新前的脸接回来，紧接着 loadPersonas()
       * 会再走一次这里；如果无条件回默认，刚恢复的生气/钉住会被抹掉。
       */
      const changed = !state.activePersonaId || nextActiveId !== state.activePersonaId;
      return {
        personas,
        activePersonaId: nextActiveId,
        emotion: changed ? (persona?.defaultEmotion ?? state.emotion) : state.emotion,
      };
    });
  },

  setEmotion(emotion) {
    // 哪怕表情没变（连点同一个按钮）也 +1，让舞台重新抽一张变体
    set((state) => ({ emotion, emotionEpoch: state.emotionEpoch + 1 }));
  },

  setBubbleOpacity(opacity) {
    // 夹一次范围：菜单给的是 0–1，将来接滑条也不会把样式搞坏
    set({ bubbleOpacity: Math.min(1, Math.max(0, opacity)) });
  },

  setDialogueHeight(pixels) {
    /*
     * 这里只做"最小 60px"这道夹（约等于一个单行气泡）；上限依赖窗口尺寸，
     * 由 UI 层用 dialogueSize.ts 的 clampDialogueHeight() 算好再传进来。
     * 之所以不在 store 里算：store 也会在 Node 测试里被加载，那里没有 window。
     */
    set({ dialogueHeight: pixels === null ? null : Math.max(60, Math.round(pixels)) });
  },

  setArtZoom(percent) {
    set({ artZoom: Math.min(200, Math.max(50, Math.round(percent))) });
  },

  setArtX(pixels) {
    set({ artX: Math.min(600, Math.max(-600, Math.round(pixels))) });
  },

  setArtY(pixels) {
    set({ artY: Math.min(600, Math.max(-600, Math.round(pixels))) });
  },

  setSettingsOpen(open) {
    // 关闭时顺手清掉目标：下次从齿轮打开就该老老实实从顶部开始
    set(open ? { settingsOpen: true } : { settingsOpen: false, settingsTarget: null });
  },

  openSettingsAt(target) {
    set({ settingsOpen: true, settingsTarget: target ?? null });
  },

  setSettingsTarget(target) {
    set({ settingsTarget: target });
  },

  appendUser(text, image) {
    set((state) => ({
      messages: [
        ...state.messages,
        { id: nextId(), role: 'user', text, image, at: Date.now() },
      ],
      busy: true,
      emotionChangedInTurn: false,
    }));
    autoScroll();
  },

  clearMessages() {
    set({ messages: [], activity: [] });
  },

  pushToast(input) {
    const toast: Toast = { ...input, id: nextId() };
    set((state) => {
      /*
       * auto 档的设置修改合并成一条。
       *
       * 一次改多项、或连着调几次窗口/立绘时，后端会连发几条；逐条挤占会让前几条
       * 还没看清就被顶掉，撤销入口也跟着丢。合并后标题是「本次共修改 N 项」，
       * 点开逐条查看/撤销。只合并打了 settings-auto 组的胶囊——普通提示/警告仍各活各的。
       */
      if (input.group) {
        const index = state.toasts.findIndex((item) => item.group === input.group);
        if (index >= 0) {
          const base = state.toasts[index]!;
          const items = base.items
            ? [...base.items]
            : [{ id: nextId(), title: base.title, body: base.body, action: base.action }];
          items.push({ id: nextId(), title: input.title, body: input.body, action: input.action });
          const merged: Toast = {
            ...base,
            title: `本次共修改 ${items.length} 项`,
            body: undefined,
            action: undefined,
            ttlMs: input.ttlMs,
            items,
          };
          const toasts = [...state.toasts];
          toasts[index] = merged;
          return { toasts };
        }
      }
      return { toasts: [...state.toasts, toast].slice(-MAX_TOASTS) };
    });
  },

  pushError(title, detail) {
    set((state) => ({
      activity: [
        ...state.activity.slice(-19),
        { id: nextId(), kind: 'error', title, detail, at: Date.now() },
      ],
    }));
    get().pushToast({ level: 'alert', title, body: detail, ttlMs: 9000 });
  },

  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }));
  },

  removeToastItem(toastId, itemId) {
    set((state) => {
      const toasts: Toast[] = [];
      for (const toast of state.toasts) {
        if (toast.id !== toastId || !toast.items) {
          toasts.push(toast);
          continue;
        }
        const items = toast.items.filter((item) => item.id !== itemId);
        if (items.length === 0) continue;
        if (items.length === 1) {
          const only = items[0]!;
          toasts.push({
            ...toast,
            title: only.title,
            body: only.body,
            action: only.action,
            items: undefined,
          });
          continue;
        }
        toasts.push({ ...toast, title: `本次共修改 ${items.length} 项`, items });
      }
      return { toasts };
    });
  },

  setPending(pending) {
    set({ pending });
  },

  applyEvent(event) {
    // 退出流程开始后界面只认主进程的阶段推送：迟到的流式增量、表情回落都不能再改画面
    if (get().quitPhase) return;
    /*
     * 生成到一半时用户可能切换了人格：这时后端还在推**上一个角色**的增量。
     * 按 personaId 丢弃不属于当前角色的回复事件，避免"白雪讲到一半的话
     * 接着显示在雪见的对话框里"。
     */
    if (
      (event.type === 'assistant.delta' ||
        event.type === 'assistant.bubble' ||
        event.type === 'assistant.done' ||
        event.type === 'assistant.error') &&
      event.personaId &&
      event.personaId !== get().activePersonaId
    ) {
      return;
    }

    switch (event.type) {
      case 'user.message':
        // 自己发出去的消息已经本地回显，忽略服务端回放
        break;

      case 'assistant.delta': {
        // 模型开口了：如果此刻还在「搜索中」，说明查询已经结束，不需要过渡了
        clearSearchTimer();
        const { messages } = get();
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && last.streaming) {
          set({ messages: [...messages.slice(0, -1), { ...last, text: last.text + event.text }] });
        } else if (event.text.trim()) {
          set({
            messages: [
              ...messages,
              { id: nextId(), role: 'assistant', text: event.text, streaming: true, at: Date.now() },
            ],
          });
        }
        autoScroll();
        break;
      }

      case 'assistant.bubble': {
        /*
         * 一条说完了：把当前 streaming 气泡收尾。
         * 下一条 delta 到来时，上面的 delta 分支会发现「最后一条不是 streaming」，
         * 自动新建一条气泡；中间这段时间 busy 仍为 true，会显示「正在输入……」。
         */
        clearSearchTimer();
        const { messages } = get();
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && last.streaming) {
          set({
            messages: [
              ...messages.slice(0, -1),
              {
                ...last,
                text: event.text || last.text,
                streaming: false,
                emotion: event.emotion ?? last.emotion,
              },
            ],
          });
          autoScroll();
        }
        break;
      }

      case 'assistant.done': {
        clearSearchTimer();
        const state = get();
        const { messages } = state;
        const last = messages[messages.length - 1];
        /*
         * 模型这一轮没有换过脸（重复写了同一个表情）时，收尾补抽一次变体。
         * 换过脸的回合在 emotion.change 那一刻已经抽过，避免收尾又闪一下。
         */
        const emotionEpoch =
          event.emotion && !state.emotionChangedInTurn ? state.emotionEpoch + 1 : state.emotionEpoch;
        /*
         * 多气泡时 event.text 是整轮纯文本（给 TTS 用），不能拿来覆盖最后一条，
         * 否则会把已经分开的气泡又揉成一团。只取 lastText 收尾最后一条；
         * 老后端没有 lastText 时退回 text，保持原来的行为。
         * lastText 为空串表示「这一轮以分隔符结尾、没有未收尾的气泡」，不要追加。
         */
        const tail = event.lastText !== undefined ? event.lastText : event.text;
        if (last && last.role === 'assistant' && last.streaming) {
          set({
            ...afterSearch(get()),
            emotionEpoch,
            emotionChangedInTurn: false,
            messages: [
              ...messages.slice(0, -1),
              {
                ...last,
                text: tail || last.text,
                streaming: false,
                emotion: event.emotion,
              },
            ],
            busy: false,
          });
        } else if (tail) {
          set({
            ...afterSearch(get()),
            emotionEpoch,
            emotionChangedInTurn: false,
            messages: [
              ...messages,
              { id: nextId(), role: 'assistant', text: tail, emotion: event.emotion, at: Date.now() },
            ],
            busy: false,
          });
        } else {
          set({ ...afterSearch(get()), emotionEpoch, emotionChangedInTurn: false, busy: false });
        }
        autoScroll();
        break;
      }

      case 'assistant.error': {
        /*
         * 错误不进对话列表，改成红色胶囊 + 一条 activity 记录。
         * 理由（用户定的）：对话区只放"说过的话"，失败提示属于系统消息；
         * 但错误往往要人动手（查 Key、换图、等一会儿），所以胶囊给足 9 秒，
         * 同时写进「最近的提示」——错过了还能回看。
         */
        clearSearchTimer();
        set({ ...afterSearch(get()), busy: false });
        get().pushError(event.message);
        break;
      }

      case 'emotion.change': {
        const state = get();
        // 给非当前人格主动开口时也会发这个事件，别把脸切到别人身上
        if (event.personaId && state.activePersonaId && event.personaId !== state.activePersonaId) {
          break;
        }

        /*
         * 降温事件带 from：当前已经因为新回复/手动钉住/刷新而不在那一阶段时，
         * 迟到的 decay 直接丢掉，避免"刚笑又被翻回严肃"。
         * 工具过渡期间真实表情暂存在 emotionBeforeTool，要拿它来比。
         */
        const searchKey = systemEmotionKeyOf(activePersonaOf(state), 'search');
        const effective =
          searchKey && state.emotion === searchKey ? state.emotionBeforeTool : state.emotion;
        if (event.source === 'decay' && event.from && event.from !== effective) break;

        // 模型/工具自己给了表情：过渡结束，别再用之前存的那个覆盖它。
        // 模型每轮重新写一次表情标记也算一次「使用」，同一表情也重新抽变体。
        clearSearchTimer();
        const reroll = event.source === 'tag' || event.source === 'tool';
        set({
          emotion: event.emotion,
          emotionBeforeTool: undefined,
          ...(reroll
            ? { emotionEpoch: state.emotionEpoch + 1, emotionChangedInTurn: true }
            : {}),
        });
        break;
      }

      case 'persona.switching': {
        set({
          switchingPersona: event.switching,
          switchingTo: event.switching ? event.name : undefined,
        });
        break;
      }

      case 'persona.change': {
        clearSearchTimer();
        set((state) => {
          const exists = state.personas.some((item) => item.id === event.persona.id);
          const personas = exists
            ? state.personas.map((item) => (item.id === event.persona.id ? event.persona : item))
            : [...state.personas, event.persona];
          return {
            ...afterSearch(state),
            personas,
            activePersonaId: event.persona.id,
            emotion: event.persona.defaultEmotion,
            // 每个角色独立会话，换人后先清空，随后的历史由 ws 层拉取
            messages: [],
            activity: [],
            busy: false,
            switchingPersona: false,
            switchingTo: undefined,
            emotionChangedInTurn: false,
          };
        });
        break;
      }

      case 'tool.call': {
        /*
         * 只有查询/读取类工具（天气、资讯、远征记录、驻地解析、回忆）才切「搜索中」，
         * 且延迟 200ms：命中缓存的查询一眨眼就回来，立刻切图反而是一下闪烁。
         * 改窗口/气泡/立绘、换角色、读时间这些即时动作不切，否则模型组织回复的
         * 那几秒会一直挂着「搜索中」，看起来像卡住了。
         * 角色没声明（或缺图）就不切——雪见没有这张图，会照常站在那儿，
         * 那时候由「正在输入」气泡负责给反馈。
         */
        const state = get();
        const persona = activePersonaOf(state);
        const searchKey = systemEmotionKeyOf(persona, 'search');
        if (searchKey && SEARCH_EMOTION_TOOLS.has(event.name)) {
          clearSearchTimer();
          searchTimer = setTimeout(() => {
            searchTimer = undefined;
            const current = get();
            if (!current.busy) return;
            // 已经在过渡中就别把"上一个表情"存成「搜索中」自己
            if (current.emotion === searchKey) return;
            set({ emotion: searchKey, emotionBeforeTool: current.emotion });
          }, SEARCH_DELAY_MS);
        }
        set((state) => ({
          activity: [
            ...state.activity.slice(-19),
            {
              id: nextId(),
              kind: 'tool-call',
              title: `调用 ${event.name}`,
              detail: JSON.stringify(event.args ?? {}).slice(0, 160),
              at: event.at,
            },
          ],
        }));
        break;
      }

      case 'tool.result':
        set((state) => ({
          activity: [
            ...state.activity.slice(-19),
            {
              id: nextId(),
              kind: 'tool-result',
              title: `${event.name} ${event.ok ? '完成' : '失败'}`,
              detail: event.preview,
              ok: event.ok,
              at: event.at,
            },
          ],
        }));
        break;

      case 'module.notify':
        /*
         * 只写 activity（常驻可回看）并弹一条胶囊，**不再往 messages 里塞 notice**。
         * 原因见 Toast 的注释：夹在流式回复中间会把正文劈成两份。
         * 胶囊留 6 秒，比 app.toast 的默认 4 秒长一点：模块通知通常还带一句正文，
         * 需要多看一眼才能读完。
         */
        set((state) => ({
          activity: [
            ...state.activity.slice(-19),
            { id: nextId(), kind: 'notify', title: event.title, detail: event.body, at: event.at },
          ],
        }));
        get().pushToast({
          level: event.level,
          title: event.title,
          body: event.body,
          ttlMs: 6000,
        });
        break;

      case 'app.ui': {
        /*
         * 角色改了窗口/立绘：渲染进程负责气泡与立绘，窗口大小由桌面主进程处理
         * （这里即使收到 windowSize 也不碰——浏览器本来就没有窗口可改）。
         */
        const state = get();
        if (typeof event.bubbleOpacity === 'number') state.setBubbleOpacity(event.bubbleOpacity);
        if (typeof event.artZoom === 'number') state.setArtZoom(event.artZoom);
        if (typeof event.artX === 'number') state.setArtX(event.artX);
        // 事件里的 artY 是屏幕上的最终位移，存的是手动基准，要先扣掉大小联动量
        if (typeof event.artY === 'number') {
          state.setArtY(event.artY - artFocusOffset(get().artZoom));
        }
        break;
      }

      case 'app.toast':
        // 文案是后端给的客观事实（「驻地 北京 → 杭州」），前端不做任何改写
        get().pushToast({
          level: event.level,
          title: event.title,
          body: event.body,
          ttlMs: event.ttlMs ?? 4000,
          action: event.action,
          ...(event.group ? { group: event.group } : {}),
        });
        break;

      case 'settings.pending':
        // 新提案直接顶掉旧的：后端不会同时维持两张（换档时旧的会先 superseded）
        set({ pending: event.proposal });
        break;

      case 'settings.resolved':
        /*
         * 按 id 比对再关：多端同步时别的端可能先批了，但也不能因为一条别的
         * 提案的结局就把当前这张卡关掉。
         */
        if (get().pending?.id !== event.id) break;
        // 批准/拒绝都重拉一次设置：驻地、远征状态可能已经变了（§6）
        set({ pending: null, settingsVersion: get().settingsVersion + 1 });
        break;

      case 'llm.usage':
        set((state) => ({
          usage: {
            calls: state.usage.calls + 1,
            promptTokens: state.usage.promptTokens + (event.usage.promptTokens ?? 0),
            completionTokens: state.usage.completionTokens + (event.usage.completionTokens ?? 0),
            cacheHitTokens: state.usage.cacheHitTokens + (event.usage.cacheHitTokens ?? 0),
            cacheMissTokens: state.usage.cacheMissTokens + (event.usage.cacheMissTokens ?? 0),
          },
        }));
        break;

      case 'memory.updated':
        set((state) => ({
          activity: [
            ...state.activity.slice(-19),
            {
              id: nextId(),
              kind: 'notify',
              title: event.summary ?? '记忆已更新',
              detail: `人格 ${event.personaId}`,
              at: event.at,
            },
          ],
        }));
        break;

      default:
        break;
    }
  },
}));

/** 便捷取值：当前人格 */
export function currentPersona(): PersonaView | undefined {
  return activePersonaOf(useAppStore.getState());
}
