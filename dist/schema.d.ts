import { type Validator } from "./validation.js";
import { type CapabilityReport } from "./analyze.js";
import type { DriverRegistry } from "./driver.js";
import type { CapabilityDef, ConfigDecl, ConfigValue, JsonSchema, Policy } from "./types.js";
export declare const POLICY_DEFAULTS: {
    readonly submitTimeoutMs: 60000;
    readonly pollTimeoutMs: 30000;
    readonly cancelTimeoutMs: 15000;
    readonly deadlineMs: 600000;
    readonly idempotent: false;
    readonly rejectOn5xx: false;
    readonly maxSubmitAttempts: 3;
    readonly retryBaseMs: 500;
    readonly retryMaxMs: 10000;
    readonly maxPollFailures: 10;
};
export declare const POLL_DEFAULTS: {
    readonly intervalMs: 2000;
    readonly backoff: 1.5;
    readonly maxIntervalMs: 15000;
};
type OptionalPolicyKeys = "idempotencyKeyHeader" | "concurrency" | "minSubmitIntervalMs" | "submitRateLimitKey";
export type ResolvedPolicy = Required<Omit<Policy, OptionalPolicyKeys>> & Pick<Policy, OptionalPolicyKeys>;
export declare function resolvePolicy(def: CapabilityDef): ResolvedPolicy;
export declare const capabilityVersion: (def: CapabilityDef) => string;
export declare function hashDef(def: CapabilityDef): string;
/** 类型辅助，运行时原样返回 */
export declare function defineCapability(def: CapabilityDef): CapabilityDef;
export declare function strictify(schema: JsonSchema): JsonSchema;
export interface Compiled {
    validateInput: Validator;
    validateOutput?: Validator;
}
/** 编译某场景（无场景的能力传 undefined）的入参校验器与输出校验器，按定义内容缓存 */
export declare function compile(def: CapabilityDef, scenario?: string): Compiled;
/** 本场景（strictify 之后）对调用方可见的字段名 */
export declare function visibleFields(def: CapabilityDef, scenario?: string): string[];
export interface InputIssue {
    path: string;
    message: string;
    keyword?: string;
    allowed?: unknown[];
}
export declare function explainInputErrors(errors: Validator["errors"], def: CapabilityDef, scenario?: string): InputIssue[];
export declare function formatAjvErrors(errors: Validator["errors"]): string;
/** 未指定时使用的 driver 表：内置的 http */
export declare const DEFAULT_DRIVERS: DriverRegistry;
export declare function validateCapability(def: CapabilityDef, opts?: {
    drivers?: DriverRegistry;
}): CapabilityReport;
/** 按声明把原始值（常是环境变量里的字符串）转成目标类型并校验 pattern / enum */
export declare function coerceConfig(decl: ConfigDecl, raw: unknown): {
    ok: true;
    value: ConfigValue;
} | {
    ok: false;
    error: string;
};
export {};
