import { useEffect } from 'react';

interface Zone {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 热区四周留一点余量：光标停在边缘也算命中，手感更稳 */
const PADDING = 6;
/** 与主进程的上限一致，防渲染进程算错以后乱报 */
const MAX_ZONES = 8;

/**
 * 把「穿透时仍要点得到」的元素矩形批量报给主进程。
 *
 * 元素自己打 `data-passthrough` 标记即可：穿透按钮、提示胶囊（含撤销胶囊）、
 * 设置审批卡。主进程只在这些矩形内临时恢复鼠标命中，其余位置继续穿透到桌面。
 *
 * 上报时机：挂载、窗口 resize、DOM 增删（胶囊出现/收起、审批卡弹出）、
 * 以及 body 尺寸变化（窗口档位切换）。全部走 rAF 合并，避免连续布局时刷 IPC。
 */
export function usePassthroughZones(): void {
  const api = window.secretaryship;

  useEffect(() => {
    if (!api) return;

    let frame = 0;
    const collect = (): Zone[] => {
      const zones: Zone[] = [];
      for (const element of document.querySelectorAll<HTMLElement>('[data-passthrough]')) {
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        zones.push({
          x: rect.left - PADDING,
          y: rect.top - PADDING,
          width: rect.width + PADDING * 2,
          height: rect.height + PADDING * 2,
        });
        if (zones.length >= MAX_ZONES) break;
      }
      return zones;
    };

    const report = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => api.setPassthroughZones(collect()));
    };

    report();
    window.addEventListener('resize', report);

    // 胶囊与审批卡是条件渲染的，出现/消失都要重报；style 变化覆盖卡片定位。
    const mutations = new MutationObserver(report);
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
    });

    // 窗口档位 / 对话区高度变化时，元素会移动但 DOM 不一定增删。
    const layout = new ResizeObserver(report);
    layout.observe(document.body);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', report);
      mutations.disconnect();
      layout.disconnect();
    };
  }, [api]);
}
