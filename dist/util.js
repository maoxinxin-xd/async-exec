import { JSONPath } from "jsonpath-plus";
export const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
export function clone(v) {
    return v === undefined ? v : JSON.parse(JSON.stringify(v));
}
/** 作用域子集匹配：filterScope 的每个键值都要在 recScope 里；空对象不过滤 */
export function matchesScope(recScope, filterScope) {
    if (!filterScope)
        return true;
    const entries = Object.entries(filterScope);
    if (!entries.length)
        return true;
    if (!recScope)
        return false;
    return entries.every(([k, v]) => recScope[k] === v);
}
/** 只给 target 里 undefined 的字段补值；纯对象递归合并 */
export function fillMissing(target, source) {
    for (const [k, sv] of Object.entries(source)) {
        const tv = target[k];
        if (tv === undefined) {
            target[k] = clone(sv);
        }
        else if (isPlainObject(tv) && isPlainObject(sv)) {
            fillMissing(tv, sv);
        }
    }
}
/** UUID v7：仍是纯 uuid（无前后缀），但按时间有序 */
export function uuidv7(now = Date.now()) {
    const b = new Uint8Array(16);
    globalThis.crypto.getRandomValues(b); // Web Crypto：浏览器与 Node ≥ 19 都有
    const ts = BigInt(now);
    for (let i = 0; i < 6; i++)
        b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
    b[6] = (b[6] & 0x0f) | 0x70;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** JSONPath 取第一个匹配；不存在返回 undefined。禁用脚本求值。 */
export function extract(obj, path) {
    if (obj === null || typeof obj !== "object")
        return undefined;
    const res = JSONPath({ path, json: obj, wrap: true, eval: false });
    return Array.isArray(res) ? res[0] : undefined;
}
export function truncate(s, max) {
    return s.length <= max ? s : `${s.slice(0, max)}…[truncated ${s.length - max} chars]`;
}
export function redact(s, secrets) {
    let out = s;
    for (const sec of secrets)
        if (sec.length >= 4)
            out = out.split(sec).join("***");
    return out;
}
export const sleep = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted)
        return resolve();
    const t = setTimeout(done, ms);
    function done() {
        clearTimeout(t);
        signal?.removeEventListener("abort", done);
        resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
});
/** 递归脱敏：把值里出现的密钥明文替换成 ***（用于上游把密钥回显进结果的情况） */
export function redactDeep(value, secrets) {
    const list = [...secrets].filter((s) => s.length >= 4);
    if (!list.length || value === undefined)
        return value;
    return JSON.parse(redact(JSON.stringify(value), list.map((s) => JSON.stringify(s).slice(1, -1))));
}
/**
 * 这个 Schema 节点是否“引入”了自己 `properties` 之外的字段（$ref / patternProperties / 组合分支里带 properties 等）。
 * if/then/else/not 以及只含 required/enum 等的 allOf 分支属于“条件约束”，不算引入。
 * 用于判断：能否安全地给该节点加 additionalProperties:false，以及静态检查能否信任它的 properties。
 */
export function introducesProps(node) {
    if ("$ref" in node || "patternProperties" in node || "dependentSchemas" in node)
        return true;
    for (const k of ["allOf", "anyOf", "oneOf"]) {
        const list = node[k];
        if (!Array.isArray(list))
            continue;
        for (const e of list) {
            if (!isPlainObject(e))
                continue;
            if ("properties" in e || "$ref" in e || "patternProperties" in e || "additionalProperties" in e)
                return true;
            if (k !== "allOf")
                return true; // anyOf/oneOf 的分支通常是不同形状的对象
            if ("allOf" in e || "anyOf" in e || "oneOf" in e)
                return true;
        }
    }
    return false;
}
/**
 * 可移植的字符串哈希（非加密用途：缓存键、内容是否变化）。两路 53 位 cyrb53 拼成 106 位，冲突概率可忽略。
 * 不依赖 node:crypto，浏览器沙箱里也能用。
 */
export function hashString(str) {
    const cyrb53 = (seed) => {
        let h1 = 0xdeadbeef ^ seed;
        let h2 = 0x41c6ce57 ^ seed;
        for (let i = 0; i < str.length; i++) {
            const ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
    };
    return cyrb53(0) + cyrb53(0x9e3779b9);
}
