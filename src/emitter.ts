/** 极简事件分发器（不依赖 node:events，浏览器沙箱与 Node 通用）。只实现执行器用到的部分。 */
type Listener = (...args: any[]) => void;

export class Emitter {
  private listeners = new Map<string, Listener[]>();

  on(event: string, fn: Listener): this {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
    return this;
  }

  off(event: string, fn: Listener): this {
    const list = this.listeners.get(event);
    if (list) {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) this.listeners.delete(event);
    }
    return this;
  }

  once(event: string, fn: Listener): this {
    const wrap: Listener = (...a) => {
      this.off(event, wrap);
      fn(...a);
    };
    return this.on(event, wrap);
  }

  /** 同步依次调用；监听器抛出的异常向上抛给 emit 的调用方（与 node:events 一致） */
  emit(event: string, ...args: unknown[]): boolean {
    const list = this.listeners.get(event);
    if (!list?.length) return false;
    for (const fn of [...list]) fn(...args);
    return true;
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.length ?? 0;
  }

  removeAllListeners(event?: string): this {
    if (event === undefined) this.listeners.clear();
    else this.listeners.delete(event);
    return this;
  }

  /** 兼容 node:events 的接口；这里没有监听器数量告警，什么也不做 */
  setMaxListeners(_n: number): this {
    return this;
  }
}
