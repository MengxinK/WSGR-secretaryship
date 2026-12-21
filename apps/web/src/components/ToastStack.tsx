import { useEffect, useRef, useState } from 'react';
import type { Toast } from '../store';
import { useAppStore } from '../store';
import { revertSetting } from '../ws';

/** 再短的 ttl 也留一眼的时间：后端万一给了 0，胶囊不该一闪而过到看不见 */
const MIN_TTL_MS = 1200;

/**
 * 窗口顶部居中的胶囊栈。
 *
 * 为什么单独一层、且不挂在对话区里：胶囊必须压过设置抽屉（z-index 见 styles.css），
 * 也不能挡住对话正文和输入行 —— 所以容器 pointer-events: none，只有胶囊本体接收点击。
 *
 * **带动作的胶囊（撤销）不在这里**：撤销有时效、要方便点，所以放在输入框上方，
 * 见 `UndoToastTray`。这一层只留"看看就好"的提示与警告。
 *
 * 多条策略：最多同时 3 条，第 4 条挤掉最早的一条。截断发生在 store 的 pushToast
 * （`MAX_TOASTS` 的注释写了为什么选「丢弃最早的」而不是合并成「还有 N 条提示」），
 * 这里只负责把拿到的几条纵向堆起来。auto 档的设置修改会合并成一条：可撤销的进
 * 撤销托盘，纯界面改动（不可撤销）仍留在这里。
 */
export function ToastStack(): JSX.Element | null {
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);

  // 只有「没有任何撤销入口」的胶囊才走顶部栈；合并后的设置修改去撤销托盘
  const plain = toasts.filter(
    (toast) => !toast.action && !toast.items?.some((item) => item.action),
  );
  if (plain.length === 0) return null;

  return (
    <div className="toast-stack" aria-live="polite">
      {plain.map((toast) => (
        <ToastCapsule key={toast.id} toast={toast} onDismiss={dismissToast} />
      ))}
    </div>
  );
}

/**
 * 单颗胶囊（顶部栈与输入框上方的撤销托盘共用）。
 * 抽出来是为了两处的外观、计时、点击行为完全一致——改一处两处都对。
 *
 * 合并胶囊（`items`）展开时暂停倒计时，点外部收起并重新计时；
 * 撤销按条进行，撤到只剩一条时自动恢复成普通胶囊。
 */
export function ToastCapsule({
  toast,
  onDismiss,
}: {
  toast: Toast;
  onDismiss: (id: string) => void;
}): JSX.Element {
  const action = toast.action;
  const items = toast.items;
  const merged = Boolean(items && items.length > 1);
  const [expanded, setExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const removeItem = useAppStore((s) => s.removeToastItem);

  const ttl = Math.max(MIN_TTL_MS, toast.ttlMs);
  const count = items?.length ?? 0;
  /** 展开期间暂停计时，其余时候正常倒计时 */
  const paused = merged && expanded;
  /** 暂停时保留下来的剩余时间（点外部收起会重置成完整 ttl） */
  const remainingRef = useRef(ttl);

  // 合并进新条目时重新计时（倒计时只该被「新事件」重置，不该被重渲染重置）
  useEffect(() => {
    remainingRef.current = ttl;
  }, [ttl, count]);

  useEffect(() => {
    if (paused) return;
    const startedAt = Date.now();
    const timer = window.setTimeout(() => onDismiss(toast.id), remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAt));
    };
  }, [paused, toast.id, ttl, count, onDismiss]);

  // 展开时点外部：收起并重新计时
  useEffect(() => {
    if (!paused) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (rootRef.current?.contains(event.target as Node)) return;
      remainingRef.current = ttl;
      setExpanded(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [paused, ttl]);

  const onCapsuleClick = (): void => {
    if (!merged) {
      onDismiss(toast.id);
      return;
    }
    if (expanded) remainingRef.current = ttl;
    setExpanded(!expanded);
  };

  return (
    <div
      ref={rootRef}
      className={`toast toast--${toast.level}${merged ? ' toast--merged' : ''}`}
      data-passthrough
      title={merged ? (expanded ? '点击收起' : '点击展开') : '点击收起'}
      aria-expanded={merged ? expanded : undefined}
      onClick={onCapsuleClick}
    >
      <span className="toast__title">{toast.title}</span>
      {merged && !expanded && <span className="toast__hint">点击展开</span>}
      {toast.body && !merged && <span className="toast__body">{toast.body}</span>}
      {merged && expanded && (
        <ul className="toast__items" onClick={(event) => event.stopPropagation()}>
          {items!.map((item) => (
            <li key={item.id} className="toast__item">
              <span className="toast__item-title">{item.title}</span>
              {item.action && (
                <button
                  type="button"
                  className="toast__action"
                  onClick={(event) => {
                    event.stopPropagation();
                    void revertSetting(item.action!.id);
                    removeItem(toast.id, item.id);
                  }}
                >
                  {item.action.label}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {action && (
        <button
          type="button"
          className="toast__action"
          onClick={(event) => {
            /*
             * 先撤销再收起。stopPropagation 是不让这次点击再冒泡到胶囊上多收一次
             * （重复收起是幂等的，只是没必要）；按钮本身真的点下去就该消失，
             * 留着一个已经失效的「撤销」只会让人以为还有救。
             */
            event.stopPropagation();
            void revertSetting(action.id);
            onDismiss(toast.id);
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
