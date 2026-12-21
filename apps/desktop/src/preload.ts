import { contextBridge, ipcRenderer } from 'electron';

export type WindowSizeName = 'small' | 'medium' | 'large';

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

export interface PetState {
  clickThrough: boolean;
  alwaysOnTop: boolean;
  visible: boolean;
  windowSize: WindowSizeName;
  /** 气泡底色不透明度（0–1），由右键菜单/托盘菜单调整 */
  bubbleOpacity: number;
}

/** 退出时主进程推来的阶段；台词由主进程给（系统固定文案，不进历史） */
export interface QuitPhaseEvent {
  phase: 'preparing' | 'working' | 'done' | 'timeout' | 'skip';
  text?: string;
}

const api = {
  isElectron: true as const,
  getState: (): Promise<PetState> => ipcRenderer.invoke('pet:get-state'),
  togglePassthrough: (): Promise<PetState> => ipcRenderer.invoke('pet:toggle-passthrough'),
  /**
   * 上报穿透期间「仍要点得到」的区域（内容区 CSS px）。
   * 穿透按钮、提示胶囊、审批卡都在这份列表里；主进程只在这些矩形内恢复鼠标命中。
   */
  setPassthroughZones: (zones: Array<{ x: number; y: number; width: number; height: number }>): void => {
    ipcRenderer.send('pet:passthrough-zones', zones);
  },
  setAlwaysOnTop: (value: boolean): Promise<PetState> => ipcRenderer.invoke('pet:set-always-on-top', value),
  setWindowSize: (size: WindowSizeName): Promise<PetState> => ipcRenderer.invoke('pet:set-size', size),
  /** 读取全局快捷键配置 */
  getShortcuts: (): Promise<ShortcutState> => ipcRenderer.invoke('pet:get-shortcuts'),
  /** 修改全局快捷键：立即重新注册，失败时保留原配置 */
  setShortcuts: (bindings: ShortcutBindings): Promise<ShortcutApplyResult> =>
    ipcRenderer.invoke('pet:set-shortcuts', bindings),
  /** 录制按键期间暂停全局快捷键，避免按到旧组合时先触发动作 */
  setShortcutRecording: (paused: boolean): void => {
    ipcRenderer.send('pet:set-shortcut-recording', paused);
  },
  /** 最小化到任务栏（任务栏保留入口，点一下回来） */
  minimize: (): Promise<void> => ipcRenderer.invoke('pet:minimize'),
  /** 隐藏到系统托盘（任务栏不留按钮；找回用 Ctrl+Alt+H 或点托盘图标） */
  hide: (): Promise<void> => ipcRenderer.invoke('pet:hide'),
  quit: (): Promise<void> => ipcRenderer.invoke('pet:quit'),

  /** 弹出原生右键菜单（含「切换人格」「切换表情」二级菜单） */
  showContextMenu: (state: { emotion?: string; personaId?: string }): void => {
    void ipcRenderer.invoke('pet:context-menu', state);
  },

  /** 把当前表情同步给主进程，托盘菜单里的单选项才能对上 */
  notifyEmotion: (emotion: string): void => {
    ipcRenderer.send('pet:emotion-changed', emotion);
  },

  /** 把当前人格同步给主进程 */
  notifyPersona: (personaId: string): void => {
    ipcRenderer.send('pet:persona-changed', personaId);
  },

  /** 打开当前人格的记忆文件夹（路径由主进程向后端索取，前端无法指定任意路径） */
  openMemoryFolder: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('pet:open-memory-folder'),

  /** 按住立绘拖动窗口：由主进程轮询光标位置实现，不依赖 -webkit-app-region */
  startDrag: (): void => {
    void ipcRenderer.invoke('pet:drag-start');
  },
  endDrag: (): void => {
    void ipcRenderer.invoke('pet:drag-end');
  },

  /**
   * 立绘命中上报：true = 光标在人物本体或交互区（窗口保持可点），
   * false = 光标落在舞台透明处（让窗口放行鼠标给桌面）。
   * 判定在渲染进程做（只有那边拿得到 PNG 的 alpha 和实时布局）。
   */
  setStageHit: (hit: boolean): void => {
    ipcRenderer.send('pet:stage-hit', hit);
  },

  onState: (callback: (state: PetState) => void): (() => void) => {
    const handler = (_event: unknown, state: PetState): void => callback(state);
    ipcRenderer.on('pet:state', handler);
    return () => ipcRenderer.off('pet:state', handler);
  },

  /** 主进程菜单里选了表情 */
  onSetEmotion: (callback: (emotion: string) => void): (() => void) => {
    const handler = (_event: unknown, emotion: string): void => callback(emotion);
    ipcRenderer.on('pet:emotion', handler);
    return () => ipcRenderer.off('pet:emotion', handler);
  },

  /** 主进程菜单里选了人格 */
  onSetPersona: (callback: (personaId: string) => void): (() => void) => {
    const handler = (_event: unknown, personaId: string): void => callback(personaId);
    ipcRenderer.on('pet:persona', handler);
    return () => ipcRenderer.off('pet:persona', handler);
  },

  /** 主进程菜单里要求把对话区高度恢复"自动" */
  onDialogueHeightReset: (callback: () => void): (() => void) => {
    const handler = (): void => callback();
    ipcRenderer.on('pet:dialogue-height-reset', handler);
    return () => ipcRenderer.off('pet:dialogue-height-reset', handler);
  },

  /** 主进程菜单里改了气泡底色不透明度 */
  onBubbleOpacity: (callback: (opacity: number) => void): (() => void) => {
    const handler = (_event: unknown, opacity: number): void => callback(opacity);
    ipcRenderer.on('pet:bubble-opacity', handler);
    return () => ipcRenderer.off('pet:bubble-opacity', handler);
  },

  /** 主进程要求打开设置面板 */
  onOpenSettings: (callback: () => void): (() => void) => {
    const handler = (): void => callback();
    ipcRenderer.on('pet:open-settings', handler);
    return () => ipcRenderer.off('pet:open-settings', handler);
  },

  /** 退出流程的界面阶段（锁输入、换表情、显示台词） */
  onQuitPhase: (callback: (event: QuitPhaseEvent) => void): (() => void) => {
    const handler = (_event: unknown, payload: QuitPhaseEvent): void => callback(payload);
    ipcRenderer.on('pet:quit-phase', handler);
    return () => ipcRenderer.off('pet:quit-phase', handler);
  },

  /** 回报「这一帧已经画完」：主进程等它再退出，否则台词可能一个字都没显示 */
  ackQuitPhase: (): void => {
    ipcRenderer.send('pet:quit-phase-ack');
  },
};

contextBridge.exposeInMainWorld('secretaryship', api);
