/**
 * 对话区（气泡区）高度的上下限。
 *
 * 为什么单独一个文件：`store` 也要在 Node 测试里被加载，那里没有 `window`，
 * 所以"按窗口尺寸算上限"这件事不能塞进 store —— store 只负责存值。
 */

/** 下限：正好露出一个单行气泡（气泡 body 约 46px + 滚动区内边距 10px） */
export const DIALOGUE_MIN_H = 60;
/** 硬上限：再高就把立绘彻底盖住了 */
const DIALOGUE_HARD_MAX = 560;

/**
 * 当前窗口下对话区能到多高。
 * 两个约束取小：窗口高的 65%、以及"给立绘至少留 220px"；最后再夹硬上限。
 * 每次调用都重新量输入行与底栏 —— 换窗口档位后它们的实际高度会变。
 */
export function maxDialogueHeight(): number {
  const vh = window.innerHeight || 780;
  const inputH = document.querySelector('.dialogue__input')?.getBoundingClientRect().height ?? 96;
  const barH = document.querySelector('.bottombar')?.getBoundingClientRect().height ?? 44;
  return Math.max(
    DIALOGUE_MIN_H,
    Math.min(Math.round(vh * 0.65), Math.round(vh - inputH - barH - 220), DIALOGUE_HARD_MAX),
  );
}

export function clampDialogueHeight(pixels: number): number {
  return Math.min(maxDialogueHeight(), Math.max(DIALOGUE_MIN_H, Math.round(pixels)));
}
