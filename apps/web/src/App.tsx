import { useEffect } from 'react';
import { baseEmotionOptions, optionsFromPersona, resolveEmotion } from '@secretaryship/shared';
import { BottomBar } from './components/BottomBar';
import { CharacterStage } from './components/CharacterStage';
import { DialogueBox } from './components/DialogueBox';
import { SettingsDrawer } from './components/SettingsDrawer';
import { SettingsProposalCard } from './components/SettingsProposalCard';
import { ToastStack } from './components/ToastStack';
import { activePersonaOf, artFocusOffset, useAppStore } from './store';
import { clampDialogueHeight } from './dialogueSize';
import { usePassthroughZones } from './usePassthroughZones';
import { switchPersona, ws } from './ws';

/** 气泡透明度存在前端（浏览器里没有主进程可问），桌宠的菜单改完会同步过来 */
const BUBBLE_OPACITY_KEY = 'secretaryship.bubbleOpacity';

/** 对话区高度：像素；没有这个键 = 自动（内容驱动） */
const DIALOGUE_HEIGHT_KEY = 'secretaryship.dialogueHeight';

/** 立绘的缩放与位移（X/Y）：都存在前端 localStorage，设置里的三条滑条调 */
const ART_ZOOM_KEY = 'secretaryship.artZoom';
const ART_X_KEY = 'secretaryship.artX';
/*
 * 存的是**手动基准**，不是屏幕上的合成值。
 *
 * 旧键（secretaryship.artY）存的是「手动 + 大小联动」的合成值；重启后按当时大小反推
 * 手动基准，会把「模型只改大小」留下的假偏移算成真的手动位移，之后改大小就越跑越偏
 * （表现为立绘只剩下半身）。换键 = 老合成值一次性作废，回到 0 基准。
 */
const ART_Y_KEY = 'secretaryship.artY.v2';

/**
 * 旧版本（内部代号还叫 shirayuki 时）的设置键前缀。
 *
 * 只用于一次性迁移：老用户的透明度 / 立绘位置 / 对话区高度都存在 shirayuki.* 下，
 * 直接换键名会**静默丢设置**（读不到也不报错，只是回到默认值）。
 * 所以启动时先把旧键搬到新键，搬完删旧键；跑过一次之后这里就只剩空转。
 */
const LEGACY_KEY_SUFFIXES = ['bubbleOpacity', 'dialogueHeight', 'artX'] as const;

function migrateLegacyKeys(): void {
  try {
    for (const suffix of LEGACY_KEY_SUFFIXES) {
      const legacy = `shirayuki.${suffix}`;
      const current = `secretaryship.${suffix}`;
      const value = localStorage.getItem(legacy);
      if (value === null) continue;
      // 新键已经有值时以新键为准（例如用户先在新版里改过一次）
      if (localStorage.getItem(current) === null) localStorage.setItem(current, value);
      localStorage.removeItem(legacy);
    }
  } catch {
    /* 隐私模式等场景用不了 localStorage：保持默认值，不影响启动 */
  }
}

migrateLegacyKeys();

function loadBubbleOpacity(): number {
  try {
    const raw = localStorage.getItem(BUBBLE_OPACITY_KEY);
    if (raw === null) return 1;
    const value = Number(raw);
    if (Number.isFinite(value)) return Math.min(1, Math.max(0, value));
  } catch {
    /* 隐私模式等场景读不到 localStorage，用默认值 */
  }
  return 1;
}

/** 读一个"像素数"设定并夹到合法范围；读不到就用默认值 */
function loadPixels(key: string, min: number, max: number, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (Number.isFinite(value)) return Math.min(max, Math.max(min, Math.round(value)));
  } catch {
    /* 隐私模式等场景读不到 localStorage，用默认值 */
  }
  return fallback;
}

export default function App(): JSX.Element {
  const emotion = useAppStore((s) => s.emotion);
  const personas = useAppStore((s) => s.personas);
  const activePersonaId = useAppStore((s) => s.activePersonaId);
  const bubbleOpacity = useAppStore((s) => s.bubbleOpacity);
  const setBubbleOpacity = useAppStore((s) => s.setBubbleOpacity);
  const artZoom = useAppStore((s) => s.artZoom);
  const artX = useAppStore((s) => s.artX);
  const artY = useAppStore((s) => s.artY);
  const setArtZoom = useAppStore((s) => s.setArtZoom);
  const setArtX = useAppStore((s) => s.setArtX);
  const setArtY = useAppStore((s) => s.setArtY);
  const dialogueHeight = useAppStore((s) => s.dialogueHeight);
  const setDialogueHeight = useAppStore((s) => s.setDialogueHeight);
  const quitPhase = useAppStore((s) => s.quitPhase);
  const quitText = useAppStore((s) => s.quitText);
  const setQuitPhase = useAppStore((s) => s.setQuitPhase);

  // 穿透模式下保持可点的区域（按钮 / 胶囊 / 审批卡），矩形由这个 hook 统一上报
  usePassthroughZones();

  // 首帧就把存下来的透明度读进来（默认不透明）
  useEffect(() => {
    setBubbleOpacity(loadBubbleOpacity());
  }, [setBubbleOpacity]);

  /*
   * 系统表情（例如工具调用期间的「搜索中」）提前解码一次。
   * 这类图动辄 2MB，第一次切过去才现解码会明显卡半拍；
   * 只预热声明为 system 的，角色的普通表情按需加载即可。
   */
  useEffect(() => {
    for (const persona of personas) {
      for (const item of persona.emotions) {
        if (!item.system || !item.exists) continue;
        const preload = new Image();
        preload.src = item.url;
      }
    }
  }, [personas]);

  // 立绘缩放/位移同理：先读存下来的值，再由下面那个 effect 落到 CSS 变量上
  useEffect(() => {
    // 没有存档时默认 100（原图）；老数据不迁移，一律重置
    const zoom = loadPixels(ART_ZOOM_KEY, 50, 200, 100);
    setArtZoom(zoom);
    setArtX(loadPixels(ART_X_KEY, -600, 600, 0));
    // v2 存的就是手动基准，直接读；屏幕上的位置 = 基准 + 当前大小的联动量
    setArtY(loadPixels(ART_Y_KEY, -600, 600, 0));
    // 对话区高度：存的是像素；没存过（或存坏了）= 自动
    try {
      const raw = localStorage.getItem(DIALOGUE_HEIGHT_KEY);
      if (raw !== null) {
        const value = Number(raw);
        if (Number.isFinite(value) && value > 0) setDialogueHeight(clampDialogueHeight(value));
      }
    } catch {
      /* 读不到 localStorage 就按自动 */
    }
  }, [setArtZoom, setArtX, setArtY, setDialogueHeight]);

  /*
   * 对话区高度落到 CSS 变量（同时落盘）。
   * 拖动抓手期间由组件直接写这个变量，不走 state —— 每个像素都重渲染整棵树会卡手；
   * 松手才提交到这里，所以这里只管"最终的稳定值"。
   */
  useEffect(() => {
    const root = document.documentElement;
    if (dialogueHeight === null) {
      root.style.removeProperty('--dialogue-fixed-h');
      try {
        localStorage.removeItem(DIALOGUE_HEIGHT_KEY);
      } catch {
        /* 忽略 */
      }
      return;
    }
    /*
     * 拖动期间不写：那一帧的高度由 DialogueBox 直接控制（它会先切 is-fixed 再量高度），
     * 这里再写一次会把当帧的值覆盖回"拖动开始时的值"，表现为第一下拖不动。
     * 松手时 DialogueBox 会移除 body 上的 is-resizing-dialogue 再提交，这条 effect 那时才生效。
     */
    if (document.body.classList.contains('is-resizing-dialogue')) return;
    root.style.setProperty('--dialogue-fixed-h', `${dialogueHeight}px`);
    try {
      localStorage.setItem(DIALOGUE_HEIGHT_KEY, String(dialogueHeight));
    } catch {
      /* 存不下也不影响本次使用 */
    }
  }, [dialogueHeight]);

  // 窗口换档（小/中/大）或手动缩放后，存的高度可能超过新上限 → 夹回来
  useEffect(() => {
    const onResize = (): void => {
      const current = useAppStore.getState().dialogueHeight;
      if (current === null) return;
      const clamped = clampDialogueHeight(current);
      if (clamped !== current) setDialogueHeight(clamped);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [setDialogueHeight]);

  // 只写 CSS 变量、不走 React 状态：拖动设置里的滑条时不必重渲染整棵树
  useEffect(() => {
    document.documentElement.style.setProperty('--bubble-alpha', String(bubbleOpacity));
    try {
      localStorage.setItem(BUBBLE_OPACITY_KEY, String(bubbleOpacity));
    } catch {
      /* 存不下也不影响本次使用 */
    }
  }, [bubbleOpacity]);

  // 立绘大小 / 位移：只写 CSS 变量 + 落盘（三条各自独立）
  // 大小写成 0.5–2 的倍数，和 `--art-zoom: 1` 的默认值对齐；CSS 用它改布局尺寸而非 transform
  useEffect(() => {
    document.documentElement.style.setProperty('--art-zoom', String(artZoom / 100));
    try {
      localStorage.setItem(ART_ZOOM_KEY, String(artZoom));
    } catch {
      /* 存不下也不影响本次使用 */
    }
  }, [artZoom]);

  // 焦点联动量随大小变化；窗口尺寸变了（stage 高度变）也要重算
  useEffect(() => {
    const apply = (): void => {
      document.documentElement.style.setProperty(
        '--art-focus-y',
        `${artFocusOffset(useAppStore.getState().artZoom)}px`,
      );
    };
    apply();
    window.addEventListener('resize', apply);
    return () => window.removeEventListener('resize', apply);
  }, [artZoom]);

  useEffect(() => {
    document.documentElement.style.setProperty('--art-x', `${artX}px`);
    try {
      localStorage.setItem(ART_X_KEY, String(artX));
    } catch {
      /* 存不下也不影响本次使用 */
    }
  }, [artX]);

  useEffect(() => {
    document.documentElement.style.setProperty('--art-y', `${artY}px`);
    try {
      // 只存手动基准；大小联动量由 --art-focus-y 单独算，不写进来
      localStorage.setItem(ART_Y_KEY, String(artY));
    } catch {
      /* 存不下也不影响本次使用 */
    }
  }, [artY]);

  /*
   * 手动改界面 → 顺手更新服务端快照。
   * 卡片上的「旧 → 新」要来自当前设备，否则角色改窗口时会拿过期值做 diff。
   * 页面刚打开/重连时也会跑一次，正好把本地值告诉新连接。
   */
  useEffect(() => {
    ws.sendUiState({ bubbleOpacity, artZoom, artX, artY: artY + artFocusOffset(artZoom) });
  }, [bubbleOpacity, artZoom, artX, artY]);

  // 桌面主进程（右键/托盘菜单、拖拽改尺寸）改了窗口或气泡 → 同步给服务端
  useEffect(() => {
    const api = window.secretaryship;
    if (!api) return;
    return api.onState((state) => {
      ws.sendUiState({ windowSize: state.windowSize, bubbleOpacity: state.bubbleOpacity });
    });
  }, []);

  // 主进程菜单里的操作 → 同步到界面与后端
  useEffect(() => {
    const api = window.secretaryship;
    if (!api) return;

    const offEmotion = api.onSetEmotion((value) => {
      // 表情集跟着当前角色：13 个自定义表情也能认出来
      const state = useAppStore.getState();
      const declared = optionsFromPersona(activePersonaOf(state)?.emotions ?? []);
      const resolved = resolveEmotion(value, declared.length > 0 ? declared : baseEmotionOptions());
      if (!resolved) return;
      state.setEmotion(resolved);
      ws.setEmotion(resolved);
    });
    const offSettings = api.onOpenSettings(() => useAppStore.getState().setSettingsOpen(true));
    const offPersona = api.onSetPersona((id) => {
      if (id) void switchPersona(id);
    });
    const offBubble = api.onBubbleOpacity((value) => setBubbleOpacity(value));
    /*
     * 右键菜单「对话区高度：恢复自动」。
     * 用可选调用兜一下：桌宠的 preload 是构建产物，改了 preload 源码但没重新构建时
     * 这里会拿到 undefined —— 直接调用会让整个 App 崩掉（白屏），不值得。
     */
    const offDialogueReset =
      api.onDialogueHeightReset?.(() => setDialogueHeight(null)) ?? (() => undefined);
    // 退出流程：主进程决定阶段与台词，这里只负责显示
    const offQuit = api.onQuitPhase?.((event) => setQuitPhase(event.phase, event.text)) ?? (() => undefined);

    return () => {
      offEmotion();
      offSettings();
      offPersona();
      offBubble();
      offDialogueReset();
      offQuit();
    };
  }, [setBubbleOpacity, setDialogueHeight, setQuitPhase]);

  /*
   * 退出台词回执：主进程收到它才继续往下走（然后 app.exit）。
   *
   * 两个 rAF：第一帧 React 把新状态提交到 DOM，第二帧浏览器才真正合成上屏。
   * 只等一个 rAF 时，「写好了。」偶尔会来不及出现。
   */
  useEffect(() => {
    if (!quitPhase) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => window.secretaryship?.ackQuitPhase());
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [quitPhase, quitText]);

  // 当前状态回传主进程，右键菜单/托盘里的勾选才能对上
  // （退出中的「写日记中」是临时表情，不该写进主进程的 lastEmotion）
  useEffect(() => {
    if (quitPhase) return;
    window.secretaryship?.notifyEmotion(emotion);
  }, [emotion, quitPhase]);

  useEffect(() => {
    if (activePersonaId) window.secretaryship?.notifyPersona(activePersonaId);
  }, [activePersonaId]);

  const onContextMenu = (event: React.MouseEvent): void => {
    const api = window.secretaryship;
    if (!api) return; // 浏览器里保留原生右键菜单，方便调试
    event.preventDefault();
    api.showContextMenu({ emotion, personaId: activePersonaId });
  };

  return (
    <div className="app" onContextMenu={onContextMenu}>
      <div className="app__bg" />
      <CharacterStage />
      <DialogueBox />
      <BottomBar />
      <SettingsDrawer />
      {/*
       * 这两层是独立的 fixed 覆盖层，层级都写在 styles.css 里：
       * 审批卡 30（压过抽屉的 20，盖住输入行）、胶囊 40（提示最上，别被任何面板挡住）。
       */}
      <SettingsProposalCard />
      <ToastStack />
    </div>
  );
}
