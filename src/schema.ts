import { Ajv, type ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import { createHash } from "node:crypto";
import { analyzeCapability, type CapabilityReport } from "./analyze.js";
import { CapabilityError } from "./errors.js";
import type { CapabilityDef, ConfigDecl, ConfigValue, JsonSchema, Policy } from "./types.js";
import { introducesProps, isPlainObject } from "./util.js";

export const POLICY_DEFAULTS = {
  submitTimeoutMs: 60_000,
  pollTimeoutMs: 30_000,
  cancelTimeoutMs: 15_000,
  deadlineMs: 600_000,
  idempotent: false,
  rejectOn5xx: false,
  maxSubmitAttempts: 3,
  retryBaseMs: 500,
  retryMaxMs: 10_000,
  maxPollFailures: 10,
} as const;

export const POLL_DEFAULTS = { intervalMs: 2000, backoff: 1.5, maxIntervalMs: 15_000 } as const;

export type ResolvedPolicy = Required<Omit<Policy, "idempotencyKeyHeader" | "concurrency">> &
  Pick<Policy, "idempotencyKeyHeader" | "concurrency">;

export function resolvePolicy(def: CapabilityDef): ResolvedPolicy {
  return { ...POLICY_DEFAULTS, ...(def.policy ?? {}) } as ResolvedPolicy;
}

export const capabilityVersion = (def: CapabilityDef): string => def.version ?? "1";

export function hashDef(def: CapabilityDef): string {
  return createHash("sha1").update(JSON.stringify(def)).digest("hex");
}

/** 类型辅助，运行时原样返回 */
export function defineCapability(def: CapabilityDef): CapabilityDef {
  return def;
}

// ───────────── 严格化：未声明 additionalProperties 的对象一律 false ─────────────

// 只沿“数据形状”递归。组合/条件关键字（allOf/anyOf/oneOf/not/if/then/else）里的子 Schema 多是约束片段，
// 给它们加 additionalProperties:false 会把片段变成“拒绝一切其他字段”，所以不下探。
const SCHEMA_MAP_KEYS = ["properties", "$defs", "definitions"] as const;
const SCHEMA_LIST_KEYS = ["prefixItems"] as const;
const SCHEMA_SINGLE_KEYS = ["items", "additionalProperties", "contains"] as const;

export function strictify(schema: JsonSchema): JsonSchema {
  const node: Record<string, any> = JSON.parse(JSON.stringify(schema));
  const visit = (n: unknown): void => {
    if (!isPlainObject(n)) return;
    const isObj = n.type === "object" || isPlainObject(n.properties);
    // 若分支/引用里会引入字段，父级加 false 会把它们误杀：此处不擅自加，由作者显式声明
    // 纯条件约束（if/then/else/not、只含 required/enum 的 allOf 分支）不影响，仍然严格
    if (isObj && n.additionalProperties === undefined && !introducesProps(n)) {
      n.additionalProperties = false;
    }
    for (const k of SCHEMA_MAP_KEYS) {
      const m = n[k];
      if (isPlainObject(m)) Object.values(m).forEach(visit);
    }
    for (const k of SCHEMA_LIST_KEYS) {
      const l = n[k];
      if (Array.isArray(l)) l.forEach(visit);
    }
    for (const k of SCHEMA_SINGLE_KEYS) {
      const s = n[k];
      if (isPlainObject(s)) visit(s);
      else if (Array.isArray(s)) s.forEach(visit);
    }
  };
  visit(node);
  return node;
}

// ───────────── Ajv 实例与编译 ─────────────

function makeAjv(useDefaults: boolean): Ajv {
  const ajv = new Ajv({
    allErrors: true,
    useDefaults,
    coerceTypes: false,
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
  });
  const addFormats = ((addFormatsModule as any).default ?? addFormatsModule) as (a: Ajv) => void;
  addFormats(ajv);
  ajv.addFormat("artifact", true); // 标记“素材引用”字段，供 ArtifactHooks 使用
  return ajv;
}

const inputAjv = makeAjv(true);
const outputAjv = makeAjv(false);

export interface Compiled {
  validateInput: ValidateFunction;
  validateOutput?: ValidateFunction;
}

const cache = new Map<string, Compiled>();

export function compile(def: CapabilityDef): Compiled {
  const key = hashDef(def);
  const hit = cache.get(key);
  if (hit) return hit;
  const compiled: Compiled = {
    validateInput: inputAjv.compile(strictify(def.input)),
    validateOutput: def.output ? outputAjv.compile(def.output) : undefined,
  };
  cache.set(key, compiled);
  return compiled;
}

export function formatAjvErrors(errors: ValidateFunction["errors"]): string {
  return (errors ?? [])
    .map((e) => `${e.instancePath || "(root)"} ${e.message ?? "invalid"}${e.params && "additionalProperty" in e.params ? ` "${String(e.params.additionalProperty)}"` : ""}`)
    .join("; ");
}

// ───────────── 能力定义的元校验：注册时就报错 ─────────────

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export function validateCapability(def: CapabilityDef): CapabilityReport {
  const p: string[] = [];
  if (!def || typeof def !== "object") throw new CapabilityError("Capability must be an object");
  if (typeof def.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(def.id)) {
    p.push("id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/");
  }
  if (def.version !== undefined && (typeof def.version !== "string" || !def.version)) p.push("version must be a non-empty string");
  if (!isPlainObject(def.input) || (def.input as any).type !== "object") p.push('input must be a JSON Schema with type: "object"');
  if (def.output !== undefined && !isPlainObject(def.output)) p.push("output must be a JSON Schema object");

  const checkReq = (name: string, r: any, needMethod = true) => {
    if (!isPlainObject(r)) return p.push(`${name} is required`);
    if (needMethod && !METHODS.has(String(r.method))) p.push(`${name}.method must be one of ${[...METHODS].join("/")}`);
    if (typeof r.url !== "string" || !r.url) p.push(`${name}.url must be a non-empty string`);
  };
  checkReq("http.submit", def.http?.submit);

  const c = def.completion;
  if (!isPlainObject(c) || (c.mode !== "sync" && c.mode !== "poll")) {
    p.push('completion.mode must be "sync" or "poll"');
  } else if (c.mode === "poll") {
    checkReq("http.poll", def.http?.poll);
    if (!c.remoteId) p.push("completion.remoteId (JSONPath) is required in poll mode");
    if (!c.status || !c.status.path || !isPlainObject(c.status.map) || Object.keys(c.status.map).length === 0) {
      p.push("completion.status.{path,map} is required in poll mode");
    } else {
      const ok = new Set(["running", "succeeded", "failed"]);
      for (const [k, v] of Object.entries(c.status.map)) if (!ok.has(v)) p.push(`completion.status.map["${k}"] must be running|succeeded|failed`);
      if (c.status.default !== undefined && !ok.has(c.status.default)) p.push("completion.status.default must be running|succeeded|failed");
    }
  }
  if (def.http?.cancel) checkReq("http.cancel", def.http.cancel);

  if (def.config !== undefined) {
    if (!isPlainObject(def.config)) p.push("config must be an object of declarations");
    else for (const [name, decl] of Object.entries(def.config)) checkConfigDecl(name, decl, p);
  }

  const pol = def.policy ?? {};
  for (const [k, v] of Object.entries(pol)) {
    if (k === "idempotent" || k === "rejectOn5xx") {
      if (typeof v !== "boolean") p.push(`policy.${k} must be boolean`);
    } else if (k === "idempotencyKeyHeader") {
      if (typeof v !== "string" || !v) p.push("policy.idempotencyKeyHeader must be a non-empty string");
    } else if (!(typeof v === "number" && Number.isFinite(v) && v > 0)) {
      p.push(`policy.${k} must be a positive number`);
    }
  }
  if (pol.idempotencyKeyHeader && !pol.idempotent) {
    p.push("policy.idempotencyKeyHeader only makes sense with policy.idempotent: true");
  }
  if (p.length) throw new CapabilityError(`Invalid capability "${(def as any)?.id}"`, p);

  try {
    compile(def);
  } catch (e) {
    throw new CapabilityError(`Invalid JSON Schema in capability "${def.id}"`, [(e as Error).message]);
  }

  // 静态检查：模板语法、引用是否存在于入参 Schema、intentMap 自洽、提取路径合法
  const { errors, report } = analyzeCapability(def);
  if (errors.length) throw new CapabilityError(`Invalid capability "${def.id}"`, errors);
  return report;
}

// ───────────── 部署期配置 ─────────────

const CONFIG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const scalar = (v: unknown): v is ConfigValue => ["string", "number", "boolean"].includes(typeof v) && !(typeof v === "number" && !Number.isFinite(v));

function checkConfigDecl(name: string, raw: unknown, p: string[]): void {
  const at = `config.${name}`;
  if (!CONFIG_NAME.test(name)) p.push(`${at}: name must match /^[A-Za-z_][A-Za-z0-9_]*$/`);
  if (!isPlainObject(raw)) return void p.push(`${at} must be an object`);
  const decl = raw as ConfigDecl;
  const type = decl.type ?? "string";
  if (!["string", "number", "boolean"].includes(type)) p.push(`${at}.type must be string|number|boolean`);
  if (decl.required !== undefined && typeof decl.required !== "boolean") p.push(`${at}.required must be boolean`);
  if (decl.description !== undefined && typeof decl.description !== "string") p.push(`${at}.description must be a string`);
  if (decl.pattern !== undefined) {
    if (type !== "string") p.push(`${at}.pattern only applies to type "string"`);
    else
      try {
        new RegExp(decl.pattern);
      } catch (e) {
        p.push(`${at}.pattern is not a valid regular expression: ${(e as Error).message}`);
      }
  }
  if (decl.enum !== undefined && (!Array.isArray(decl.enum) || decl.enum.length === 0 || !decl.enum.every(scalar))) {
    p.push(`${at}.enum must be a non-empty array of strings/numbers/booleans`);
  }
  if (decl.default !== undefined) {
    const r = coerceConfig(decl, decl.default);
    if (!r.ok) p.push(`${at}.default: ${r.error}`);
  }
}

/** 按声明把原始值（常是环境变量里的字符串）转成目标类型并校验 pattern / enum */
export function coerceConfig(decl: ConfigDecl, raw: unknown): { ok: true; value: ConfigValue } | { ok: false; error: string } {
  const type = decl.type ?? "string";
  let value: ConfigValue;
  if (type === "string") {
    if (!scalar(raw)) return { ok: false, error: `expected a string, got ${typeof raw}` };
    value = String(raw);
  } else if (type === "number") {
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(n)) return { ok: false, error: `expected a number, got ${JSON.stringify(raw)}` };
    value = n;
  } else {
    if (typeof raw === "boolean") value = raw;
    else if (raw === "true") value = true;
    else if (raw === "false") value = false;
    else return { ok: false, error: `expected a boolean (true/false), got ${JSON.stringify(raw)}` };
  }
  if (decl.pattern !== undefined && typeof value === "string") {
    let re: RegExp;
    try {
      re = new RegExp(decl.pattern);
    } catch {
      return { ok: false, error: `pattern ${JSON.stringify(decl.pattern)} is not a valid regular expression` };
    }
    if (!re.test(value)) return { ok: false, error: `${JSON.stringify(value)} does not match pattern ${decl.pattern}` };
  }
  if (decl.enum && !decl.enum.some((e) => e === value)) {
    return { ok: false, error: `${JSON.stringify(value)} is not one of ${JSON.stringify(decl.enum)}` };
  }
  return { ok: true, value };
}
