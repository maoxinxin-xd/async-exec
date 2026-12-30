import type { ListFilter, Store, StoreUpdateOptions, TaskRecord, TaskStatus } from "./types.js";
export interface SqliteStoreOptions {
    /** 数据库文件路径；":memory:" 表示内存库（不加锁） */
    path: string;
    /** 是否以独占文件锁打开（默认 true，供 worker 模式防双开；无状态多实例模式可显式设为 false） */
    exclusive?: boolean;
}
/**
 * 默认存储。默认单实例（`exclusive: true`）：对文件库使用 `<path>.lock` 独占，防止两个 worker 执行器同时操作同一个库（被占用时抛 StoreInUseError）。
 */
export declare class SqliteStore implements Store {
    private db;
    private lockPath?;
    constructor(opts: SqliteStoreOptions | string);
    /** 旧库升级：补 scenario / resolution / scope 列，并更新去重索引 */
    private migrate;
    private acquireLock;
    private releaseLock;
    insert(rec: TaskRecord): void;
    get(id: string): TaskRecord | undefined;
    update(id: string, patch: Partial<Omit<TaskRecord, "id">>, opts?: StoreUpdateOptions): TaskRecord | undefined;
    findByClientRequestId(capabilityId: string, key: string, scenario?: string): TaskRecord | undefined;
    list(filter: ListFilter): {
        items: TaskRecord[];
        nextCursor?: string;
    };
    listByStatuses(statuses: TaskStatus[]): TaskRecord[];
    listDue(now: number, limit?: number): TaskRecord[];
    deleteFinishedBefore(ts: number): number;
    close(): void;
}
