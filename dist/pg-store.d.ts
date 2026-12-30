import type { ListFilter, Store, StoreUpdateOptions, TaskRecord, TaskStatus } from "./types.js";
/** 能执行参数化查询的对象（pg.Pool / pg.Client 都满足） */
export interface PgQueryable {
    query(text: string, values?: unknown[]): Promise<{
        rows: Array<Record<string, unknown>>;
        rowCount?: number | null;
    }>;
}
/** 连接池：默认 `exclusive: true` 时 PgStore 需要一个专用连接持有 advisory lock。`pg.Pool` 直接满足。 */
export interface PgPoolLike extends PgQueryable {
    connect(): Promise<PgQueryable & {
        release(err?: Error | boolean): void;
    }>;
}
export interface PgStoreOptions {
    /** 连接池，由调用方创建和关闭（PgStore.close() 不会关闭它） */
    pool: PgPoolLike;
    /** 表名，缺省 async_exec_tasks */
    table?: string;
    /** schema，缺省 public */
    schema?: string;
    /** 是否持有 PG advisory lock 独占该表（默认 true，供 worker 模式防双开；无状态多实例模式设为 false） */
    exclusive?: boolean;
}
/**
 * PostgreSQL 存储。用法：
 *
 *   import pg from "pg";
 *   const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
 *   const store = await PgStore.open({ pool });
 *   const ex = await createExecutor({ store, ... }, caps);
 *   // 退出时：ex.stop(); await store.close(); await pool.end();
 *
 * **单实例**：打开时在一个专用连接上对（schema, 表）加 advisory lock，另一个执行器（任何进程、任何机器）再打开同一张表
 * 会得到 StoreInUseError。锁随这个连接存在：连接断开锁即释放，所以不要让连接池回收它（PgStore 自己持有，close() 时归还）。
 * 不依赖 `pg` 包本身：任何满足 PgPoolLike 的连接池都可以。
 */
export declare class PgStore implements Store {
    private readonly pool;
    private readonly lockConn;
    private readonly lockKey;
    private readonly t;
    private readonly uqIndex;
    private closed;
    private constructor();
    /** 打开（必要时建表/迁表），默认独占这张表（exclusive: false 时不加 advisory lock，供无状态多实例共享） */
    static open(opts: PgStoreOptions): Promise<PgStore>;
    private q;
    insert(rec: TaskRecord): Promise<void>;
    get(id: string): Promise<TaskRecord | undefined>;
    update(id: string, patch: Partial<Omit<TaskRecord, "id">>, opts?: StoreUpdateOptions): Promise<TaskRecord | undefined>;
    findByClientRequestId(capabilityId: string, key: string, scenario?: string): Promise<TaskRecord | undefined>;
    list(filter: ListFilter): Promise<{
        items: TaskRecord[];
        nextCursor?: string;
    }>;
    listByStatuses(statuses: TaskStatus[]): Promise<TaskRecord[]>;
    listDue(now: number, limit?: number): Promise<TaskRecord[]>;
    deleteFinishedBefore(ts: number): Promise<number>;
    /** 释放独占并归还专用连接；不关闭连接池。重复调用无害 */
    close(): Promise<void>;
}
