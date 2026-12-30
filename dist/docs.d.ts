import type { CapabilityDef } from "./types.js";
/**
 * 从能力定义生成 Markdown 说明（场景、字段、配置、规则、错误目录、验证状态、自定义字段）。
 * 纯函数，同一份定义永远得到同一份文本，所以仓库里提交的 CAPABILITY.md 可以做漂移检查。
 */
export declare function renderCapabilityMarkdown(def: CapabilityDef): string;
/** 元 Schema 的规范化 JSON 文本（写入 schema/capability.schema.json） */
export declare const renderMetaSchemaJson: () => string;
