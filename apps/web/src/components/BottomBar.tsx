import { useAppStore } from '../store';
import { PetControls } from './PetControls';
import { PersonaChip } from './PersonaChip';

/**
 * 底部栏 —— 主界面唯一的一行状态与操作。
 *
 * 左：连接状态点（绿=已连接 / 红=断开，hover 看文字与模型名，点击直达「大模型连接」）
 *     + 桌宠控制（鼠标穿透 / 置顶）
 * 中：当前人格（只有角色名，点开设置切换）
 * 右：窗口三键胶囊（最小化 / 收起 / 关闭）+ 设置齿轮
 *
 * 原来的 `StatusBar` 已删除，它的四个 chip 里：
 *   模型配置 → hover 状态点 + 设置里的「大模型连接」
 *   模块计数 → 设置里的「模块状态」
 *   活动日志 → 设置里的「最近活动」
 * 所以这一行只留「一眼可见」的信息，其余都进设置抽屉。
 */
export function BottomBar(): JSX.Element {
  const connected = useAppStore((s) => s.connected);
  const connectionText = useAppStore((s) => s.connectionText);
  const llm = useAppStore((s) => s.llm);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const openSettingsAt = useAppStore((s) => s.openSettingsAt);

  // 浏览器里没有 Electron 桥，窗口三键没有意义
  const api = window.secretaryship;
  const openSettings = (): void => setSettingsOpen(true);

  const statusTitle = connected
    ? `已连接${llm?.model ? ` · ${llm.model}` : ''}${llm?.mock ? '（离线演示模式）' : ''}\n点击打开「大模型连接」`
    : `${connectionText}\n点击打开「大模型连接」`;

  return (
    <footer className="bottombar">
      <div className="bottombar__left">
        <button
          type="button"
          className={`statusdot statusdot--${connected ? 'ok' : 'bad'}`}
          title={statusTitle}
          aria-label={statusTitle}
          onClick={() => openSettingsAt('llm')}
        >
          <i className="statusdot__dot" />
        </button>
        <PetControls />
      </div>

      <div className="bottombar__center">
        <PersonaChip />
      </div>

      <div className="bottombar__right">
        {/* 齿轮在胶囊**左边**（原来是右边，用户觉得两者位置该对调） */}
        <button
          type="button"
          className="btn btn--solid btn--icon"
          title="设置（连接 / 记忆 / 游戏 / 角色 / 外观 / 其他）"
          aria-label="设置"
          onClick={openSettings}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            {/* 8 齿小齿轮：齿用短粗线、外圈用圆环。外圈放到 6.0 让齿轮在 30px 圆钮里更饱满 */}
            <circle cx="8" cy="8" r="6" />
            <circle cx="8" cy="8" r="2.6" />
            <path d="M8 1v1.7M8 13.3V15M1 8h1.7M13.3 8H15" />
            <path d="M3.05 3.05 4.25 4.25M11.75 11.75l1.2 1.2M12.95 3.05l-1.2 1.2M4.25 11.75l-1.2 1.2" />
          </svg>
        </button>

        {api && (
          <div className="win-actions" role="group" aria-label="窗口控制">
            <button
              type="button"
              className="win-actions__btn"
              title="最小化到任务栏（点任务栏上的你的秘书舰即可回来）"
              aria-label="最小化到任务栏"
              onClick={() => void api.minimize()}
            >
              <svg viewBox="0 0 14 14" aria-hidden="true">
                <path d="M3 7h8" />
              </svg>
            </button>

            <button
              type="button"
              className="win-actions__btn"
              title="收起：隐藏到系统托盘（程序继续运行，任务栏不留按钮；Ctrl+Alt+H 或点托盘图标回来）"
              aria-label="隐藏到系统托盘"
              onClick={() => void api.hide()}
            >
              <svg viewBox="0 0 14 14" aria-hidden="true">
                {/* 上矩形 + 下空心三角：说起「收起」时最直观的形状 */}
                <path d="M3.6 1.6h6.8" />
                <path d="M3.5 6.2 7 10.4l3.5-4.2Z" />
              </svg>
            </button>

            <button
              type="button"
              className="win-actions__btn win-actions__btn--close"
              title="退出你的秘书舰（后台服务会一起停止）"
              aria-label="退出程序"
              onClick={() => void api.quit()}
            >
              <svg viewBox="0 0 14 14" aria-hidden="true">
                <path d="M4 4l6 6M10 4l-6 6" />
              </svg>
            </button>
          </div>
        )}
      </div>
    </footer>
  );
}
