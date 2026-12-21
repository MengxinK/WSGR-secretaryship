import type {
  EventBus,
  SettingsApplyContext,
  SettingsApplyResult,
  SettingsDiffRow,
  SettingsKeyDescriptor,
  UiSnapshot,
  UiWindowSize,
} from '@secretaryship/shared';
import type { UiClientRegistry } from '../ui-client';

/**
 * 窗口与立绘域（UI 设置）。
 *
 * 值在客户端、不在服务端：服务端只保存"当前连接报上来的快照"用于卡片旧值，
 * 真正的应用是发 `app.ui` 事件（桌面主进程 + 渲染进程各自处理）。
 * 所以 revertible=false，也不记服务端审计（计划 §5.4）。
 */

const WINDOW_SIZES: UiWindowSize[] = ['small', 'medium', 'large'];
const WINDOW_LABEL: Record<UiWindowSize, string> = {
  small: '小',
  medium: '中',
  large: '大',
};

export interface UiDescriptorDeps {
  ui: UiClientRegistry;
  bus: EventBus;
}

function clampNumber(value: unknown, min: number, max: number): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  return Math.min(max, Math.max(min, Math.round(num * 1000) / 1000));
}

function offsetText(value: number, positive: string, negative: string): string {
  if (value === 0) return '居中';
  return value > 0 ? `${positive} ${value}px` : `${negative} ${Math.abs(value)}px`;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function createUiDescriptor(deps: UiDescriptorDeps): SettingsKeyDescriptor {
  const read = (): UiSnapshot => ({ ...(deps.ui.current()?.snapshot ?? {}) });

  return {
    key: 'ui',
    label: '窗口与立绘',
    revertible: false,
    audit: false,
    autoAllowed: true,

    read,

    normalize(raw) {
      if (!raw || typeof raw !== 'object') return { ok: false, error: '界面设置格式不对' };
      const patch = raw as UiSnapshot;
      const before = read();
      const after: UiSnapshot = { ...before };
      let touched = false;

      if (patch.windowSize !== undefined) {
        if (!WINDOW_SIZES.includes(patch.windowSize)) {
          return { ok: false, error: 'windowSize 只能是 small / medium / large' };
        }
        after.windowSize = patch.windowSize;
        touched = true;
      }
      if (patch.bubbleOpacity !== undefined) {
        const value = clampNumber(patch.bubbleOpacity, 0, 1);
        if (value === undefined) return { ok: false, error: 'bubbleOpacity 要写 0–1 的数字' };
        after.bubbleOpacity = value;
        touched = true;
      }
      if (patch.artZoom !== undefined) {
        const value = clampNumber(patch.artZoom, 50, 200);
        if (value === undefined) return { ok: false, error: 'artZoom 要写 50–200 的数字' };
        after.artZoom = value;
        touched = true;
      }
      if (patch.artX !== undefined) {
        const value = clampNumber(patch.artX, -250, 250);
        if (value === undefined) return { ok: false, error: 'artX 要写 -250–250 的数字' };
        after.artX = value;
        touched = true;
      }
      if (patch.artY !== undefined) {
        const value = clampNumber(patch.artY, -250, 250);
        if (value === undefined) return { ok: false, error: 'artY 要写 -250–250 的数字' };
        after.artY = value;
        touched = true;
      }

      if (!touched) return { ok: false, error: '没有可修改的界面项' };
      return { ok: true, value: after };
    },

    precheck(value) {
      const info = deps.ui.current();
      if (!info) return { ok: false, error: '当前没有前端连接，改不了窗口和立绘' };
      const next = value as UiSnapshot;
      if (next.windowSize !== undefined && next.windowSize !== read().windowSize && !info.capabilities.windowSize) {
        return { ok: false, error: '窗口大小只在桌宠里有效（浏览器 / 手机改不了）' };
      }
      return { ok: true };
    },

    async apply(value, _ctx: SettingsApplyContext): Promise<SettingsApplyResult> {
      const next = value as UiSnapshot;
      const info = deps.ui.current();
      if (!info) return { ok: false, error: '当前没有前端连接' };
      const before = read();
      // 窗口大小只有桌面端能改：web / 手机请求直接拒绝
      const wantsWindow = next.windowSize !== undefined && next.windowSize !== before.windowSize;
      if (wantsWindow && !info.capabilities.windowSize) {
        return { ok: false, error: '窗口大小只在桌宠里有效' };
      }

      const patch: UiSnapshot = { ...next };
      deps.ui.setSnapshot(patch);
      /*
       * 只广播真正变了的字段。
       *
       * 不能发整份快照：比如模型只说「靠近一点」（只传 artZoom），快照里的 artY 是旧的
       * 合成位移（手动 + 联动），原样发回去会被前端当成「要停在这个位置」，
       * 反而把新的大小联动量抵消掉——表现为只放大、不移动。
       */
      const changed: UiSnapshot = {};
      if (patch.windowSize !== undefined && patch.windowSize !== before.windowSize) {
        changed.windowSize = patch.windowSize;
      }
      if (patch.bubbleOpacity !== undefined && patch.bubbleOpacity !== before.bubbleOpacity) {
        changed.bubbleOpacity = patch.bubbleOpacity;
      }
      if (patch.artZoom !== undefined && patch.artZoom !== before.artZoom) {
        changed.artZoom = patch.artZoom;
      }
      if (patch.artX !== undefined && patch.artX !== before.artX) {
        changed.artX = patch.artX;
      }
      if (patch.artY !== undefined && patch.artY !== before.artY) {
        changed.artY = patch.artY;
      }
      deps.bus.emit({
        type: 'app.ui',
        ...changed,
        at: Date.now(),
      });
      return { ok: true, value: patch, data: { 说明: '已应用到当前设备' } };
    },

    diff(before, after): SettingsDiffRow[] {
      const from = (before ?? {}) as UiSnapshot;
      const to = (after ?? {}) as UiSnapshot;
      const rows: SettingsDiffRow[] = [];
      if (from.windowSize !== to.windowSize && to.windowSize !== undefined) {
        rows.push({
          label: '窗口',
          from: from.windowSize ? WINDOW_LABEL[from.windowSize] : '未设置',
          to: WINDOW_LABEL[to.windowSize],
        });
      }
      if (from.bubbleOpacity !== to.bubbleOpacity && to.bubbleOpacity !== undefined) {
        rows.push({
          label: '气泡',
          from: from.bubbleOpacity !== undefined ? percent(from.bubbleOpacity) : '未设置',
          to: percent(to.bubbleOpacity),
        });
      }
      if (from.artZoom !== to.artZoom && to.artZoom !== undefined) {
        rows.push({
          label: '立绘大小',
          from: from.artZoom !== undefined ? `${from.artZoom}%` : '未设置',
          to: `${to.artZoom}%`,
        });
      }
      if (from.artX !== to.artX && to.artX !== undefined) {
        rows.push({
          label: '左右',
          from: from.artX !== undefined ? offsetText(from.artX, '右', '左') : '未设置',
          to: offsetText(to.artX, '右', '左'),
        });
      }
      if (from.artY !== to.artY && to.artY !== undefined) {
        rows.push({
          label: '上下',
          from: from.artY !== undefined ? offsetText(from.artY, '上', '下') : '未设置',
          to: offsetText(to.artY, '上', '下'),
        });
      }
      return rows;
    },

    sideEffects(): string[] {
      return ['只影响当前设备；窗口大小仅桌面端生效'];
    },

    equals(a, b): boolean {
      return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
    },
  };
}
