export interface PetState {
  clickThrough: boolean;
  alwaysOnTop: boolean;
  visible: boolean;
  windowSize: 'small' | 'medium' | 'large';
  /** 气泡底色不透明度（0–1），由主进程的右键菜单/托盘菜单调整并持久化 */
  bubbleOpacity: number;
}

export type ShortcutAction = 'toggleVisible' | 'togglePassthrough';

/** 空字符串 = 禁用该快捷键 */
export type ShortcutBindings = Record<ShortcutAction, string>;

export interface ShortcutState {
  bindings: ShortcutBindings;
  defaults: ShortcutBindings;
  /** 每个动作此刻是否真的注册在系统里（可能被其他程序占用） */
  registered: Record<ShortcutAction, boolean>;
}

export interface ShortcutApplyResult extends ShortcutState {
  ok: boolean;
  message?: string;
}

/** 退出时主进程推来的阶段；台词由主进程给（系统固定文案，不进历史） */
export interface QuitPhaseEvent {
  phase: 'preparing' | 'working' | 'done' | 'timeout' | 'skip';
  text?: string;
}

export interface SecretaryShipBridge {
  isElectron: true;
  getState(): Promise<PetState>;
  togglePassthrough(): Promise<PetState>;
  /**
   * 上报穿透期间「仍要点得到」的区域（内容区 CSS px）。
   * 穿透按钮、提示胶囊、审批卡都在这份列表里；主进程只在这些矩形内恢复鼠标命中。
   */
  setPassthroughZones(zones: Array<{ x: number; y: number; width: number; height: number }>): void;
  setAlwaysOnTop(value: boolean): Promise<PetState>;
  setWindowSize(size: PetState['windowSize']): Promise<PetState>;
  /** 读取全局快捷键配置 */
  getShortcuts(): Promise<ShortcutState>;
  /** 修改全局快捷键（立即生效；失败时保留原配置） */
  setShortcuts(bindings: ShortcutBindings): Promise<ShortcutApplyResult>;
  /** 录制按键期间暂停全局快捷键，避免按到旧组合时先触发动作 */
  setShortcutRecording(paused: boolean): void;
  /** 最小化到任务栏（任务栏保留入口，点一下就能回来） */
  minimize(): Promise<void>;
  /** 隐藏到系统托盘（任务栏不留按钮；找回用 Ctrl+Alt+H 或点托盘图标） */
  hide(): Promise<void>;
  quit(): Promise<void>;
  /** 弹出原生右键菜单（含切换表情 / 切换人格二级菜单） */
  showContextMenu(state: { emotion?: string; personaId?: string }): void;
  /** 同步当前表情给主进程（托盘/右键菜单里的勾选状态） */
  notifyEmotion(emotion: string): void;
  /** 同步当前人格给主进程 */
  notifyPersona(personaId: string): void;
  /** 打开当前人格的记忆文件夹 */
  openMemoryFolder(): Promise<{ ok: boolean; message?: string }>;
  /** 开始拖动窗口（按住立绘时调用） */
  startDrag(): void;
  /** 结束拖动 */
  endDrag(): void;
  /**
   * 立绘透明区穿透上报：true = 光标下是人物本体/交互区（窗口保持可点）；
   * false = 光标落在舞台透明处（窗口放行鼠标给桌面）。
   */
  setStageHit(hit: boolean): void;
  onState(callback: (state: PetState) => void): () => void;
  /** 从主进程菜单里选择了表情 */
  onSetEmotion(callback: (emotion: string) => void): () => void;
  /** 从主进程菜单里选择了人格 */
  onSetPersona(callback: (personaId: string) => void): () => void;
  /** 从主进程菜单里改了气泡底色不透明度（0–1） */
  onBubbleOpacity(callback: (opacity: number) => void): () => void;
  /** 主进程菜单要求把对话区高度恢复"自动" */
  onDialogueHeightReset(callback: () => void): () => void;
  /** 主进程要求打开设置面板 */
  onOpenSettings(callback: () => void): () => void;
  /** 退出流程的界面阶段（锁输入、换表情、显示台词） */
  onQuitPhase(callback: (event: QuitPhaseEvent) => void): () => void;
  /** 回报「这一帧已经画完」，主进程拿到才继续往下走 */
  ackQuitPhase(): void;
}

declare global {
  interface Window {
    /** 只有 Electron 桌宠壳里才有；浏览器访问时为 undefined */
    secretaryship?: SecretaryShipBridge;
  }
}

export {};
