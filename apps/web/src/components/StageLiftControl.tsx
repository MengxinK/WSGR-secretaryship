import { useCallback } from 'react';
import { artFocusOffset, useAppStore } from '../store';
import { DragReadout, useDragIndicator } from '../useDragIndicator';

export const OFFSET_MIN = -600;
export const OFFSET_MAX = 600;

/** 放大倍数（百分比）：100 = 原图，可以放大到 200% 或缩到 50% */
export const ZOOM_MIN = 50;
export const ZOOM_MAX = 200;
export const ZOOM_ORIGINAL = 100;

/** 把预览值写到 CSS 变量（大小与两条位移滑条各自一处换算，集中在这里） */
const applyX = (pixels: number): void => {
  document.documentElement.style.setProperty('--art-x', `${pixels}px`);
};
/*
 * 注意：**不要在这里对 Y 取反**。
 *
 * 变量 `--art-y` 与滑条一样是"向上为正"，取反只在 styles.css 的 `.stage__art`
 * translate 里做（全项目唯一一处换算）。曾经在这里取反过一次，结果是
 * 拖动预览（这里取反 → -100px）与松手落盘（App 直接写 store 值 → +100px）
 * 用了两套坐标，一松手立绘跳到反向而滑条不变 —— 真实 bug，别再犯。
 */
const applyY = (up: number): void => {
  document.documentElement.style.setProperty('--art-y', `${up}px`);
};
const applyZoom = (percent: number): void => {
  document.documentElement.style.setProperty('--art-zoom', String(percent / 100));
  // 联动量必须跟着预览一起写：只写 --art-zoom 的话，拖动时人物不动，松手才跳到位置
  document.documentElement.style.setProperty('--art-focus-y', `${artFocusOffset(percent)}px`);
};

/**
 * 「立绘大小」：唯一的尺寸滑条，100% = 原图，可放大到 200% 或缩小到 50%。
 *
 * 改的是 CSS 的布局尺寸（`--art-zoom`），不是 transform/scale：浏览器会按最终显示像素
 * 栅格化，所以小窗口放大也不会比大窗口更糊。小于 100% 时底边会一起抬高，
 * 保持老「缩小 + 全身可见」的构图效果（见 styles.css 的 .stage__art）。
 */
export function StageSizeControl(): JSX.Element {
  const zoom = useAppStore((s) => s.artZoom);
  const setArtZoom = useAppStore((s) => s.setArtZoom);
  const drag = useDragIndicator(zoom, setArtZoom, applyZoom, (next) => `立绘大小 ${next}%`);

  return (
    <div>
      <DragReadout label={drag.label} />
      <div className="slider-row">
        <input
          type="range"
          min={ZOOM_MIN}
          max={ZOOM_MAX}
          step={5}
          value={drag.value}
          aria-label="立绘大小（100% 为原图）"
          onChange={drag.onChange}
          onMouseUp={drag.onMouseUp}
          onTouchEnd={drag.onTouchEnd}
          onKeyUp={drag.onKeyUp}
        />
        <span className="slider-row__value">{drag.value}%</span>
      </div>
      <div className="preset-row">
        <button type="button" className="btn btn--chip" onClick={() => drag.jump(ZOOM_ORIGINAL)}>
          原图大小（100%）
        </button>
      </div>
    </div>
  );
}

/**
 * 「立绘位移」：X / Y 两个滑条，把整个立绘在窗口里左右上下挪。
 *
 * 坐标语义（按用户要求，纵向与屏幕方向**相反**）：X 正数 → 向右；Y 正数 → **向上**。
 * 范围 ±600px：立绘大小联动最多会再叠 500px，滑条要能显示合成后的值。
 *
 * Y 滑条显示的是「手动位移 + 大小联动量」：大小变化时自动量随之改变，所以数值会联动；
 * 你拖动它改的是手动基准，不会被下次调大小覆盖。
 */
export function StageOffsetControl(): JSX.Element {
  const x = useAppStore((s) => s.artX);
  const y = useAppStore((s) => s.artY);
  const zoom = useAppStore((s) => s.artZoom);
  const setArtX = useAppStore((s) => s.setArtX);
  const setArtY = useAppStore((s) => s.setArtY);
  const focus = artFocusOffset(zoom);
  const effectiveY = y + focus;
  const commitY = useCallback((next: number) => setArtY(next - focus), [setArtY, focus]);
  /*
   * 拖动预览写的是**手动基准**（合成值 − 联动量），不是滑条上的合成值。
   * CSS 里 `--art-y` 与 `--art-focus-y` 会相加；如果这里直接写合成值，
   * 联动量就被算了两次——改完大小再拖 Y，立绘会先跳一个 focus 的距离。
   */
  const previewY = useCallback((next: number) => applyY(next - focus), [focus]);

  const dragX = useDragIndicator(x, setArtX, applyX, (next) => `立绘左右 ${next > 0 ? '+' : ''}${next}px`);
  // 浮层文案带上方向箭头，和滑条右侧的显示保持一致
  const dragY = useDragIndicator(effectiveY, commitY, previewY, (next) =>
    `立绘上下 ${next > 0 ? `↑ +${next}` : next < 0 ? `↓ ${next}` : '0'}px`,
  );

  const reset = useCallback((): void => {
    applyX(0);
    applyY(0);
    setArtX(0);
    // 归零的是手动基准，不是屏幕上的合成值：大小 >100% 时联动量继续把脸拉回画面
    setArtY(0);
  }, [setArtX, setArtY]);

  return (
    <div>
      <DragReadout label={dragX.label ?? dragY.label} />
      <div className="slider-row">
        <span className="slider-row__label">左右</span>
        <input
          type="range"
          min={OFFSET_MIN}
          max={OFFSET_MAX}
          step={5}
          value={dragX.value}
          aria-label="立绘左右位移（正数向右）"
          onChange={dragX.onChange}
          onMouseUp={dragX.onMouseUp}
          onTouchEnd={dragX.onTouchEnd}
          onKeyUp={dragX.onKeyUp}
        />
        <span className="slider-row__value">
          {dragX.value > 0 ? `+${dragX.value}` : dragX.value}px
        </span>
      </div>

      <div className="slider-row">
        <span className="slider-row__label">上下</span>
        <input
          type="range"
          min={OFFSET_MIN}
          max={OFFSET_MAX}
          step={5}
          value={dragY.value}
          aria-label="立绘上下位移（正数向上）"
          onChange={dragY.onChange}
          onMouseUp={dragY.onMouseUp}
          onTouchEnd={dragY.onTouchEnd}
          onKeyUp={dragY.onKeyUp}
        />
        <span className="slider-row__value">
          {dragY.value > 0 ? `↑ +${dragY.value}` : dragY.value < 0 ? `↓ ${dragY.value}` : '0'}px
        </span>
      </div>

      <div className="preset-row">
        <button type="button" className="btn btn--chip" onClick={reset}>
          回到默认位置
        </button>
      </div>
    </div>
  );
}
