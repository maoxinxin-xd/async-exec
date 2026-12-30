import YAML from "yaml";
import { CapabilityError } from "./errors.js";
import { isPlainObject } from "./util.js";
const lineCol = (text, pos) => {
    const before = text.slice(0, pos).split("\n");
    return { line: before.length, col: before[before.length - 1].length + 1 };
};
/** 严格 JSON 语法扫描：返回第一处语法错误的位置（合法返回 undefined）。Node 的 JSON.parse 报错不带位置，所以自己找。 */
function jsonErrorPos(text) {
    let i = 0;
    const n = text.length;
    const fail = () => {
        throw i;
    };
    const ws = () => {
        while (i < n && " \t\n\r".includes(text[i]))
            i++;
    };
    const str = () => {
        i++; // 开头的 "
        while (i < n) {
            const ch = text[i];
            if (ch === '"')
                return void i++;
            if (ch === "\\") {
                const e = text[i + 1];
                if (e === "u") {
                    if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
                        i += 2;
                        fail();
                    }
                    i += 6;
                }
                else if (e !== undefined && '"\\/bfnrt'.includes(e))
                    i += 2;
                else {
                    i += 1;
                    fail();
                }
            }
            else if (ch < " ")
                fail();
            else
                i++;
        }
        fail();
    };
    const num = () => {
        const re = /-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;
        re.lastIndex = i;
        const m = re.exec(text);
        if (!m)
            fail();
        i += m[0].length;
    };
    const value = () => {
        ws();
        const c = text[i];
        if (c === "{") {
            i++;
            ws();
            if (text[i] === "}")
                return void i++;
            for (;;) {
                ws();
                if (text[i] !== '"')
                    fail();
                str();
                ws();
                if (text[i] !== ":")
                    fail();
                i++;
                value();
                ws();
                if (text[i] === ",") {
                    i++;
                    continue;
                }
                if (text[i] === "}")
                    return void i++;
                fail();
            }
        }
        if (c === "[") {
            i++;
            ws();
            if (text[i] === "]")
                return void i++;
            for (;;) {
                value();
                ws();
                if (text[i] === ",") {
                    i++;
                    continue;
                }
                if (text[i] === "]")
                    return void i++;
                fail();
            }
        }
        if (c === '"')
            return str();
        if (c === "-" || (c !== undefined && c >= "0" && c <= "9"))
            return num();
        for (const lit of ["true", "false", "null"])
            if (text.startsWith(lit, i))
                return void (i += lit.length);
        fail();
    };
    try {
        value();
        ws();
        if (i < n)
            fail();
        return undefined;
    }
    catch (p) {
        if (typeof p === "number")
            return p;
        throw p;
    }
}
/** 把 JSON / YAML 文本解析成能力定义（尚未注册，不做语义校验）。语法错误带行列。 */
export function parseCapability(text, format, source = "<string>") {
    let value;
    if (format === "json") {
        try {
            value = JSON.parse(text);
        }
        catch (e) {
            const pos = jsonErrorPos(text);
            const at = pos === undefined ? undefined : lineCol(text, pos);
            throw new CapabilityError(`Cannot parse ${source} as JSON${at ? ` (line ${at.line}, column ${at.col})` : ""}`, [e.message.split("\n")[0]]);
        }
    }
    else {
        try {
            value = YAML.parse(text, { prettyErrors: true, uniqueKeys: true });
        }
        catch (e) {
            const err = e;
            const at = err.linePos?.[0];
            throw new CapabilityError(`Cannot parse ${source} as YAML${at ? ` (line ${at.line}, column ${at.col})` : ""}`, [err.message.split("\n")[0]]);
        }
    }
    if (!isPlainObject(value))
        throw new CapabilityError(`${source}: a capability definition must be an object`);
    if ("hooks" in value) {
        throw new CapabilityError(`${source}: "hooks" cannot appear in a JSON/YAML definition`, ["Code hooks are TypeScript-only and non-portable; express the rule with scenarios, checks or result mapping, or register the definition from TS."]);
    }
    return value;
}
/** 顶层键的规范顺序：让 capability.json 的 diff 稳定、读起来像一份说明书 */
const KEY_ORDER = ["$schema", "schemaVersion", "id", "version", "status", "tags", "description", "config", "secrets", "input", "scenarios", "intentMap", "rules", "errors", "verified", "execution", "http", "completion", "output", "policy"];
/**
 * 导出规范化 JSON（2 空格缩进、顶层键按固定顺序、`x-` 键排在最后、末尾换行）。
 * 代码钩子不可移植，不会被导出：返回 droppedHooks 让作者知道丢了什么。
 */
export function exportCapability(def) {
    const { hooks, ...rest } = def;
    const plain = JSON.parse(JSON.stringify(rest));
    const ordered = {};
    for (const k of KEY_ORDER)
        if (k in plain)
            ordered[k] = plain[k];
    for (const k of Object.keys(plain).sort())
        if (!(k in ordered))
            ordered[k] = plain[k];
    return { json: `${JSON.stringify(ordered, null, 2)}\n`, droppedHooks: Object.keys(hooks ?? {}) };
}
