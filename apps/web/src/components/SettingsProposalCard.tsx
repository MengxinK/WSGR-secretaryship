import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SettingsProposalView } from '@secretaryship/shared';
import { useAppStore } from '../store';
import { decideProposal } from '../ws';

/** 「已生效 / 已保持」至少露脸的时长：点完立刻消失会让人怀疑到底点上没有 */
const RESULT_HOLD_MS = 200;

/** 卡片要盖住的那一行；量它的矩形，而不是在 CSS 里猜底栏高度 */
const INPUT_ROW_SELECTOR = '.dialogue__input';

interface Anchor {
  left: number;
  width: number;
  bottom: number;
  /** 卡片最多能长多高：再高就从顶端溢出去了，让它内部滚动 */
  maxHeight: number;
}

/**
 * 待确认的设置提案卡：**盖住对话输入行**，不插进消息流。
 *
 * 为什么不插进消息流：流式续写只认最后一条 streaming 的 assistant，插一条进来会把
 * 回复劈成两段（见 store.ts 里 Toast 的注释）。而盖住输入行还有个附带好处 ——
 * 审批期间物理上没法继续打字，草稿留在 DialogueBox 自己的 state 里，卡片消失后
 * 原样还在（输入框由 DialogueBox 禁用，这里不需要遮罩）。
 *
 * 关闭以服务端广播的 `settings.resolved` 为准。它把 pending 清空之后，本组件还要
 * 再留 200ms 把「已生效 / 已保持」显示完，所以渲染用的是本地快照 shown，
 * 不能直接用 pending —— 那时候 pending 已经是 null 了。
 */
export function SettingsProposalCard(): JSX.Element | null {
  const pending = useAppStore((s) => s.pending);
  /** 卡片实际渲染的提案（pending 清空后仍要留到 RESULT_HOLD_MS 结束） */
  const [shown, setShown] = useState<SettingsProposalView | null>(null);
  const [decision, setDecision] = useState<'approve' | 'deny' | null>(null);
  /**
   * 防连点。按钮的 disabled 要等下一次渲染才生效，键盘回车 / 快速双击仍可能
   * 在同一个事件循环里触发第二次，用 ref 当场拦住。
   */
  const responded = useRef(false);
  /** 点了按钮但服务端一直没给结局（请求丢了 / 被过滤）：解锁并提示重试 */
  const [stuck, setStuck] = useState(false);
  /** 卡片位置：按输入行的实际矩形定位（窄窗、输入框高度变化都能正好盖住） */
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  /**
   * 唯一的提交入口（两个按钮和 Esc 都走这里）。
   * 只用到 ref、setState 与 getState，所以放在 effect 之前不会拿到过期值。
   */
  const respond = (value: 'approve' | 'deny'): void => {
    if (responded.current) return;
    const current = useAppStore.getState().pending;
    if (!current) return;
    responded.current = true;
    setDecision(value);
    // 真正关卡片等 settings.resolved；这里只负责把按钮锁上并显示结果
    void decideProposal(current.id, value);
  };

  /*
   * 新提案接管。
   *
   * 只依赖 pending：它每次事件都是新对象，id 相同时也不会重复触发副作用。
   * 不能把 decision / shown 放进这个 effect 的依赖里 —— 点按钮会改 decision，
   * effect 再跑一遍就会把刚点的结论清掉。
   */
  useEffect(() => {
    if (!pending) return;
    setShown(pending);
    setDecision(null);
    setStuck(false);
    responded.current = false;
  }, [pending]);

  // 结局处理：pending 被 settings.resolved 清空之后才决定卡片什么时候真正收起
  useEffect(() => {
    if (pending) return; // 服务端还没给结局，继续等
    if (!shown) return;
    if (!decision) {
      // 不是本端点的（别的端批了 / 超时 superseded）：没有结果要展示，立刻收起
      setShown(null);
      return;
    }
    const timer = window.setTimeout(() => setShown(null), RESULT_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [pending, shown, decision]);

  /*
   * 量输入行的位置。用 LayoutEffect 是为了在首帧绘制前就把位置算好，
   * 否则卡片会先在错的位置闪一下。
   */
  useLayoutEffect(() => {
    if (!shown) return;
    const measure = (): void => {
      const row = document.querySelector<HTMLElement>(INPUT_ROW_SELECTOR);
      if (!row) return;
      const rect = row.getBoundingClientRect();
      setAnchor({
        left: rect.left,
        width: rect.width,
        // 卡片底边贴输入行下沿：往上长，正好把它整个盖住
        bottom: Math.max(0, window.innerHeight - rect.bottom),
        // 上沿至少留 8px，别顶到窗口外面去
        maxHeight: Math.max(120, rect.bottom - 8),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [shown]);

  /*
   * 点了之后 4 秒还没等到 `settings.resolved`，说明这次请求根本没落地
   * （断网、被中间层吃掉、或者服务端进程刚重启）。不处理的话卡片会永远停在
   * 「已生效 + 按钮全灰」，人只能关窗口 —— 所以解锁并提示再点一次。
   */
  useEffect(() => {
    if (!shown || decision === null) return;
    const timer = window.setTimeout(() => {
      if (!useAppStore.getState().pending) return; // 服务端已经给结局了，正常路径
      responded.current = false;
      setDecision(null);
      setStuck(true);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [shown, decision]);

  const visible = shown !== null;

  // 打开时焦点进卡片（**不**默认落在「允许」上），关闭后还给输入框
  useEffect(() => {
    if (!visible) return;
    cardRef.current?.focus({ preventScroll: true });
    return () => {
      /*
       * 关闭时草稿还在，用户下一件事大概率是接着打字，焦点直接还回去。
       * 这时 pending 已经为 null，DialogueBox 的 textarea 也已重新可用。
       * 先按对话框内的选择器找（设置面板里也可能有 textarea），找不到再退一步。
       */
      const textarea =
        document.querySelector<HTMLTextAreaElement>('.dialogue__input textarea') ??
        document.querySelector<HTMLTextAreaElement>('textarea');
      textarea?.focus({ preventScroll: true });
    };
  }, [visible]);

  /*
   * Esc = 拒绝，**不给 Enter = 允许**（误触代价不对称）。
   *
   * 必须在 capture 阶段抢：设置抽屉在 window 上也有一个 Escape 监听（冒泡阶段），
   * 不拦住的话「拒绝这次修改」和「关掉设置面板」会同时发生。
   * 用 getState() 而不是闭包里的 pending：这个监听跟着 shown 只注册一次，
   * 而 pending 可能已经被 settings.resolved 清掉了。
   */
  useEffect(() => {
    if (!shown) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (!useAppStore.getState().pending) return;
      event.preventDefault();
      event.stopPropagation();
      respond('deny');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [shown]);

  if (!shown || !anchor) return null;

  /*
   * 角色切换卡只问一句人话：「需要吹雪叫基林过来吗？」
   * 「改什么 / 旧→新」两行对这个域是重复的；其它域仍保留原来的两行。
   * 副作用不再展示——用户不需要读这一段实现说明。
   */
  const personaRow = shown.key === 'persona' ? shown.diff[0] : undefined;
  const personaQuestion =
    personaRow && personaRow.from && personaRow.to
      ? `需要${personaRow.from}叫${personaRow.to}过来吗？`
      : null;

  const resultText = stuck
    ? '没有收到回应，再试一次'
    : decision === null
      ? ''
      : decision === 'approve'
        ? shown.resultLabel ?? '已生效'
        : '已保持';
  const resultClass = stuck
    ? 'proposal-card__result is-stuck'
    : decision === null
      ? 'proposal-card__result'
      : decision === 'approve'
        ? 'proposal-card__result is-approved'
        : 'proposal-card__result is-kept';

  return (
    <div
      ref={cardRef}
      className="proposal-card"
      data-passthrough
      style={{
        left: `${anchor.left}px`,
        width: `${anchor.width}px`,
        bottom: `${anchor.bottom}px`,
        // 内联盖过样式表里的兜底值：量到的可用高度才是真的
        maxHeight: `${anchor.maxHeight}px`,
      }}
      role="dialog"
      aria-label="待确认的设置修改"
      tabIndex={-1}
    >
      {personaQuestion ? (
        <p className="proposal-card__question">{personaQuestion}</p>
      ) : (
        <>
          <div className="proposal-card__row">
            <span className="proposal-card__key">改什么</span>
            <span className="proposal-card__value proposal-card__value--strong">{shown.label}</span>
          </div>

          <div className="proposal-card__row">
            <span className="proposal-card__key">旧 → 新</span>
            <ul className="proposal-card__diff">
              {shown.diff.map((row, index) => (
                <li key={`${row.label}-${index}`}>
                  <span className="proposal-card__diff-label">{row.label}</span>
                  <span className="proposal-card__from">{row.from}</span>
                  <span className="proposal-card__arrow" aria-hidden="true">
                    →
                  </span>
                  <span className="proposal-card__to">{row.to}</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      {shown.reason && (
        <div className="proposal-card__row">
          <span className="proposal-card__key">为什么</span>
          <span className="proposal-card__value">{shown.reason}</span>
        </div>
      )}

      <div className="proposal-card__actions">
        <span className={resultClass} role="status">
          {resultText}
        </span>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={decision !== null}
          onClick={() => respond('deny')}
        >
          {shown.denyLabel}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={decision !== null}
          onClick={() => respond('approve')}
        >
          {shown.approveLabel}
        </button>
      </div>
    </div>
  );
}
