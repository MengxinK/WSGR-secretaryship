import { useCallback, useEffect, useRef, useState } from 'react';
import type { ShortcutAction, ShortcutBindings, ShortcutState } from '../pet';

const ACTIONS: Array<{ id: ShortcutAction; label: string; hint: string }> = [
  { id: 'toggleVisible', label: '显示 / 隐藏窗口', hint: '收起后也靠它找回' },
  { id: 'togglePassthrough', label: '鼠标穿透', hint: '穿透时窗口里的按钮点不到' },
];

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

/** 只接受字母、数字、功能键和少量编辑键；其余按键容易和输入框/系统冲突 */
function keyNameOf(event: KeyboardEvent): string | null {
  const code = event.code;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F(?:[1-9]|1\d|2[0-4])$/.test(code)) return code;
  const map: Record<string, string> = {
    Space: 'Space',
    Tab: 'Tab',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Insert: 'Insert',
    Delete: 'Delete',
    Backspace: 'Backspace',
  };
  return map[code] ?? null;
}

/** 显示用：Control+Alt+H → Ctrl + Alt + H */
function formatAccelerator(accelerator: string): string {
  return accelerator
    .split('+')
    .map((part) => (part === 'Control' ? 'Ctrl' : part))
    .join(' + ');
}

interface Notice {
  ok: boolean;
  text: string;
}

/** 全局快捷键自定义（只有 Electron 桌宠壳里有） */
export function ShortcutSettings(): JSX.Element | null {
  const api = window.secretaryship;
  const [state, setState] = useState<ShortcutState | null>(null);
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  /** 录制回调是原生事件监听，拿不到最新的 state，用 ref 兜一层 */
  const stateRef = useRef<ShortcutState | null>(null);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    if (!api) return;
    void api.getShortcuts().then(setState);
  }, [api]);

  // 录制期间先让主进程摘掉全局快捷键，否则按到当前组合会先触发旧动作
  useEffect(() => {
    if (!api || !recording) return;
    api.setShortcutRecording(true);
    return () => api.setShortcutRecording(false);
  }, [api, recording]);

  const apply = useCallback(
    async (next: ShortcutBindings): Promise<void> => {
      if (!api) return;
      setBusy(true);
      try {
        const result = await api.setShortcuts(next);
        setState({
          bindings: result.bindings,
          defaults: result.defaults,
          registered: result.registered,
        });
        setNotice(
          result.ok
            ? { ok: true, text: '已保存并生效。' }
            : { ok: false, text: result.message ?? '设置失败，已保留原来的快捷键' },
        );
      } catch (err) {
        setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
      } finally {
        setBusy(false);
      }
    },
    [api],
  );

  /*
   * 录制按键：监听 window 的捕获阶段。
   *
   * 必须在捕获阶段 stopPropagation —— 抽屉自己的 ESC 监听在冒泡阶段，
   * 否则按 Esc 取消录制时会把整个设置面板一起关掉。
   */
  useEffect(() => {
    if (!api || !recording) return;
    const action = recording;

    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;

      // 纯 Esc = 取消录制
      if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        setRecording(null);
        return;
      }
      // 只按删除键 = 禁用这个快捷键
      if (
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.metaKey &&
        (event.key === 'Delete' || event.key === 'Backspace')
      ) {
        setRecording(null);
        const current = stateRef.current;
        if (current) void apply({ ...current.bindings, [action]: '' });
        return;
      }
      // 只按修饰键时继续等，让用户按住 Ctrl 再按字母
      if (MODIFIER_KEYS.has(event.key)) return;

      if (event.metaKey) {
        setNotice({ ok: false, text: '不支持 Win 键组合，请用 Ctrl 或 Alt。' });
        return;
      }
      if (!event.ctrlKey && !event.altKey) {
        setNotice({ ok: false, text: '至少要按住 Ctrl 或 Alt，再按一个键。' });
        return;
      }
      const key = keyNameOf(event);
      if (!key) {
        setNotice({ ok: false, text: '这个键不支持，请换一个字母、数字或功能键。' });
        return;
      }

      const modifiers: string[] = [];
      if (event.ctrlKey) modifiers.push('Control');
      if (event.altKey) modifiers.push('Alt');
      if (event.shiftKey) modifiers.push('Shift');

      setRecording(null);
      const current = stateRef.current;
      if (current) void apply({ ...current.bindings, [action]: [...modifiers, key].join('+') });
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [api, recording, apply]);

  if (!api) return <p className="muted">快捷键只在桌宠版（Electron）里可用。</p>;

  const hasOccupied =
    state !== null && ACTIONS.some((action) => state.bindings[action.id] && !state.registered[action.id]);

  return (
    <>
      <p className="muted">
        全局快捷键在窗口没有焦点时也能用。点「修改」后直接按下组合键；Esc 取消录制，Delete 关闭该快捷键。
      </p>

      {state === null ? (
        <p className="muted">正在读取快捷键…</p>
      ) : (
        <div className="shortcut-list">
          {ACTIONS.map((action) => {
            const accelerator = state.bindings[action.id];
            const isRecording = recording === action.id;
            const occupied = Boolean(accelerator) && !state.registered[action.id];
            return (
              <div className="shortcut-row" key={action.id}>
                <div className="shortcut-row__label">
                  {action.label}
                  <small>{action.hint}</small>
                </div>
                <span
                  className={`shortcut-key${isRecording ? ' is-recording' : ''}${
                    !accelerator && !isRecording ? ' is-empty' : ''
                  }${occupied ? ' is-conflict' : ''}`}
                >
                  {isRecording ? '按下组合键…' : accelerator ? formatAccelerator(accelerator) : '未启用'}
                </span>
                <button
                  type="button"
                  className={`btn btn--chip${isRecording ? ' is-active' : ''}`}
                  disabled={busy && !isRecording}
                  onClick={() => {
                    setNotice(null);
                    setRecording(isRecording ? null : action.id);
                  }}
                >
                  {isRecording ? '取消' : '修改'}
                </button>
                <button
                  type="button"
                  className="btn btn--chip"
                  disabled={!accelerator || isRecording || busy}
                  onClick={() => void apply({ ...state.bindings, [action.id]: '' })}
                >
                  禁用
                </button>
              </div>
            );
          })}

          <div className="preset-row">
            <button
              type="button"
              className="btn btn--ghost btn--chip"
              disabled={busy || recording !== null}
              onClick={() => void apply(state.defaults)}
            >
              恢复默认
            </button>
          </div>
        </div>
      )}

      {notice &&
        (notice.ok ? (
          <p className="drawer__hint">{notice.text}</p>
        ) : (
          <p className="warning">{notice.text}</p>
        ))}

      {hasOccupied && !notice && (
        <p className="warning">
          有快捷键没有注册成功（可能被其他程序占用）。换一个组合键，或先关掉占用它的程序。
        </p>
      )}
    </>
  );
}
