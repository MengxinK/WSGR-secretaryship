import { useCallback, useEffect, useState, type ChangeEvent } from 'react';

/** 拖动中挂在 <body> 上：让设置面板淡出、给浮层让路（见 styles.css 的 .is-art-dragging） */
const DRAGGING_CLASS = 'is-art-dragging';

export interface DragIndicator {
  /** 拖动期间应该显示在浮层里的数值文案，没在拖就是 null */
  label: string | null;
  /** 直接给 <input type="range"> 的受控值 */
  value: number;
  onChange(event: ChangeEvent<HTMLInputElement>): void;
  onMouseUp(): void;
  onTouchEnd(): void;
  onKeyUp(): void;
  /** 预设按钮用：直接跳到某个值并落盘 */
  jump(next: number): void;
}

/**
 * 「立绘缩放 / 位移」三条滑条共用的拖动逻辑。
 *
 * 做三件事：
 *  1. **手感优先**：拖动期间只改本地 state + 直接写 CSS 变量，不碰 store
 *     （每个像素都重渲染整棵树的话滑条会卡手），松手才落盘；
 *  2. **拖动时让设置面板淡出**（A 方案）：给 `<body>` 挂 `.is-art-dragging`，
 *     面板由 CSS 淡成透明并让出点击；**组件保持挂载**，否则滑条会在拖动中途被
 *     卸载、拖拽当场中断（这是不选择"直接隐藏面板"的原因）；
 *  3. 维护一个浮层数值文案，拖动时显示在窗口顶部，让人知道现在调到多少。
 *
 * @param value 已落盘的值（来自 store）
 * @param commit 松手时把最终值写进 store
 * @param apply 把"预览值"写到 CSS 变量上（各轴自己的换算放这里，例如上下轴要取反）
 * @param format 浮层文案，例如 (v) => `立绘缩放 150px`
 */
export function useDragIndicator(
  value: number,
  commit: (next: number) => void,
  apply: (next: number) => void,
  format: (next: number) => string,
): DragIndicator {
  const [dragging, setDragging] = useState<number | null>(null);

  const finish = useCallback((): void => {
    setDragging((pending) => {
      if (pending !== null) commit(pending);
      return null;
    });
  }, [commit]);

  /*
   * 拖动中给 body 挂类；组件卸载（关掉设置面板）也要清掉，避免类留在 body 上。
   *
   * 这里是整个「拖完设置面板变透明、点不到任何按钮」bug 的兜底：
   * 拖动期间面板被 CSS 设成 pointer-events:none，range 可能收不到 mouseup
   * （窗口在拖动中被切成穿透、或指针在窗口外松手），类就会永远留着。
   * 所以除了滑条自己的 onMouseUp，还在 window 上兜底收尾；鼠标一旦处于
   * “没按键”状态也立刻收尾，保证面板一定能恢复可点。
   */
  useEffect(() => {
    if (dragging === null) return;
    document.body.classList.add(DRAGGING_CLASS);
    // 拖动期间窗口必须保持可点（CharacterStage 也会在 mousemove 时强制 send(true)）
    window.secretaryship?.setStageHit(true);

    const stop = (): void => finish();
    const onMove = (event: MouseEvent): void => {
      // mouseup 被吞掉时（穿透 / 窗口外松手），指针一动就能发现已经松开
      if (event.buttons === 0) finish();
    };
    window.addEventListener('mouseup', stop, true);
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    window.addEventListener('blur', stop);
    window.addEventListener('mousemove', onMove, true);

    return () => {
      document.body.classList.remove(DRAGGING_CLASS);
      window.removeEventListener('mouseup', stop, true);
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      window.removeEventListener('blur', stop);
      window.removeEventListener('mousemove', onMove, true);
    };
  }, [dragging, finish]);

  const onChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>): void => {
      const next = Number(event.target.value);
      setDragging(next);
      apply(next);
    },
    [apply],
  );

  const jump = useCallback(
    (next: number): void => {
      apply(next);
      commit(next);
      setDragging(null);
    },
    [apply, commit],
  );

  return {
    label: dragging === null ? null : format(dragging),
    value: dragging ?? value,
    onChange,
    onMouseUp: finish,
    onTouchEnd: finish,
    onKeyUp: finish,
    jump,
  };
}

/** 拖动浮层：只有拖动期间才显示，内容是一行数值 */
export function DragReadout({ label }: { label: string | null }): JSX.Element {
  return (
    <div className={`drag-readout${label ? ' is-on' : ''}`} aria-live="polite">
      {label ?? ''}
    </div>
  );
}
