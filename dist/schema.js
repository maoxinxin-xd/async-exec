import { onValidatorEngineChange, validatorEngine } from "./validation.js";
import { analyzeCapability } from "./analyze.js";
import { checkCatalog } from "./catalog.js";
import { builtinRegistry } from "./drivers/index.js";
import { execKey, execOf } from "./execution.js";
import { validateMeta } from "./meta-schema.js";
import { SCENARIO_NAME, closest, explainUnknownField, project, scenarioNames } from "./scenario.js";
import { CapabilityError } from "./errors.js";
import { hashString, introducesProps, isPlainObject } from "./util.js";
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
};
export const POLL_DEFAULTS = { intervalMs: 2000, backoff: 1.5, maxIntervalMs: 15_000 };
export function resolvePolicy(def) {
    return { ...POLICY_DEFAULTS, ...(def.policy ?? {}) };
}
export const capabilityVersion = (def) => def.version ?? "1";
export function hashDef(def) {
    return hashString(JSON.stringify(def));
}
/** 类型辅助，运行时原样返回 */
export function defineCapability(def) {
    return def;
}
// ───────────── 严格化：未声明 additionalProperties 的对象一律 false ─────────────
// 只沿“数据形状”递归。组合/条件关键字（allOf/anyOf/oneOf/not/if/then/else）里的子 Schema 多是约束片段，
// 给它们加 additionalProperties:false 会把片段变成“拒绝一切其他字段”，所以不下探。
const SCHEMA_MAP_KEYS = ["properties", "$defs", "definitions"];
const SCHEMA_LIST_KEYS = ["prefixItems"];
const SCHEMA_SINGLE_KEYS = ["items", "additionalProperties", "contains"];
export function strictify(schema) {
    const node = JSON.parse(JSON.stringify(schema));
    const visit = (n) => {
        if (!isPlainObject(n))
            return;
        const isObj = n.type === "object" || isPlainObject(n.properties);
        // 若分支/引用里会引入字段，父级加 false 会把它们误杀：此处不擅自加，由作者显式声明
        // 纯条件约束（if/then/else/not、只含 required/enum 的 allOf 分支）不影响，仍然严格
        if (isObj && n.additionalProperties === undefined && !introducesProps(n)) {
            n.additionalProperties = false;
        }
        for (const k of SCHEMA_MAP_KEYS) {
            const m = n[k];
            if (isPlainObject(m))
                Object.values(m).forEach(visit);
        }
        for (const k of SCHEMA_LIST_KEYS) {
            const l = n[k];
            if (Array.isArray(l))
                l.forEach(visit);
        }
        for (const k of SCHEMA_SINGLE_KEYS) {
            const s = n[k];
            if (isPlainObject(s))
                visit(s);
            else if (Array.isArray(s))
                s.forEach(visit);
        }
    };
    visit(node);
    return node;
}
const cache = new Map();
onValidatorEngineChange(() => cache.clear());
/** 编译某场景（无场景的能力传 undefined）的入参校验器与输出校验器，按定义内容缓存 */
export function compile(def, scenario) {
    const key = `${hashDef(def)}#${scenario ?? ""}`;
    const hit = cache.get(key);
    if (hit)
        return hit;
    const compiled = {
        validateInput: validatorEngine().compile(strictify(project(def, scenario).schema), "input"),
        validateOutput: def.output ? validatorEngine().compile(def.output, "output") : undefined,
    };
    if (cache.size > 500)
        cache.clear();
    cache.set(key, compiled);
    return compiled;
}
/** 本场景（strictify 之后）对调用方可见的字段名 */
export function visibleFields(def, scenario) {
    const props = project(def, scenario).schema.properties;
    return isPlainObject(props) ? Object.keys(props) : [];
}
/**
 * anyOf 失败时 Ajv 会报出每个分支的全部错误，真正的原因被淹没（例如 content 元素里 role 写错，
 * 却同时报“缺 text 字段”“多了 image_url 字段”）。这里按元素的 `type` 判别：
 *  - 只有一个分支的 type 对得上 → 只保留该分支的错误；
 *  - 没有分支对得上 → 只报“type 必须是以下之一”；
 *  - 多个分支对得上（无法判别）→ 原样保留。
 */
function narrowAnyOf(errors) {
    let out = errors.slice();
    for (const a of errors.filter((e) => e.keyword === "anyOf")) {
        if (!out.includes(a))
            continue;
        const prefix = `${a.schemaPath}/`;
        const inBranch = (e) => e !== a && e.schemaPath.startsWith(prefix) && (e.instancePath === a.instancePath || e.instancePath.startsWith(`${a.instancePath}/`));
        const byBranch = new Map();
        for (const e of out) {
            if (!inBranch(e))
                continue;
            const idx = e.schemaPath.slice(prefix.length).split("/")[0];
            byBranch.set(idx, [...(byBranch.get(idx) ?? []), e]);
        }
        const typePath = `${a.instancePath}/type`;
        const typeMismatch = (es) => es.some((e) => e.instancePath === typePath && (e.keyword === "const" || e.keyword === "enum"));
        const candidates = [...byBranch.values()].filter((es) => !typeMismatch(es));
        let keep;
        if (candidates.length === 1)
            keep = candidates[0];
        else if (candidates.length === 0) {
            const allowed = [...new Set([...byBranch.values()].flat().filter((e) => e.instancePath === typePath).flatMap((e) => (e.keyword === "const" ? [e.params.allowedValue] : e.params.allowedValues ?? [])))];
            if (!allowed.length)
                continue;
            keep = [{ ...a, keyword: "enum", instancePath: typePath, params: { allowedValues: allowed } }];
        }
        else
            continue;
        const at = out.indexOf(a);
        const rest = out.filter((e) => e !== a && !inBranch(e));
        out = [...rest.slice(0, at), ...keep, ...rest.slice(at)];
    }
    return out;
}
export function explainInputErrors(errors, def, scenario) {
    const own = visibleFields(def, scenario);
    const out = [];
    const seen = new Set();
    for (const e of narrowAnyOf(errors ?? [])) {
        let issue;
        const path = e.instancePath;
        const where = path || "(root)";
        if (e.keyword === "additionalProperties") {
            const f = String(e.params.additionalProperty);
            issue = { path: `${path}/${f}`, keyword: e.keyword, message: path ? `${where} has unknown field "${f}"` : explainUnknownField(def, scenario, f, own) };
        }
        else if (e.keyword === "required") {
            const f = String(e.params.missingProperty);
            issue = { path: `${path}/${f}`, keyword: e.keyword, message: `missing required field "${f}"${path ? ` in ${where}` : ""}` };
        }
        else if (e.keyword === "enum") {
            const allowed = e.params.allowedValues;
            issue = { path, keyword: e.keyword, allowed, message: `${where} must be one of: ${allowed.map((v) => JSON.stringify(v)).join(", ")}` };
        }
        else if (e.keyword === "const") {
            const allowed = [e.params.allowedValue];
            issue = { path, keyword: e.keyword, allowed, message: `${where} must be ${JSON.stringify(allowed[0])}` };
        }
        else {
            issue = { path, keyword: e.keyword, message: `${where} ${e.message ?? "is invalid"}` };
        }
        const key = `${issue.path}|${issue.message}`;
        if (!seen.has(key)) {
            seen.add(key);
            out.push(issue);
        }
    }
    return out;
}
export function formatAjvErrors(errors) {
    return (errors ?? [])
        .map((e) => `${e.instancePath || "(root)"} ${e.message ?? "invalid"}${e.params && "additionalProperty" in e.params ? ` "${String(e.params.additionalProperty)}"` : ""}`)
        .join("; ");
}
// ───────────── 能力定义的元校验：注册时就报错 ─────────────
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
/** 未指定时使用的 driver 表：内置的 http */
export const DEFAULT_DRIVERS = builtinRegistry();
export function validateCapability(def, opts = {}) {
    const drivers = opts.drivers ?? DEFAULT_DRIVERS;
    const p = [];
    if (!def || typeof def !== "object")
        throw new CapabilityError("Capability must be an object");
    if (typeof def.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(def.id)) {
        p.push("id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/");
    }
    if (def.version !== undefined && (typeof def.version !== "string" || !def.version))
        p.push("version must be a non-empty string");
    if (!isPlainObject(def.input) || def.input.type !== "object")
        p.push('input must be a JSON Schema with type: "object"');
    if (def.output !== undefined && !isPlainObject(def.output))
        p.push("output must be a JSON Schema object");
    // execution 与简写 http 二选一
    const exec = def.execution ?? def.http;
    const ek = execKey(def);
    if (def.execution && def.http)
        p.push('use either "execution" or its shorthand "http", not both');
    else if (!exec)
        p.push('"execution" is required (or its shorthand "http")');
    else if (!isPlainObject(exec))
        p.push(`${ek} must be an object`);
    const c = def.completion;
    if (!isPlainObject(c) || (c.mode !== "sync" && c.mode !== "poll")) {
        p.push('completion.mode must be "sync" or "poll"');
    }
    else if (c.mode === "poll") {
        if (!c.remoteId)
            p.push("completion.remoteId (JSONPath) is required in poll mode");
        if (!c.status || !c.status.path || !isPlainObject(c.status.map) || Object.keys(c.status.map).length === 0) {
            p.push("completion.status.{path,map} is required in poll mode");
        }
        else {
            const ok = new Set(["running", "succeeded", "failed", "unknown"]);
            for (const [k, v] of Object.entries(c.status.map))
                if (!ok.has(v))
                    p.push(`completion.status.map["${k}"] must be running|succeeded|failed|unknown`);
            if (c.status.default !== undefined && !ok.has(c.status.default))
                p.push("completion.status.default must be running|succeeded|failed|unknown");
        }
    }
    // driver 自己校验 execution 段（字段形状、是否支持该完成模式等）
    if (exec && isPlainObject(exec) && !(def.execution && def.http)) {
        const e = execOf(def);
        const driver = drivers.get(e.driver);
        if (!driver)
            p.push(`${ek}.driver "${e.driver}" is not supported (available: ${[...drivers.keys()].join(", ")})`);
        else
            p.push(...driver.validate(e, { label: ek, mode: isPlainObject(c) ? c.mode : undefined }));
    }
    checkSecrets(def, p);
    checkScenarios(def, p);
    checkHooks(def, p);
    checkCatalog(def, p);
    if (def.config !== undefined) {
        if (!isPlainObject(def.config))
            p.push("config must be an object of declarations");
        else
            for (const [name, decl] of Object.entries(def.config))
                checkConfigDecl(name, decl, p);
    }
    const pol = def.policy ?? {};
    for (const [k, v] of Object.entries(pol)) {
        if (k === "idempotent" || k === "rejectOn5xx") {
            if (typeof v !== "boolean")
                p.push(`policy.${k} must be boolean`);
        }
        else if (k === "idempotencyKeyHeader" || k === "submitRateLimitKey") {
            if (typeof v !== "string" || !v)
                p.push(`policy.${k} must be a non-empty string`);
        }
        else if (!(typeof v === "number" && Number.isFinite(v) && v > 0)) {
            p.push(`policy.${k} must be a positive number`);
        }
    }
    if (pol.idempotencyKeyHeader && !pol.idempotent) {
        p.push("policy.idempotencyKeyHeader only makes sense with policy.idempotent: true");
    }
    if (p.length) {
        // 拼写错误往往是根因（例如把 completion 写成 completoin，手写检查只会说 completion.mode 不对）：
        // 把元 Schema 发现的未知键提示放在最前面一起报
        const typos = validateMeta(def).filter((m) => m.includes("unknown key"));
        throw new CapabilityError(`Invalid capability "${def?.id}"`, [...typos, ...p]);
    }
    // 友好的手写检查都通过之后，再用元 Schema 兜底：未知键（拼写错误）、类型不对等
    const metaProblems = validateMeta(def);
    if (metaProblems.length)
        throw new CapabilityError(`Invalid capability "${def.id}"`, metaProblems);
    const schemaProblems = [];
    for (const sc of scenarioNames(def)) {
        try {
            compile(def, sc);
        }
        catch (e) {
            schemaProblems.push(`${sc ? `scenario "${sc}": ` : ""}${e.message}`);
        }
    }
    if (schemaProblems.length)
        throw new CapabilityError(`Invalid JSON Schema in capability "${def.id}"`, schemaProblems);
    // 静态检查：模板语法、引用是否存在于入参 Schema、intentMap 自洽、提取路径合法
    const { errors, report } = analyzeCapability(def, drivers);
    if (errors.length)
        throw new CapabilityError(`Invalid capability "${def.id}"`, errors);
    report.scenarios = def.scenarios ? Object.keys(def.scenarios) : [];
    report.portable = !def.hooks?.validate && !def.hooks?.result;
    for (const k of ["validate", "result"]) {
        const h = def.hooks?.[k];
        if (h)
            report.warnings.push(`uses a ${k} code hook (non-portable; not visible to agents or other-language implementations): ${h.description}`);
    }
    return report;
}
// ───────────── 部署期配置 ─────────────
const CONFIG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const scalar = (v) => ["string", "number", "boolean"].includes(typeof v) && !(typeof v === "number" && !Number.isFinite(v));
function checkConfigDecl(name, raw, p) {
    const at = `config.${name}`;
    if (!CONFIG_NAME.test(name))
        p.push(`${at}: name must match /^[A-Za-z_][A-Za-z0-9_]*$/`);
    if (!isPlainObject(raw))
        return void p.push(`${at} must be an object`);
    const decl = raw;
    const type = decl.type ?? "string";
    if (!["string", "number", "boolean"].includes(type))
        p.push(`${at}.type must be string|number|boolean`);
    if (decl.required !== undefined && typeof decl.required !== "boolean")
        p.push(`${at}.required must be boolean`);
    if (decl.description !== undefined && typeof decl.description !== "string")
        p.push(`${at}.description must be a string`);
    if (decl.pattern !== undefined) {
        if (type !== "string")
            p.push(`${at}.pattern only applies to type "string"`);
        else
            try {
                new RegExp(decl.pattern);
            }
            catch (e) {
                p.push(`${at}.pattern is not a valid regular expression: ${e.message}`);
            }
    }
    if (decl.enum !== undefined && (!Array.isArray(decl.enum) || decl.enum.length === 0 || !decl.enum.every(scalar))) {
        p.push(`${at}.enum must be a non-empty array of strings/numbers/booleans`);
    }
    if (decl.default !== undefined) {
        const r = coerceConfig(decl, decl.default);
        if (!r.ok)
            p.push(`${at}.default: ${r.error}`);
    }
}
/** 按声明把原始值（常是环境变量里的字符串）转成目标类型并校验 pattern / enum */
export function coerceConfig(decl, raw) {
    const type = decl.type ?? "string";
    let value;
    if (type === "string") {
        if (!scalar(raw))
            return { ok: false, error: `expected a string, got ${typeof raw}` };
        value = String(raw);
    }
    else if (type === "number") {
        const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
        if (!Number.isFinite(n))
            return { ok: false, error: `expected a number, got ${JSON.stringify(raw)}` };
        value = n;
    }
    else {
        if (typeof raw === "boolean")
            value = raw;
        else if (raw === "true")
            value = true;
        else if (raw === "false")
            value = false;
        else
            return { ok: false, error: `expected a boolean (true/false), got ${JSON.stringify(raw)}` };
    }
    if (decl.pattern !== undefined && typeof value === "string") {
        let re;
        try {
            re = new RegExp(decl.pattern);
        }
        catch {
            return { ok: false, error: `pattern ${JSON.stringify(decl.pattern)} is not a valid regular expression` };
        }
        if (!re.test(value))
            return { ok: false, error: `${JSON.stringify(value)} does not match pattern ${decl.pattern}` };
    }
    if (decl.enum && !decl.enum.some((e) => e === value)) {
        return { ok: false, error: `${JSON.stringify(value)} is not one of ${JSON.stringify(decl.enum)}` };
    }
    return { ok: true, value };
}
// ───────────── 场景 / 钩子 的结构校验 ─────────────
function checkScenarios(def, p) {
    if (def.scenarios === undefined)
        return;
    const sc = def.scenarios;
    if (!isPlainObject(sc) || Object.keys(sc).length === 0)
        return void p.push("scenarios must be a non-empty object");
    const sharedProps = isPlainObject(def.input?.properties) ? def.input.properties : {};
    for (const [name, raw] of Object.entries(sc)) {
        const at = `scenarios.${name}`;
        if (!SCENARIO_NAME.test(name))
            p.push(`${at}: name must match ${SCENARIO_NAME}`);
        if (!isPlainObject(raw)) {
            p.push(`${at} must be an object`);
            continue;
        }
        const s = raw;
        const SC_KEYS = ["summary", "when", "input", "omit", "fixed", "checks", "example"];
        for (const k of Object.keys(s)) {
            if (SC_KEYS.includes(k) || k.startsWith("x-"))
                continue;
            const sug = closest(k, SC_KEYS);
            p.push(`${at}: unknown key "${k}"${sug ? ` — did you mean "${sug}"?` : ""} Known keys: ${SC_KEYS.join(", ")}. Keys starting with "x-" are free for your own data.`);
        }
        for (const k of ["summary", "when"])
            if (s[k] !== undefined && typeof s[k] !== "string")
                p.push(`${at}.${k} must be a string`);
        if (s.input !== undefined) {
            if (!isPlainObject(s.input))
                p.push(`${at}.input must be an object`);
            else {
                for (const k of Object.keys(s.input))
                    if (!["required", "properties"].includes(k))
                        p.push(`${at}.input: unknown key "${k}" (only "required" and "properties" are allowed; use "omit"/"fixed" for the rest)`);
                if (s.input.properties !== undefined) {
                    if (!isPlainObject(s.input.properties))
                        p.push(`${at}.input.properties must be an object`);
                    else
                        for (const [k, v] of Object.entries(s.input.properties))
                            if (!isPlainObject(v))
                                p.push(`${at}.input.properties.${k} must be a JSON Schema object`);
                }
                if (s.input.required !== undefined && (!Array.isArray(s.input.required) || !s.input.required.every((x) => typeof x === "string")))
                    p.push(`${at}.input.required must be an array of strings`);
            }
        }
        if (s.omit !== undefined) {
            if (!Array.isArray(s.omit) || !s.omit.every((x) => typeof x === "string"))
                p.push(`${at}.omit must be an array of strings`);
            else
                for (const k of s.omit)
                    if (!(k in sharedProps))
                        p.push(`${at}.omit: "${k}" is not a shared input property`);
        }
        if (s.fixed !== undefined && !isPlainObject(s.fixed))
            p.push(`${at}.fixed must be an object`);
        if (s.example !== undefined && !isPlainObject(s.example))
            p.push(`${at}.example must be an object`);
        if (s.checks !== undefined && !Array.isArray(s.checks))
            p.push(`${at}.checks must be an array`);
        // 合并后的字段表，用于交叉校验
        let props;
        try {
            const pr = project(def, name);
            props = isPlainObject(pr.schema.properties) ? pr.schema.properties : {};
            for (const k of Object.keys(pr.fixed)) {
                if (k in props)
                    p.push(`${at}.fixed: "${k}" is also a visible input field; a fixed field cannot be passed by the caller (remove it from the input or from fixed)`);
            }
            for (const k of (Array.isArray(pr.schema.required) ? pr.schema.required : [])) {
                if (!(k in props))
                    p.push(`${at}.input.required: "${k}" is not a field of this scenario`);
            }
            for (const [i, c] of pr.checks.entries()) {
                const cat = `${at}.checks[${i}]`;
                if (!isPlainObject(c) || (c.kind !== "pixelArea" && c.kind !== "count")) {
                    p.push(`${cat}: unknown check kind ${JSON.stringify(c?.kind)} (supported: "pixelArea", "count")`);
                    continue;
                }
                if (typeof c.field !== "string" || !(c.field in props))
                    p.push(`${cat}.field: "${String(c.field)}" is not a field of this scenario`);
                if (c.kind === "count") {
                    for (const k of ["min", "max"])
                        if (c[k] !== undefined && !(Number.isInteger(c[k]) && c[k] >= 0))
                            p.push(`${cat}.${k} must be a non-negative integer`);
                    if (c.min !== undefined && c.max !== undefined && c.min > c.max)
                        p.push(`${cat}: min is greater than max`);
                    if (c.min === undefined && c.max === undefined)
                        p.push(`${cat}: count needs at least one of min, max`);
                    if (c.where !== undefined && (!isPlainObject(c.where) || !Object.keys(c.where).length))
                        p.push(`${cat}.where must be a non-empty object (item key → value or list of values)`);
                    const f = props[c.field];
                    if (f && f.type !== undefined && f.type !== "array" && !(Array.isArray(f.type) && f.type.includes("array")))
                        p.push(`${cat}.field: "${c.field}" is not an array field`);
                    continue;
                }
                for (const k of ["min", "max"])
                    if (c[k] !== undefined && !(typeof c[k] === "number" && c[k] >= 0))
                        p.push(`${cat}.${k} must be a non-negative number`);
                if (c.min !== undefined && c.max !== undefined && c.min > c.max)
                    p.push(`${cat}: min is greater than max`);
                if (c.ratio !== undefined && !(Array.isArray(c.ratio) && c.ratio.length === 2 && c.ratio[0] > 0 && c.ratio[0] <= c.ratio[1]))
                    p.push(`${cat}.ratio must be [min, max] with 0 < min <= max`);
                if (c.min === undefined && c.max === undefined && c.ratio === undefined)
                    p.push(`${cat}: pixelArea needs at least one of min, max, ratio`);
            }
        }
        catch (e) {
            p.push(`${at}: ${e.message}`);
        }
    }
}
function checkHooks(def, p) {
    const h = def.hooks;
    if (h === undefined)
        return;
    if (!isPlainObject(h))
        return void p.push("hooks must be an object");
    for (const k of Object.keys(h))
        if (k !== "validate" && k !== "result")
            p.push(`hooks: unknown key "${k}" (supported: validate, result)`);
    for (const k of ["validate", "result"]) {
        const v = h[k];
        if (v === undefined)
            continue;
        if (!isPlainObject(v) || typeof v.run !== "function") {
            p.push(`hooks.${k} must be { description, run(…) }`);
            continue;
        }
        if (typeof v.description !== "string" || v.description.trim().length < 10) {
            p.push(`hooks.${k}.description is required (≥10 characters): a code hook is invisible to agents, so say in plain words what it does`);
        }
    }
}
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
function checkSecrets(def, p) {
    if (def.secrets === undefined)
        return;
    if (!isPlainObject(def.secrets))
        return void p.push("secrets must be an object of declarations");
    for (const [name, raw] of Object.entries(def.secrets)) {
        const at = `secrets.${name}`;
        if (!SECRET_NAME.test(name))
            p.push(`${at}: name must match /^[A-Za-z_][A-Za-z0-9_]*$/`);
        if (!isPlainObject(raw)) {
            p.push(`${at} must be an object`);
            continue;
        }
        for (const k of Object.keys(raw)) {
            if (k === "description" || k === "required")
                continue;
            const sug = closest(k, ["description", "required"]);
            p.push(`${at}: unknown key "${k}"${sug ? ` — did you mean "${sug}"?` : ""}`);
        }
        if (raw.description !== undefined && typeof raw.description !== "string")
            p.push(`${at}.description must be a string`);
        if (raw.required !== undefined && typeof raw.required !== "boolean")
            p.push(`${at}.required must be boolean`);
    }
}
