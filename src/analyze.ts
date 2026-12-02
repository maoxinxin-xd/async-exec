import { collectRefs, refToString, tagText, type RefUse } from "./template-lang.js";
import type { CapabilityDef, HttpRequestDef, JsonSchema } from "./types.js";
import { execKey, execOf } from "./execution.js";
import { project, scenarioNames } from "./scenario.js";
import { introducesProps, isPlainObject } from "./util.js";

export interface CapabilityReport {
  /** 不阻止注册，但很可能是写错了 */
  warnings: string[];
  /** 该能力引用的入参路径（去重、排序），如 "input.prompt"；整体引用记为 "input" */
  inputRefs: string[];
  /** 该能力用到的密钥名（去重、排序），注册方可据此检查 SecretProvider 是否齐全 */
  secrets: string[];
  /** 该能力引用的部署配置名（去重、排序） */
  config: string[];
  /** 场景名（无场景为空数组） */
  scenarios: string[];
  /** false = 依赖不可移植的代码钩子 */
  portable: boolean;
}

/**
 * 提取路径子集（v1）：$ 、.key 、['key'] 、[0]。
 * 刻意不支持通配、递归、过滤、切片、并集：取值必须是确定的单个位置。
 * 这个子集同时是 JSONPath / JSON Pointer / RFC 9535 的交集，将来换实现不会破坏已有 Schema。
 */
const PATH_RE = /^\$(?:\.[A-Za-z0-9_-]+|\[\d+\]|\['[^']*'\]|\["[^"]*"\])*$/;

export function checkExtractPath(path: unknown, where: string, errors: string[]): void {
  if (typeof path !== "string" || !PATH_RE.test(path)) {
    errors.push(
      `${where}: "${String(path)}" is not a supported path. Use "$", ".key", "['key']" and "[0]" only (no wildcards, filters, recursion, slices or unions)`,
    );
  }
}

// ───────────── 沿入参 Schema 走一遍引用路径 ─────────────

type Lookup = { status: "ok"; guaranteed: boolean } | { status: "missing"; at: string } | { status: "dynamic" };

const isObjectNode = (n: Record<string, unknown>): boolean =>
  n.type === "object" || (Array.isArray(n.type) && n.type.includes("object")) || isPlainObject(n.properties);

const isArrayNode = (n: Record<string, unknown>): boolean =>
  n.type === "array" || (Array.isArray(n.type) && n.type.includes("array")) || n.items !== undefined;

/**
 * 沿 path 查入参 Schema。
 *  - missing：路径一定不存在（严格模式下未声明的字段会被拒绝，所以这是确定的错误）
 *  - dynamic：Schema 用了组合/开放对象，静态无法判断，放行
 *  - ok.guaranteed：每一步都是 required 或带 default，运行时一定有值
 */
export function lookupInput(schema: JsonSchema, path: string[]): Lookup {
  let node: Record<string, unknown> = schema;
  let guaranteed = true;
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    if (introducesProps(node)) return { status: "dynamic" };
    if (isObjectNode(node)) {
      const props = isPlainObject(node.properties) ? node.properties : {};
      if (seg in props && isPlainObject(props[seg])) {
        const child = props[seg] as Record<string, unknown>;
        const required = Array.isArray(node.required) && node.required.includes(seg);
        if (!required && child.default === undefined) guaranteed = false;
        node = child;
        continue;
      }
      const ap = node.additionalProperties;
      if (ap === true || isPlainObject(ap)) return { status: "dynamic" };
      return { status: "missing", at: ["input", ...path.slice(0, i + 1)].join(".") };
    }
    if (isArrayNode(node) && /^\d+$/.test(seg)) {
      if (Array.isArray(node.prefixItems) || !isPlainObject(node.items)) return { status: "dynamic" };
      guaranteed = false; // 下标可能越界
      node = node.items as Record<string, unknown>;
      continue;
    }
    if (node.type === undefined && Object.keys(node).length === 0) return { status: "dynamic" }; // {} = 任意
    return { status: "missing", at: ["input", ...path.slice(0, i + 1)].join(".") };
  }
  return { status: "ok", guaranteed };
}

// ───────────── 主入口 ─────────────

export function analyzeCapability(def: CapabilityDef): { errors: string[]; report: CapabilityReport } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const uses: RefUse[] = [];

  const requests: Array<[string, HttpRequestDef | undefined, boolean]> = [
    [`${execKey(def)}.submit`, execOf(def).submit, false],
    [`${execKey(def)}.poll`, execOf(def).poll, true],
    [`${execKey(def)}.cancel`, execOf(def).cancel, true],
  ];

  for (const [name, req, allowRemoteId] of requests) {
    if (!req) continue;
    const local: RefUse[] = [];
    collectRefs(req.url, `${name}.url`, local, errors);
    collectRefs(req.headers, `${name}.headers`, local, errors);
    collectRefs(req.query, `${name}.query`, local, errors);
    collectRefs(req.body, `${name}.body`, local, errors);
    for (const u of local) {
      if (u.ref.kind === "var" && u.ref.root === "remoteId" && !allowRemoteId) {
        errors.push(`${u.where}: {{remoteId}} is only available in poll and cancel requests`);
      }
    }
    uses.push(...local);

    // URL 的字面前缀必须是 http(s)://，或整串由一个引用提供
    if (typeof req.url === "string" && !req.url.startsWith("{{") && !/^https?:\/\//i.test(req.url)) {
      errors.push(`${name}.url must start with http:// or https:// (or be a single {{…}} reference), got "${req.url}"`);
    }
  }

  // ── 入参引用 vs 入参 Schema ──
  const intentSupplied = new Set<string>();
  for (const table of Object.values(def.intentMap ?? {})) {
    for (const patch of Object.values(table ?? {})) for (const k of Object.keys(patch ?? {})) intentSupplied.add(k);
  }
  // 每个场景一个视图：合并后的扁平 Schema，场景固定值视为“必有”的字段
  const views = scenarioNames(def).map((name) => {
    const pr = project(def, name);
    const props0 = isPlainObject(pr.schema.properties) ? (pr.schema.properties as Record<string, unknown>) : {};
    const fixedProps = Object.fromEntries(Object.entries(pr.fixed).map(([k, v]) => [k, { const: v }]));
    const req0 = Array.isArray(pr.schema.required) ? (pr.schema.required as string[]) : [];
    return {
      name,
      visible: Object.keys(props0),
      schema: { ...pr.schema, properties: { ...props0, ...fixedProps }, required: [...req0, ...Object.keys(pr.fixed)] } as JsonSchema,
    };
  });
  const allProps = new Set<string>(); // 调用方可传的字段（不含场景固定值）
  const propDefs: Record<string, Record<string, unknown>> = {};
  for (const v of views) {
    const all = (v.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const k of v.visible) allProps.add(k);
    for (const [k, d] of Object.entries(all)) propDefs[k] ??= d;
  }
  let wholeInput = false;
  const usedTop = new Set<string>(Object.keys(def.intentMap ?? {}));
  const inputRefs = new Set<string>();
  const secrets = new Set<string>();
  const configRefs = new Set<string>();
  const warned = new Set<string>();
  const declared = def.config ?? {};

  for (const u of uses) {
    if (u.ref.kind === "secret") {
      const name = u.ref.name;
      secrets.add(name);
      const sd = def.secrets?.[name];
      if (!sd) {
        errors.push(`${u.where}: ${tagText(u.ref)} is not declared; add it under "secrets" in the capability (secrets: { ${name}: { description: "…" } })`);
      } else if (!u.ref.optional && sd.required === false) {
        const key = `secret.${name}`;
        if (!warned.has(key)) {
          warned.add(key);
          warnings.push(`{{secret.${name}}} (${u.where}) may be absent at runtime: it is declared optional. Use {{secret.${name}?}} or make it required`);
        }
      }
      continue;
    }
    if (u.ref.kind === "config") {
      const name = u.ref.name;
      configRefs.add(name);
      const decl = declared[name];
      if (!decl) {
        errors.push(`${u.where}: ${tagText(u.ref)} is not declared; add it under "config" in the capability (config: { ${name}: { default: … } })`);
      } else if (!u.ref.optional && decl.default === undefined && decl.required === false) {
        const key = `config.${name}`;
        if (!warned.has(key)) {
          warned.add(key);
          warnings.push(`{{config.${name}}} (${u.where}) may be absent at runtime: it is optional and has no default. Use {{config.${name}?}} or give it a default`);
        }
      }
      continue;
    }
    if (u.ref.root !== "input") continue;
    inputRefs.add(refToString(u.ref));
    if (u.ref.path.length === 0) {
      wholeInput = true;
      continue;
    }
    usedTop.add(u.ref.path[0]!);

    // 每个场景（无场景的能力只有一个视图）各查一遍
    const results = views.map((v) => ({ v, r: lookupInput(v.schema, u.ref.kind === "var" ? u.ref.path : []) }));
    const missing = results.filter((x) => x.r.status === "missing");
    if (missing.length === results.length) {
      const at = (missing[0]!.r as { at: string }).at;
      errors.push(`${u.where}: ${tagText(u.ref)} refers to "${at}", which is not declared in the input schema (undeclared fields are rejected, so it can never have a value)`);
      continue;
    }
    for (const { v, r } of results) {
      const tag = v.name ? ` [scenario "${v.name}"]` : "";
      if (r.status === "missing") {
        if (!u.ref.optional) {
          errors.push(`${u.where}: ${tagText(u.ref)} is not available in scenario "${v.name}" (that scenario has no such field); write {{${refToString(u.ref)}?}} so the key is omitted when absent`);
        }
      } else if (r.status === "ok" && !r.guaranteed && !u.ref.optional && !intentSupplied.has(u.ref.path[0]!)) {
        const key = `${refToString(u.ref)}${tag}`;
        if (!warned.has(key)) {
          warned.add(key);
          warnings.push(`{{${refToString(u.ref)}}} (${u.where})${tag} may be absent at runtime: it is optional and has no default. Use {{${refToString(u.ref)}?}}, mark it required, or give it a default`);
        }
      }
    }
  }

  // ── intentMap 自洽 ──
  const props = propDefs;
  for (const [field, table] of Object.entries(def.intentMap ?? {})) {
    const prop = props[field];
    if (!prop) {
      errors.push(`intentMap.${field}: "${field}" is not a declared input property`);
      continue;
    }
    if (!isPlainObject(table)) {
      errors.push(`intentMap.${field} must be an object mapping value → patch`);
      continue;
    }
    for (const [value, patch] of Object.entries(table)) {
      if (Array.isArray(prop.enum) && !prop.enum.some((e) => String(e) === value)) {
        errors.push(`intentMap.${field}.${value}: "${value}" is not one of the declared enum values of input.${field}`);
      }
      if (!isPlainObject(patch)) {
        errors.push(`intentMap.${field}.${value} must be an object`);
        continue;
      }
      for (const k of Object.keys(patch)) {
        if (!(k in props)) errors.push(`intentMap.${field}.${value}.${k}: "${k}" is not a declared input property`);
      }
    }
  }

  // ── 提取路径 ──
  const c = def.completion;
  if (c.remoteId !== undefined) checkExtractPath(c.remoteId, "completion.remoteId", errors);
  if (c.status) checkExtractPath(c.status.path, "completion.status.path", errors);
  if (typeof c.result === "string") checkExtractPath(c.result, "completion.result", errors);
  else if (isPlainObject(c.result)) {
    for (const [k, v] of Object.entries(c.result)) {
      if (typeof v === "string") checkExtractPath(v, `completion.result.${k}`, errors);
      else if (!(isPlainObject(v) && "const" in v)) errors.push(`completion.result.${k}: must be a path string or { const: … }`);
    }
  } else if (c.result !== undefined) errors.push("completion.result must be a path string or a { field: path | { const } } map");
  if (c.error !== undefined) checkExtractPath(c.error, "completion.error", errors);
  if (c.progress !== undefined) checkExtractPath(c.progress, "completion.progress", errors);

  // ── 声明了但没用到的密钥（提示） ──
  for (const name of Object.keys(def.secrets ?? {})) {
    if (!secrets.has(name)) warnings.push(`secrets.${name} is declared but never referenced by any request template`);
  }

  // ── 声明了但没用到的配置（提示） ──
  for (const name of Object.keys(declared)) {
    if (!configRefs.has(name)) warnings.push(`config.${name} is declared but never referenced by any request template`);
  }

  // ── 未使用的入参字段（提示） ──
  if (!wholeInput) {
    for (const p of allProps) {
      if (!usedTop.has(p)) warnings.push(`input.${p} is declared but never referenced by any request template or intentMap`);
    }
  }

  return {
    errors,
    report: { warnings, inputRefs: [...inputRefs].sort(), secrets: [...secrets].sort(), config: [...configRefs].sort(), scenarios: [], portable: true },
  };
}
