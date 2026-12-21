import type { EventBus, Logger, RpEvent, RpEventOf, RpEventType } from '@secretaryship/shared';

type Handler = (event: RpEvent) => void | Promise<void>;

export class SimpleEventBus implements EventBus {
  private readonly handlers = new Map<RpEventType, Set<Handler>>();
  private readonly anyHandlers = new Set<(event: RpEvent) => void>();

  constructor(private readonly log?: Logger) {}

  on<T extends RpEventType>(type: T, handler: (event: RpEventOf<T>) => void | Promise<void>): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    const wrapped = handler as Handler;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  onAny(handler: (event: RpEvent) => void): () => void {
    this.anyHandlers.add(handler);
    return () => {
      this.anyHandlers.delete(handler);
    };
  }

  emit(event: RpEvent): void {
    for (const handler of this.handlers.get(event.type) ?? []) {
      try {
        const result = handler(event);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((err) =>
            this.log?.error(`事件处理器异常 (${event.type})`, err),
          );
        }
      } catch (err) {
        this.log?.error(`事件处理器异常 (${event.type})`, err);
      }
    }
    for (const handler of this.anyHandlers) {
      try {
        handler(event);
      } catch (err) {
        this.log?.error('onAny 处理器异常', err);
      }
    }
  }
}
