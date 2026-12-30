import type { ListFilter, Store, StoreUpdateOptions, TaskRecord, TaskStatus } from "./types.js";
/**
 * 内存存储（可移植：浏览器沙箱、测试）。语义与 SqliteStore 一致：条件更新、按场景去重、游标分页、按完成时间清理。
 * **进程/页面结束即丢失**：需要跨重启恢复（崩溃恢复、unknown 对账）时用持久化的 Store。
 */
export declare class MemoryStore implements Store {
    private rows;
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
