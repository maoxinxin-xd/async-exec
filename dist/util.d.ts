import type { TaskScope } from "./types.js";
export declare const isPlainObject: (v: unknown) => v is Record<string, unknown>;
export declare function clone<T>(v: T): T;
/** 作用域子集匹配：filterScope 的每个键值都要在 recScope 里；空对象不过滤 */
export declare function matchesScope(recScope: TaskScope | undefined, filterScope: TaskScope | undefined): boolean;
/** 只给 target 里 undefined 的字段补值；纯对象递归合并 */
export declare function fillMissing(target: Record<string, unknown>, source: Record<string, unknown>): void;
/** UUID v7：仍是纯 uuid（无前后缀），但按时间有序 */
export declare function uuidv7(now?: number): string;
/** JSONPath 取第一个匹配；不存在返回 undefined。禁用脚本求值。 */
export declare function extract(obj: unknown, path: string): unknown;
export declare function truncate(s: string, max: number): string;
export declare function redact(s: string, secrets: Iterable<string>): string;
export declare const sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
/** 递归脱敏：把值里出现的密钥明文替换成 ***（用于上游把密钥回显进结果的情况） */
export declare function redactDeep<T>(value: T, secrets: Iterable<string>): T;
/**
 * 这个 Schema 节点是否“引入”了自己 `properties` 之外的字段（$ref / patternProperties / 组合分支里带 properties 等）。
 * if/then/else/not 以及只含 required/enum 等的 allOf 分支属于“条件约束”，不算引入。
 * 用于判断：能否安全地给该节点加 additionalProperties:false，以及静态检查能否信任它的 properties。
 */
export declare function introducesProps(node: Record<string, unknown>): boolean;
/**
 * 可移植的字符串哈希（非加密用途：缓存键、内容是否变化）。两路 53 位 cyrb53 拼成 106 位，冲突概率可忽略。
 * 不依赖 node:crypto，浏览器沙箱里也能用。
 */
export declare function hashString(str: string): string;
