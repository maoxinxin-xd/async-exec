export class Emitter {
    listeners = new Map();
    on(event, fn) {
        const list = this.listeners.get(event) ?? [];
        list.push(fn);
        this.listeners.set(event, list);
        return this;
    }
    off(event, fn) {
        const list = this.listeners.get(event);
        if (list) {
            const i = list.indexOf(fn);
            if (i >= 0)
                list.splice(i, 1);
            if (!list.length)
                this.listeners.delete(event);
        }
        return this;
    }
    once(event, fn) {
        const wrap = (...a) => {
            this.off(event, wrap);
            fn(...a);
        };
        return this.on(event, wrap);
    }
    /** 同步依次调用；监听器抛出的异常向上抛给 emit 的调用方（与 node:events 一致） */
    emit(event, ...args) {
        const list = this.listeners.get(event);
        if (!list?.length)
            return false;
        for (const fn of [...list])
            fn(...args);
        return true;
    }
    listenerCount(event) {
        return this.listeners.get(event)?.length ?? 0;
    }
    removeAllListeners(event) {
        if (event === undefined)
            this.listeners.clear();
        else
            this.listeners.delete(event);
        return this;
    }
    /** 兼容 node:events 的接口；这里没有监听器数量告警，什么也不做 */
    setMaxListeners(_n) {
        return this;
    }
}
