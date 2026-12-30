import { TemplateSyntaxError } from "./errors.js";
const ROOTS = new Set(["input", "taskId", "remoteId"]);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SEG = /^[A-Za-z0-9_-]+$/;
/** 这些起始字符在 Mustache/Handlebars/Liquid 等里有特殊含义；此处保留给将来，现在一律拒绝 */
const RESERVED_LEAD = new Set(["=", "#", "^", "/", ">", "!", "&", "{", "%", "@", "$", "|", "*", "~"]);
const short = (s, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);
export function parseRef(content) {
    let s = content.trim();
    if (!s)
        throw new TemplateSyntaxError("empty tag {{}}");
    const lead = s[0];
    if (RESERVED_LEAD.has(lead)) {
        throw new TemplateSyntaxError(lead === "="
            ? `"{{=…}}" expressions are reserved and not supported yet: {{${short(content)}}}`
            : `"{{${lead}…}}" is reserved syntax (conditionals, loops, partials and escapes are not supported): {{${short(content)}}}`);
    }
    let optional = false;
    if (s.endsWith("?")) {
        optional = true;
        s = s.slice(0, -1);
    }
    const parts = s.split(".");
    const head = parts[0];
    if (!IDENT.test(head)) {
        throw new TemplateSyntaxError(`only variable references are allowed (no expressions, filters, conditionals or loops): {{${short(content)}}}`);
    }
    if (head === "secret" || head === "config") {
        if (parts.length !== 2 || !SECRET_OK(parts[1])) {
            throw new TemplateSyntaxError(`${head} reference must look like {{${head}.NAME}} (NAME = letters, digits, _): {{${short(content)}}}`);
        }
        return { kind: head, name: parts[1], optional };
    }
    if (!ROOTS.has(head)) {
        throw new TemplateSyntaxError(`Unknown template variable "${head}" in {{${short(content)}}} (allowed: input, taskId, remoteId, secret.NAME, config.NAME)`);
    }
    const rest = parts.slice(1);
    for (const seg of rest) {
        if (!SEG.test(seg)) {
            throw new TemplateSyntaxError(`invalid path segment "${seg}" in {{${short(content)}}}: only variable references are allowed (no expressions, filters, conditionals or loops)`);
        }
    }
    if (head !== "input" && rest.length) {
        throw new TemplateSyntaxError(`"${head}" is a plain string and has no sub-fields: {{${short(content)}}}`);
    }
    return { kind: "var", root: head, path: rest, optional };
}
const SECRET_OK = (n) => IDENT.test(n);
const cache = new Map();
/** 解析一个字符串模板。失败抛 TemplateSyntaxError。结果会缓存。 */
export function parseTemplateString(s) {
    const hit = cache.get(s);
    if (hit)
        return hit;
    const segs = [];
    let i = 0;
    for (;;) {
        const open = s.indexOf("{{", i);
        if (open < 0) {
            if (i < s.length)
                segs.push({ type: "text", text: s.slice(i) });
            break;
        }
        if (open > i)
            segs.push({ type: "text", text: s.slice(i, open) });
        const close = s.indexOf("}}", open + 2);
        if (close < 0)
            throw new TemplateSyntaxError(`unclosed "{{" at position ${open} in ${JSON.stringify(short(s))}`);
        const content = s.slice(open + 2, close);
        if (content.includes("{{"))
            throw new TemplateSyntaxError(`nested or unclosed "{{" in ${JSON.stringify(short(s))}`);
        segs.push({ type: "tag", source: s.slice(open, close + 2), ref: parseRef(content) });
        i = close + 2;
    }
    if (cache.size > 5000)
        cache.clear();
    cache.set(s, segs);
    return segs;
}
/** 整串只有一个标签（保留原始类型，不转字符串） */
export const exactTag = (segs) => segs.length === 1 && segs[0].type === "tag" ? segs[0] : undefined;
export const refToString = (r) => r.kind === "secret" || r.kind === "config" ? `${r.kind}.${r.name}` : [r.root, ...r.path].join(".");
/** 还原成作者写的标签形式（含可选标记），用于报错信息 */
export const tagText = (r) => `{{${refToString(r)}${r.optional ? "?" : ""}}}`;
/** 遍历模板树收集所有引用；语法错误累积到 errors（带位置） */
export function collectRefs(tpl, where, uses, errors) {
    if (typeof tpl === "string") {
        try {
            const segs = parseTemplateString(tpl);
            const exact = exactTag(segs) !== undefined;
            for (const s of segs)
                if (s.type === "tag")
                    uses.push({ ref: s.ref, where, exact });
        }
        catch (e) {
            errors.push(`${where}: ${e.message}`);
        }
    }
    else if (Array.isArray(tpl)) {
        tpl.forEach((v, i) => collectRefs(v, `${where}[${i}]`, uses, errors));
    }
    else if (tpl !== null && typeof tpl === "object") {
        for (const [k, v] of Object.entries(tpl))
            collectRefs(v, `${where}.${k}`, uses, errors);
    }
}
