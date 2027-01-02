import type { ListFilter, Store, StoreUpdateOptions, TaskRecord, TaskStatus } from "./types.js";
export interface IndexedDBStoreOptions {
    /**
     * 是否独占打开（默认 true，用 Web Locks；被占用时抛 StoreInUseError）。页面或 Worker 退出时浏览器自动释放。
     * 只有宿主已经保证单实例、或环境没有 Web Locks 时才设为 false。
     */
    exclusive?: boolean;
    /** 不保存 `debug`（截断后的上游响应，可能含签名地址）。不影响执行、恢复和 `Task`，默认 false */
    omitDebug?: boolean;
}
/**
 * 浏览器持久化存储（IndexedDB），页面与 Worker 通用。一个库名就是一个独立的存储，需专供本类使用。
 * 条件更新和去重在同一个读写事务里完成；写入以事务提交为准，配额不足等提交失败会如实抛出。
 */
export declare class IndexedDBStore implements Store {
    private readonly db;
    private readonly omitDebug;
    private readonly release;
    private readonly pending;
    private closing?;
    private constructor();
    static open(name: string, options?: IndexedDBStoreOptions): Promise<IndexedDBStore>;
    private transact;
    private row;
    insert(rec: TaskRecord): Promise<void>;
    get(id: string): Promise<TaskRecord | undefined>;
    update(id: string, patch: Partial<Omit<TaskRecord, "id">>, opts?: StoreUpdateOptions): Promise<TaskRecord | undefined>;
    findByClientRequestId(capabilityId: string, key: string, scenario?: string): Promise<TaskRecord | undefined>;
    list(filter: ListFilter): Promise<{
        items: TaskRecord[];
        nextCursor?: string;
    }>;
    private withStatus;
    listByStatuses(statuses: TaskStatus[]): Promise<TaskRecord[]>;
    listDue(now: number, limit?: number): Promise<TaskRecord[]>;
    deleteFinishedBefore(ts: number): Promise<number>;
    /** 等已开始的事务结束，再关闭连接、释放独占。重复调用无害 */
    close(): Promise<void>;
}
