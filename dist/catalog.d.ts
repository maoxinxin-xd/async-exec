import type { CapabilityDef, ErrorCode, ErrorRule, NextAction, RuleDef, TaskError } from "./types.js";
export declare const NEXT_ACTIONS: readonly NextAction[];
export declare const ENFORCED_BY: readonly ["sdk", "gateway", "upstream", "none"];
/** 每个错误码的默认建议。错误目录可以对具体错误覆盖（OUTCOME_UNKNOWN 除外）。 */
export declare function defaultNextAction(code: ErrorCode): NextAction;
/** 字符串写法 → 对象写法（缺省 enforcedBy 为 none） */
export declare function normalizeRules(def: CapabilityDef): RuleDef[];
/** 校验 status / tags / schemaVersion / verified / rules / errors。问题追加到 p。 */
export declare function checkCatalog(def: CapabilityDef, p: string[]): void;
export interface MatchCtx {
    scenario?: string;
    status?: number;
    /** 响应体文本 */
    text?: string;
    /** 响应体 JSON（解析成功时） */
    json?: unknown;
}
/** 第一个匹配的条目（按声明顺序，具体的写前面） */
export declare function matchErrorRule(rules: ErrorRule[] | undefined, ctx: MatchCtx): ErrorRule | undefined;
/**
 * 用错误目录注释一个错误：加 hint / rule，并可覆盖 nextAction、retryable。
 * 不改 code，不改任务状态，不影响重试逻辑。结果不明（OUTCOME_UNKNOWN）只接受 hint——不允许把它改成可重试。
 */
export declare function annotate(err: TaskError, rules: ErrorRule[] | undefined, ctx: MatchCtx): TaskError;
