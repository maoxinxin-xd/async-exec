import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { CapabilityError } from "./errors.js";
import { parseCapability } from "./format.js";
export { parseCapability, exportCapability } from "./format.js";
/** 一个能力目录里的权威定义文件，按顺序查找 */
export const CAPABILITY_FILE_NAMES = ["capability.json", "capability.yaml", "capability.yml"];
/** 按扩展名读取 `.json` / `.yaml` / `.yml` */
export function loadCapability(file) {
    const ext = extname(file).toLowerCase();
    const format = ext === ".json" ? "json" : ext === ".yaml" || ext === ".yml" ? "yaml" : undefined;
    if (!format)
        throw new CapabilityError(`Unsupported capability file "${file}" (use .json, .yaml or .yml)`);
    let text;
    try {
        text = readFileSync(file, "utf8");
    }
    catch (e) {
        throw new CapabilityError(`Cannot read capability file "${file}"`, [e.message]);
    }
    return parseCapability(text, format, file);
}
/** 扫描 `<dir>/*​/capability.(json|yaml|yml)`，每个子目录一个能力，按目录名排序 */
export function loadCapabilityDir(dir) {
    const out = [];
    for (const name of readdirSync(dir).sort()) {
        const sub = join(dir, name);
        if (!statSync(sub).isDirectory())
            continue;
        const file = CAPABILITY_FILE_NAMES.map((f) => join(sub, f)).find((f) => existsSync(f));
        if (file)
            out.push({ def: loadCapability(file), file, dir: sub });
    }
    return out;
}
/**
 * 检查证据是否真实存在：`verified.evidence` 与 `rules[].evidence` 里的仓库内相对路径（相对 baseDir，可带 #片段）。
 * http(s) 链接跳过。返回缺失/越界项的描述；空数组 = 全部存在。
 */
export function checkEvidence(def, baseDir) {
    const refs = [];
    for (const e of def.verified?.evidence ?? [])
        refs.push({ where: "verified.evidence", path: e });
    (def.rules ?? []).forEach((r, i) => {
        if (typeof r !== "string")
            for (const e of r.evidence ?? [])
                refs.push({ where: `rules[${i}].evidence`, path: e });
    });
    const root = resolve(baseDir);
    const missing = [];
    for (const { where, path } of refs) {
        if (/^https?:\/\//i.test(path))
            continue;
        const file = resolve(root, path.split("#")[0]);
        if (file !== root && !file.startsWith(root + sep))
            missing.push(`${where}: "${path}" points outside the repository`);
        else if (!existsSync(file))
            missing.push(`${where}: "${path}" does not exist (relative to ${relative(process.cwd(), root) || "."})`);
    }
    return missing;
}
/** 从 `.json` / `.yaml` 文件加载并注册到执行器（Node 专用：需要文件系统） */
export function registerFile(executor, file) {
    return executor.register(loadCapability(file));
}
/** 加载并注册 `<dir>/*​/capability.(json|yaml)` 下的全部能力（Node 专用） */
export function registerDir(executor, dir) {
    return loadCapabilityDir(dir).map(({ def, file }) => ({ id: def.id, file, report: executor.register(def) }));
}
