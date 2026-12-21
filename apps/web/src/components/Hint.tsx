import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** 悬浮打开 / 移开关闭的延迟：开要快，关要留够时间把指针移进浮层 */
const OPEN_DELAY = 120;
const CLOSE_DELAY = 180;
const GAP = 6;
const MARGIN = 8;
const DEFAULT_WIDTH = 280;

/**
 * 当前有没有浮层开着。
 * 抽屉的 ESC 是「关整个抽屉」，浮层开着时应该先关浮层 —— 抽屉那边靠这个判断。
 */
let openCount = 0;
export function anyHintOpen(): boolean {
  return openCount > 0;
}

interface HintProps {
  /** 无障碍名称，也是按钮的 title 前的说明，默认「说明」 */
  label?: string;
  /** 浮层最大宽度，默认 280（小窗 360 时两侧还能留出边距） */
  width?: number;
  children: React.ReactNode;
}

/**
 * 圈里的问号 + 悬浮说明。
 *
 * 为什么不用纯 CSS 的 `:hover > .tip`：抽屉面板 `.drawer__panel` 是 `overflow: hidden`，
 * 滚动区又是 `overflow-y: auto`，绝对定位的浮层一出边界就被裁掉。所以这里用
 * `position: fixed` + 量按钮矩形来定位，并渲染到 body（createPortal），同时处理
 * 上下翻转与视口夹取 —— 小窗里浮层只能往左、贴底时还得弹到上方。
 *
 * 三种打开方式缺一不可：hover（鼠标）、click（固定住，方便选中文字）、focus（键盘）。
 * 只做 hover 的话，键盘用户永远看不到这些说明。
 */
export function Hint({ label = '说明', width = DEFAULT_WIDTH, children }: HintProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0 });

  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popId = useId();

  const clearTimer = (): void => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const show = (delay: number): void => {
    clearTimer();
    timer.current = setTimeout(() => setOpen(true), delay);
  };

  const hide = (delay: number): void => {
    clearTimer();
    timer.current = setTimeout(() => {
      setOpen(false);
      setPinned(false);
    }, delay);
  };

  const place = useCallback((): void => {
    const btn = btnRef.current;
    const pop = popRef.current;
    if (!btn || !pop) return;
    const rect = btn.getBoundingClientRect();
    // 触发按钮被滚出视口时直接收起：否则浮层会被夹到顶部，跟内容脱节
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setOpen(false);
      setPinned(false);
      return;
    }
    const w = Math.min(width, window.innerWidth - MARGIN * 2);
    const h = pop.offsetHeight;

    // 默认与按钮左对齐；右侧放不下就往左推，但不出视口
    let left = rect.left;
    left = Math.max(MARGIN, Math.min(left, window.innerWidth - w - MARGIN));

    // 默认向下；下面放不下就翻到上方，两边都放不下时夹在视口里（浮层自己滚动）
    let top = rect.bottom + GAP;
    if (top + h > window.innerHeight - MARGIN) top = rect.top - h - GAP;
    top = Math.max(MARGIN, Math.min(top, window.innerHeight - h - MARGIN));

    setPos({ left, top });
  }, [width]);

  // 打开后的第一帧就量一次；之后的滚动 / 改窗口大小跟着重算
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const onScroll = (): void => place();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    openCount += 1;
    return () => {
      openCount -= 1;
    };
  }, [open]);

  // ESC 只关浮层：capture 阶段拦下，抽屉挂在 window 冒泡阶段的处理器就不会收到
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      hide(0);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  // 点浮层/按钮以外的地方收起（只对「点开固定」的浮层生效）
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      setPinned(false);
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  useEffect(() => clearTimer, []);

  return (
    <span className="hint">
      <button
        ref={btnRef}
        type="button"
        className="hint__btn"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? popId : undefined}
        onClick={() => {
          if (pinned) {
            setPinned(false);
            setOpen(false);
          } else {
            clearTimer();
            setPinned(true);
            setOpen(true);
          }
        }}
        onMouseEnter={() => {
          if (!open) show(OPEN_DELAY);
        }}
        onMouseLeave={() => {
          if (!pinned) hide(CLOSE_DELAY);
        }}
        onFocus={() => {
          clearTimer();
          setOpen(true);
        }}
        onBlur={() => {
          if (!pinned) hide(0);
        }}
      >
        ?
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            id={popId}
            role="tooltip"
            className="hint__pop"
            style={{ left: pos.left, top: pos.top, width: Math.min(width, window.innerWidth - MARGIN * 2) }}
            onMouseEnter={() => clearTimer()}
            onMouseLeave={() => {
              if (!pinned) hide(CLOSE_DELAY);
            }}
          >
            {children}
          </div>,
          document.body,
        )}
    </span>
  );
}
