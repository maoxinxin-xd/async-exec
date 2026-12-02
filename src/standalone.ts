import { _ } from "ajv";
import standaloneModule from "ajv/dist/standalone/index.js";
import { capabilityMetaSchema } from "./meta-schema.js";
import { project, scenarioNames } from "./scenario.js";
import { strictify } from "./schema.js";
import type { CapabilityDef } from "./types.js";
import { makeAjv, schemaKey, type SchemaKind } from "./validation.js";

const standaloneCode = ((standaloneModule as unknown as { default?: unknown }).default ?? standaloneModule) as (ajv: unknown, refs: unknown) => string;

/** 某些能力在运行时会用到的全部 Schema：元 Schema、每个场景的（严格化后的）入参 Schema、输出 Schema */
export function schemasFor(defs: CapabilityDef[]): Array<{ kind: SchemaKind; schema: object; key: string }> {
  const out = new Map<string, { kind: SchemaKind; schema: object; key: string }>();
  const add = (kind: SchemaKind, schema: object) => {
    const key = schemaKey(kind, schema);
    if (!out.has(key)) out.set(key, { kind, schema, key });
  };
  add("meta", capabilityMetaSchema as unknown as object);
  for (const def of defs) {
    for (const sc of scenarioNames(def)) add("input", strictify(project(def, sc).schema));
    if (def.output) add("output", def.output);
  }
  return [...out.values()];
}

/**
 * 构建期（Node）：为给定能力生成**无需动态代码**的校验器模块（CommonJS 源码）。
 * 导出 `validators`：{ [schemaKey]: validate }，交给 `precompiledEngine(validators)`。
 *
 * 生成的代码里会 `require("ajv/dist/runtime/…")` 等运行时小工具，用打包器（如 esbuild）打进产物即可。
 * 能力定义一改就要重新生成；漏生成时预编译引擎会明确报错，不会静默放行。
 */
export function generateStandaloneValidators(defs: CapabilityDef[]): { code: string; keys: string[] } {
  const parts: string[] = [];
  const entries = schemasFor(defs);
  for (const { kind, schema, key } of entries) {
    // 每个 Schema 用独立实例：避免 $id 冲突；选项与运行时引擎完全相同，只多了“输出源码”
    const ajv = makeAjv(kind, { code: { source: true, formats: _`require("ajv-formats/dist/formats").fullFormats` } });
    const validate = ajv.compile(schema);
    const src = standaloneCode(ajv, validate);
    parts.push(`validators[${JSON.stringify(key)}] = (function () {\n  var module = { exports: {} }, exports = module.exports;\n${src}\n  return module.exports.default || module.exports;\n})();`);
  }
  const code = [
    "// 由 async-exec generateStandaloneValidators() 生成，请勿手改。能力定义变化后需重新生成。",
    '"use strict";',
    "var validators = {};",
    ...parts,
    "module.exports = { validators: validators };",
    "",
  ].join("\n");
  return { code, keys: entries.map((e) => e.key) };
}
