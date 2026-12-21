import { useAppStore } from '../store';
import { ToastCapsule } from './ToastStack';

/**
 * 输入框上方的「撤销」托盘。
 *
 * 为什么把这颗胶囊从顶部挪下来：撤销只有 3 秒、而且必须点得到。用户的视线在输入行，
 * 顶部胶囊离得远、还容易被立绘或别的浮层挡住。这里跟着输入行一起走，就是"手边"。
 *
 * 为什么是占位（参与布局）而不是浮在气泡上：浮着会盖住最后一条消息，
 * 而它一次只活 3 秒；宁可让气泡区先让出这一点高度。
 *
 * 只收带 `action` 的胶囊（含合并后至少有一项可撤销的）；普通提示与警告仍在顶部
 * （见 ToastStack）。
 */
export function UndoToastTray(): JSX.Element | null {
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);

  // 合并后的设置修改也放在这里：只要有一项可撤销，就属于「操作」而不是通知
  const undoable = toasts.filter(
    (toast) => toast.action || toast.items?.some((item) => item.action),
  );
  if (undoable.length === 0) return null;

  return (
    // 这一块在 .dialogue 里，而 .dialogue 整块是窗口拖动区：
    // 不拦住 mousedown 的话，按住胶囊空白处会把窗口拖走。
    <div
      className="undo-tray no-drag"
      aria-live="polite"
      onMouseDown={(event) => event.stopPropagation()}
    >
      {undoable.map((toast) => (
        <ToastCapsule key={toast.id} toast={toast} onDismiss={dismissToast} />
      ))}
    </div>
  );
}
