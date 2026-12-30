import { Ajv, type ErrorObject, type Options } from "ajv";
/**
 * 校验引擎（可替换）。
 *
 * 缺省引擎在运行时用 Ajv 编译 JSON Schema——Ajv 靠 `new Function` 生成校验代码，
 * 在禁止动态代码的环境（例如 CSP 不含 'unsafe-eval' 的浏览器沙箱）里不可用。
 * 这类环境改用“预编译引擎”：构建期用同一个 Ajv 把要用到的 Schema 生成独立代码（standalone），
 * 运行时按 Schema 内容查表。两者是同一个 Ajv、同样的选项，所以校验结果与错误对象完全一致。
 */
export type SchemaKind = "input" | "output" | "meta";
export type Validator = ((data: unknown) => boolean) & {
    errors?: ErrorObject[] | null;
};
export interface ValidatorEngine {
    readonly name: string;
    compile(schema: object, kind: SchemaKind): Validator;
}
/** 三类 Schema 各自的 Ajv 选项（预编译生成器也用这一份，保证行为一致） */
export declare const AJV_OPTIONS: Record<SchemaKind, Options>;
export declare function makeAjv(kind: SchemaKind, extra?: Options): Ajv;
/** 缺省引擎：运行时用 Ajv 编译（需要允许动态代码） */
export declare function ajvEngine(): ValidatorEngine;
/** Schema 的查表键：类别 + 内容哈希。生成器与预编译引擎用同一个函数 */
export declare const schemaKey: (kind: SchemaKind, schema: object) => string;
/**
 * 预编译引擎：只查表，不生成任何代码。表由 `generateStandaloneValidators`（Node 入口）在构建期生成。
 * 查不到时抛出明确错误（说明哪类 Schema 缺了、怎么重新生成）；可选 fallback 用于开发期。
 */
export declare function precompiledEngine(table: Record<string, Validator>, fallback?: ValidatorEngine): ValidatorEngine;
/** 当前使用的引擎（未设置时为 Ajv 运行时编译） */
export declare function validatorEngine(): ValidatorEngine;
/** 切换引擎（进程/沙箱级设置，通常在启动时调用一次）；已编译的缓存会被清空 */
export declare function setValidatorEngine(engine: ValidatorEngine | undefined): void;
/** 内部：注册在引擎切换时清空的缓存 */
export declare function onValidatorEngineChange(reset: () => void): void;
