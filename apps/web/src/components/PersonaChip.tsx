import { useLayoutEffect, useRef, useState } from 'react';
import { activePersonaOf, useAppStore } from '../store';

/**
 * 当前人格指示 —— 底部栏里的一颗内联胶囊，只写角色名。
 *
 * 切换人格统一放在「设置 → 人格」的下拉菜单里；点这里直接打开设置。
 * 原来那半个「· 切换」提示已去掉：小档窗口宽度很紧，而按钮本身的可点性靠 hover 反馈表达。
 *
 * 名字过长时胶囊右侧渐隐；真的装不下（小档 6 字起）才在 hover / 键盘聚焦时
 * 横向滚动把后面的字露出来。中、大档一般不会触发。
 *
 * 滚动必须由内层 `.persona-chip__text` 做 transform：外层的裁剪盒宽度固定，
 * 平移不参与布局，窗口/悬停状态不会因为文字移动而变化（以前用 text-indent 动画，
 * 桌面端会被重排打断，表现为「抖几下再跳到后半段」）。
 */
export function PersonaChip(): JSX.Element | null {
  const personas = useAppStore((s) => s.personas);
  const activePersonaId = useAppStore((s) => s.activePersonaId);
  const openSettingsAt = useAppStore((s) => s.openSettingsAt);

  const persona = activePersonaOf({ personas, activePersonaId });
  const nameRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  /*
   * 量真实溢出：clientWidth 是裁剪盒能显示的那一段，text 的 getBoundingClientRect
   * 是整串名字的真实宽度。只有后者更大时才挂 is-overflowing —— 装得下就不该无意义地动。
   * ResizeObserver 负责窗口档位变化，fonts.ready 负责字体加载后宽度变了要重量。
   */
  useLayoutEffect(() => {
    const el = nameRef.current;
    const text = textRef.current;
    if (!el || !text) {
      setOverflowing(false);
      return;
    }
    let alive = true;
    const measure = (): void => {
      if (!alive) return;
      const distance = text.getBoundingClientRect().width - el.clientWidth;
      if (distance > 1) {
        el.style.setProperty('--name-shift', `-${distance}px`);
        // 滚动速度约 60px/s，再补 1.2s 起缓冲：短距离别闪一下就完，长距离也别拖太久
        el.style.setProperty('--name-duration', `${(1.2 + distance / 60).toFixed(2)}s`);
        setOverflowing(true);
      } else {
        el.style.removeProperty('--name-shift');
        el.style.removeProperty('--name-duration');
        setOverflowing(false);
      }
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    void document.fonts?.ready.then(measure);

    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [persona?.name]);

  if (!persona) return null;

  return (
    <button
      type="button"
      className={`persona-chip${overflowing ? ' is-overflowing' : ''}`}
      title={
        persona.description
          ? `当前角色：${persona.name}（${persona.description}）\n点击打开「人格」切换角色`
          : `当前角色：${persona.name}\n点击打开「人格」切换角色`
      }
      onClick={() => openSettingsAt('persona')}
    >
      <span className="persona-chip__name" ref={nameRef}>
        <span className="persona-chip__text" ref={textRef}>
          {persona.name}
        </span>
      </span>
    </button>
  );
}
