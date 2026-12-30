import type { CapabilityDef } from "./types.js";
/** 能力定义的文本格式：解析与规范化导出（可移植：不读写文件，浏览器沙箱里也能用） */
export type CapabilityFormat = "json" | "yaml";
/** 把 JSON / YAML 文本解析成能力定义（尚未注册，不做语义校验）。语法错误带行列。 */
export declare function parseCapability(text: string, format: CapabilityFormat, source?: string): CapabilityDef;
/**
 * 导出规范化 JSON（2 空格缩进、顶层键按固定顺序、`x-` 键排在最后、末尾换行）。
 * 代码钩子不可移植，不会被导出：返回 droppedHooks 让作者知道丢了什么。
 */
export declare function exportCapability(def: CapabilityDef): {
    json: string;
    droppedHooks: string[];
};
