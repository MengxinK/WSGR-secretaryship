/**
 * UI 调试台的场景定义（仅开发模式）。
 *
 * 场景 = 一份"直接摆进 store 的状态"。所以它不需要后端、不需要模型、也不会写任何文件；
 * 所有事件都是假的，只是为了让真实组件在真实布局下呈现出来。
 *
 * 之所以一次只演一个：整套 UI 共用一个 zustand store，平铺多个场景会互相污染，
 * 而且大量样式依赖 `.app` 容器和 vh/vw（立绘、抽屉都是），拆开渲染必然失真。
 */
import { DEFAULT_EMOTION, type SettingsProposalView } from '@secretaryship/shared';
import { useAppStore, type Toast } from '../store';

export type SceneId =
  | 'empty'
  | 'streaming'
  | 'typing'
  | 'tool-wait'
  | 'error'
  | 'proposal'
  | 'toasts'
  | 'settings'
  | 'dialogue-tall'
  | 'dialogue-long';

export interface Scene {
  id: SceneId;
  /** 左侧列表里的名字 */
  label: string;
  /** 这一屏到底要看什么（显示在预览下方） */
  hint: string;
  apply(): void;
}

/** 固定的假时间戳：让截图逐次一致，diff 时才看得出真正的变化 */
const AT = 1794578450000;

/**
 * 每一场都从同一份干净状态开始。
 *
 * 必须显式把数组/对象字段重置成空，而不是只写要改的那几个 —— 否则从「有消息」的
 * 场景切到「空态」，上一场的对话会留在屏幕上，验收结论就错了。
 */
const BASE = {
  connected: true,
  connectionText: '已连接',
  messages: [],
  activity: [],
  toasts: [],
  pending: null,
  busy: false,
  emotion: DEFAULT_EMOTION as string,
  emotionBeforeTool: undefined as string | undefined,
  settingsOpen: false,
  /** null = 自动（内容驱动）；数字 = 固定高度 */
  dialogueHeight: null as number | null,
  usage: { calls: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
};

function seed(extra: Record<string, unknown> = {}): void {
  useAppStore.setState({ ...BASE, ...extra });
}

const PROPOSAL: SettingsProposalView = {
  id: 'pg-proposal-1',
  createdAt: AT,
  expiresAt: AT + 30_000,
  origin: 'model',
  tool: 'set_location',
  key: 'location',
  label: '驻地',
  diff: [{ label: '驻地', from: '北京', to: '杭州（浙江省）' }],
  sideEffects: ['只影响天气查询与提示词里的一行，其它设置不变'],
  reason: '提督说他这周搬去杭州了',
  approveLabel: '允许',
  denyLabel: '拒绝',
};

/** ttl 设得很大：调试台里胶囊不该在你看清楚之前自己消失（截图也才稳定） */
const KEEP = 24 * 60 * 60 * 1000;

const TOASTS: Toast[] = [
  {
    id: 'pg-toast-1',
    level: 'info',
    title: '驻地 北京 → 杭州',
    ttlMs: KEEP,
    action: { kind: 'undo', id: 'pg-audit-1', label: '撤销' },
  },
  {
    id: 'pg-toast-2',
    level: 'warn',
    title: '天气接口连不上，等会儿再试',
    body: '已改用备用天气源。',
    ttlMs: KEEP,
  },
  {
    id: 'pg-toast-3',
    level: 'info',
    title: '按 IP 猜你在西安',
    body: '不对的话，跟角色说一句「我住在上海」就行。',
    ttlMs: KEEP,
  },
];

export const SCENES: Scene[] = [
  {
    id: 'empty',
    label: '空态',
    hint: '空态引导语现在放在输入框的占位符里（「试试「现在几点了」」），气泡区保持干净。',
    apply: () => seed(),
  },
  {
    id: 'streaming',
    label: '流式中',
    hint: '正文末尾的闪烁光标；此时发送按钮显示「…」不可点，按 Enter 会弹「还在回复中」。',
    apply: () =>
      seed({
        busy: true,
        messages: [
          { id: 'pg-u1', role: 'user', text: '白雪，今天天气怎么样？', at: AT },
          {
            id: 'pg-a1',
            role: 'assistant',
            text: '我看看……今天西安是晴，气温 9 度，',
            streaming: true,
            at: AT + 1,
          },
        ],
      }),
  },
  {
    id: 'typing',
    label: '正在输入',
    hint: '消息已发出、模型还没吐第一个字时的占位气泡（它不进 messages，真回复出现即消失）。',
    apply: () =>
      seed({
        busy: true,
        messages: [{ id: 'pg-u2', role: 'user', text: '白雪，今天有什么新闻？', at: AT }],
      }),
  },
  {
    id: 'tool-wait',
    label: '工具等待',
    hint: '工具调用超过 200ms：立绘切到「搜索中」，同一时刻「正在输入」气泡还在。',
    apply: () =>
      seed({
        busy: true,
        emotion: 'search',
        emotionBeforeTool: 'smile',
        messages: [{ id: 'pg-u3', role: 'user', text: '白雪，帮我看下现在几点', at: AT }],
      }),
  },
  {
    id: 'error',
    label: '错误胶囊',
    hint: '错误不再进对话区：红色胶囊（9 秒）+ 设置抽屉「最近的提示」里可回看。',
    apply: () =>
      seed({
        toasts: [
          {
            id: 'pg-error-toast',
            level: 'alert',
            title: '出错了：接口返回 401，请检查设置里的 API Key',
            ttlMs: KEEP,
          },
        ],
        activity: [
          {
            id: 'pg-error-activity',
            kind: 'error',
            title: '出错了：接口返回 401，请检查设置里的 API Key',
            at: AT,
          },
        ],
        messages: [{ id: 'pg-u4', role: 'user', text: '白雪，你好呀', at: AT }],
      }),
  },
  {
    id: 'proposal',
    label: '审批卡',
    hint: '盖住输入行的确认卡：改什么 / 旧→新 / 为什么 / 副作用。Esc = 拒绝，不绑 Enter = 允许。',
    apply: () =>
      seed({
        pending: PROPOSAL,
        messages: [
          { id: 'pg-u5', role: 'user', text: '白雪，我这周搬去杭州了', at: AT },
          { id: 'pg-a2', role: 'assistant', text: '诶，搬家啦？那我记一下……', at: AT + 1 },
        ],
      }),
  },
  {
    id: 'toasts',
    label: '胶囊提示',
    hint: '顶部只放"看看就好"的提示/警告；带「撤销」的那颗单独贴在输入框上方（要手点），顺便看它和最后一条气泡会不会叠。',
    apply: () =>
      seed({
        toasts: TOASTS,
        messages: [
          { id: 'pg-u6', role: 'user', text: '我搬到杭州了', at: AT },
          {
            id: 'pg-a3',
            role: 'assistant',
            text: '好，那我把驻地改成杭州，天气也会跟着换。',
            emotion: 'smile',
            at: AT + 1,
          },
        ],
      }),
  },
  {
    id: 'settings',
    label: '设置抽屉',
    hint: '整屉各小节 + 顶部标签跳转：连接 / 记忆 / 游戏 / 角色（人格 → 能改什么 → 驻地）/ 外观 / 其他；手动滚动时当前标签会跟着亮。',
    apply: () => seed({ settingsOpen: true }),
  },
  {
    id: 'dialogue-tall',
    label: '对话区加高',
    hint: '手动拖过抓手之后的效果：框高固定（360px）、内容底部对齐 —— 内容少时空位留在顶部，不会吊在半空。',
    apply: () =>
      seed({
        dialogueHeight: 360,
        messages: [
          { id: 'pg-u7', role: 'user', text: '白雪，明天天气怎么样？', at: AT },
          {
            id: 'pg-a4',
            role: 'assistant',
            text: '明天多云转晴，最高 16 度、最低 6 度，风不大，适合出门。',
            emotion: 'smile',
            at: AT + 1,
          },
        ],
      }),
  },
  {
    id: 'dialogue-long',
    label: '多消息（溢出）',
    hint: '消息多到溢出、并且滚到了底部：顶部淡出、最新消息贴底都在这张图里。',
    apply: () => {
      seed({
        messages: [
          { id: 'pg-l1', role: 'user', text: '白雪，在吗？', at: AT },
          { id: 'pg-l2', role: 'assistant', text: '在的，提督。今天也请多指教。', emotion: 'smile', at: AT + 1 },
          { id: 'pg-l3', role: 'user', text: '今天西安天气怎么样？', at: AT + 2 },
          { id: 'pg-l4', role: 'assistant', text: '晴，9 度，早晚凉，出门记得加件外套。', emotion: 'smile', at: AT + 3 },
          { id: 'pg-l5', role: 'user', text: '那明天呢？', at: AT + 4 },
          { id: 'pg-l6', role: 'assistant', text: '明天多云转晴，16 到 6 度，风不大。', emotion: 'smile', at: AT + 5 },
          { id: 'pg-l7', role: 'user', text: '帮我记一下周末要出门。', at: AT + 6 },
          { id: 'pg-l8', role: 'assistant', text: '好，记下了。周末出门记得看天气预报。', emotion: 'smile', at: AT + 7 },
        ],
      });
      // 场景里没有"新消息自动贴底"那条链路，这里手动滚到底：
      // 否则基线图总是停在最顶部，看不到顶部淡出
      requestAnimationFrame(() => {
        const el = document.getElementById('message-scroll');
        if (el) el.scrollTop = el.scrollHeight;
      });
    },
  },
];

export const DEFAULT_SCENE: SceneId = 'streaming';

export function isSceneId(value: string | null): value is SceneId {
  return Boolean(value) && SCENES.some((scene) => scene.id === value);
}
