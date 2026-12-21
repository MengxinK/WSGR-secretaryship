import { useEffect, useRef, useState } from 'react';
import { DIALOGUE_PANEL_URL } from './panelAsset';
import { activePersonaOf, useAppStore } from '../store';
import { clampDialogueHeight } from '../dialogueSize';
import { UndoToastTray } from './UndoToastTray';
import { useWindowDrag } from '../useWindowDrag';
import { ws } from '../ws';

/** 单张图片的压缩上限：1280px 最长边 + JPEG 0.82，通常 100~400KB */
const MAX_IMAGE_EDGE = 1280;
const IMAGE_QUALITY = 0.82;
const MAX_IMAGE_FILE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_DATA_CHARS = 3_500_000;

/**
 * 输入框按内容长高，最高 96px（与 styles.css 的 max-height 对齐，超出后内部滚动）。
 * 以前 JS 写 140、CSS 卡 96，多出来的部分被直接裁掉。
 */
const INPUT_MAX_HEIGHT = 96;
function fitTextarea(el: HTMLTextAreaElement): void {
  /*
   * 空输入不量 scrollHeight：Chromium 会把折行的占位符也算进去
   * （实测长名字占位符两行时 scrollHeight=64，有字后才是 42），
   * 结果就是「没打字时两行高、输入一个字又缩回一行」。
   */
  if (el.value.length === 0) {
    el.style.height = '';
    return;
  }
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, INPUT_MAX_HEIGHT)}px`;
}

/** 占位符里的角色名太长就截断，别让一句提示自己折行 */
const PLACEHOLDER_NAME_MAX = 8;
function placeholderName(name: string): string {
  return name.length > PLACEHOLDER_NAME_MAX
    ? `${name.slice(0, PLACEHOLDER_NAME_MAX)}…`
    : name;
}

/** 把剪贴板图片压成 data URL，既省流量也避免 WS 消息过大 */
async function compressImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 不可用');
    // JPEG 没有透明通道，先铺白底，避免透明区域变黑
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
  } finally {
    bitmap.close?.();
  }
}

export function DialogueBox(): JSX.Element {
  const messages = useAppStore((s) => s.messages);
  const busy = useAppStore((s) => s.busy);
  const connected = useAppStore((s) => s.connected);
  const appendUser = useAppStore((s) => s.appendUser);
  // 有待确认的设置提案时整行停用：卡片盖在上面，草稿保留在本地 state 里，卡片消失后自动回来
  const blocked = useAppStore((s) => s.pending !== null);
  /** 角色切换中：输入禁用，显示「请稍后……」 */
  const switching = useAppStore((s) => s.switchingPersona);
  const switchingTo = useAppStore((s) => s.switchingTo);
  // 占位符跟着当前人格走：切换角色后立刻变成「对雪见说……」。
  const activePersonaName = useAppStore((s) => activePersonaOf(s)?.name ?? '你的秘书舰');
  // 对话区高度：null = 自动（内容驱动）
  const dialogueHeight = useAppStore((s) => s.dialogueHeight);
  const setDialogueHeight = useAppStore((s) => s.setDialogueHeight);
  // 退出流程：输入锁死，台词只在展示层出现（不进 messages）
  const quitPhase = useAppStore((s) => s.quitPhase);
  const quitText = useAppStore((s) => s.quitText);

  const [draft, setDraft] = useState('');
  const [draftImage, setDraftImage] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  /*
   * 窄窗（330 那一档）里输入框只剩十来个字的宽度，带示例的占位符会被截成两行。
   * 所以按宽度分两档：宽窗给"试试「现在几点了」"的引导，窄窗回退成原来那句短的。
   */
  const [narrow, setNarrow] = useState(
    () => window.matchMedia('(max-width: 380px)').matches,
  );
  /** 「还在回复中」的提示（只由 Enter 触发：按钮此时本来就是灰的） */
  const [busyHint, setBusyHint] = useState<string | null>(null);
  const busyHintTimer = useRef<ReturnType<typeof setTimeout>>();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  /*
   * 退出台词出现时把对话区滚到底。
   *
   * 气泡是追加在列表末尾的，而这里的滚动一直靠事件里显式调 autoScroll() ——
   * 退出阶段 applyEvent 被整个丢弃，没有人再滚，新气泡就停在可视区下面，
   * 看起来像是被输入行挡住了。用 instant：这时候不该有平滑滚动，600ms 后就要退出。
   */
  useEffect(() => {
    if (!quitText) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
  }, [quitText]);
  /** 一次拖动过程的现场（起点高度、最新高度、是否原本贴底、是否已经真的开始拖、内容锚点） */
  const resizeRef = useRef<{
    startY: number;
    startH: number;
    last: number;
    atBottom: boolean;
    started: boolean;
    /** 本次拖动的锚点：视口底边对应的内容坐标（scrollTop + 视口高度） */
    anchor: number;
  } | null>(null);
  const onMouseDown = useWindowDrag();

  /**
   * 是否显示「正在输入……」占位气泡。
   *
   * 为什么是派生而不是往 messages 里塞一条假消息：流式续写只认"最后一条是
   * streaming 的 assistant"，塞一条进去会把回复劈成两半（就是之前 notice 那个坑）。
   * 这里只判断"在等、且还没有流式气泡"，真气泡出现的那一刻它自己就消失了。
   */
  const hasStreaming = messages.some((message) => message.role === 'assistant' && message.streaming);
  const showTyping = busy && !hasStreaming;

  /** 2 秒后自动消失，避免提示一直挂在那儿 */
  const flashBusyHint = (text: string): void => {
    setBusyHint(text);
    if (busyHintTimer.current) clearTimeout(busyHintTimer.current);
    busyHintTimer.current = setTimeout(() => setBusyHint(null), 2000);
  };

  useEffect(
    () => () => {
      if (busyHintTimer.current) clearTimeout(busyHintTimer.current);
    },
    [],
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (el) fitTextarea(el);
  }, [draft]);

  /*
   * 窗口变窄/变宽时也要重算：换行变了，同一段文字可能需要两行。
   * 以前只在 draft 变化时算，窄窗 resize 之后高度还停在上一档，表现就是
   * 「内容超过一行但只显示一行」（滚动条只是被藏起来，根因在这里）。
   */
  useEffect(() => {
    const onResize = (): void => {
      const el = textareaRef.current;
      if (el) fitTextarea(el);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 380px)');
    const sync = (): void => setNarrow(query.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  /*
   * 顶部淡出高度跟着"实际高度"走（见 styles.css 里 --dialogue-fade 的公式）：
   * 矮的时候几乎没有淡出，高的时候最多约 1.5 个气泡。
   * 用 ResizeObserver 而不是在拖动回调里算 —— 自动模式下高度由内容决定，这里也要跟得上。
   * 只写 CSS 变量、不 setState：改高度不该触发整棵树重渲染。
   *
   * 拖动期间**不更新**：蒙版尺寸每帧变一次会重绘整块（透明窗口 + 底下立绘，成本不低），
   * 表现为拖动时画面发抖。拖动期间用拖动开始那一刻的淡出，松手后再补一次。
   */
  const syncFadeRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sync = (): void => {
      el.style.setProperty('--dialogue-h', `${Math.round(el.getBoundingClientRect().height)}px`);
    };
    syncFadeRef.current = sync;
    sync();
    const observer = new ResizeObserver(() => {
      if (document.body.classList.contains('is-resizing-dialogue')) return;
      sync();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      syncFadeRef.current = () => undefined;
    };
  }, []);

  /**
   * 拖动上沿调整对话区高度。
   *
   * 两个刻意的细节：
   *  1. **按住不动不改变任何东西**：一次单击（没拖）不该把高度从"自动"跳成固定；
   *  2. **第一次真的移动才切固定高度模式**：自动模式下框高 = 内容高，往上拖它也不会长
   *     （内容还没顶到上限），看起来就像"拖不动"。切固定后再拖，所见即所得。
   */
  const onResizeStart = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const el = scrollRef.current;
    if (!el) return;
    const height = el.getBoundingClientRect().height;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    resizeRef.current = {
      startY: event.clientY,
      startH: height,
      last: height,
      atBottom,
      started: false,
      anchor: 0,
    };
    try {
      // 捕获指针：拖出 12px 的抓手范围后仍能继续收到 move
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* 合成事件 / 指针已失效时没有捕获也能拖，只是出了范围会断 */
    }
  };

  /**
   * 把高度改到 next，并让**视口底边**重新对齐到本次拖动开始时记下的内容锚点。
   *
   * 为什么是"锚点重算"而不是"逐帧累加"：累加式补偿一旦撞到边界就会丢位移 ——
   * 比如放大时 `scrollTop` 已经到 0、没法再往上滚，那 80px 就"丢了"；
   * 缩回去时又按 80px 补上，于是**来回拖一次就整体漂移一次**（真实 bug）。
   * 改成每次拖动只记一次锚点（内容坐标 = scrollTop + 视口高度），每帧用
   * `scrollTop = 锚点 - 新高度` 重算：方向无关、不累积，浏览器负责夹到合法范围。
   *
   * 不再读一次 `getBoundingClientRect()` 来"确认新高度"：高度就是我们刚设的 next
   * （`.dialogue__scroll` 是 border-box，height 直接等于渲染高度）。少一次强制同步布局，
   * 拖动时每帧都做的话会明显卡顿/抖动。
   */
  const applyFixedHeight = (next: number, anchor: number): void => {
    const el = scrollRef.current;
    if (!el) return;
    document.documentElement.style.setProperty('--dialogue-fixed-h', `${next}px`);
    /*
     * 先读一次布局（触发布局），再写 scrollTop。
     * 不读的话，赋值会按**旧高度**的滚动上限被夹一次，等新高度生效再夹一次 ——
     * 一帧里被夹两回，看起来就是"抖"。读属性本身很便宜（布局反正已经被改高度触发了）。
     */
    void el.clientHeight;
    el.scrollTop = anchor - next;
  };

  const onResizeMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = resizeRef.current;
    if (!drag) return;
    const delta = drag.startY - event.clientY; // 往上拖 = 正值
    if (!drag.started) {
      if (Math.abs(delta) < 3) return; // 还没真的拖：保持"自动"不动
      drag.started = true;
      /*
       * 进入固定模式：夹一次起点高度（自动模式下可能只有 6px），记下本次拖动的锚点，
       * 并把 is-fixed 直接加上 —— React 重渲染是异步的，这一帧如果只靠 state，
       * 高度还没切到固定模式，紧接着的补偿会量不到真实变化。
       */
      drag.startH = clampDialogueHeight(drag.startH);
      drag.last = drag.startH;
      const el = scrollRef.current;
      // 锚点 = 视口底边当前对应的内容坐标；用带小数的高度，避免 DPI 下取整误差累积
      drag.anchor = el ? el.scrollTop + el.getBoundingClientRect().height : 0;
      setDialogueHeight(drag.startH);
      el?.classList.add('is-fixed');
      document.body.classList.add('is-resizing-dialogue');
    }
    // 往上拖 = 变高（clientY 变小），所以是减
    const next = clampDialogueHeight(drag.startH - (event.clientY - drag.startY));
    drag.last = next;
    applyFixedHeight(next, drag.anchor);
  };

  const onResizeEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = resizeRef.current;
    if (!drag) return;
    resizeRef.current = null;
    /*
     * 收尾：原本就贴底的，松手后再钉一次底（补偿逻辑已经保证，这里只是兜底，
     * 顺带消化掉像素级的取整误差）。**要在移除 is-resizing-dialogue 之前做**，
     * 那个类会把 scroll-behavior 切成 auto，否则这次赋值会被平滑滚动拖成一小段动画。
     */
    if (drag.started && drag.atBottom) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    document.body.classList.remove('is-resizing-dialogue');
    // 拖动期间淡出是冻结的，这里补算一次（松手后的高度）
    syncFadeRef.current();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
    // 松手才落盘（拖动期间只写 CSS 变量）；只是单击就什么都不做
    if (drag.started) setDialogueHeight(drag.last);
  };

  const attachImage = async (file: File): Promise<void> => {
    setImageError(null);
    if (file.size > MAX_IMAGE_FILE_BYTES) {
      setImageError('图片太大（最大 12MB）');
      return;
    }
    try {
      const data = await compressImage(file);
      if (data.length > MAX_IMAGE_DATA_CHARS) {
        setImageError('图片压缩后仍然太大，换一张试试');
        return;
      }
      setDraftImage(data);
    } catch {
      setImageError('图片读取失败，换一张试试');
    }
  };

  const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (!file) continue;
      event.preventDefault();
      void attachImage(file);
      return;
    }
  };

  const submit = (): void => {
    /*
     * 审批期间直接 return：卡片虽然盖住了输入行，键盘回车、辅助技术或将来别的
     * 调用方都可能绕过来，守卫放在这里才算真拦住了。**不清空草稿** ——
     * 它只活在本地 state 里，卡片一消失用户还能接着发。
     */
    if (blocked) return;
    // 切换角色期间后端也会拦；这里拦住是为了让"按了没反应"变成一句明确的话
    if (switching) {
      flashBusyHint('正在切换角色，稍等…');
      return;
    }
    // 退出流程已经开始：这条消息不会再被处理，直接吞掉（草稿保留）
    if (quitPhase) return;
    const text = draft.trim();
    if (!text && !draftImage) return;
    if (!connected) return;
    /*
     * 回复还没结束时按钮是灰的，只有敲 Enter 能走到这儿。以前这里是静默 return，
     * 看起来像"按坏了"；现在给一句提示（不排队、不打断，行为不变）。
     */
    if (busy) {
      flashBusyHint('还在回复中，这条说完再发');
      return;
    }
    appendUser(text, draftImage ?? undefined);
    ws.sendUserMessage(text, draftImage ?? undefined);
    setDraft('');
    setDraftImage(null);
    setImageError(null);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    // 拖动区 3/3：整个气泡区（`.dialogue`）。按住气泡之间的空白、上下留白都能拖窗口；
    // 滚轮滚动不受影响（滚轮不经过 mousedown）。
    // 气泡卡片（`.bubble__body`）例外：它挂了 no-drag，按下交给浏览器做原生选字，
    // 否则 startDrag 会让窗口跟着光标走，选区永远是 0 长度，一个字都选不上。
    // 这里 4px 阈值只负责区分「拖动过」和「单击」，用来吞掉拖动结束后的误点击。
    <section className="dialogue" onMouseDown={onMouseDown}>
      {/*
       * 气泡区 + 上沿的隐形抓手。
       * 为什么抓手在滚动容器**外面**：滚动容器挂了 mask（顶部淡出），
       * 把抓手放进蒙版里虽然仍能命中，但它的可视/命中会随蒙版变化，不如放在外面干净。
       */}
      <div className="dialogue__bubbles">
        <div
          className="dialogue__resizer no-drag"
          role="separator"
          aria-label="调整对话区高度"
          title="上下拖动调整高度，双击恢复自动"
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onDoubleClick={() => setDialogueHeight(null)}
        />
        {/* 淡出遮罩由 styles.css 挂在 .dialogue__scroll（装气泡的滚动容器）的上沿 */}
        <div
          ref={scrollRef}
          className={`dialogue__scroll${dialogueHeight === null ? '' : ' is-fixed'}`}
          id="message-scroll"
        >
          {/* 内容底部对齐：固定高度比内容高时，空出来的位置留在顶部（聊天界面习惯） */}
          <div className="dialogue__list">
            {messages.map((message) => (
              <div key={message.id} className={`bubble bubble--${message.role}`}>
            <div className="bubble__body no-drag">
              {message.image && (
                <img className="bubble__image" src={message.image} alt="发送的图片" draggable={false} />
              )}
              {(message.text || message.streaming) && (
                <p className="bubble__text">
                  {message.text}
                  {message.streaming && <span className="caret" />}
                </p>
              )}
            </div>
          </div>
        ))}
          {/*
           * 「正在输入……」：发出去到第一个字之间、以及"模型只调了工具还没开口"的那几秒，
           * 这里给个占位。真气泡一出现它就消失，视觉上像是被替换掉了。
           */}
          {showTyping && (
            <div className="bubble bubble--assistant bubble--typing" role="status" aria-live="polite">
              <div className="bubble__body no-drag">
                <p className="bubble__text">
                  正在输入……
                  <span className="caret" />
                </p>
              </div>
            </div>
          )}
          {/*
           * 退出台词：系统固定文案，只在这里显示。
           * 「preparing」阶段没有台词（只是锁输入 + 换脸），所以按 text 判断。
           */}
          {quitText && (
            <div className="bubble bubble--assistant bubble--quit" role="status" aria-live="polite">
              <div className="bubble__body no-drag">
                <p className="bubble__text">{quitText}</p>
              </div>
            </div>
          )}
          </div>
        </div>
      </div>

      {/*
       * 待发送图片的预览条。它不在 .dialogue__input 里，但仍是 .dialogue 的子元素，
       * 所以必须 no-drag + 阻止 mousedown 冒泡，否则按住预览条会把窗口拖走。
       */}
      {(draftImage || imageError) && (
        <div
          className="dialogue__attachment no-drag"
          onMouseDown={(event) => event.stopPropagation()}
        >
          {draftImage && (
            <>
              <img src={draftImage} alt="待发送图片" draggable={false} />
              <span className="dialogue__attachment-label">待发送图片</span>
              <button
                type="button"
                className="dialogue__attachment-remove"
                title="移除图片"
                onClick={() => {
                  setDraftImage(null);
                  setImageError(null);
                }}
              >
                移除
              </button>
            </>
          )}
          {imageError && <span className="dialogue__attachment-error">{imageError}</span>}
        </div>
      )}

      {/* 带「撤销」的胶囊贴着输入行（它是操作，不是通知；见 UndoToastTray 的注释） */}
      <UndoToastTray />

      {/*
       * 面板贴图只贴在这一行（输入框 + 发送按钮），气泡区保持透明，
       * 所以 CSS 变量挂在这里而不是外层 section 上。
       * 为什么不把底图写进 styles.css 的 url()：构建器不接管该路径，打包后会 404，
       * 详见 panelAsset.ts 的说明。
       *
       * 拖动区 2/2：整行的边框区与内边距（左右护轨、上下留白）。
       * textarea 与发送按钮不在拖动区内 —— useWindowDrag 会按
       * `closest('button, input, textarea…')` 放行给它们。
       * 注意：**这里不要再挂 onMouseDown**。输入行是 .dialogue 的子元素，
       * 按下会冒泡到外层 section，那里已经挂了一次；再挂一次会让同一次按下
       * 触发两次 startDrag（日志里同毫秒两条「拖拽开始」，还会多跑一遍尺寸纠正）。
       */}
      <div
        className="dialogue__input"
        style={{ '--dialogue-panel': DIALOGUE_PANEL_URL } as React.CSSProperties}
      >
        {/* 「这里能拖」的视觉提示：护轨是纯装饰，没有别的元素能表达可拖动 */}
        <span className="dialogue__grip" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
        <textarea
          ref={textareaRef}
          value={draft}
          rows={1}
          /*
           * 占位符本来只留一句短的，但角色名可能很长（可能有 20+ 字），
           * 一句提示会自己折行。名字先截到 8 字；高度也不再量占位符。
           */
          placeholder={
            connected
              ? switching
                ? `请稍后……（正在叫${placeholderName(switchingTo ?? '新角色')}来）`
                : narrow
                  ? `对${placeholderName(activePersonaName)}说……`
                  : `对${placeholderName(activePersonaName)}说……（试试「现在几点了」）`
              : '正在连接后端…'
          }
          title={connected ? 'Enter 发送 / Shift+Enter 换行' : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          disabled={!connected || blocked || switching || quitPhase !== null}
        />
        <button
          className="btn btn--primary"
          onClick={submit}
          disabled={!connected || busy || switching || blocked || quitPhase !== null || (!draft.trim() && !draftImage)}
        >
          {busy ? '…' : '发送'}
        </button>

        {/*
         * Enter 被吞时的提示：绝对定位在输入行上沿，不参与布局 ——
         * 否则每次弹提示都会把气泡区顶一下。
         */}
        {busyHint && (
          <div className="dialogue__busy-hint" role="status">
            {busyHint}
          </div>
        )}
      </div>
    </section>
  );
}
