import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { CapabilityError } from "./errors.js";
import type { CapabilityDef } from "./types.js";
import { isPlainObject } from "./util.js";

export type CapabilityFormat = "json" | "yaml";

/** 一个能力目录里的权威定义文件，按顺序查找 */
export const CAPABILITY_FILE_NAMES = ["capability.json", "capability.yaml", "capability.yml"] as const;

const lineCol = (text: string, pos: number) => {
  const before = text.slice(0, pos).split("\n");
  return { line: before.length, col: before[before.length - 1]!.length + 1 };
};

/** 严格 JSON 语法扫描：返回第一处语法错误的位置（合法返回 undefined）。Node 的 JSON.parse 报错不带位置，所以自己找。 */
function jsonErrorPos(text: string): number | undefined {
  let i = 0;
  const n = text.length;
  const fail = (): never => {
    throw i;
  };
  const ws = () => {
    while (i < n && " \t\n\r".includes(text[i]!)) i++;
  };
  const str = () => {
    i++; // 开头的 "
    while (i < n) {
      const ch = text[i]!;
      if (ch === '"') return void i++;
      if (ch === "\\") {
        const e = text[i + 1];
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { i += 2; fail(); }
          i += 6;
        } else if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
        else { i += 1; fail(); }
      } else if (ch < " ") fail();
      else i++;
    }
    fail();
  };
  const num = () => {
    const re = /-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;
    re.lastIndex = i;
    const m = re.exec(text);
    if (!m) fail();
    i += m![0].length;
  };
  const value = (): void => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      ws();
      if (text[i] === "}") return void i++;
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        str();
        ws();
        if (text[i] !== ":") fail();
        i++;
        value();
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") return void i++;
        fail();
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (text[i] === "]") return void i++;
      for (;;) {
        value();
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") return void i++;
        fail();
      }
    }
    if (c === '"') return str();
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return num();
    for (const lit of ["true", "false", "null"]) if (text.startsWith(lit, i)) return void (i += lit.length);
    fail();
  };
  try {
    value();
    ws();
    if (i < n) fail();
    return undefined;
  } catch (p) {
    if (typeof p === "number") return p;
    throw p;
  }
}

/** 把 JSON / YAML 文本解析成能力定义（尚未注册，不做语义校验）。语法错误带行列。 */
export function parseCapability(text: string, format: CapabilityFormat, source = "<string>"): CapabilityDef {
  let value: unknown;
  if (format === "json") {
    try {
      value = JSON.parse(text);
    } catch (e) {
      const pos = jsonErrorPos(text);
      const at = pos === undefined ? undefined : lineCol(text, pos);
      throw new CapabilityError(`Cannot parse ${source} as JSON${at ? ` (line ${at.line}, column ${at.col})` : ""}`, [(e as Error).message.split("\n")[0]!]);
    }
  } else {
    try {
      value = YAML.parse(text, { prettyErrors: true, uniqueKeys: true });
    } catch (e) {
      const err = e as { message: string; linePos?: Array<{ line: number; col: number }> };
      const at = err.linePos?.[0];
      throw new CapabilityError(`Cannot parse ${source} as YAML${at ? ` (line ${at.line}, column ${at.col})` : ""}`, [err.message.split("\n")[0]!]);
    }
  }
  if (!isPlainObject(value)) throw new CapabilityError(`${source}: a capability definition must be an object`);
  if ("hooks" in value) {
    throw new CapabilityError(`${source}: "hooks" cannot appear in a JSON/YAML definition`, ["Code hooks are TypeScript-only and non-portable; express the rule with scenarios, checks or result mapping, or register the definition from TS."]);
  }
  return value as unknown as CapabilityDef;
}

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

/** 顶层键的规范顺序：让 capability.json 的 diff 稳定、读起来像一份说明书 */
const KEY_ORDER = ["$schema", "schemaVersion", "id", "version", "status", "tags", "description", "config", "secrets", "input", "scenarios", "intentMap", "rules", "errors", "verified", "execution", "http", "completion", "output", "policy"];

/**
 * 导出规范化 JSON（2 空格缩进、顶层键按固定顺序、`x-` 键排在最后、末尾换行）。
 * 代码钩子不可移植，不会被导出：返回 droppedHooks 让作者知道丢了什么。
 */
export function exportCapability(def: CapabilityDef): { json: string; droppedHooks: string[] } {
  const { hooks, ...rest } = def as CapabilityDef & { hooks?: Record<string, unknown> };
  const plain = JSON.parse(JSON.stringify(rest)) as Record<string, unknown>;
  const ordered: Record<string, unknown> = {};
  for (const k of KEY_ORDER) if (k in plain) ordered[k] = plain[k];
  for (const k of Object.keys(plain).sort()) if (!(k in ordered)) ordered[k] = plain[k];
  return { json: `${JSON.stringify(ordered, null, 2)}\n`, droppedHooks: Object.keys(hooks ?? {}) };
}
