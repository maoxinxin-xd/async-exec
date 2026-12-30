import type { CapabilityDef } from "./types.js";
import { type SchemaKind } from "./validation.js";
/** 某些能力在运行时会用到的全部 Schema：元 Schema、每个场景的（严格化后的）入参 Schema、输出 Schema */
export declare function schemasFor(defs: CapabilityDef[]): Array<{
    kind: SchemaKind;
    schema: object;
    key: string;
}>;
/**
 * 构建期（Node）：为给定能力生成**无需动态代码**的校验器模块（CommonJS 源码）。
 * 导出 `validators`：{ [schemaKey]: validate }，交给 `precompiledEngine(validators)`。
 *
 * 生成的代码里会 `require("ajv/dist/runtime/…")` 等运行时小工具，用打包器（如 esbuild）打进产物即可。
 * 能力定义一改就要重新生成；漏生成时预编译引擎会明确报错，不会静默放行。
 */
export declare function generateStandaloneValidators(defs: CapabilityDef[]): {
    code: string;
    keys: string[];
};
