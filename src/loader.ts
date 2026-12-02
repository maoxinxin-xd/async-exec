import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { CapabilityError } from "./errors.js";
import type { CapabilityReport } from "./analyze.js";
import type { Executor } from "./executor.js";
import type { CapabilityDef } from "./types.js";
import { parseCapability, type CapabilityFormat } from "./format.js";

export { parseCapability, exportCapability, type CapabilityFormat } from "./format.js";


/** 一个能力目录里的权威定义文件，按顺序查找 */
export const CAPABILITY_FILE_NAMES = ["capability.json", "capability.yaml", "capability.yml"] as const;

/** 按扩展名读取 `.json` / `.yaml` / `.yml` */
export function loadCapability(file: string): CapabilityDef {
  const ext = extname(file).toLowerCase();
  const format: CapabilityFormat | undefined = ext === ".json" ? "json" : ext === ".yaml" || ext === ".yml" ? "yaml" : undefined;
  if (!format) throw new CapabilityError(`Unsupported capability file "${file}" (use .json, .yaml or .yml)`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new CapabilityError(`Cannot read capability file "${file}"`, [(e as Error).message]);
  }
  return parseCapability(text, format, file);
}

export interface LoadedCapability {
  def: CapabilityDef;
  /** 定义文件路径 */
  file: string;
  /** 能力目录 */
  dir: string;
}

/** 扫描 `<dir>/*​/capability.(json|yaml|yml)`，每个子目录一个能力，按目录名排序 */
export function loadCapabilityDir(dir: string): LoadedCapability[] {
  const out: LoadedCapability[] = [];
  for (const name of readdirSync(dir).sort()) {
    const sub = join(dir, name);
    if (!statSync(sub).isDirectory()) continue;
    const file = CAPABILITY_FILE_NAMES.map((f) => join(sub, f)).find((f) => existsSync(f));
    if (file) out.push({ def: loadCapability(file), file, dir: sub });
  }
  return out;
}

/**
 * 检查证据是否真实存在：`verified.evidence` 与 `rules[].evidence` 里的仓库内相对路径（相对 baseDir，可带 #片段）。
 * http(s) 链接跳过。返回缺失/越界项的描述；空数组 = 全部存在。
 */
export function checkEvidence(def: CapabilityDef, baseDir: string): string[] {
  const refs: Array<{ where: string; path: string }> = [];
  for (const e of def.verified?.evidence ?? []) refs.push({ where: "verified.evidence", path: e });
  (def.rules ?? []).forEach((r, i) => {
    if (typeof r !== "string") for (const e of r.evidence ?? []) refs.push({ where: `rules[${i}].evidence`, path: e });
  });
  const root = resolve(baseDir);
  const missing: string[] = [];
  for (const { where, path } of refs) {
    if (/^https?:\/\//i.test(path)) continue;
    const file = resolve(root, path.split("#")[0]!);
    if (file !== root && !file.startsWith(root + sep)) missing.push(`${where}: "${path}" points outside the repository`);
    else if (!existsSync(file)) missing.push(`${where}: "${path}" does not exist (relative to ${relative(process.cwd(), root) || "."})`);
  }
  return missing;
}

/** 从 `.json` / `.yaml` 文件加载并注册到执行器（Node 专用：需要文件系统） */
export function registerFile(executor: Executor, file: string): CapabilityReport {
  return executor.register(loadCapability(file));
}

/** 加载并注册 `<dir>/*​/capability.(json|yaml)` 下的全部能力（Node 专用） */
export function registerDir(executor: Executor, dir: string): Array<{ id: string; file: string; report: CapabilityReport }> {
  return loadCapabilityDir(dir).map(({ def, file }) => ({ id: def.id, file, report: executor.register(def) }));
}
