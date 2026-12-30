import { checkExtractPath } from "./analyze.js";
import { closest, project } from "./scenario.js";
import { extract, isPlainObject } from "./util.js";
export const NEXT_ACTIONS = ["fix_input", "retry", "wait", "ask_user", "abort"];
export const ENFORCED_BY = ["sdk", "gateway", "upstream", "none"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TAG = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** 每个错误码的默认建议。错误目录可以对具体错误覆盖（OUTCOME_UNKNOWN 除外）。 */
export function defaultNextAction(code) {
    switch (code) {
        case "VALIDATION":
        case "UPSTREAM_REJECTED":
            return "fix_input";
        case "RATE_LIMIT":
            return "wait";
        case "UPSTREAM_ERROR":
        case "NETWORK":
        case "TIMEOUT":
            return "retry";
        case "CONFIG":
        case "AUTH":
        case "OUTCOME_UNKNOWN":
        case "REMOTE_TASK_FAILED":
            return "ask_user";
        default:
            return "abort"; // RESULT_INVALID / ARTIFACT_ERROR
    }
}
/** 字符串写法 → 对象写法（缺省 enforcedBy 为 none） */
export function normalizeRules(def) {
    return (def.rules ?? []).map((r) => (typeof r === "string" ? { text: r, enforcedBy: "none" } : { enforcedBy: "none", ...r }));
}
const validDate = (d) => typeof d === "string" && DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
// ───────────── 注册时校验 ─────────────
/** 校验 status / tags / schemaVersion / verified / rules / errors。问题追加到 p。 */
export function checkCatalog(def, p) {
    if (def.schemaVersion !== undefined && def.schemaVersion !== 1)
        p.push("schemaVersion must be 1");
    if (def.$schema !== undefined && typeof def.$schema !== "string")
        p.push("$schema must be a string");
    if (def.status !== undefined && !["stable", "experimental", "deprecated"].includes(def.status))
        p.push('status must be "stable", "experimental" or "deprecated"');
    if (def.tags !== undefined) {
        if (!Array.isArray(def.tags) || !def.tags.every((t) => typeof t === "string" && TAG.test(t)))
            p.push("tags must be an array of short lowercase strings (letters, digits, . _ -)");
        else if (new Set(def.tags).size !== def.tags.length)
            p.push("tags must not contain duplicates");
    }
    const scenarioKeys = Object.keys(def.scenarios ?? {});
    // 每个场景里真实存在的字段（可见入参 + fixed），用于校验 rules[].fields
    const fieldsOf = (names) => {
        const out = new Set();
        try {
            const targets = def.scenarios ? (names?.length ? names : scenarioKeys) : [undefined];
            for (const sc of targets) {
                const pr = project(def, sc);
                for (const k of Object.keys(isPlainObject(pr.schema.properties) ? pr.schema.properties : {}))
                    out.add(k);
                for (const k of Object.keys(pr.fixed))
                    out.add(k);
            }
        }
        catch {
            /* 场景定义本身有错，已由 checkScenarios 报告 */
        }
        return out;
    };
    if (def.verified !== undefined) {
        const v = def.verified;
        if (!isPlainObject(v))
            p.push("verified must be an object { date, evidence?, notes? }");
        else {
            if (!validDate(v.date))
                p.push("verified.date must be a valid date YYYY-MM-DD");
            checkEvidenceList(v.evidence, "verified.evidence", p);
            if (v.notes !== undefined && typeof v.notes !== "string")
                p.push("verified.notes must be a string");
        }
    }
    if (def.rules !== undefined) {
        if (!Array.isArray(def.rules))
            p.push("rules must be an array");
        else
            def.rules.forEach((raw, i) => {
                const at = `rules[${i}]`;
                if (typeof raw === "string") {
                    if (!raw.trim())
                        p.push(`${at} must not be empty`);
                    return;
                }
                if (!isPlainObject(raw))
                    return void p.push(`${at} must be a string or an object { text, … }`);
                const r = raw;
                if (typeof r.text !== "string" || !r.text.trim())
                    p.push(`${at}.text is required (a one-sentence rule)`);
                const RULE_KEYS = ["text", "fields", "scenarios", "enforcedBy", "verified", "evidence"];
                for (const k of Object.keys(r))
                    if (!RULE_KEYS.includes(k) && !k.startsWith("x-"))
                        p.push(`${at}: unknown key "${k}"${closest(k, RULE_KEYS) ? ` — did you mean "${closest(k, RULE_KEYS)}"?` : ""}`);
                if (r.enforcedBy !== undefined && !ENFORCED_BY.includes(r.enforcedBy))
                    p.push(`${at}.enforcedBy must be one of ${ENFORCED_BY.join(", ")}`);
                if (r.verified !== undefined && !validDate(r.verified))
                    p.push(`${at}.verified must be a valid date YYYY-MM-DD`);
                checkEvidenceList(r.evidence, `${at}.evidence`, p);
                if (r.scenarios !== undefined) {
                    if (!def.scenarios)
                        p.push(`${at}.scenarios: this capability has no scenarios`);
                    else if (!Array.isArray(r.scenarios) || !r.scenarios.length || !r.scenarios.every((s) => typeof s === "string"))
                        p.push(`${at}.scenarios must be a non-empty array of scenario names`);
                    else
                        for (const s of r.scenarios)
                            if (!(s in def.scenarios))
                                p.push(`${at}.scenarios: "${s}" is not a scenario (available: ${scenarioKeys.join(", ")})`);
                }
                if (r.fields !== undefined) {
                    if (!Array.isArray(r.fields) || !r.fields.length || !r.fields.every((f) => typeof f === "string"))
                        p.push(`${at}.fields must be a non-empty array of field names`);
                    else {
                        const known = fieldsOf(Array.isArray(r.scenarios) ? r.scenarios : undefined);
                        for (const f of r.fields)
                            if (!known.has(f))
                                p.push(`${at}.fields: "${f}" is not an input field${r.scenarios ? ` of scenario ${r.scenarios.join(", ")}` : " of any scenario"} (renamed or removed? rules must point at real fields)`);
                    }
                }
            });
    }
    if (def.errors !== undefined) {
        if (!Array.isArray(def.errors))
            p.push("errors must be an array");
        else {
            const ids = new Set();
            def.errors.forEach((raw, i) => {
                const at = `errors[${i}]`;
                if (!isPlainObject(raw))
                    return void p.push(`${at} must be an object { match, hint, … }`);
                const r = raw;
                const ERR_KEYS = ["id", "match", "scenarios", "hint", "nextAction", "retryable"];
                for (const k of Object.keys(r))
                    if (!ERR_KEYS.includes(k) && !k.startsWith("x-"))
                        p.push(`${at}: unknown key "${k}"${closest(k, ERR_KEYS) ? ` — did you mean "${closest(k, ERR_KEYS)}"?` : ""}`);
                if (r.id !== undefined) {
                    if (typeof r.id !== "string" || !r.id.trim())
                        p.push(`${at}.id must be a non-empty string`);
                    else if (ids.has(r.id))
                        p.push(`${at}.id: duplicate id "${r.id}"`);
                    else
                        ids.add(r.id);
                }
                if (typeof r.hint !== "string" || !r.hint.trim())
                    p.push(`${at}.hint is required (tell the caller what to do)`);
                if (r.nextAction !== undefined && !NEXT_ACTIONS.includes(r.nextAction))
                    p.push(`${at}.nextAction must be one of ${NEXT_ACTIONS.join(", ")}`);
                if (r.retryable !== undefined && typeof r.retryable !== "boolean")
                    p.push(`${at}.retryable must be boolean`);
                if (r.scenarios !== undefined) {
                    if (!def.scenarios)
                        p.push(`${at}.scenarios: this capability has no scenarios`);
                    else if (!Array.isArray(r.scenarios) || !r.scenarios.length)
                        p.push(`${at}.scenarios must be a non-empty array of scenario names`);
                    else
                        for (const s of r.scenarios)
                            if (!(s in def.scenarios))
                                p.push(`${at}.scenarios: "${s}" is not a scenario (available: ${scenarioKeys.join(", ")})`);
                }
                checkMatch(r.match, `${at}.match`, p);
            });
        }
    }
}
function checkEvidenceList(v, at, p) {
    if (v === undefined)
        return;
    if (!Array.isArray(v) || !v.every((e) => typeof e === "string" && e.trim()))
        p.push(`${at} must be an array of non-empty strings (repo-relative paths or http(s) links)`);
}
function checkMatch(m, at, p) {
    if (!isPlainObject(m))
        return void p.push(`${at} is required`);
    for (const k of Object.keys(m))
        if (!["status", "contains", "regex", "json"].includes(k))
            p.push(`${at}: unknown key "${k}" (supported: status, contains, regex, json)`);
    if (m.status === undefined && m.contains === undefined && m.regex === undefined && m.json === undefined)
        p.push(`${at} needs at least one condition (status, contains, regex or json) — an empty match would catch every error`);
    if (m.status !== undefined) {
        const list = Array.isArray(m.status) ? m.status : [m.status];
        if (!list.length || !list.every((s) => Number.isInteger(s) && s >= 100 && s <= 599))
            p.push(`${at}.status must be an HTTP status code (100–599) or a non-empty array of them`);
    }
    if (m.contains !== undefined && (typeof m.contains !== "string" || !m.contains))
        p.push(`${at}.contains must be a non-empty string`);
    if (m.regex !== undefined) {
        if (typeof m.regex !== "string" || !m.regex)
            p.push(`${at}.regex must be a non-empty string`);
        else
            try {
                new RegExp(m.regex);
            }
            catch (e) {
                p.push(`${at}.regex is not a valid regular expression: ${e.message}`);
            }
    }
    if (m.json !== undefined) {
        const j = m.json;
        if (!isPlainObject(j))
            p.push(`${at}.json must be { path, equals }`);
        else {
            checkExtractPath(j.path, `${at}.json.path`, p);
            if (!["string", "number", "boolean"].includes(typeof j.equals))
                p.push(`${at}.json.equals must be a string, number or boolean`);
        }
    }
}
const reCache = new Map();
const regex = (src) => {
    let r = reCache.get(src);
    if (!r)
        reCache.set(src, (r = new RegExp(src)));
    return r;
};
/** 第一个匹配的条目（按声明顺序，具体的写前面） */
export function matchErrorRule(rules, ctx) {
    for (const r of rules ?? []) {
        if (r.scenarios && (!ctx.scenario || !r.scenarios.includes(ctx.scenario)))
            continue;
        const m = r.match;
        if (m.status !== undefined) {
            const list = Array.isArray(m.status) ? m.status : [m.status];
            if (ctx.status === undefined || !list.includes(ctx.status))
                continue;
        }
        if (m.contains !== undefined && !(ctx.text ?? "").toLowerCase().includes(m.contains.toLowerCase()))
            continue;
        if (m.regex !== undefined && !regex(m.regex).test(ctx.text ?? ""))
            continue;
        if (m.json !== undefined && extract(ctx.json, m.json.path) !== m.json.equals)
            continue;
        return r;
    }
    return undefined;
}
/**
 * 用错误目录注释一个错误：加 hint / rule，并可覆盖 nextAction、retryable。
 * 不改 code，不改任务状态，不影响重试逻辑。结果不明（OUTCOME_UNKNOWN）只接受 hint——不允许把它改成可重试。
 */
export function annotate(err, rules, ctx) {
    const r = matchErrorRule(rules, ctx);
    if (!r)
        return err;
    const out = { ...err, hint: r.hint };
    if (r.id !== undefined)
        out.rule = r.id;
    if (err.code === "OUTCOME_UNKNOWN")
        return out;
    if (r.nextAction)
        out.nextAction = r.nextAction;
    if (r.retryable !== undefined)
        out.retryable = r.retryable;
    return out;
}
