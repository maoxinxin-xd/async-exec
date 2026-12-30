import type { CapabilityDef, CheckDef, JsonSchema } from "./types.js";
export declare const SCENARIO_NAME: RegExp;
/** `能力id#场景` → { id, scenario } */
export declare function parseAddress(address: string): {
    id: string;
    scenario?: string;
};
export declare const addressOf: (id: string, scenario?: string) => string;
export interface Projection {
    /** 本场景用的扁平入参 Schema（尚未 strictify） */
    schema: JsonSchema;
    fixed: Record<string, unknown>;
    checks: CheckDef[];
}
/**
 * 把“共享 input + 场景增量”合并成该场景的扁平入参 Schema。
 * 无场景的能力：原样返回 input。由 SDK 合并，不依赖 JSON Schema 关键字。
 */
export declare function project(def: CapabilityDef, scenario?: string): Projection;
/** 场景名列表；无场景的能力返回 [undefined]，便于统一遍历 */
export declare const scenarioNames: (def: CapabilityDef) => Array<string | undefined>;
/** 某字段分别在哪些场景里是：可传入参 / 固定值 */
export declare function fieldHomes(def: CapabilityDef, field: string): {
    input: string[];
    fixed: string[];
};
/** 运行内置检查，返回问题描述列表 */
export declare function runChecks(checks: CheckDef[], input: Record<string, unknown>): string[];
/** 编辑距离 ≤ 2 的最接近候选（"did you mean"） */
export declare function closest(name: string, candidates: string[]): string | undefined;
/** 根部出现未知字段时，说清楚：它在哪些场景可用 / 由哪个场景自动设置 / 你是不是想写…… */
export declare function explainUnknownField(def: CapabilityDef, scenario: string | undefined, field: string, own: string[]): string;
