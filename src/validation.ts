import { Ajv, type ErrorObject, type Options } from "ajv";
import addFormatsModule from "ajv-formats";
import { hashString } from "./util.js";

/**
 * 校验引擎（可替换）。
 *
 * 缺省引擎在运行时用 Ajv 编译 JSON Schema——Ajv 靠 `new Function` 生成校验代码，
 * 在禁止动态代码的环境（例如 CSP 不含 'unsafe-eval' 的浏览器沙箱）里不可用。
 * 这类环境改用“预编译引擎”：构建期用同一个 Ajv 把要用到的 Schema 生成独立代码（standalone），
 * 运行时按 Schema 内容查表。两者是同一个 Ajv、同样的选项，所以校验结果与错误对象完全一致。
 */
export type SchemaKind = "input" | "output" | "meta";
export type Validator = ((data: unknown) => boolean) & { errors?: ErrorObject[] | null };
export interface ValidatorEngine {
  readonly name: string;
  compile(schema: object, kind: SchemaKind): Validator;
}

/** 三类 Schema 各自的 Ajv 选项（预编译生成器也用这一份，保证行为一致） */
export const AJV_OPTIONS: Record<SchemaKind, Options> = {
  // 入参：补默认值、不做类型转换
  input: { allErrors: true, useDefaults: true, coerceTypes: false, strictSchema: true, strictTypes: false, strictTuples: false, strictRequired: false },
  output: { allErrors: true, coerceTypes: false, strictSchema: true, strictTypes: false, strictTuples: false, strictRequired: false },
  // 元 Schema：verbose 让错误带上 parentSchema，用来给出 “did you mean”
  meta: { allErrors: true, verbose: true, strictSchema: true, strictTypes: false, strictRequired: false },
};

export function makeAjv(kind: SchemaKind, extra: Options = {}): Ajv {
  const ajv = new Ajv({ ...AJV_OPTIONS[kind], ...extra });
  if (kind !== "meta") {
    const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (a: Ajv) => void;
    addFormats(ajv);
    ajv.addFormat("artifact", true); // 标记“素材引用”字段，供 ArtifactHooks 使用
  }
  return ajv;
}

/** 缺省引擎：运行时用 Ajv 编译（需要允许动态代码） */
export function ajvEngine(): ValidatorEngine {
  const instances: Partial<Record<SchemaKind, Ajv>> = {};
  return {
    name: "ajv",
    compile(schema, kind) {
      const ajv = (instances[kind] ??= makeAjv(kind));
      return ajv.compile(schema) as Validator;
    },
  };
}

/** Schema 的查表键：类别 + 内容哈希。生成器与预编译引擎用同一个函数 */
export const schemaKey = (kind: SchemaKind, schema: object): string => `${kind}:${hashString(JSON.stringify(schema))}`;

/**
 * 预编译引擎：只查表，不生成任何代码。表由 `generateStandaloneValidators`（Node 入口）在构建期生成。
 * 查不到时抛出明确错误（说明哪类 Schema 缺了、怎么重新生成）；可选 fallback 用于开发期。
 */
export function precompiledEngine(table: Record<string, Validator>, fallback?: ValidatorEngine): ValidatorEngine {
  return {
    name: "precompiled",
    compile(schema, kind) {
      const key = schemaKey(kind, schema);
      const v = table[key];
      if (v) return v;
      if (fallback) return fallback.compile(schema, kind);
      throw new Error(
        `No precompiled validator for this ${kind} schema (${key}). The capability definitions changed after the validators were generated: regenerate them with generateStandaloneValidators() and rebuild.`,
      );
    },
  };
}

let current: ValidatorEngine | undefined;
const resetters: Array<() => void> = [];

/** 当前使用的引擎（未设置时为 Ajv 运行时编译） */
export function validatorEngine(): ValidatorEngine {
  return (current ??= ajvEngine());
}

/** 切换引擎（进程/沙箱级设置，通常在启动时调用一次）；已编译的缓存会被清空 */
export function setValidatorEngine(engine: ValidatorEngine | undefined): void {
  current = engine;
  for (const r of resetters) r();
}

/** 内部：注册在引擎切换时清空的缓存 */
export function onValidatorEngineChange(reset: () => void): void {
  resetters.push(reset);
}
