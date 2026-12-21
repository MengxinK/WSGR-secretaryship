import { useCallback, type MouseEvent } from 'react';

/** 超过这个位移就认为是「拖动窗口」而不是「点击」 */
const DRAG_THRESHOLD = 4;

/** 拖动期间挂在 <body> 上：光标由 grab 变成握紧的 grabbing */
const DRAGGING_CLASS = 'is-dragging';

/**
 * 按住**指定的拖动区**拖动桌宠窗口。
 *
 * 拖动区是白名单式的，只有挂了本 hook 的元素才算：
 * 立绘舞台（`.stage`，2026-11-14 恢复）、气泡区（`.dialogue`）、输入行面板的边框区（`.dialogue__input`）。
 * 底栏空隙**不是**拖动区 —— 那里按钮密集，避免点偏了把窗口拖走。
 *
 * - 黑名单排除按钮/输入框等交互元素，所以输入行里点 textarea、点发送都不会触发拖动；
 * - 区分「拖」和「点」：拖动过就吞掉随后的 click，避免拖一下顺手点到别的东西；
 * - 浏览器里 window.secretaryship 不存在，直接不做事。
 */
export function useWindowDrag(): (event: MouseEvent<HTMLElement>) => void {
  return useCallback((event: MouseEvent<HTMLElement>) => {
    const api = window.secretaryship;
    if (!api || event.button !== 0) return;

    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, select, label, .no-drag')) return;

    /*
     * 用 screenX/screenY 而不是 clientX/clientY 判断「有没有真的拖动」。
     *
     * 窗口是跟着光标走的，所以拖动期间光标相对窗口（client 坐标）几乎不变；
     * 用 client 坐标算位移，moved 常常一直是 false，松手后的 click 就吞不掉，
     * 容易在拖完窗口后顺手点到按钮。screen 坐标才是鼠标在屏幕上的真实位移。
     */
    const startX = event.screenX;
    const startY = event.screenY;
    let moved = false;
    let ended = false;

    const onMove = (moveEvent: globalThis.MouseEvent): void => {
      if (Math.hypot(moveEvent.screenX - startX, moveEvent.screenY - startY) > DRAG_THRESHOLD) {
        moved = true;
      }
    };

    // setDragging 只在真的进入拖动（超过阈值）或收手时调用，单击不会闪一下光标
    const setDragging = (on: boolean): void => {
      document.body.classList.toggle(DRAGGING_CLASS, on);
    };

    api.startDrag();
    window.addEventListener('mousemove', onMove, true);

    const stop = (): void => {
      if (ended) return;
      ended = true;
      api.endDrag();
      setDragging(false);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
      window.removeEventListener('mouseleave', stop);
      window.removeEventListener('mousemove', onFirstMove, true);

      if (moved) {
        const swallow = (clickEvent: Event): void => {
          clickEvent.stopPropagation();
          clickEvent.preventDefault();
        };
        window.addEventListener('click', swallow, true);
        setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      }
    };

    /** 第一次真的移动了才换上「握紧」光标 */
    const onFirstMove = (moveEvent: globalThis.MouseEvent): void => {
      if (Math.hypot(moveEvent.screenX - startX, moveEvent.screenY - startY) > DRAG_THRESHOLD) {
        setDragging(true);
      }
    };

    window.addEventListener('mousemove', onFirstMove, true);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
    window.addEventListener('mouseleave', stop);
  }, []);
}
