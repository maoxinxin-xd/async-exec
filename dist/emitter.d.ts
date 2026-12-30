/** 极简事件分发器（不依赖 node:events，浏览器沙箱与 Node 通用）。只实现执行器用到的部分。 */
type Listener = (...args: any[]) => void;
export declare class Emitter {
    private listeners;
    on(event: string, fn: Listener): this;
    off(event: string, fn: Listener): this;
    once(event: string, fn: Listener): this;
    /** 同步依次调用；监听器抛出的异常向上抛给 emit 的调用方（与 node:events 一致） */
    emit(event: string, ...args: unknown[]): boolean;
    listenerCount(event: string): number;
    removeAllListeners(event?: string): this;
    /** 兼容 node:events 的接口；这里没有监听器数量告警，什么也不做 */
    setMaxListeners(_n: number): this;
}
export {};
