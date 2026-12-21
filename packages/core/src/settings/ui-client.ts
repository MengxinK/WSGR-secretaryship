import type { UiSnapshot } from '@secretaryship/shared';

/**
 * 当前前端连接的界面快照（单客户端设计）。
 *
 * 为什么按「连接」记而不是按人：v1 只保证一个前端，卡片上的旧值要来自
 * "正在看着屏幕的那一端"。多标签/手机同时连接是已知限制（计划 §9）。
 */
export interface UiClientInfo {
  client: 'desktop' | 'web';
  /** desktop 才能改窗口大小 */
  capabilities: { windowSize: boolean };
  snapshot: UiSnapshot;
}

export class UiClientRegistry {
  private token: object | undefined;
  private info: UiClientInfo | undefined;

  set(token: object, info: UiClientInfo): void {
    this.token = token;
    this.info = info;
  }

  /** 前端手动改了某一项：只更新快照，不广播（改的人自己已经在界面上看到结果） */
  patch(token: object, patch: UiSnapshot): void {
    if (this.token !== token || !this.info) return;
    this.info = {
      ...this.info,
      snapshot: { ...this.info.snapshot, ...patch },
    };
  }

  /** 服务端应用了一次修改：同步快照，后续卡片才能显示正确的旧值 */
  setSnapshot(patch: UiSnapshot): void {
    if (!this.info) return;
    this.info = { ...this.info, snapshot: { ...this.info.snapshot, ...patch } };
  }

  clear(token: object): void {
    if (this.token !== token) return;
    this.token = undefined;
    this.info = undefined;
  }

  current(): UiClientInfo | undefined {
    return this.info;
  }
}
