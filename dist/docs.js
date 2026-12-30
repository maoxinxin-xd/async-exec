import { normalizeRules } from "./catalog.js";
import { project } from "./scenario.js";
import { capabilityMetaSchema } from "./meta-schema.js";
import { isPlainObject } from "./util.js";
const cell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
const code = (v) => `\`${cell(v).replace(/`/g, "'")}\``;
function typeOf(schema) {
    if (!isPlainObject(schema))
        return "";
    if (Array.isArray(schema.enum))
        return `enum: ${schema.enum.map((v) => JSON.stringify(v)).join(" | ")}`;
    const t = Array.isArray(schema.type) ? schema.type.join(" | ") : String(schema.type ?? "");
    if (typeof schema.pattern === "string")
        return `${t} (pattern)`;
    return t;
}
const matchText = (m) => [
    m.status !== undefined ? `status ${Array.isArray(m.status) ? m.status.join("/") : m.status}` : "",
    m.contains !== undefined ? `contains "${m.contains}"` : "",
    m.regex !== undefined ? `regex /${m.regex}/` : "",
    m.json ? `${m.json.path} = ${JSON.stringify(m.json.equals)}` : "",
]
    .filter(Boolean)
    .join(" · ");
/**
 * 从能力定义生成 Markdown 说明（场景、字段、配置、规则、错误目录、验证状态、自定义字段）。
 * 纯函数，同一份定义永远得到同一份文本，所以仓库里提交的 CAPABILITY.md 可以做漂移检查。
 */
export function renderCapabilityMarkdown(def) {
    const L = [];
    L.push("<!-- 由 async-exec build 从能力定义生成，请勿手改；改定义后重新运行 async-exec build -->", "");
    L.push(`# ${def.id}`, "");
    L.push(`版本 \`${def.version ?? "1"}\`${def.status ? ` · 状态 \`${def.status}\`` : ""}${def.tags?.length ? ` · 标签 ${def.tags.map((t) => `\`${t}\``).join(" ")}` : ""}`, "");
    if (def.description)
        L.push(def.description, "");
    // ── 场景 ──
    if (def.scenarios) {
        L.push("## 场景", "", "| 地址 | 说明 | 何时用 | 必填 | 固定值 |", "|---|---|---|---|---|");
        for (const [name, sc] of Object.entries(def.scenarios)) {
            const pr = project(def, name);
            const req = Array.isArray(pr.schema.required) ? pr.schema.required : [];
            L.push(`| ${code(`${def.id}#${name}`)} | ${cell(sc.summary)} | ${cell(sc.when)} | ${req.map(code).join(" ") || "—"} | ${Object.keys(pr.fixed).length ? Object.entries(pr.fixed).map(([k, v]) => code(`${k}: ${JSON.stringify(v)}`)).join(" ") : "—"} |`);
        }
        L.push("");
        for (const [name, sc] of Object.entries(def.scenarios)) {
            const pr = project(def, name);
            const req = new Set(Array.isArray(pr.schema.required) ? pr.schema.required : []);
            const props = isPlainObject(pr.schema.properties) ? pr.schema.properties : {};
            L.push(`### ${name}`, "");
            if (sc.summary)
                L.push(sc.summary, "");
            L.push("| 字段 | 类型 | 必填 | 说明 |", "|---|---|---|---|");
            for (const [k, v] of Object.entries(props))
                L.push(`| ${code(k)} | ${cell(typeOf(v))} | ${req.has(k) ? "是" : ""} | ${cell(v?.description)} |`);
            L.push("");
            if (pr.checks.length) {
                L.push("检查：", "");
                for (const c of pr.checks) {
                    if (c.kind === "count") {
                        const what = c.label ?? (c.where ? JSON.stringify(c.where) : "全部元素");
                        L.push(`- \`count\` ${code(c.field)}：${cell(what)} ${c.min ?? 0}–${c.max ?? "∞"} 个`);
                    }
                    else
                        L.push(`- \`${c.kind}\` ${code(c.field)}：像素 ${c.min ?? 0}–${c.max ?? "∞"}${c.ratio ? `，宽高比 ${c.ratio[0]}–${c.ratio[1]}` : ""}`);
                }
                L.push("");
            }
            if (sc.example)
                L.push("示例：", "", "```json", JSON.stringify(sc.example, null, 2), "```", "");
        }
    }
    else {
        const props = isPlainObject(def.input.properties) ? def.input.properties : {};
        const req = new Set(Array.isArray(def.input.required) ? def.input.required : []);
        L.push("## 入参", "", "| 字段 | 类型 | 必填 | 说明 |", "|---|---|---|---|");
        for (const [k, v] of Object.entries(props))
            L.push(`| ${code(k)} | ${cell(typeOf(v))} | ${req.has(k) ? "是" : ""} | ${cell(v?.description)} |`);
        L.push("");
    }
    // ── 密钥 ──
    if (def.secrets && Object.keys(def.secrets).length) {
        L.push("## 密钥", "", "值永远不在定义里，只在发请求时从 SecretProvider 取。", "", "| 名称 | 必填 | 说明 |", "|---|---|---|");
        for (const [k, c] of Object.entries(def.secrets))
            L.push(`| ${code(k)} | ${c.required === false ? "" : "是"} | ${cell(c.description)} |`);
        L.push("");
    }
    // ── 配置 ──
    if (def.config && Object.keys(def.config).length) {
        L.push("## 部署配置", "", "| 名称 | 类型 | 缺省 | 说明 |", "|---|---|---|---|");
        for (const [k, c] of Object.entries(def.config))
            L.push(`| ${code(k)} | ${c.type ?? "string"} | ${c.default !== undefined ? code(c.default) : c.required === false ? "（可选）" : "**必填**"} | ${cell(c.description)} |`);
        L.push("");
    }
    // ── 规则 ──
    const rules = normalizeRules(def);
    if (rules.length) {
        L.push("## 规则", "", "| 规则 | 范围 | 谁保证 | 验证 |", "|---|---|---|---|");
        const who = { sdk: "SDK（提交时校验）", gateway: "网关（可能计费）", upstream: "上游（可能计费）", none: "仅说明" };
        for (const r of rules) {
            const scope = [r.scenarios?.length ? `场景 ${r.scenarios.join("、")}` : "", r.fields?.length ? `字段 ${r.fields.join("、")}` : ""].filter(Boolean).join("；") || "全部";
            L.push(`| ${cell(r.text)} | ${cell(scope)} | ${who[r.enforcedBy ?? "none"]} | ${cell(r.verified ?? "")} |`);
        }
        L.push("");
    }
    // ── 错误目录 ──
    if (def.errors?.length) {
        L.push("## 错误目录", "", "错误目录只做说明，不改变错误码、状态与重试逻辑。按声明顺序匹配，第一个命中的生效。", "", "| id | 匹配 | 范围 | 建议动作 | 说明 |", "|---|---|---|---|---|");
        for (const e of def.errors)
            L.push(`| ${e.id ? code(e.id) : ""} | ${cell(matchText(e.match))} | ${e.scenarios ? cell(e.scenarios.join("、")) : "全部"} | ${e.nextAction ? code(e.nextAction) : ""}${e.retryable === undefined ? "" : e.retryable ? " 可重提" : " 不要重提"} | ${cell(e.hint)} |`);
        L.push("");
    }
    // ── 验证 ──
    if (def.verified) {
        L.push("## 验证状态", "", `最近验证：**${def.verified.date}**`, "");
        if (def.verified.notes)
            L.push(def.verified.notes, "");
        if (def.verified.evidence?.length)
            L.push("证据：", "", ...def.verified.evidence.map((e) => `- ${code(e)}`), "");
    }
    // ── 开发者自定义字段 ──
    const ext = Object.entries(def).filter(([k]) => k.startsWith("x-"));
    if (ext.length) {
        L.push("## 自定义字段（`x-`）", "", "由开发者自行定义，SDK 原样保留、不解释。", "");
        for (const [k, v] of ext)
            L.push(`- ${code(k)}：\`${JSON.stringify(v)}\``);
        L.push("");
    }
    return `${L.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
/** 元 Schema 的规范化 JSON 文本（写入 schema/capability.schema.json） */
export const renderMetaSchemaJson = () => `${JSON.stringify(capabilityMetaSchema, null, 2)}\n`;
