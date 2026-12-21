import type {
  Emotion,
  EmotionStateView,
  LocationPreference,
  PersonaView,
  RpEvent,
  SettingsProposalView,
} from '@secretaryship/shared';
import { artFocusOffset, useAppStore } from './store';

type ServerMessage =
  | {
      type: 'welcome';
      sessionId: string;
      llm: { label: string; mock: boolean; provider?: string; model?: string };
      personas?: PersonaView[];
      activePersonaId?: string;
      modules: unknown[];
      notice?: string;
      history: Array<{ role: string; content: string; images?: string[] }>;
      emotionState?: EmotionStateView;
    }
  | { type: 'event'; event: RpEvent }
  | { type: 'error'; message: string }
  | { type: 'session.reset'; sessionId: string }
  | { type: 'pong'; at: number };

const SESSION_ID = 'main';

function wsUrl(): string {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}

class WsClient {
  private socket?: WebSocket;
  private retry = 0;
  private closedByUser = false;
  private queue: unknown[] = [];

  connect(): void {
    this.closedByUser = false;
    useAppStore.getState().setConnected(false, '连接中…');

    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.retry = 0;
      useAppStore.getState().setConnected(true, '已连接');
      void this.sendHello(socket);
    };

    socket.onmessage = (raw) => {
      let parsed: ServerMessage;
      try {
        parsed = JSON.parse(raw.data as string) as ServerMessage;
      } catch {
        return;
      }
      const store = useAppStore.getState();
      if (parsed.type === 'welcome') {
        store.setWelcome({
          llm: parsed.llm,
          modules: parsed.modules as never,
          notice: parsed.notice,
          history: parsed.history ?? [],
          personas: parsed.personas,
          activePersonaId: parsed.activePersonaId,
          emotionState: parsed.emotionState,
        });
        void loadPersonas();
        // 刷新页面 / 重连后 WS 不会再推一遍旧的 settings.pending，得补拉一次
        void loadPendingProposal();
      } else if (parsed.type === 'event') {
        store.applyEvent(parsed.event);
        // 换人格 = 换会话，历史要重新拉
        if (parsed.event.type === 'persona.change') void refreshHistory();
      } else if (parsed.type === 'error') {
        store.applyEvent({
          type: 'assistant.error',
          sessionId: SESSION_ID,
          message: parsed.message,
          at: Date.now(),
        });
      } else if (parsed.type === 'session.reset') {
        // 服务端已经清空会话：界面也要跟着清（别的端重置时，本端原本不会动）
        store.clearMessages();
      }
    };

    socket.onclose = () => {
      useAppStore.getState().setConnected(false);
      if (!this.closedByUser) this.scheduleReconnect();
    };

    socket.onerror = () => socket.close();
  }

  private scheduleReconnect(): void {
    this.retry = Math.min(this.retry + 1, 10);
    const delay = Math.min(1000 * 2 ** (this.retry - 1), 15_000);
    useAppStore.getState().setConnected(false, `${Math.round(delay / 1000)} 秒后重连…`);
    setTimeout(() => this.connect(), delay);
  }

  /**
   * hello 带上「我是谁 + 能改什么 + 当前 UI 快照」。
   * 桌面端要从主进程拿窗口尺寸；浏览器没有 bridge，就只能改气泡与立绘。
   * 先发 hello 再放队列，保证服务端按"已知道客户端能力"处理后续消息。
   */
  private async sendHello(socket: WebSocket): Promise<void> {
    const state = useAppStore.getState();
    const ui: {
      windowSize?: 'small' | 'medium' | 'large';
      bubbleOpacity: number;
      artZoom: number;
      artX: number;
      artY: number;
    } = {
      bubbleOpacity: state.bubbleOpacity,
      artZoom: state.artZoom,
      artX: state.artX,
      artY: state.artY + artFocusOffset(state.artZoom),
    };
    const api = window.secretaryship;
    if (api) {
      try {
        const pet = await api.getState();
        ui.windowSize = pet.windowSize;
        ui.bubbleOpacity = pet.bubbleOpacity;
      } catch {
        /* 主进程没准备好也不影响连接，只是卡片旧值可能缺窗口尺寸 */
      }
    }
    if (this.socket !== socket) return;
    this.send({
      type: 'hello',
      sessionId: SESSION_ID,
      client: api ? 'desktop' : 'web',
      capabilities: { windowSize: Boolean(api) },
      ui,
    });
    for (const item of this.queue.splice(0)) socket.send(JSON.stringify(item));
  }

  /** 手动改了界面（气泡/立绘/窗口）→ 更新服务端快照；没连上就等 hello 一起报 */
  sendUiState(patch: {
    windowSize?: 'small' | 'medium' | 'large';
    bubbleOpacity?: number;
    artZoom?: number;
    artX?: number;
    artY?: number;
  }): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.send({ type: 'ui.state', ui: patch });
  }

  send(payload: unknown): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(payload));
    } else {
      this.queue.push(payload);
    }
  }

  sendUserMessage(text: string, image?: string): void {
    if (image) {
      this.send({ type: 'user.message', sessionId: SESSION_ID, text, images: [image] });
      return;
    }
    this.send({ type: 'user.message', sessionId: SESSION_ID, text });
  }

  resetSession(): void {
    this.send({ type: 'session.reset', sessionId: SESSION_ID });
  }

  setEmotion(emotion: Emotion): void {
    this.send({ type: 'emotion.set', emotion });
  }
}

export const ws = new WsClient();

/* ----------------------------- 人格相关 ----------------------------- */

export async function loadPersonas(): Promise<void> {
  try {
    const res = await fetch('/api/personas');
    if (!res.ok) return;
    const data = (await res.json()) as { personas?: PersonaView[]; activePersonaId?: string };
    if (data.personas?.length) {
      useAppStore.getState().setPersonas(data.personas, data.activePersonaId);
    }
  } catch {
    /* 拿不到时保持空，界面会显示占位 */
  }
}

export async function switchPersona(id: string): Promise<void> {
  try {
    const res = await fetch('/api/persona', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    const data = (await res.json()) as { ok: boolean; personas?: PersonaView[]; activePersonaId?: string };
    if (data.ok && data.personas) {
      useAppStore.getState().setPersonas(data.personas, data.activePersonaId);
      await refreshHistory();
    }
  } catch {
    /* 失败时保持原人格 */
  }
}

/** 重新扫描 models/ 目录 */
export async function reloadPersonas(): Promise<void> {
  try {
    const res = await fetch('/api/personas/reload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = (await res.json()) as { ok: boolean; personas?: PersonaView[]; activePersonaId?: string };
    if (data.ok && data.personas) {
      useAppStore.getState().setPersonas(data.personas, data.activePersonaId);
    }
  } catch {
    /* 忽略 */
  }
}

/** 把 art/ 里新增的表情补进 persona.json；返回新增了哪些键 */
export async function generatePersonaConfig(
  id: string,
): Promise<{ ok: boolean; added?: string[]; migrated?: string[]; filled?: string[]; error?: string }> {
  try {
    const res = await fetch('/api/personas/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    const data = (await res.json()) as {
      ok: boolean;
      added?: string[];
      migrated?: string[];
      filled?: string[];
      error?: string;
      personas?: PersonaView[];
      activePersonaId?: string;
    };
    if (data.ok && data.personas) {
      useAppStore.getState().setPersonas(data.personas, data.activePersonaId);
    }
    return {
      ok: data.ok,
      added: data.added,
      migrated: data.migrated,
      filled: data.filled,
      error: data.error,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function refreshHistory(): Promise<void> {
  try {
    const res = await fetch(`/api/history?sessionId=${SESSION_ID}`);
    if (!res.ok) return;
    const data = (await res.json()) as { messages?: Array<{ role: string; content: string; images?: string[] }> };
    useAppStore.getState().setHistory(data.messages ?? []);
  } catch {
    /* 忽略 */
  }
}

/* ------------------------ 设置写入（审批 / 撤销） ------------------------ */

/**
 * 提交一张提案的审批结论。
 *
 * 只回 `{id, decision}`：卡片视图里本来就没有 before/after 的原始值（防 TOCTOU），
 * 服务端按 id 找回自己手里的提案再执行。失败静默 —— 卡片关不关由
 * `settings.resolved` 广播决定，本地不自己清，免得"点了没成功却像成功了"。
 */
export async function decideProposal(id: string, decision: 'approve' | 'deny'): Promise<void> {
  try {
    const res = await fetch('/api/settings/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, decision }),
    });
    // 4xx 一般说明这张卡已经过期/被顶掉了：补拉一次，让本地别一直挂着一张死卡
    if (!res.ok) await loadPendingProposal();
  } catch {
    /* 断网：重连后补拉 pending，或等后端的超时结局 */
  }
}

/** 撤销一次写入（auto 档胶囊上的「撤销」按钮走这里，审计回滚也能复用） */
export async function revertSetting(id: string): Promise<void> {
  try {
    await fetch('/api/settings/revert', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
  } catch {
    /* 忽略 */
  }
}

/**
 * 「重新定位」的结果。
 * `message` 是服务端给人看的一句话（「已更新为 杭州（浙江省）」/「这次没探测到，等会儿再试一次」），
 * 前端原样显示，不再自己编：只有后端知道是"和现在一样"还是"根本没探到"。
 */
export interface LocationRefreshResult {
  ok: boolean;
  message: string;
  location?: LocationPreference;
}

/** 把驻地拉回「自动探测」并立刻重探（设置面板的「重新定位」按钮用） */
export async function refreshLocation(): Promise<LocationRefreshResult> {
  try {
    const res = await fetch('/api/location/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = (await res.json()) as Partial<LocationRefreshResult>;
    return {
      ok: Boolean(data.ok),
      message: data.message ?? (data.ok ? '已重新定位' : '这次没探测到，等会儿再试一次'),
      location: data.location,
    };
  } catch (err) {
    // 断网 / 后端没起来时 fetch 会抛，转成一句人话而不是让调用方吞异常
    return {
      ok: false,
      message: err instanceof Error ? `定位请求失败：${err.message}` : '定位请求失败',
    };
  }
}

/**
 * 用户手填驻地（设置面板的「保存驻地」）。
 *
 * 这是人自己点的，服务端不弹确认卡，但会自己解析地名、写 settings.json、记审计 ——
 * 所以前端只需要把城市名交出去，不要把坐标也一起拼进来。
 * 失败时 `error` 是可以直接给人看的中文原因（例如「找不到城市「杭州」」）。
 */
export async function setLocation(city: string): Promise<{
  ok: boolean;
  location?: LocationPreference;
  error?: string;
}> {
  try {
    const res = await fetch('/api/location/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ city }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      location?: LocationPreference;
      error?: string;
    };
    // 400 也带 { ok:false, error }，所以先读 body 再判断状态码
    if (!data.ok && !data.error) return { ok: false, error: `保存失败（HTTP ${res.status}）` };
    return { ok: Boolean(data.ok), location: data.location, error: data.error };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? `保存请求失败：${err.message}` : '保存请求失败',
    };
  }
}

/**
 * 补拉待确认的提案（welcome 之后调一次）。
 * 不补拉的话，刷新页面就再也看不到那张卡，而后端还在等这个回答。
 */
export async function loadPendingProposal(): Promise<void> {
  try {
    const res = await fetch('/api/settings/pending');
    if (!res.ok) return;
    const data = (await res.json()) as { pending?: SettingsProposalView | null };
    useAppStore.getState().setPending(data.pending ?? null);
  } catch {
    /* 接口还没上线 / 断网：按没有待确认的提案处理 */
  }
}
