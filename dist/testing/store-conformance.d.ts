import type { MaybePromise, Store, TaskRecord } from "../types.js";
export interface StoreConformanceOptions {
    /** 每个用例调用一次，返回一个**空**存储 */
    create: () => MaybePromise<Store>;
    /** 每个用例结束后清理（缺省调用 store.close()） */
    destroy?: (store: Store) => MaybePromise<void>;
    /** 全部用例结束后调用一次（如关闭连接池） */
    teardown?: () => MaybePromise<void>;
    /** 并发用例同时发起的操作数，缺省 16 */
    parallelism?: number;
}
export interface StoreConformanceCase {
    name: string;
    run(store: Store, opts: {
        parallelism: number;
    }): Promise<void>;
}
/** 一个字段齐全的任务记录；over 里写 undefined 表示去掉该字段 */
export declare function sampleRecord(id: string, over?: Partial<TaskRecord>): TaskRecord;
export declare function storeConformanceCases(): StoreConformanceCase[];
/** 在 node:test 里跑全部用例：每个用例一个新的空存储 */
export declare function runStoreConformance(name: string, opts: StoreConformanceOptions): void;
