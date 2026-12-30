import type { CapabilityReport } from "./analyze.js";
import type { Executor } from "./executor.js";
import type { CapabilityDef } from "./types.js";
export { parseCapability, exportCapability, type CapabilityFormat } from "./format.js";
/** 一个能力目录里的权威定义文件，按顺序查找 */
export declare const CAPABILITY_FILE_NAMES: readonly ["capability.json", "capability.yaml", "capability.yml"];
/** 按扩展名读取 `.json` / `.yaml` / `.yml` */
export declare function loadCapability(file: string): CapabilityDef;
export interface LoadedCapability {
    def: CapabilityDef;
    /** 定义文件路径 */
    file: string;
    /** 能力目录 */
    dir: string;
}
/** 扫描 `<dir>/*​/capability.(json|yaml|yml)`，每个子目录一个能力，按目录名排序 */
export declare function loadCapabilityDir(dir: string): LoadedCapability[];
/**
 * 检查证据是否真实存在：`verified.evidence` 与 `rules[].evidence` 里的仓库内相对路径（相对 baseDir，可带 #片段）。
 * http(s) 链接跳过。返回缺失/越界项的描述；空数组 = 全部存在。
 */
export declare function checkEvidence(def: CapabilityDef, baseDir: string): string[];
/** 从 `.json` / `.yaml` 文件加载并注册到执行器（Node 专用：需要文件系统） */
export declare function registerFile(executor: Executor, file: string): CapabilityReport;
/** 加载并注册 `<dir>/*​/capability.(json|yaml)` 下的全部能力（Node 专用） */
export declare function registerDir(executor: Executor, dir: string): Array<{
    id: string;
    file: string;
    report: CapabilityReport;
}>;
