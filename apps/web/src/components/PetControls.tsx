import { useEffect, useLayoutEffect, useState } from 'react';
import type { PetState } from '../pet';

/**
 * 桌宠控制按钮（只在 Electron 桌宠壳里出现，浏览器里返回 null）。
 *
 * 文案刻意收短成两个字（原来「鼠标穿透」「已置顶」/「未置顶」）：
 * 小档窗口只有 360px 宽，底部栏一行要装下状态点 + 这两颗 + 人格 + 三键胶囊 + 齿轮。
 * 开/关状态由 `.is-on` 高亮表示，悬停有完整说明。
 */
export function PetControls(): JSX.Element | null {
  const api = window.secretaryship;
  const [state, setState] = useState<PetState | null>(null);

  useEffect(() => {
    if (!api) return;
    void api.getState().then(setState);
    return api.onState(setState);
  }, [api]);

  /*
   * 穿透态给 <body> 挂 class：CSS 会把除「穿透」按钮外的元素全部设为
   * pointer-events:none，避免窗口被热区临时恢复命中时，旁边按钮也跟着 hover/出动画。
   * 用 layout effect 是为了在浏览器绘制前就把 class 落上，减少闪一下。
   */
  useLayoutEffect(() => {
    const active = Boolean(api && state?.clickThrough);
    document.body.classList.toggle('is-passthrough', active);
    return () => document.body.classList.remove('is-passthrough');
  }, [api, state?.clickThrough]);

  /*
   * 热区不在这里上报：`App` 里统一收集所有 `[data-passthrough]` 元素的矩形
   * （穿透按钮、提示胶囊、审批卡），批量发给主进程。这里只负责打标记。
   */

  if (!api) return null;

  return (
    <>
      <button
        type="button"
        data-passthrough
        className={`btn btn--solid btn--passthrough${state?.clickThrough ? ' is-on' : ''}`}
        title={
          state?.clickThrough
            ? '鼠标穿透中：把鼠标移到这个按钮上就能点回来（Ctrl+Alt+P 也可以关闭）'
            : '鼠标穿透：开启后能点到桌面上的其他程序；按钮本身仍可点回来关闭'
        }
        aria-pressed={state?.clickThrough ?? false}
        onClick={() => void api.togglePassthrough().then(setState)}
      >
        穿透
      </button>
      <button
        type="button"
        className={`btn btn--solid${state?.alwaysOnTop ? ' is-on' : ''}`}
        title="置顶：窗口始终显示在其他程序之上"
        aria-pressed={state?.alwaysOnTop ?? true}
        onClick={() => void api.setAlwaysOnTop(!(state?.alwaysOnTop ?? true)).then(setState)}
      >
        置顶
      </button>
    </>
  );
}
