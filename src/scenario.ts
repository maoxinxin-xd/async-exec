import { CapabilityNotFoundError } from "./errors.js";
import type { CapabilityDef, CheckDef, JsonSchema } from "./types.js";
import { clone, isPlainObject } from "./util.js";

export const SCENARIO_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** `能力id#场景` → { id, scenario } */
export function parseAddress(address: string): { id: string; scenario?: string } {
  const i = address.indexOf("#");
  return i < 0 ? { id: address } : { id: address.slice(0, i), scenario: address.slice(i + 1) };
}

export const addressOf = (id: string, scenario?: string): string => (scenario ? `${id}#${scenario}` : id);

export interface Projection {
  /** 本场景用的扁平入参 Schema（尚未 strictify） */
  schema: JsonSchema;
  fixed: Record<string, unknown>;
  checks: CheckDef[];
}

/**
 * 把“共享 input + 场景增量”合并成该场景的扁平入参 Schema。
 * 无场景的能力：原样返回 input。由 SDK 合并，不依赖 JSON Schema 关键字。
 */
export function project(def: CapabilityDef, scenario?: string): Projection {
  if (!def.scenarios) return { schema: def.input, fixed: {}, checks: [] };
  const sc = scenario ? def.scenarios[scenario] : undefined;
  if (!sc) throw new CapabilityNotFoundError(`${def.id}#${scenario ?? ""}`);

  const baseProps = isPlainObject(def.input.properties) ? (def.input.properties as Record<string, unknown>) : {};
  const props: Record<string, unknown> = { ...baseProps };
  for (const k of sc.omit ?? []) delete props[k];
  for (const [k, v] of Object.entries(sc.input?.properties ?? {})) props[k] = v;

  const schema: Record<string, unknown> = { ...clone(def.input), properties: clone(props) };
  const required = sc.input?.required ?? (Array.isArray(def.input.required) ? (def.input.required as string[]).filter((k) => k in props) : []);
  if (required.length) schema.required = [...required];
  else delete schema.required;
  return { schema, fixed: clone(sc.fixed ?? {}), checks: clone(sc.checks ?? []) };
}

/** 场景名列表；无场景的能力返回 [undefined]，便于统一遍历 */
export const scenarioNames = (def: CapabilityDef): Array<string | undefined> => (def.scenarios ? Object.keys(def.scenarios) : [undefined]);

/** 某字段分别在哪些场景里是：可传入参 / 固定值 */
export function fieldHomes(def: CapabilityDef, field: string): { input: string[]; fixed: string[] } {
  const out = { input: [] as string[], fixed: [] as string[] };
  for (const name of Object.keys(def.scenarios ?? {})) {
    const p = project(def, name);
    const props = isPlainObject(p.schema.properties) ? (p.schema.properties as Record<string, unknown>) : {};
    if (field in props) out.input.push(name);
    if (field in p.fixed) out.fixed.push(name);
  }
  return out;
}

// ───────────── 内置检查 ─────────────

const WXH = /^(\d+)x(\d+)$/;

/** 运行内置检查，返回问题描述列表 */
export function runChecks(checks: CheckDef[], input: Record<string, unknown>): string[] {
  const issues: string[] = [];
  for (const c of checks) {
    if (c.kind === "count") {
      const arr = Array.isArray(input[c.field]) ? (input[c.field] as unknown[]) : [];
      const where = Object.entries(c.where ?? {});
      const n = arr.filter(
        (it) =>
          it !== null &&
          typeof it === "object" &&
          where.every(([k, want]) => {
            const got = (it as Record<string, unknown>)[k];
            return Array.isArray(want) ? want.includes(got as never) : got === want;
          }),
      ).length;
      if ((c.min !== undefined && n < c.min) || (c.max !== undefined && n > c.max)) {
        const what = c.label ?? (where.length ? `items matching ${JSON.stringify(c.where)}` : "items");
        const want = c.min === c.max ? `exactly ${c.min}` : c.max === undefined ? `at least ${c.min}` : c.min === undefined || c.min === 0 ? `at most ${c.max}` : `${c.min}–${c.max}`;
        issues.push(`${c.field} has ${n} ${what}; expected ${want}`);
      }
      continue;
    }
    if (c.kind === "pixelArea") {
      const v = input[c.field];
      const m = typeof v === "string" ? WXH.exec(v) : null;
      if (!m) continue; // 不是 宽x高（如档位 "1K"），由 Schema 负责
      const w = Number(m[1]);
      const h = Number(m[2]);
      const area = w * h;
      if ((c.min !== undefined && area < c.min) || (c.max !== undefined && area > c.max)) {
        issues.push(`${c.field} ${v} has ${area} pixels; the allowed total is ${c.min ?? 0}–${c.max ?? "∞"} pixels`);
      }
      if (c.ratio && (h === 0 || w / h < c.ratio[0] || w / h > c.ratio[1])) {
        issues.push(`${c.field} ${v} has aspect ratio ${h === 0 ? "∞" : (w / h).toFixed(3)}; the allowed width/height ratio is ${c.ratio[0]}–${c.ratio[1]}`);
      }
    }
  }
  return issues;
}

// ───────────── 错误说明（面向 agent 自救） ─────────────

/** 编辑距离 ≤ 2 的最接近候选（"did you mean"） */
export function closest(name: string, candidates: string[]): string | undefined {
  let best: [string, number] | undefined;
  for (const c of candidates) {
    const a = name.toLowerCase();
    const b = c.toLowerCase();
    // 一个是另一个的前缀（enforce → enforcedBy）也算接近
    const d = a.length >= 3 && b.length >= 3 && (b.startsWith(a) || a.startsWith(b)) ? 1 : lev(a, b);
    if (d <= 2 && (!best || d < best[1])) best = [c, d];
  }
  return best?.[0];
}

function lev(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

/** 根部出现未知字段时，说清楚：它在哪些场景可用 / 由哪个场景自动设置 / 你是不是想写…… */
export function explainUnknownField(def: CapabilityDef, scenario: string | undefined, field: string, own: string[]): string {
  const here = scenario ? ` in scenario "${scenario}"` : "";
  const list = `Fields available${scenario ? " here" : ""}: ${own.join(", ") || "(none)"}`;
  if (def.scenarios) {
    const homes = fieldHomes(def, field);
    const others = homes.input.filter((n) => n !== scenario);
    if (others.length) {
      return `unknown field "${field}"${here}: it is available in scenario ${others.map((n) => `"${n}"`).join(", ")} (use "${addressOf(def.id, others[0])}"). ${list}`;
    }
    const setBy = homes.fixed.filter((n) => n !== scenario);
    if (setBy.length) {
      return `field "${field}" cannot be set${here}: scenario "${setBy[0]}" sets it automatically (use "${addressOf(def.id, setBy[0])}"). ${list}`;
    }
  }
  const sug = closest(field, own);
  return `unknown field "${field}"${here}${sug ? ` — did you mean "${sug}"?` : ""}. ${list}`;
}
