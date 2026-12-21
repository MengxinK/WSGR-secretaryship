import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
  shell,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron';
import { EMOTIONS, EMOTION_LABELS, isLocalEndpoint, type Emotion } from '@secretaryship/shared';
import { bootApp, type BootedApp } from '@secretaryship/preset';

const isDev = process.env.SECRETARYSHIP_DEV === '1';
const DEV_URL = process.env.SECRETARYSHIP_DEV_URL ?? 'http://127.0.0.1:5273';

/**
 * 第一道防线：确认真的跑在 Electron 主进程里。
 *
 * 如果环境里带了 ELECTRON_RUN_AS_NODE=1，Electron 会退化成纯 Node，
 * `app` 就是 undefined —— 后面任何一次 app.xxx 都会抛出难以理解的
 * “Cannot read properties of undefined”，而且窗口/托盘全都不会出现。
 * 这里直接给出人话提示（scripts/launch.mjs 会自动剥掉那个变量）。
 */
if (!app || typeof app.requestSingleInstanceLock !== 'function') {
  console.error(
    [
      '',
      '❌ 你的秘书舰启动失败：当前是以「纯 Node 模式」在跑 Electron（环境变量 ELECTRON_RUN_AS_NODE 被设置了）。',
      '   这样 Electron 不会提供 app / BrowserWindow 等接口，窗口也就不会出现。',
      '',
      '   请改用下面任一方式启动：',
      '     npm run desktop          （推荐，会自动忽略该变量）',
      '     node apps/desktop/scripts/launch.mjs',
      '',
      '   若想手动启动，请先在终端执行：set ELECTRON_RUN_AS_NODE=  （cmd）',
      '                                或  $env:ELECTRON_RUN_AS_NODE=$null  （PowerShell）',
      '',
    ].join('\n'),
  );
  process.exit(1);
}

/**
 * 第二道防线：默认关掉硬件加速。
 *
 * 在某些受限制的会话里（比如宿主程序以管理员身份启动、或跑在受限令牌下），
 * Chromium 的 GPU 进程会启动失败并直接 FATAL 退出：
 *   ERROR:gpu_process_host.cc  GPU process launch failed: error_code=18
 *   FATAL:gpu_data_manager_impl_private.cc  GPU process isn't usable. Goodbye.
 * 桌宠只是「透明窗口 + 贴图片」，软件渲染完全够用。
 * 真想要硬件加速就设 SECRETARYSHIP_GPU=1。
 */
if (process.env.SECRETARYSHIP_GPU !== '1') {
  app.disableHardwareAcceleration();
}

/*
 * 托盘图标关联：Windows 通知区域和气泡通知都依赖 AppUserModelID。
 * 未打包的 Electron（直接跑 electron.exe）默认没有这个名字，托盘图标
 * 可能注册不上或出现在异常分组里。显式给一个稳定 ID 能显著提高注册成功率。
 * 必须在 app ready 之前设置。
 *
 * 开发态用产品名而不是 com.SecretaryShip.desktop：没有安装包创建的
 * 开始菜单快捷方式时，Windows 会把 AUMID 原样显示在通知标题上（就是截图里的
 * com.SecretaryShip.desktop）。打包版有快捷方式，继续用稳定的反向域名 ID。
 */
const APP_USER_MODEL_ID = app.isPackaged ? 'com.SecretaryShip.desktop' : '你的秘书舰';
app.setAppUserModelId(APP_USER_MODEL_ID);

/* ------------------------------ 常量 ------------------------------ */

/** 桌宠窗口尺寸档位（逻辑像素）。窗口不可手动缩放，只通过这些档位调整。 */
const SIZE_PRESETS = {
  small: { width: 360, height: 620, label: '小' },
  medium: { width: 480, height: 820, label: '中' },
  large: { width: 660, height: 1060, label: '大' },
} as const;

type SizeName = keyof typeof SIZE_PRESETS;
const SIZE_NAMES = Object.keys(SIZE_PRESETS) as SizeName[];

/**
 * 气泡底色不透明度档位。
 *
 * 为什么是档位而不是滑条：这里的菜单是 Electron 原生 `Menu`，
 * 它只有普通项/勾选项/单选项，**没有滑条控件**。
 * 真要滑条得在设置面板里自己画一个 `<input type="range">`（后续可加）。
 */
const BUBBLE_OPACITY_PRESETS = [
  { label: '100%', value: 1 },
  { label: '85%', value: 0.85 },
  { label: '70%', value: 0.7 },
  { label: '50%', value: 0.5 },
  { label: '30%', value: 0.3 },
] as const;

const BUBBLE_OPACITY_DEFAULT = 1;

const rootDir = path.resolve(__dirname, '..', '..', '..');
const logFile = path.join(rootDir, 'data', 'logs', 'desktop.log');
/**
 * 「我正在退出」标记：启动脚本（scripts/wait-previous.mjs）看到它就会等这个进程退干净再启动。
 * 快速「关掉马上再启动」会撞上 Electron 的单实例锁与后端写锁，表现是一点反应都没有。
 */
const quittingMarker = path.join(rootDir, 'data', 'backend.quitting');
/**
 * 「这次真的起来了」的凭据（pid + 时间）。
 *
 * 启动脚本靠它区分"启动失败"和"跑起来之后被结束"：Windows 上任务管理器结束进程
 * 同样是 exit code 1，只看退出码会把用户手动结束当成崩溃，又拉起一个新窗口。
 */
const readyMarker = path.join(rootDir, 'data', 'backend.ready');
const windowStateFile = path.join(rootDir, 'data', 'pet-window.json');

/**
 * 全局快捷键（机器级设置，存在 data/pet-shortcuts.json）。
 *
 * 空字符串 = 禁用。只允许 Ctrl / Alt / Shift + 一个普通键：
 * 单按 Shift 的组合没有意义，Win 组合又归系统管，一律不接受。
 */
const SHORTCUT_ACTIONS = ['toggleVisible', 'togglePassthrough'] as const;
type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number];
type ShortcutBindings = Record<ShortcutAction, string>;

const SHORTCUT_LABELS: Record<ShortcutAction, string> = {
  toggleVisible: '显示/隐藏窗口',
  togglePassthrough: '鼠标穿透',
};

const DEFAULT_SHORTCUTS: ShortcutBindings = {
  toggleVisible: 'Control+Alt+H',
  togglePassthrough: 'Control+Alt+P',
};

const shortcutsFile = path.join(rootDir, 'data', 'pet-shortcuts.json');

/** Electron accelerator 的键名部分（不含 Esc：Esc 在录制界面里用来取消） */
const SHORTCUT_KEY_PATTERN =
  /^(F(?:[1-9]|1\d|2[0-4])|[A-Z0-9]|Space|Tab|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Backspace)$/i;
const SHORTCUT_MODIFIERS = new Set(['control', 'ctrl', 'alt', 'shift']);

function isValidAccelerator(value: string): boolean {
  const parts = value
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return false;
  const key = parts[parts.length - 1] ?? '';
  if (!SHORTCUT_KEY_PATTERN.test(key)) return false;
  const modifiers = parts.slice(0, -1).map((part) => part.toLowerCase());
  if (!modifiers.every((modifier) => SHORTCUT_MODIFIERS.has(modifier))) return false;
  return modifiers.some((modifier) => modifier !== 'shift');
}

/** 给提示文案用的写法：Control+Alt+H → Ctrl+Alt+H */
function formatAccelerator(accelerator: string): string {
  return accelerator
    .split('+')
    .map((part) => (part === 'Control' ? 'Ctrl' : part))
    .join('+');
}

/** 菜单里显示的快捷键；用户禁用后不显示 */
function shortcutAccelerator(action: ShortcutAction): string | undefined {
  return shortcuts[action] || undefined;
}

/**
 * 第三道防线：把 Electron 的缓存/首选项目录放进项目里。
 *
 * 默认位置是 `%APPDATA%\你的秘书舰\desktop`，它一旦出问题（实测遇到过
 * 「Lock file can not be created! Error code: 5」——单实例锁建不出来），
 * 应用会**一启动就无声退出**，日志里什么都没有，极难排查。
 * 放到 data/electron 之后：出问题删掉这个目录就能恢复出厂，而且整个项目自包含。
 * 必须在 app ready 之前设置。
 */
const userDataDir = path.join(rootDir, 'data', 'electron');
try {
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
} catch (err) {
  logToFile('WARN', `无法把用户数据目录切到 ${userDataDir}，继续用默认位置`, err);
}

let booted: BootedApp | undefined;
let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let clickThrough = false;
let alwaysOnTop = true;
let windowSize: SizeName = 'medium';
/** 气泡底色不透明度（0–1），右键菜单/托盘菜单可调，跟着窗口尺寸一起存在 data/pet-window.json */
let bubbleOpacity = BUBBLE_OPACITY_DEFAULT;
/** 当前生效的全局快捷键（空字符串 = 禁用） */
let shortcuts: ShortcutBindings = { ...DEFAULT_SHORTCUTS };
/** 设置面板正在录制按键：期间先注销全局快捷键，避免按到旧组合时窗口先被隐藏/穿透 */
let shortcutsPaused = false;
let lastEmotion: Emotion = 'smile';
/** 主进程缓存的人格清单，供托盘/右键菜单用 */
let personaCache: Array<{
  id: string;
  name: string;
  /** 这个角色可用的表情（每个角色可以不同） */
  emotions: Array<{ key: string; label: string }>;
}> = [];
let activePersonaId = '';
/** 是否正在退出：退出过程中不再理渲染进程的请求（后端已经在关了） */
let quitting = false;
/** 正在跑的退出整理；「强制退出」与系统关机都用它中断 */
let quitAbort: AbortController | null = null;
/** 设置气泡已经出现过（决定成功后要不要说「写好了。」） */
let quitBubbleShown = false;
/** 渲染进程回报"这一帧已经画完"时调用；等不到就靠超时兜底 */
let quitPaintAck: (() => void) | null = null;
/** 系统正在关机/注销：跳过一切整理，立刻退出 */
let systemShutdown = false;

/* ------------------------- 日志与错误兜底 ------------------------- */

/** Electron 主进程在 Windows 上没有控制台，日志必须落盘才能排查 */
function logToFile(level: string, ...args: unknown[]): void {
  const line = `[${new Date().toISOString()}] ${level} ${args
    .map((arg) =>
      arg instanceof Error ? `${arg.message}\n${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg),
    )
    .join(' ')}\n`;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    /* 日志写不进去也不能影响运行 */
  }
}

/**
 * 兜底报错。
 *
 * 注意：这里必须是「尽力而为」—— 之前直接调用 dialog.showErrorBox，
 * 结果它自身抛错（例如 app/dialog 不可用时）就把**原始错误**整个盖掉了，
 * 只留下一句看不懂的 TypeError。所以每一步都要单独兜住，并保证原始错误先落盘。
 */
function reportFatal(kind: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  logToFile('FATAL', kind, err);
  try {
    console.error(`❌ ${kind}: ${message}\n详细信息见：${logFile}`);
  } catch {
    /* 没有控制台就算了 */
  }
  try {
    dialog?.showErrorBox?.('你的秘书舰启动失败', `${message}\n\n详细信息见：${logFile}`);
  } catch {
    /* 弹窗失败也必须继续往下走 */
  }
  try {
    app?.exit?.(1);
  } catch {
    process.exit(1);
  }
}

process.on('uncaughtException', (err) => reportFatal('uncaughtException', err));

/*
 * 未捕获的 Promise 拒绝：只记日志，**不退出**。
 *
 * 以前它和 uncaughtException 一样走 reportFatal（弹「启动失败」+ app.exit(1)），
 * 于是一次写盘失败、一次 loadURL 失败这类小错，就能把正在跑的桌宠整个打死。
 * uncaughtException 仍然退出 —— 那之后进程状态已经不可信。
 */
process.on('unhandledRejection', (reason) => {
  logToFile('ERROR', 'unhandledRejection（不退出）', reason);
  try {
    console.error('⚠️ 未捕获的 Promise 拒绝：' + (reason instanceof Error ? reason.message : String(reason)));
  } catch {
    /* 没有控制台就算了 */
  }
});

/* ------------------------------- 应用图标 ------------------------------- */

/** 内置兜底图标：蓝色圆点（找不到 图标.png 时用） */
function makeIcon(size = 32, color: [number, number, number] = [92, 156, 255]): NativeImage {
  const buffer = Buffer.alloc(size * size * 4);
  const radius = size / 2 - 1;
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - center, y - center);
      const offset = (y * size + x) * 4;
      const alpha = dist <= radius ? 255 : dist <= radius + 1 ? 120 : 0;
      // createFromBitmap 期望 BGRA
      buffer[offset] = color[2];
      buffer[offset + 1] = color[1];
      buffer[offset + 2] = color[0];
      buffer[offset + 3] = alpha;
    }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size });
}

/** 用户放在项目根目录的自定义程序图标 */
const appIconPath = path.join(rootDir, '图标.png');

/** 裁掉图标四周的透明留白，让主体尽量填满（托盘图标只有 16px，留白多会显得很小） */
function cropToContent(icon: NativeImage): NativeImage {
  try {
    const { width, height } = icon.getSize();
    if (!width || !height) return icon;
    // Windows 上 toBitmap() 返回 BGRA，第 4 个字节是 alpha
    const bitmap = icon.toBitmap();
    if (!bitmap || bitmap.length < width * height * 4) return icon;

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if ((bitmap[(y * width + x) * 4 + 3] ?? 0) > 8) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return icon; // 全透明，用原图

    // 以主体为中心取一个正方形（保持比例不变形），并夹在图片范围内
    const side = Math.max(maxX - minX + 1, maxY - minY + 1);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const s = Math.min(side, width, height);
    const x = Math.max(0, Math.min(Math.round(cx - s / 2), width - s));
    const y = Math.max(0, Math.min(Math.round(cy - s / 2), height - s));

    const cropped = icon.crop({ x, y, width: s, height: s });
    return cropped.isEmpty() ? icon : cropped;
  } catch (err) {
    logToFile('WARN', '裁切图标透明留白失败，用原图', err);
    return icon;
  }
}

/** 优先读用户提供的 图标.png（原图，用于窗口/任务栏图标）；读不到就回退到内置蓝色圆点 */
function loadAppIcon(): NativeImage {
  try {
    const icon = nativeImage.createFromPath(appIconPath);
    if (!icon.isEmpty()) return icon;
  } catch (err) {
    logToFile('WARN', `读取图标失败：${appIconPath}`, err);
  }
  logToFile('WARN', `未能在 ${appIconPath} 找到有效图标，回退到内置蓝色圆点`);
  return makeIcon(32);
}

/* --------------------- 窗口外观持久化（尺寸 / 气泡） --------------------- */

/** 读 data/pet-window.json：字段都可能缺（老版本只存 size），缺了就用默认值 */
function readWindowPrefs(): { size?: unknown; bubbleOpacity?: unknown } {
  try {
    return JSON.parse(fs.readFileSync(windowStateFile, 'utf8')) as {
      size?: unknown;
      bubbleOpacity?: unknown;
    };
  } catch {
    /* 首次运行没有这个文件 */
    return {};
  }
}

function loadWindowSize(): SizeName {
  const parsed = readWindowPrefs();
  if (typeof parsed.size === 'string' && SIZE_NAMES.includes(parsed.size as SizeName)) {
    return parsed.size as SizeName;
  }
  return 'medium';
}

function loadBubbleOpacity(): number {
  const parsed = readWindowPrefs();
  const value = parsed.bubbleOpacity;
  // 认任何 0–1 之间的数：界面上可能把透明度调成多少档，主进程不该限制死
  if (typeof value === 'number' && Number.isFinite(value)) return Math.min(1, Math.max(0, value));
  return BUBBLE_OPACITY_DEFAULT;
}

/** 写回时两个字段一起写 —— 分开写会互相覆盖（各写各的会让另一个丢） */
function saveWindowPrefs(): void {
  try {
    fs.mkdirSync(path.dirname(windowStateFile), { recursive: true });
    fs.writeFileSync(windowStateFile, JSON.stringify({ size: windowSize, bubbleOpacity }, null, 2), 'utf8');
  } catch (err) {
    logToFile('WARN', '窗口外观设置保存失败', err);
  }
}

/* ---------------------------- 全局快捷键设置 ---------------------------- */

/** 读 data/pet-shortcuts.json：缺字段 / 值非法时回退默认值，空字符串表示用户主动禁用 */
function loadShortcuts(): ShortcutBindings {
  const next: ShortcutBindings = { ...DEFAULT_SHORTCUTS };
  try {
    const parsed = JSON.parse(fs.readFileSync(shortcutsFile, 'utf8')) as {
      bindings?: Record<string, unknown>;
    };
    const bindings = parsed.bindings;
    if (bindings && typeof bindings === 'object') {
      for (const action of SHORTCUT_ACTIONS) {
        const value = bindings[action];
        if (value === '') {
          next[action] = '';
        } else if (typeof value === 'string' && isValidAccelerator(value.trim())) {
          next[action] = value.trim();
        }
      }
    }
  } catch {
    /* 首次运行没有这个文件 */
  }
  return next;
}

function saveShortcuts(): void {
  try {
    fs.mkdirSync(path.dirname(shortcutsFile), { recursive: true });
    fs.writeFileSync(shortcutsFile, JSON.stringify({ version: 1, bindings: shortcuts }, null, 2), 'utf8');
  } catch (err) {
    logToFile('WARN', '快捷键设置保存失败', err);
  }
}

/** 设置面板要显示的内容：当前值、默认值、以及每个键此刻是否真的注册成功 */
function shortcutState() {
  const registered = {} as Record<ShortcutAction, boolean>;
  for (const action of SHORTCUT_ACTIONS) {
    registered[action] = Boolean(shortcuts[action]) && globalShortcut.isRegistered(shortcuts[action]);
  }
  return {
    bindings: { ...shortcuts },
    defaults: { ...DEFAULT_SHORTCUTS },
    registered,
  };
}

/* ------------------------------- 后端启动 ------------------------------- */

function isPortInUse(err: unknown): boolean {
  return (err as { code?: string } | undefined)?.code === 'EADDRINUSE';
}

/** 用与后端完全相同的 host 探一遍端口，避免 IPv4/IPv6 双栈差异误判 */
function probePort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, host);
  });
}

const PORT_RANGE = { from: 8787, to: 8799 };

async function startBackend(): Promise<BootedApp> {
  let lastError: unknown;

  for (let port = PORT_RANGE.from; port <= PORT_RANGE.to; port += 1) {
    const free = await probePort(port, process.env.HOST ?? '127.0.0.1');
    if (!free) {
      logToFile('WARN', `端口 ${port} 已被占用，试下一个`);
      continue;
    }
    try {
      return await bootApp({ port, rootDir, desktop: true });
    } catch (err) {
      lastError = err;
      if (!isPortInUse(err)) throw err;
      logToFile('WARN', `端口 ${port} 启动时被抢占，试下一个`);
    }
  }

  throw new Error(`端口 ${PORT_RANGE.from}-${PORT_RANGE.to} 全部被占用：${String(lastError ?? '')}`);
}

/**
 * 启动后端，但先给"上一个实例还在退出"一点耐心。
 *
 * 单写者锁会把并发写 data/ 的第二个进程挡掉；而正常退出要走"写日记"（一次模型调用），
 * 可能拖几秒。用户点完退出马上又点启动时，正好撞在这几秒里——表现为"点了没反应"。
 * 这里等最多 8 秒，锁一放就继续；真正的双开仍会被锁挡住。
 */
async function startBackendWaitingForLock(): Promise<BootedApp> {
  const deadline = Date.now() + 8000;
  for (;;) {
    try {
      return await startBackend();
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code;
      if (code !== 'INSTANCE_LOCKED' || Date.now() > deadline) throw err;
      logToFile('INFO', '上一个实例还在退出（数据目录被占用），1 秒后重试');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/* -------------------------------- 窗口 -------------------------------- */

function currentSize(): { width: number; height: number } {
  const preset = SIZE_PRESETS[windowSize];
  return { width: preset.width, height: preset.height };
}

function createWindow(url: string): void {
  const { workArea } = screen.getPrimaryDisplay();
  const { width, height } = currentSize();

  win = new BrowserWindow({
    width,
    height,
    x: Math.max(workArea.x, workArea.x + workArea.width - width - 24),
    y: Math.max(workArea.y, workArea.y + workArea.height - height - 12),
    transparent: true,
    frame: false,
    /*
     * 窗口尺寸只能由主进程按档位写，用户不能手动拉伸。
     *
     * 两个关键点（125% 下实测出来的）：
     *  1. `useContentSize: true`：档位尺寸指的是**内容区**（用户看到的网页区域），
     *     不是带不可见边框的外框。125% 下外框会比内容多 1~3px，用 `setBounds`
     *     写外框时内容会跟着抖；统一改用 `setContentBounds` 写内容区。
     *  2. `resizable: false`：避免 Windows 在窗口四周留系统 resize 热区，
     *     否则从边缘按下拖动会变成「系统缩放」，看起来就是窗口被拉大。
     */
    useContentSize: true,
    resizable: false,
    maximizable: false,
    minimizable: true,
    fullscreenable: false,
    hasShadow: false,
    /*
     * 不进 Alt+Tab / 任务栏（工具窗口）。
     *
     * Win11 24H2 的 explorer 会把「透明 + 置顶 + 无边框」的 Chromium 窗口重复登记进
     * Alt+Tab：同一个窗口显示 2~4 条，Win+Tab 里却只有 1 条，点进去也切不过去。
     * 用裸 Electron 复刻同样的窗口参数（不跑本项目任何逻辑）也能复现，属于系统侧的已知问题。
     * 实测 skipTaskbar: true 后窗口完全不进 Alt+Tab，幽灵条目无从产生。
     *
     * 需要任务栏入口时（点「—」最小化）临时 setSkipTaskbar(false)，还原后立刻退出，见 pet:minimize。
     */
    skipTaskbar: true,
    backgroundColor: '#00000000',
    show: false,
    icon: loadAppIcon(),
    title: '你的秘书舰',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(alwaysOnTop, 'screen-saver');
  // 创建时 Windows 可能按外框算，内容区会多出 1~3px；在显示前按档位归位一次，
  // 避免第一次拖动时窗口在 623/620 之间跳一下。
  win.once('ready-to-show', () => {
    if (!win) return;
    const target = currentSize();
    win.setContentSize(target.width, target.height);
    win.show();
  });

  // 诊断用：只有在「与档位明显不符」时才值得记一笔，
  // 1~2px 的抖动是 DPI 换算的正常现象（已由 stopDrag 纠正），记下来只会刷屏。
  win.on('resize', () => {
    if (!win) return;
    const target = currentSize();
    const [width = 0, height = 0] = win.getContentSize();
    if (Math.abs(width - target.width) <= 2 && Math.abs(height - target.height) <= 2) return;
    logToFile('WARN', `内容尺寸异常变化 → ${width}x${height}（档位应为 ${target.width}x${target.height}）`);
  });

  /*
   * 关窗（Alt+F4 / 任务栏缩略图上的 ✕）一律收进托盘，**不销毁窗口**。
   *
   * 以前这里没有拦截：窗口被关掉、`win` 被置空，但 `window-all-closed` 又不退出程序，
   * 于是留下「进程还在、托盘图标点了没反应」的僵尸——2026-12-13 实测：
   * 收起 → Alt+Tab → 关窗之后，托盘和 Ctrl+Alt+H 全都呼不出窗口，只能杀进程。
   * 真正的退出走底栏 ✕ / 托盘「退出」→ app.quit()，不会走到这里。
   */
  win.on('close', (event) => {
    if (quitting || systemShutdown) return;
    event.preventDefault();
    hideToTray();
  });

  win.on('closed', () => {
    stopDrag();
    stopPassthroughWatch();
    stopStageHitWatch();
    win = undefined;
  });

  /*
   * Windows 关机 / 注销：这是最后的机会。
   * 绝不能在这儿去等模型 —— 系统只会硬杀，用户还会看到"程序阻止关机"。
   * pending 已经在盘上，下次启动补即可。
   */
  win.on('session-end', () => handleSystemShutdown('正在关机（session-end）'));

  // 显示/隐藏都会影响托盘菜单里的那个标签，顺手刷新一下
  win.on('show', () => {
    refreshTrayMenu();
    if (clickThrough) {
      startPassthroughWatch();
    } else {
      // 隐藏期间可能停在「穿透」状态，重新显示时先恢复命中，等鼠标移动再按立绘重算
      stageHit = true;
      stopStageHitWatch();
      win?.setIgnoreMouseEvents(false);
    }
  });
  win.on('hide', () => {
    refreshTrayMenu();
    stopPassthroughWatch();
    stopStageHitWatch();
  });

  // 从任务栏还原：确认置顶仍然生效（不广播，状态变量没变过），并立刻退出任务栏/Alt+Tab
  win.on('restore', () => {
    restoreAlwaysOnTop();
    // 最小化时临时登记过任务栏（见 pet:minimize），还原后立刻退出任务栏/Alt+Tab
    win?.setSkipTaskbar(true);
    broadcastState();
    refreshTrayMenu();
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    void shell.openExternal(target);
    return { action: 'deny' };
  });

  void win.loadURL(`${url}?pet=1`);
}

function broadcastState(): void {
  win?.webContents.send('pet:state', {
    clickThrough,
    alwaysOnTop,
    visible: win?.isVisible() ?? false,
    windowSize,
    bubbleOpacity,
  });
}

/**
 * 气泡底色不透明度：只发状态 + 落盘。
 * 真正的样式由渲染进程应用（气泡在网页里，主进程碰不到 DOM）。
 */
function applyBubbleOpacity(next: number): void {
  bubbleOpacity = Math.min(1, Math.max(0, next));
  saveWindowPrefs();
  logToFile('INFO', `气泡不透明度 → ${Math.round(bubbleOpacity * 100)}%`);
  win?.webContents.send('pet:bubble-opacity', bubbleOpacity);
  broadcastState();
}

function applyWindowSize(next: SizeName): void {
  windowSize = next;
  saveWindowPrefs();
  if (!win) return;

  const { width, height } = currentSize();
  const bounds = win.getContentBounds();
  const display = screen.getDisplayMatching(bounds).workArea;

  // 保持右下角不动，并把内容区夹在工作区内
  let x = bounds.x + bounds.width - width;
  let y = bounds.y + bounds.height - height;
  x = Math.min(Math.max(x, display.x), display.x + display.width - width);
  y = Math.min(Math.max(y, display.y), display.y + display.height - height);

  // 写内容区（用户看到的区域），不写外框：125% 下外框会多 1~3px 不可见边框。
  win.setContentBounds({ x: Math.round(x), y: Math.round(y), width, height });

  logToFile('INFO', `窗口尺寸切到「${SIZE_PRESETS[next].label}」 ${width}x${height}`);
  broadcastState();
  refreshTrayMenu();
}

/* ------------------------------ 窗口拖拽 ------------------------------ */
/*
 * 不用 -webkit-app-region：那个方案里 no-drag 只在「拖拽区的后代元素」上生效，
 * 状态栏是舞台的兄弟节点，挖不出洞，会导致顶部按钮点不动。
 * 这里改成主进程轮询光标位置来移动窗口，谁该拖、谁不该拖完全由前端决定。
 */
let dragTimer: ReturnType<typeof setInterval> | undefined;
let dragOffset = { x: 0, y: 0 };
/** 诊断用：一次拖动过程中实际出现过的内容区尺寸范围（排查 DPI 漂移时看日志） */
let dragStats:
  | { minWidth: number; maxWidth: number; minHeight: number; maxHeight: number }
  | undefined;

function stopDrag(): void {
  if (!dragTimer) return;
  clearInterval(dragTimer);
  dragTimer = undefined;
  if (!win) return;

  // 兜底：万一内容区还是被系统带偏了，收手时纠正回来
  const target = currentSize();
  const [width = 0, height = 0] = win.getContentSize();
  if (width !== target.width || height !== target.height) {
    logToFile('WARN', `拖拽后内容尺寸偏离 ${width}x${height}，纠正回 ${target.width}x${target.height}`);
    // 只写内容区，不写外框；也不要切 setResizable（切边框会让 125% 下的结果更不稳）。
    win.setContentBounds({ ...win.getContentBounds(), width: target.width, height: target.height });
    const [correctedWidth = 0, correctedHeight = 0] = win.getContentSize();
    if (correctedWidth !== target.width || correctedHeight !== target.height) {
      logToFile(
        'WARN',
        `纠正后仍为 ${correctedWidth}x${correctedHeight}（目标 ${target.width}x${target.height}）`,
      );
    }
  }

  if (dragStats) {
    logToFile(
      'INFO',
      `拖拽过程内容 ${dragStats.minWidth}x${dragStats.minHeight}..${dragStats.maxWidth}x${dragStats.maxHeight}（目标 ${target.width}x${target.height}）`,
    );
    dragStats = undefined;
  }

  const bounds = win.getBounds();
  const content = win.getContentBounds();
  const scale = screen.getDisplayMatching(bounds).scaleFactor;
  logToFile(
    'INFO',
    `拖拽结束 bounds=${bounds.width}x${bounds.height} content=${content.width}x${content.height} scaleFactor=${scale}`,
  );
}

function startDrag(): void {
  if (!win) return;
  const cursor = screen.getCursorScreenPoint();
  const target = currentSize();
  // 先收掉可能还在跑的上一次拖动（它会做一次内容尺寸纠正），再读内容区位置，
  // 否则偏移按纠正前的位置算，按下瞬间会跳 1~2px。
  stopDrag();
  const content = win.getContentBounds();
  const [actualWidth = 0, actualHeight = 0] = win.getContentSize();
  // 偏移按「内容区左上角」算：拖动时写的是 setContentBounds，坐标基准必须一致。
  dragOffset = { x: cursor.x - content.x, y: cursor.y - content.y };
  logToFile(
    'INFO',
    `拖拽开始 pos=(${content.x},${content.y}) 实际=${actualWidth}x${actualHeight} 目标=${target.width}x${target.height}`,
  );
  dragStats = {
    minWidth: actualWidth,
    maxWidth: actualWidth,
    minHeight: actualHeight,
    maxHeight: actualHeight,
  };

  const startedAt = Date.now();
  dragTimer = setInterval(() => {
    if (!win || win.isDestroyed()) {
      stopDrag();
      return;
    }
    // 兜底：鼠标在窗口外松开时收不到 mouseup，最多拖 60 秒
    if (Date.now() - startedAt > 60_000) {
      stopDrag();
      return;
    }
    const point = screen.getCursorScreenPoint();
    // 关键：每帧把内容区尺寸一起写回去（写的是 content bounds，不是外框）。
    // 只调 setPosition/setBounds 时，Windows 在非 100% 缩放下会因为 DIP/物理像素
    // 取整来回换算，窗口会一点点变大；而外框在 125% 下还带 1~3px 不可见边框，
    // 写 setBounds 时内容区会跟着抖。
    win.setContentBounds({
      x: Math.round(point.x - dragOffset.x),
      y: Math.round(point.y - dragOffset.y),
      width: target.width,
      height: target.height,
    });
    if (dragStats) {
      const [w = 0, h = 0] = win.getContentSize();
      if (w < dragStats.minWidth) dragStats.minWidth = w;
      if (w > dragStats.maxWidth) dragStats.maxWidth = w;
      if (h < dragStats.minHeight) dragStats.minHeight = h;
      if (h > dragStats.maxHeight) dragStats.maxHeight = h;
    }
  }, 16);
}

/* ------------------------------ 菜单构建 ------------------------------ */

/** 从后端拉一次人格清单（菜单要用；失败就沿用旧缓存） */
async function fetchPersonas(): Promise<void> {
  if (!booted) return;
  try {
    const res = await fetch(`${booted.server.url}/api/personas`);
    if (!res.ok) return;
    const data = (await res.json()) as {
      personas?: Array<{
        id: string;
        name: string;
        emotions?: Array<{ emotion?: string; label?: string; system?: boolean }>;
      }>;
      activePersonaId?: string;
    };
    if (Array.isArray(data.personas)) {
      personaCache = data.personas.map((item) => ({
        id: item.id,
        name: item.name,
        // 表情集跟着角色走：右键菜单里要列出这个角色自己的表情。
        // 系统表情（如「搜索中」）是界面过渡用的，不该出现在"切换表情"菜单里。
        emotions: (item.emotions ?? [])
          .filter((e) => typeof e.emotion === 'string' && e.emotion && !e.system)
          .map((e) => ({ key: e.emotion as string, label: e.label ?? (e.emotion as string) })),
      }));
    }
    if (typeof data.activePersonaId === 'string') activePersonaId = data.activePersonaId;
  } catch (err) {
    logToFile('WARN', '拉取人格清单失败', err);
  }
}

/** 打开当前人格的记忆文件夹（路径向后端索取，前端无法指定任意路径） */
async function openMemoryFolder(): Promise<{ ok: boolean; message?: string }> {
  if (!booted) return { ok: false, message: '后端未就绪' };
  try {
    const res = await fetch(`${booted.server.url}/api/memory/status`);
    if (!res.ok) return { ok: false, message: `拿不到记忆目录（HTTP ${res.status}）` };
    const data = (await res.json()) as { memoryDir?: string };
    if (!data.memoryDir) return { ok: false, message: '后端没有返回记忆目录' };
    const error = await shell.openPath(data.memoryDir);
    if (error) return { ok: false, message: error };
    logToFile('INFO', `已打开记忆文件夹 ${data.memoryDir}`);
    return { ok: true };
  } catch (err) {
    logToFile('WARN', '打开记忆文件夹失败', err);
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

function personaSubmenu(): MenuItemConstructorOptions[] {
  if (personaCache.length === 0) {
    return [{ label: '（没有可用人格）', enabled: false }];
  }
  return personaCache.map((persona) => ({
    label: persona.name,
    type: 'radio' as const,
    checked: activePersonaId === persona.id,
    click: () => {
      activePersonaId = persona.id;
      win?.webContents.send('pet:persona', persona.id);
      logToFile('INFO', `菜单切换人格 → ${persona.name}`);
    },
  }));
}

function emotionSubmenu(): MenuItemConstructorOptions[] {
  // 用「当前角色自己的表情集」；拿不到就退回基础 6 个
  const current = personaCache.find((item) => item.id === activePersonaId) ?? personaCache[0];
  const options =
    current && current.emotions.length > 0
      ? current.emotions
      : EMOTIONS.map((emotion) => ({ key: emotion as string, label: EMOTION_LABELS[emotion] ?? emotion }));

  return options.map((option) => ({
    label: option.label,
    type: 'radio' as const,
    checked: lastEmotion === option.key,
    click: () => {
      lastEmotion = option.key;
      win?.webContents.send('pet:emotion', option.key);
      logToFile('INFO', `菜单切换表情 → ${option.label}`);
    },
  }));
}

function sizeSubmenu(): MenuItemConstructorOptions[] {
  return SIZE_NAMES.map((name) => ({
    label: `${SIZE_PRESETS[name].label}（${SIZE_PRESETS[name].width}×${SIZE_PRESETS[name].height}）`,
    type: 'radio' as const,
    checked: windowSize === name,
    click: () => applyWindowSize(name),
  }));
}

function bubbleOpacitySubmenu(): MenuItemConstructorOptions[] {
  return BUBBLE_OPACITY_PRESETS.map((preset) => ({
    label: preset.label,
    type: 'radio' as const,
    // 浮点比较：存回来的是 0.85 这种值，直接 === 在极端情况下会漏勾
    checked: Math.abs(bubbleOpacity - preset.value) < 0.001,
    click: () => applyBubbleOpacity(preset.value),
  }));
}

function commonMenuItems(): MenuItemConstructorOptions[] {
  return [
    { label: '切换人格', submenu: personaSubmenu() },
    { label: '切换表情', submenu: emotionSubmenu() },
    { label: '窗口大小', submenu: sizeSubmenu() },
    { label: '气泡透明度', submenu: bubbleOpacitySubmenu() },
    {
      // 抓手是隐形的，双击/拖拽只在窗口里有效；穿透模式下这里才是唯一能复位的地方
      label: '对话区高度：恢复自动',
      click: () => win?.webContents.send('pet:dialogue-height-reset'),
    },
    { type: 'separator' },
    {
      label: '鼠标穿透（点得到桌面）',
      accelerator: shortcutAccelerator('togglePassthrough'),
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => applyClickThrough(item.checked),
    },
    {
      label: '窗口置顶',
      type: 'checkbox',
      checked: alwaysOnTop,
      click: (item) => applyAlwaysOnTop(item.checked),
    },
    { type: 'separator' },
    {
      // 标签跟着当前状态走；窗口不在了也要显示「显示」，点了会重建
      label: !win || win.isDestroyed() || !win.isVisible() || win.isMinimized() ? '显示你的秘书舰' : '收起（隐藏到系统托盘）',
      accelerator: shortcutAccelerator('toggleVisible'),
      click: toggleVisible,
    },
    {
      label: '打开记忆文件夹',
      click: () => void openMemoryFolder(),
    },
    {
      label: '开发者工具',
      click: () => win?.webContents.openDevTools({ mode: 'detach' }),
    },
    { type: 'separator' },
    // 常驻的逃生口：任何时刻都能放弃整理立刻退出，pending 不会丢
    { label: '强制退出（不整理）', click: () => forceQuit() },
    { label: '退出', click: () => requestQuit() },
  ];
}

function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;
  try {
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '打开设置面板',
          click: () => {
            if (!win || win.isDestroyed()) {
              // 窗口被关掉了：先重建，设置面板等窗口起来后用户再点齿轮即可
              showOrCreateWindow();
              return;
            }
            win.show();
            win.webContents.send('pet:open-settings');
          },
        },
        { type: 'separator' },
        ...commonMenuItems(),
      ]),
    );
  } catch (err) {
    logToFile('WARN', '刷新托盘菜单失败', err);
  }
}

function buildTray(): void {
  // 托盘图标只有 16px：先裁掉透明留白再缩到 32px，主体才能填满、不会显得很小
  const icon = cropToContent(loadAppIcon()).resize({ width: 32, height: 32 });
  if (icon.isEmpty()) {
    const recallKey = shortcuts.toggleVisible;
    logToFile(
      'WARN',
      `托盘图标渲染为空图，托盘里可能看不到你的秘书舰（仍可${recallKey ? `按 ${formatAccelerator(recallKey)} 或` : ''}点托盘图标找回窗口）`,
    );
  }
  tray = new Tray(icon);
  tray.setToolTip('你的秘书舰（单击显示/隐藏）');
  refreshTrayMenu();
  tray.on('click', toggleVisible);
}

/* -------------------------------- IPC -------------------------------- */

/** 渲染进程要用的一份完整窗口状态 —— 五个 handler 都返回它，避免有的路径漏字段 */
function petState() {
  return {
    clickThrough,
    alwaysOnTop,
    visible: win?.isVisible() ?? false,
    windowSize,
    bubbleOpacity,
  };
}

function registerIpc(): void {
  ipcMain.handle('pet:get-state', () => petState());

  /** 「收起」按钮：隐藏到系统托盘，并从任务栏消失 */
  ipcMain.handle('pet:hide', () => {
    hideToTray();
  });

  /** 兼容旧调用：同样隐藏到系统托盘 */
  ipcMain.handle('pet:hide-tray', () => {
    hideToTray();
  });

  /**
   * 底部栏胶囊的左键：最小化到**任务栏**。
   *
   * 两个坑：
   *  1. 拖动轮询每 16ms 写一次 setContentBounds，窗口最小化后再写会把窗口拽回来，先 stopDrag()。
   *  2. `setSkipTaskbar(false)` 必须在 `minimize()` **之前**登记，任务栏才有按钮可点回来；
   *     但这也意味着万一 minimize 被系统忽略，窗口会「保持可见 + 已经进了任务栏和 Alt+Tab」，
   *     而撤销登记的 `win.on('restore')` 因为没真正最小化而永远不会触发 —— 桌宠就长期挂在
   *     任务栏里（2026-12-13 修掉的幽灵条目）。所以下面要确认一次，没最小化就把登记撤回去。
   *
   * 注释里原先写着「置顶窗口的 minimize() 会被静默忽略，所以先摘掉置顶」，实测不成立：
   * `screen-saver` 级置顶在 Win11 24H2 + Electron 33 上能正常最小化，那句 `restoreAlwaysOnTop()`
   * 只是把已经生效的置顶再确认一遍，这里已经删掉。
   *
   * 与 pet:hide 的区别要留住：hide 会 setSkipTaskbar(true) 后隐藏，任务栏里不留按钮；
   * 这里走系统 minimize，任务栏保留入口，点一下就能回来。
   */
  ipcMain.handle('pet:minimize', () => {
    if (!win || win.isDestroyed()) return;
    stopDrag();
    // 平时窗口是工具窗口（不进任务栏/Alt+Tab）；最小化前临时登记，任务栏才有按钮可点回来
    win.setSkipTaskbar(false);
    win.minimize();

    const confirm = (): void => {
      if (!win || win.isDestroyed() || win.isMinimized()) return;
      win.setSkipTaskbar(true);
      logToFile('WARN', 'minimize() 没有生效，已撤销任务栏登记（否则桌宠会留在任务栏与 Alt+Tab 里）');
    };
    // 立即确认一次；个别环境下最小化是异步生效的，300ms 后再补确认一次
    confirm();
    setTimeout(confirm, 300);

    logToFile('INFO', `最小化到任务栏（临时登记任务栏，置顶=${alwaysOnTop}）`);
  });

  ipcMain.handle('pet:toggle-passthrough', () => {
    applyClickThrough(!clickThrough);
    return petState();
  });

  ipcMain.handle('pet:set-always-on-top', (_event, value: boolean) => {
    applyAlwaysOnTop(Boolean(value));
    return petState();
  });

  ipcMain.handle('pet:set-size', (_event, size: string) => {
    if (SIZE_NAMES.includes(size as SizeName)) applyWindowSize(size as SizeName);
    return petState();
  });

  /** 气泡底色不透明度：非 Electron 壳（纯浏览器）改不了，这里只服务桌宠 */
  ipcMain.handle('pet:set-bubble-opacity', (_event, value: number) => {
    if (typeof value === 'number' && Number.isFinite(value)) applyBubbleOpacity(value);
    return petState();
  });

  /** 快捷键：读取当前配置（含默认值与注册状态） */
  ipcMain.handle('pet:get-shortcuts', () => shortcutState());

  /** 快捷键：修改后立即重新注册并落盘；失败时保留原配置并返回原因 */
  ipcMain.handle('pet:set-shortcuts', (_event, input: unknown) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, message: '快捷键参数不正确', ...shortcutState() };
    }
    const payload = input as Record<string, unknown>;
    const next: ShortcutBindings = { ...shortcuts };
    for (const action of SHORTCUT_ACTIONS) {
      if (!(action in payload)) continue;
      const value = payload[action];
      if (typeof value !== 'string') {
        return { ok: false, message: '快捷键参数不正确', ...shortcutState() };
      }
      const trimmed = value.trim();
      if (trimmed && !isValidAccelerator(trimmed)) {
        return { ok: false, message: `「${trimmed}」不是有效的快捷键`, ...shortcutState() };
      }
      next[action] = trimmed;
    }
    const result = applyShortcutBindings(next);
    return { ok: result.ok, message: result.message, ...shortcutState() };
  });

  /** 设置面板开始/结束录制按键：录制期间暂停全局快捷键 */
  ipcMain.on('pet:set-shortcut-recording', (_event, paused: unknown) => {
    if (typeof paused === 'boolean') setShortcutRecording(paused);
  });

  ipcMain.handle('pet:drag-start', () => startDrag());
  ipcMain.handle('pet:drag-end', () => stopDrag());

  /** 渲染进程的立绘命中判定结果（只在翻转时上报） */
  ipcMain.on('pet:stage-hit', (_event, hit: unknown) => {
    if (typeof hit !== 'boolean') return;
    if (hit !== stageHit) logToFile('INFO', `立绘命中 → ${hit ? '可点' : '穿透'}`);
    stageHit = hit;
    applyStageHit();
  });
  ipcMain.handle('pet:open-memory-folder', () => openMemoryFolder());
  ipcMain.handle('pet:quit', () => requestQuit());

  /** 渲染进程把「这一帧已经画完」回给主进程（退出时的台词要靠它才看得见） */
  ipcMain.on('pet:quit-phase-ack', () => quitPaintAck?.());

  /**
   * 穿透期间「仍要点得到」的区域（内容区 CSS px，相对视口）。
   *
   * 渲染进程把所有打了 `data-passthrough` 标记的元素矩形一起发过来：
   * 穿透按钮、提示胶囊、设置审批卡。主进程只在这些区域里临时恢复鼠标命中，
   * 其余位置继续穿透到桌面。
   */
  ipcMain.on('pet:passthrough-zones', (_event, input: unknown) => {
    if (!Array.isArray(input)) return;
    const next: PassthroughZone[] = [];
    for (const item of input.slice(0, MAX_PASSTHROUGH_ZONES)) {
      if (!item || typeof item !== 'object') continue;
      const { x, y, width, height } = item as Record<string, unknown>;
      if (
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
      ) {
        continue;
      }
      next.push({ x, y, width, height });
    }
    passthroughZones = next;

    // 布局每动一下都会上报，只在矩形真的变了时写日志，避免刷屏
    const signature = next
      .map((zone) => `${Math.round(zone.x)},${Math.round(zone.y)},${Math.round(zone.width)},${Math.round(zone.height)}`)
      .join('|');
    if (signature !== passthroughSignature) {
      passthroughSignature = signature;
      logToFile(
        'INFO',
        next.length > 0 ? `穿透热区 ${next.length} 块：${signature}` : '穿透热区已清空',
      );
    }
  });

  ipcMain.on('pet:emotion-changed', (_event, emotion: unknown) => {
    // 表情键现在按人格自定义（calm/smug/…），不能再只认基础 6 个；
    // 前端传上来的已经是 resolveEmotion 过的合法键，这里只做类型保护。
    if (typeof emotion === 'string' && emotion.trim()) lastEmotion = emotion.trim();
  });

  ipcMain.on('pet:persona-changed', (_event, personaId: unknown) => {
    // 退出过程中渲染进程还会发这个事件，但后端已经在关了，去拉清单只会报 fetch failed
    if (quitting) return;
    if (typeof personaId === 'string' && personaId) {
      activePersonaId = personaId;
      void fetchPersonas().then(() => refreshTrayMenu());
    }
  });

  // 网页里右键 → 弹出原生菜单
  ipcMain.handle(
    'pet:context-menu',
    async (_event, state: { emotion?: string; personaId?: string } | undefined) => {
      if (quitting) return;
      if (typeof state?.emotion === 'string' && state.emotion.trim()) lastEmotion = state.emotion.trim();
      if (state?.personaId) activePersonaId = state.personaId;
      await fetchPersonas();

      const menu = Menu.buildFromTemplate([
        {
          label: '打开设置面板',
          click: () => {
            win?.show();
            win?.webContents.send('pet:open-settings');
          },
        },
        { type: 'separator' },
        ...commonMenuItems(),
      ]);
      menu.popup({ window: win ?? undefined });
    },
  );
}

/*
 * 鼠标穿透时保留一小批「可点区域」：
 *
 * setIgnoreMouseEvents 是全有/全无的，没法只让某几个元素命中。这里用
 * 「主进程按光标位置临时恢复命中」的办法：渲染进程把可点区域在内容区里的矩形
 * 发过来（CSS px），穿透期间每 40ms 看一次光标；光标落在任意一块里时把忽略关掉，
 * 离开再重新打开。这样点别处仍然穿透到桌面，而穿透按钮、提示胶囊、审批卡始终能点。
 */
interface PassthroughZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 一顿最多这么多块：正常也就 3~4 块，上限防的是渲染进程算错以后乱报 */
const MAX_PASSTHROUGH_ZONES = 8;

let passthroughZones: PassthroughZone[] = [];
let passthroughSignature = '';
let passthroughWatch: ReturnType<typeof setInterval> | undefined;
let passthroughHot = false;

/** 光标是否落在任意一块可点区域里（热区坐标是内容区 CSS px） */
function isCursorInPassthroughZone(): boolean {
  if (!win || win.isDestroyed() || passthroughZones.length === 0 || !win.isVisible()) return false;
  const point = screen.getCursorScreenPoint();
  const content = win.getContentBounds();
  return passthroughZones.some(
    (zone) =>
      point.x >= content.x + zone.x &&
      point.x <= content.x + zone.x + zone.width &&
      point.y >= content.y + zone.y &&
      point.y <= content.y + zone.y + zone.height,
  );
}

function stopPassthroughWatch(): void {
  if (passthroughWatch) {
    clearInterval(passthroughWatch);
    passthroughWatch = undefined;
  }
  passthroughHot = false;
}

function startPassthroughWatch(): void {
  if (passthroughWatch) return;
  passthroughWatch = setInterval(() => {
    if (!win || win.isDestroyed() || !clickThrough) {
      stopPassthroughWatch();
      return;
    }
    const inside = isCursorInPassthroughZone();
    if (inside === passthroughHot) return;
    passthroughHot = inside;
    logToFile('INFO', `穿透可点区域命中 → ${inside ? '是（临时恢复鼠标命中）' : '否（继续穿透）'}`);
    // 在按钮上：整个窗口临时恢复命中（按钮才能 hover/click）；离开：继续穿透。
    win.setIgnoreMouseEvents(!inside, { forward: true });
  }, 40);
}

/*
 * 立绘透明区穿透。
 *
 * Electron 没有「按像素命中」：窗口要么整块吞鼠标，要么整块放掉。所以判定放在
 * 渲染进程（那边才有 PNG 的 alpha 通道和实时布局），只在状态**翻转时**把
 * 「光标下是不是人物本体」发过来；这里只负责切 setIgnoreMouseEvents。
 *
 * 三条纪律：
 *  1. 穿透模式（clickThrough）优先，别跟那套抢开关；
 *  2. 拖动期间一概不改 —— 一旦 ignore，mouseup 收不到，只能等 60 秒兜底；
 *  3. 兜底轮询：光标离开内容区就把命中恢复，避免渲染进程没机会上报时窗口被永久穿透。
 */
let stageHit = true; // true = 光标在人物/交互区，窗口保持可点
let stageHitWatch: ReturnType<typeof setInterval> | undefined;

function stopStageHitWatch(): void {
  if (stageHitWatch) {
    clearInterval(stageHitWatch);
    stageHitWatch = undefined;
  }
}

function startStageHitWatch(): void {
  if (stageHitWatch) return;
  stageHitWatch = setInterval(() => {
    if (!win || win.isDestroyed() || clickThrough || dragTimer || stageHit) {
      stopStageHitWatch();
      return;
    }
    const point = screen.getCursorScreenPoint();
    const content = win.getContentBounds();
    const inside =
      point.x >= content.x &&
      point.x <= content.x + content.width &&
      point.y >= content.y &&
      point.y <= content.y + content.height;
    if (inside) return;
    stageHit = true;
    stopStageHitWatch();
    win.setIgnoreMouseEvents(false);
    logToFile('INFO', '光标已离开窗口，恢复鼠标命中（立绘穿透兜底）');
  }, 300);
}

/** 把当前的立绘命中状态落到窗口上；穿透模式/拖动中不碰 */
function applyStageHit(): void {
  if (!win || win.isDestroyed()) return;
  if (clickThrough || dragTimer) return;
  win.setIgnoreMouseEvents(!stageHit, { forward: true });
  if (stageHit) stopStageHitWatch();
  else startStageHitWatch();
}

function applyClickThrough(next: boolean): void {
  clickThrough = next;
  if (!win) {
    stopPassthroughWatch();
    stopStageHitWatch();
  } else if (next) {
    // 先按当前光标位置判断一次，避免「刚打开穿透、鼠标还停在按钮上却点不到」。
    passthroughHot = isCursorInPassthroughZone();
    stopStageHitWatch();
    win.setIgnoreMouseEvents(!passthroughHot, { forward: true });
    startPassthroughWatch();
  } else {
    stopPassthroughWatch();
    stopStageHitWatch();
    // 关掉穿透时先恢复命中；光标若仍停在立绘透明处，渲染进程下一次移动会重新上报
    stageHit = true;
    win.setIgnoreMouseEvents(false);
  }
  tray?.setToolTip(
    next ? '你的秘书舰 · 鼠标穿透中（把鼠标移到「穿透」按钮上可点回）' : '你的秘书舰',
  );
  logToFile(
    'INFO',
    `鼠标穿透 → ${next ? `开（按钮热区${passthroughHot ? '命中' : '未命中'}）` : '关'}`,
  );
  broadcastState();
  refreshTrayMenu();
}

function applyAlwaysOnTop(next: boolean): void {
  alwaysOnTop = next;
  win?.setAlwaysOnTop(next, 'screen-saver');
  broadcastState();
  refreshTrayMenu();
}

/**
 * 只把置顶重新确认一遍，**不广播状态、不刷新托盘**。
 *
 * 专用在「最小化 → 从任务栏还原」这条路径上：还原后要保证用户的置顶设置仍然生效，
 * 但 `alwaysOnTop` 这个变量本身全程没变，所以这里不需要广播。
 */
function restoreAlwaysOnTop(): void {
  if (alwaysOnTop && win && !win.isDestroyed()) {
    win.setAlwaysOnTop(true, 'screen-saver');
  }
}

/**
 * 收起 —— 「收起」按钮的默认行为：隐藏到系统托盘，并从任务栏消失。
 *
 * 找回方式：点托盘图标，或按当前设置的「显示/隐藏窗口」快捷键。
 */
function hideToTray(): void {
  if (!win || win.isDestroyed()) return;
  stopDrag();

  // 托盘图标只在启动时创建一次；被意外销毁时才补建，避免反复 DELETE/ADD 反而丢图标
  ensureTray();

  // 关键：标记“不进任务栏”后再隐藏，避免任务栏残留按钮
  win.setSkipTaskbar(true);
  win.hide();

  broadcastState();
  refreshTrayMenu();
  const recallKey = shortcuts.toggleVisible;
  const recall = recallKey
    ? `点托盘里的你的秘书舰图标，或按 ${formatAccelerator(recallKey)}`
    : '点托盘里的你的秘书舰图标';
  logToFile('INFO', `已收起（找回：${recallKey ? `点托盘图标 / ${formatAccelerator(recallKey)}` : '点托盘图标'}）`);
  try {
    tray?.displayBalloon({
      title: '你的秘书舰先退到托盘了',
      content: `想叫她回来：${recall}（随时可用）。`,
      icon: loadAppIcon(),
      iconType: 'custom',
    });
  } catch (err) {
    logToFile('WARN', '托盘气泡提示失败（不影响隐藏）', err);
  }
}

/** 从系统托盘还原（重新回到任务栏并置顶焦点） */
function restoreFromTray(): void {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  // 还原后立刻退出任务栏/Alt+Tab：只有「最小化到任务栏」那一刻才需要任务栏按钮
  win.setSkipTaskbar(true);
  win.show();
  win.focus();
  broadcastState();
  refreshTrayMenu();
}

/**
 * 再次双击图标 / 走 activate 时的统一入口。
 *
 * 为什么不能只调 restoreFromTray：窗口被关掉后 `win` 会被置空，此时再点快捷方式
 * 单实例锁把请求转到这里，restoreFromTray 直接 return —— 表现就是「桌宠打不开」。
 * 窗口不存在就重建一个（后端还在跑，直接指向同一个 URL）。
 */
function showOrCreateWindow(): void {
  // 正在退出：后端已经在关，这时候重建窗口只会拿到一个连不上的页面
  if (quitting) {
    logToFile('INFO', '正在退出，忽略「显示窗口」请求');
    return;
  }
  if (win && !win.isDestroyed()) {
    restoreFromTray();
    return;
  }
  if (booted) {
    createWindow(isDev ? DEV_URL : booted.server.url);
  }
}

/** 托盘图标不存在（或已被销毁）时才创建，避免反复重建丢图标 */
function ensureTray(): void {
  if (tray && !tray.isDestroyed()) return;
  buildTray();
}

/** 「显示/隐藏窗口」动作 / 托盘菜单：正常显示就收起，藏起来就还原 */
function toggleVisible(): void {
  // 窗口已经不在了（被外部关掉 / 渲染进程崩溃后销毁）：托盘和快捷键是唯一入口，直接重建
  if (!win || win.isDestroyed()) {
    showOrCreateWindow();
    return;
  }
  if (win.isVisible() && !win.isMinimized()) {
    hideToTray();
    return;
  }
  restoreFromTray();
}

/**
 * 全局快捷键。
 * 鼠标穿透一旦打开，窗口内的按钮就点不到了，必须留一条键盘退路。
 * 实际按键来自 data/pet-shortcuts.json，用户可在设置里改或禁用。
 */
const shortcutHandlers: Record<ShortcutAction, () => void> = {
  toggleVisible: () => toggleVisible(),
  togglePassthrough: () => applyClickThrough(!clickThrough),
};

function unregisterManagedShortcuts(bindings: ShortcutBindings): void {
  for (const action of SHORTCUT_ACTIONS) {
    const accelerator = bindings[action];
    if (!accelerator) continue;
    try {
      globalShortcut.unregister(accelerator);
    } catch (err) {
      logToFile('WARN', `注销快捷键失败：${accelerator}`, err);
    }
  }
}

/** 启动时按当前配置注册；单个失败只记日志，不阻止程序启动（用户可进设置改） */
function registerShortcuts(): void {
  const details: string[] = [];
  const failed: string[] = [];
  for (const action of SHORTCUT_ACTIONS) {
    const accelerator = shortcuts[action];
    if (!accelerator) {
      details.push(`${SHORTCUT_LABELS[action]}=已禁用`);
      continue;
    }
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, shortcutHandlers[action]);
    } catch (err) {
      logToFile('WARN', `快捷键注册异常：${accelerator}`, err);
    }
    details.push(`${SHORTCUT_LABELS[action]}(${accelerator})=${ok}`);
    if (!ok) failed.push(`${SHORTCUT_LABELS[action]}（${accelerator}）`);
  }
  logToFile('INFO', `快捷键注册：${details.join('，')}`);
  if (failed.length > 0) {
    logToFile('WARN', `以下快捷键被系统或其他程序占用，暂不可用：${failed.join('、')}`);
  }
}

/**
 * 录制按键期间把全局快捷键暂时摘掉。
 *
 * 用户很可能按到当前已注册的组合（比如想把 H 和 P 对调），
 * 不摘掉就会先触发旧动作——窗口一隐藏/穿透，录制就没法继续了。
 */
function setShortcutRecording(paused: boolean): void {
  if (paused === shortcutsPaused) return;
  shortcutsPaused = paused;
  if (paused) {
    unregisterManagedShortcuts(shortcuts);
    logToFile('INFO', '快捷键录制开始：已暂停全局快捷键');
  } else {
    registerShortcuts();
    logToFile('INFO', '快捷键录制结束：已恢复全局快捷键');
  }
}

/**
 * 应用一组新快捷键：先整体注销旧的，再逐个注册新的。
 * 任意一个失败就回滚到旧配置，避免出现「改了一半」的状态。
 */
function applyShortcutBindings(next: ShortcutBindings): { ok: boolean; message?: string } {
  const used = new Map<string, ShortcutAction>();
  for (const action of SHORTCUT_ACTIONS) {
    const accelerator = next[action];
    if (!accelerator) continue;
    if (!isValidAccelerator(accelerator)) {
      return { ok: false, message: `「${accelerator}」不是有效的快捷键` };
    }
    const key = accelerator.toLowerCase();
    const other = used.get(key);
    if (other) {
      return {
        ok: false,
        message: `「${SHORTCUT_LABELS[other]}」和「${SHORTCUT_LABELS[action]}」不能用同一个键`,
      };
    }
    used.set(key, action);
  }

  const previous: ShortcutBindings = { ...shortcuts };
  unregisterManagedShortcuts(previous);

  const registered: ShortcutAction[] = [];
  for (const action of SHORTCUT_ACTIONS) {
    const accelerator = next[action];
    if (!accelerator) continue;
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, shortcutHandlers[action]);
    } catch (err) {
      logToFile('WARN', `快捷键注册异常：${accelerator}`, err);
    }
    if (!ok) {
      for (const done of registered) {
        const doneAccelerator = next[done];
        if (!doneAccelerator) continue;
        try {
          globalShortcut.unregister(doneAccelerator);
        } catch {
          /* 回滚失败也要继续把旧的装回去 */
        }
      }
      for (const each of SHORTCUT_ACTIONS) {
        const oldAccelerator = previous[each];
        if (!oldAccelerator) continue;
        try {
          globalShortcut.register(oldAccelerator, shortcutHandlers[each]);
        } catch {
          /* 旧的装不回去只能记日志，至少状态文件没变 */
        }
      }
      shortcutsPaused = false;
      return {
        ok: false,
        message: `「${accelerator}」被系统或其他程序占用了（${SHORTCUT_LABELS[action]}），已保留原来的设置`,
      };
    }
    registered.push(action);
  }

  shortcutsPaused = false;
  shortcuts = { ...next };
  saveShortcuts();
  // 托盘菜单是缓存的一份模板，快捷键变了要重建，否则菜单里还显示旧键
  refreshTrayMenu();
  logToFile(
    'INFO',
    `快捷键更新：${SHORTCUT_ACTIONS.map((action) => `${SHORTCUT_LABELS[action]}=${shortcuts[action] || '禁用'}`).join('，')}`,
  );
  return { ok: true };
}

/* ------------------------------ 退出整理 ------------------------------ */
/*
 * 退出时把还没整理的对话写成日记。
 *
 * 三条纪律（见 docs/日记修改计划.md）：
 *  1. pending 是唯一事实源，退出流程不负责"保数据"，只负责"尽力整理"；
 *  2. 整理只由合格的模型总结生成，不写半截、不降级成流水账；
 *  3. 失败不丢内容，下次启动由记忆模块自己补。
 */

/** 气泡延迟出现：云端整理常见 1 秒内完成，这种就完全不打扰 */
const QUIT_BUBBLE_DELAY_MS = 600;
/** 「写好了。」停留时长 */
const QUIT_DONE_HOLD_MS = 600;
/** 跳过 / 超时台词停留时长 */
const QUIT_LINE_HOLD_MS = 1000;

/** 系统固定文案，不随人格走，也不进历史 */
const QUIT_SKIP_LINES = [
  '今天不写了，明天补。',
  '这篇先放着，明天再说吧。',
  '唔……今天就不写了，明天补上。',
  '今天有点懒，明天再写。',
  '先欠着，明天写。',
] as const;

const QUIT_TIMEOUT_LINES = [
  '唔……今天有点写不下去，明天再说。',
  '写不动了……今天先到这吧，明天写。',
  '脑子转不动了……明天补上。',
  '写了好久也没写完……明天再说吧。',
  '有点卡住了，明天再试试。',
] as const;

type QuitPhase = 'preparing' | 'working' | 'done' | 'timeout' | 'skip';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pickLine(pool: readonly string[]): string {
  return pool[Math.floor(Math.random() * pool.length)] ?? '';
}

function activePersonaName(): string {
  return personaCache.find((item) => item.id === activePersonaId)?.name ?? '你的秘书舰';
}

/** 只有窗口真的看得见，气泡才值得发（收起在托盘时画了也没人看，还会白等） */
function quitUiVisible(): boolean {
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
}

function sendQuitPhase(phase: QuitPhase, text?: string): void {
  if (!quitUiVisible()) return;
  try {
    win?.webContents.send('pet:quit-phase', { phase, text });
  } catch (err) {
    logToFile('WARN', '发送退出阶段失败（不影响退出）', err);
  }
}

/**
 * 等渲染进程回报一帧。
 *
 * `webContents.send` 只是把消息塞进管道，React 还没渲染、窗口还没合成 ——
 * 直接 sleep 后退出的话，「写好了。」可能一个字都没显示出来。
 */
function waitForQuitPaint(timeoutMs = 150): Promise<void> {
  if (!quitUiVisible()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      quitPaintAck = null;
      resolve();
    };
    quitPaintAck = finish;
    setTimeout(finish, timeoutMs);
  });
}

/**
 * 「退出时整理」的档位。
 *
 * 默认档按端点判断：云端最多等 15 秒，本地直接留到下次启动
 * （关程序时去唤醒本地模型会抢显存，而且加载完还会滞留）。
 */
function quitPolicy(): { skip: boolean; waitMs: number } {
  const memory = booted?.preferences.current().memory;
  const policy = memory?.quitFlush ?? 'default';
  if (policy === 'never') return { skip: true, waitMs: 0 };
  if (typeof policy === 'number' && Number.isFinite(policy)) {
    return { skip: false, waitMs: Math.max(1, policy) * 1000 };
  }
  // 真正跑整理的是浓缩模型，所以先看它的地址；没配（或配得不完整）才看对话模型。
  // 判「配得完整」的规则要和记忆模块的 pickClient 一致：非本地地址必须填了 Key，
  // 否则那边会静默退回对话模型 —— 这里若仍按自定义地址判断，等的就是错的端点。
  const custom = memory?.summaryModel;
  const customUsable = Boolean(
    custom && custom.model.trim() && (custom.apiKey.trim() || isLocalEndpoint(custom.baseUrl)),
  );
  const baseUrl = (customUsable ? custom?.baseUrl : booted?.config.llm.baseUrl) || '';
  return isLocalEndpoint(baseUrl) ? { skip: true, waitMs: 0 } : { skip: false, waitMs: 15_000 };
}

function writeQuittingMarker(): void {
  try {
    fs.mkdirSync(path.dirname(quittingMarker), { recursive: true });
    fs.writeFileSync(quittingMarker, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  } catch (err) {
    logToFile('WARN', '写退出标记失败（启动脚本会退回到等后端锁）', err);
  }
}

function writeReadyMarker(): void {
  try {
    fs.mkdirSync(path.dirname(readyMarker), { recursive: true });
    fs.writeFileSync(readyMarker, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  } catch (err) {
    logToFile('WARN', '写就绪标记失败（启动脚本会退回到看运行时长）', err);
  }
}

function clearReadyMarker(): void {
  try {
    fs.unlinkSync(readyMarker);
  } catch {
    /* 已经不在了 */
  }
}

/** 整理可能要等一两分钟：定期刷新标记的 mtime，启动脚本才不会当成残留 */
function startQuittingHeartbeat(): ReturnType<typeof setInterval> {
  writeQuittingMarker();
  const timer = setInterval(writeQuittingMarker, 5_000);
  timer.unref?.();
  return timer;
}

async function runQuitFlush(policy: { skip: boolean; waitMs: number }): Promise<void> {
  // 窗口收起在托盘 / 已经最小化：没有气泡可看，也就没必要为了台词拖时间
  const ui = quitUiVisible();

  if (policy.skip) {
    /*
     * 关键：跳过也必须通知模块一声。
     * 少了这一步，记忆模块的 onDispose 会以为"没人管过这次退出"，自己再补一次整理
     * （最多 8 秒）—— 表现就是嘴上说着「今天不写了」，程序却还是卡了一会儿。
     */
    try {
      await booted?.registry.prepareQuit({
        deadline: Date.now() + 2_000,
        signal: new AbortController().signal,
        skip: true,
      });
    } catch (err) {
      logToFile('WARN', '通知模块跳过整理失败（不影响退出）', err);
    }
    logToFile('INFO', '退出整理：跳过（不等待）');
    if (!ui) return;
    // 不尝试整理：台词立刻出现（没有"工作阶段"）
    sendQuitPhase('skip', pickLine(QUIT_SKIP_LINES));
    await sleep(QUIT_LINE_HOLD_MS);
    return;
  }

  const startedAt = Date.now();
  const deadline = startedAt + policy.waitMs;
  const controller = new AbortController();
  quitAbort = controller;

  // 0.6 秒还没完成才弹气泡
  const bubbleTimer = setTimeout(() => {
    quitBubbleShown = ui;
    if (ui) sendQuitPhase('working', `【${activePersonaName()}】正在写日记…`);
  }, QUIT_BUBBLE_DELAY_MS);

  // 兜底：模块自己会在 deadline 停手；这里防止它卡在写盘 / 网络收尾上
  const hardStop = setTimeout(() => controller.abort(), policy.waitMs + 1_500);

  let status = 'error';
  let pendingTurns = 0;
  try {
    const result = await booted?.registry.prepareQuit({ deadline, signal: controller.signal });
    status = result?.status ?? 'skipped';
    pendingTurns = result?.pendingTurns ?? 0;
  } catch (err) {
    logToFile('WARN', '退出整理异常（pending 已保留，下次启动补）', err);
  } finally {
    clearTimeout(bubbleTimer);
    clearTimeout(hardStop);
    quitAbort = null;
  }

  if (systemShutdown) return;

  logToFile(
    'INFO',
    `退出整理结果：${status}（${Date.now() - startedAt}ms，上限 ${policy.waitMs}ms，剩余待整理 ${pendingTurns} 轮）`,
  );

  if (!ui) return;

  if (status === 'done') {
    // 气泡根本没出现过（整理得很快）：直接退，不额外拖 0.6 秒
    if (!quitBubbleShown) return;
    sendQuitPhase('done', '写好了。');
    await waitForQuitPaint();
    await sleep(QUIT_DONE_HOLD_MS);
    return;
  }

  if (status === 'timeout' || status === 'error') {
    sendQuitPhase('timeout', pickLine(QUIT_TIMEOUT_LINES));
    await waitForQuitPaint();
    await sleep(QUIT_LINE_HOLD_MS);
  }
  // empty / skipped：没有内容可写，直接退
}

/**
 * 统一的「退出」入口。托盘、右键菜单、底部 × 都走这里，
 * 避免某一条路径忘了状态机（历史上就是裸的 app.quit() 把 flush 掐断的）。
 */
function requestQuit(): void {
  app.quit();
}

/** 放弃本次整理立刻退出（托盘菜单，任何时刻可用；pending 不丢） */
function forceQuit(): void {
  logToFile('INFO', '用户选择「强制退出」，放弃本次整理');
  quitting = true;
  quitAbort?.abort();
  try {
    fs.unlinkSync(quittingMarker);
  } catch {
    /* 已经不在了 */
  }
  clearReadyMarker();
  app.exit(0);
}

/** 系统关机/注销：不整理、不阻挡，立刻退出 */
function handleSystemShutdown(source: string): void {
  if (systemShutdown) return;
  systemShutdown = true;
  logToFile('INFO', `系统${source}，跳过整理直接退出（pending 已保留）`);
  quitAbort?.abort();
  try {
    fs.unlinkSync(quittingMarker);
  } catch {
    /* 已经不在了 */
  }
  clearReadyMarker();
  app.exit(0);
}

async function quitAndExit(): Promise<void> {
  const startedAt = Date.now();
  const policy = quitPolicy();
  const heartbeat = startQuittingHeartbeat();
  logToFile('INFO', `收到退出请求，开始清理（整理档位：${policy.skip ? '跳过' : `${policy.waitMs}ms`}）`);

  stopDrag();
  stopPassthroughWatch();

  // 第一帧就把界面锁住 + 换脸，让用户知道"点到了"
  sendQuitPhase('preparing');

  // 整体兜底：整理上限 + 收尾余量；无论如何不能让程序退不掉
  const failsafe = setTimeout(() => {
    logToFile('WARN', '退出清理超过总上限，强制结束进程');
    app.exit(0);
  }, policy.waitMs + 12_000);
  failsafe.unref?.();

  try {

    await runQuitFlush(policy);

    const t0 = Date.now();
    await booted?.registry.disposeAll();
    logToFile('INFO', `模块卸载完成（${Date.now() - t0}ms）`);
    const t1 = Date.now();
    await booted?.server.close();
    logToFile('INFO', `HTTP 服务已关闭（${Date.now() - t1}ms）`);
    logToFile('INFO', '退出清理完成');
  } catch (err) {
    logToFile('WARN', '退出清理失败', err);
  } finally {
    clearTimeout(failsafe);
    clearInterval(heartbeat);
    try {
      fs.unlinkSync(quittingMarker);
    } catch {
      /* 已经不在了 */
    }
    // 正常跑完才清：被强杀时这个标记要留着，启动脚本据此判断"它真的起来过"
    clearReadyMarker();
    logToFile('INFO', `清理结束（${Date.now() - startedAt}ms），调用 app.exit(0)`);
    app.exit(0);
  }
}

/* ------------------------------- 生命周期 ------------------------------- */

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  // 注意：锁拿不到有两种可能——"已经开着一个" 或者 "用户数据目录不可写"。
  // 后者会让应用一启动就无声退出，日志里什么都没有，极难排查，所以这里必须留痕。
  logToFile(
    'WARN',
    `单实例锁获取失败，本次启动退出。可能原因：① 已经有一个你的秘书舰在运行；` +
      `② 用户数据目录不可写（${userDataDir}，删掉它可恢复出厂）。`,
  );
  app.quit();
} else {
  app.on('second-instance', () => {
    /*
     * 正在退出时又被点开：不能装死（用户看到的是"双击没反应"）。
     * 窗口还看得见时不打扰（界面已经在显示「正在写日记…」）；
     * 收起在托盘时才弹托盘气泡，告诉他为什么打不开。
     */
    if (quitting) {
      logToFile('INFO', '正在退出，忽略再次启动请求');
      if (!win || win.isDestroyed() || !win.isVisible()) {
        try {
          tray?.displayBalloon({
            title: '正在退出',
            content: '日记还没写完，等它退干净再启动就行。',
            icon: loadAppIcon(),
            iconType: 'custom',
          });
        } catch (err) {
          logToFile('WARN', '托盘气泡提示失败（不影响退出）', err);
        }
      }
      return;
    }
    showOrCreateWindow();
  });

  app.whenReady().then(async () => {
    registerIpc();
    windowSize = loadWindowSize();
    bubbleOpacity = loadBubbleOpacity();
    shortcuts = loadShortcuts();

    try {
      booted = await startBackendWaitingForLock();
    } catch (err) {
      logToFile('FATAL', '后端启动失败', err);
      dialog.showErrorBox(
        '你的秘书舰启动失败',
        `${err instanceof Error ? err.message : String(err)}\n\n详细信息见：${logFile}`,
      );
      app.exit(1);
      return;
    }

    logToFile('INFO', `后端已就绪 ${booted.server.url}（模型：${booted.llmLabel}）`);
    await fetchPersonas();
    logToFile('INFO', `人格：${personaCache.map((p) => p.name).join('、') || '（无）'}`);

    /*
     * 角色改了窗口/立绘：主进程只负责窗口大小与气泡透明度，
     * 立绘缩放/位移由渲染进程（收到同一条 app.ui）处理并落 localStorage。
     */
    booted.bus.on('app.ui', (event) => {
      if (event.windowSize && SIZE_NAMES.includes(event.windowSize) && event.windowSize !== windowSize) {
        applyWindowSize(event.windowSize);
      }
      if (typeof event.bubbleOpacity === 'number' && Number.isFinite(event.bubbleOpacity)) {
        applyBubbleOpacity(event.bubbleOpacity);
      }
    });

    // 记忆模块等工作在后台发生，把它们记进 desktop.log，
    // 这样"退出时到底有没有写日记"有据可查
    booted.bus.on('memory.updated', (event) => {
      logToFile('INFO', `记忆已更新（人格 ${event.personaId}）：${event.summary ?? ''}`);
    });

    /*
     * 远征到点：**只在窗口看不见的时候**弹系统通知。
     *
     * 窗口可见时前端已经有胶囊了，再弹一个系统通知就是双份打扰；
     * 而收起到托盘（老板键）时胶囊根本看不见，那才是系统通知该干活的场景。
     *
     * 免打扰期间事件带 silent=true：照弹、但不响，信息不丢、人也不被吵醒。
     * 通知本身在 Windows 上并不总可靠（专注助手、没有快捷方式、开发模式都可能静默失败），
     * 所以失败一律退回托盘气泡 —— 少一次响铃可以接受，丢一次提醒不行。
     */
    booted.bus.on('module.notify', (event) => {
      if (event.moduleId !== 'expedition') return;
      if (!win || win.isDestroyed()) return;
      if (win.isVisible() && !win.isMinimized()) return;

      const title = event.title;
      const body = event.body ?? '';
      try {
        if (!Notification.isSupported()) throw new Error('当前系统不支持通知');
        const notification = new Notification({
          title,
          body,
          silent: event.silent === true,
          icon: loadAppIcon(),
        });
        notification.on('click', () => restoreFromTray());
        notification.show();
        logToFile('INFO', `系统通知（远征）：${title} / ${body}${event.silent ? '［静默］' : ''}`);
      } catch (err) {
        logToFile('WARN', '系统通知失败，改用托盘气泡', err);
        try {
          tray?.displayBalloon({ title, content: body, icon: loadAppIcon(), iconType: 'custom' });
        } catch (fallbackErr) {
          logToFile('WARN', '托盘气泡也失败了（提督这次不会收到提醒）', fallbackErr);
        }
      }
    });

    try {
      createWindow(isDev ? DEV_URL : booted.server.url);
      buildTray();
      registerShortcuts();
      // 窗口起来了：给启动脚本留个凭据，之后被结束就不算"启动失败"
      writeReadyMarker();
    } catch (err) {
      logToFile('FATAL', '窗口/托盘创建失败', err);
      dialog.showErrorBox('你的秘书舰启动失败', `${err instanceof Error ? err.message : String(err)}`);
      app.exit(1);
      return;
    }

    app.on('activate', () => {
      showOrCreateWindow();
    });
  });

  app.on('window-all-closed', () => {
    // 桌宠常驻托盘，不随窗口关闭退出（Windows 习惯）
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  /**
   * 退出前必须**等**清理跑完。
   *
   * 记忆模块会在退出整理里把还没整理的对话写成日记，那要走一次模型调用；
   * 如果直接 `void disposeAll()`，Electron 不会等待 Promise，这一次调用就被掐断了 ——
   * 表现就是"关闭程序时写日记"其实没生效、.pending.jsonl 一直留着旧内容。
   *
   * 关键是**第二次点击也要 preventDefault**：以前这里 `if (quitting) return;`
   * 直接放行，Electron 立刻关窗，正在等的模型调用（和写到一半的文件）全都没了。
   */
  app.on('before-quit', (event) => {
    event.preventDefault();
    // 系统关机路径由 session-end / query-session-end 直接 app.exit，不该被整理拖住
    if (systemShutdown) {
      app.exit(0);
      return;
    }
    if (quitting) {
      logToFile('INFO', '退出进行中，忽略重复的退出请求');
      return;
    }
    quitting = true;
    void quitAndExit();
  });

  // macOS / Linux 的关机：Windows 走窗口的 session-end（见 createWindow）
  powerMonitor.on('shutdown', () => handleSystemShutdown('关机'));
}
