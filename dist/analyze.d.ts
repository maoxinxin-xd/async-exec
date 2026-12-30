import type { CapabilityDef, JsonSchema } from "./types.js";
import type { DriverRegistry } from "./driver.js";
export interface CapabilityReport {
    /** 不阻止注册，但很可能是写错了 */
    warnings: string[];
    /** 该能力引用的入参路径（去重、排序），如 "input.prompt"；整体引用记为 "input" */
    inputRefs: string[];
    /** 该能力用到的密钥名（去重、排序），注册方可据此检查 SecretProvider 是否齐全 */
    secrets: string[];
    /** 该能力引用的部署配置名（去重、排序） */
    config: string[];
    /** 场景名（无场景为空数组） */
    scenarios: string[];
    /** false = 依赖不可移植的代码钩子 */
    portable: boolean;
}
export declare function checkExtractPath(path: unknown, where: string, errors: string[]): void;
type Lookup = {
    status: "ok";
    guaranteed: boolean;
} | {
    status: "missing";
    at: string;
} | {
    status: "dynamic";
};
/**
 * 沿 path 查入参 Schema。
 *  - missing：路径一定不存在（严格模式下未声明的字段会被拒绝，所以这是确定的错误）
 *  - dynamic：Schema 用了组合/开放对象，静态无法判断，放行
 *  - ok.guaranteed：每一步都是 required 或带 default，运行时一定有值
 */
export declare function lookupInput(schema: JsonSchema, path: string[]): Lookup;
export declare function analyzeCapability(def: CapabilityDef, drivers?: DriverRegistry): {
    errors: string[];
    report: CapabilityReport;
};
export {};
