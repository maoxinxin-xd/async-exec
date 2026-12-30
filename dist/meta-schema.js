import { closest } from "./scenario.js";
import { clone, isPlainObject } from "./util.js";
import { onValidatorEngineChange, validatorEngine } from "./validation.js";
/** 元 Schema 的地址：能力定义的 `$schema` 字段指向它，编辑器据此补全与校验 */
export const CAPABILITY_SCHEMA_URL = "https://raw.githubusercontent.com/maoxinxin-xd/async-exec/main/schema/capability.schema.json";
const str = { type: "string", minLength: 1 };
/** 提取路径：这里只管是字符串，语法由专门的路径检查给出更精确的提示 */
const path = { type: "string" };
const strArray = { type: "array", items: str };
const date = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };
const nextAction = { enum: ["fix_input", "retry", "wait", "ask_user", "abort"] };
const scalar = { type: ["string", "number", "boolean"] };
const posNum = { type: "number", exclusiveMinimum: 0 };
/** `x-` 开头的键由开发者自由使用 */
const EXT = { "^x-": {} };
const httpRequestProps = {
    method: { enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
    url: str,
    headers: { type: "object", additionalProperties: { type: "string" } },
    query: { type: "object" },
    body: {},
};
/**
 * 能力定义（capability.json / .yaml）的元 Schema（JSON Schema draft-07）。
 * 单一事实来源：SDK 注册时用它校验结构（未知键 = 拼写错误），`schema/capability.schema.json` 由它生成。
 * 不含 `hooks`：代码钩子只存在于 TS 里，不属于可移植的定义。
 */
export const capabilityMetaSchema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: CAPABILITY_SCHEMA_URL,
    title: "async-exec capability definition",
    description: "Portable, pure-data definition of a capability for async-exec. Keys starting with `x-` are free for developers.",
    type: "object",
    required: ["id", "input", "completion"],
    // execution 与它的简写 http 二选一（缺少时由注册检查给出更友好的提示）
    not: { required: ["execution", "http"] },
    additionalProperties: false,
    patternProperties: EXT,
    properties: {
        $schema: { type: "string" },
        schemaVersion: { enum: [1], description: "Definition format version." },
        id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" },
        version: str,
        status: { enum: ["stable", "experimental", "deprecated"] },
        tags: { type: "array", items: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,39}$" }, uniqueItems: true },
        description: { type: "string" },
        config: { type: "object", additionalProperties: { $ref: "#/definitions/configDecl" } },
        input: { type: "object", required: ["type"], properties: { type: { enum: ["object"] } }, description: "JSON Schema of the (shared) input; root must be type object." },
        scenarios: { type: "object", minProperties: 1, propertyNames: { pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" }, additionalProperties: { $ref: "#/definitions/scenario" } },
        intentMap: { type: "object", additionalProperties: { type: "object", additionalProperties: { type: "object" } } },
        rules: { type: "array", items: { anyOf: [str, { $ref: "#/definitions/rule" }] } },
        errors: { type: "array", items: { $ref: "#/definitions/errorRule" } },
        verified: { $ref: "#/definitions/verified" },
        secrets: { type: "object", propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }, additionalProperties: { $ref: "#/definitions/secretDecl" } },
        execution: {
            type: "object",
            description: "How the capability is executed. driver defaults to \"http\" (the only built-in driver). Other drivers come from separate packages, must be named x-… and validate their own fields.",
            properties: { driver: { anyOf: [{ const: "http" }, { type: "string", pattern: "^x-[a-z0-9][a-z0-9-]{0,61}$" }] } },
            allOf: [
                { if: { anyOf: [{ not: { required: ["driver"] } }, { required: ["driver"], properties: { driver: { const: "http" } } }] }, then: { $ref: "#/definitions/httpExecution" } },
            ],
        },
        http: {
            type: "object",
            required: ["submit"],
            additionalProperties: false,
            description: "Shorthand for `execution` with driver http. Use one or the other.",
            properties: { submit: { $ref: "#/definitions/httpRequest" }, poll: { $ref: "#/definitions/poll" }, cancel: { $ref: "#/definitions/httpRequest" } },
        },
        completion: { $ref: "#/definitions/completion" },
        output: { type: "object", description: "JSON Schema of the task result (after completion.result shaping)." },
        policy: { $ref: "#/definitions/policy" },
    },
    definitions: {
        httpExecution: {
            type: "object",
            required: ["submit"],
            additionalProperties: false,
            properties: { driver: { const: "http" }, submit: { $ref: "#/definitions/httpRequest" }, poll: { $ref: "#/definitions/poll" }, cancel: { $ref: "#/definitions/httpRequest" } },
        },
        httpRequest: { type: "object", required: ["method", "url"], additionalProperties: false, properties: httpRequestProps },
        poll: {
            type: "object",
            required: ["method", "url"],
            additionalProperties: false,
            properties: { ...httpRequestProps, intervalMs: posNum, backoff: posNum, maxIntervalMs: posNum },
        },
        completion: {
            type: "object",
            required: ["mode"],
            additionalProperties: false,
            properties: {
                mode: { enum: ["sync", "poll"] },
                remoteId: path,
                status: {
                    type: "object",
                    required: ["path", "map"],
                    additionalProperties: false,
                    properties: {
                        path,
                        map: { type: "object", additionalProperties: { enum: ["running", "succeeded", "failed", "unknown"] } },
                        default: { enum: ["running", "succeeded", "failed", "unknown"] },
                    },
                },
                result: {
                    description: "A deterministic path, or a map { field: path | { const } } to shape the task result.",
                    anyOf: [path, { type: "object", minProperties: 1, additionalProperties: { anyOf: [path, { type: "object", required: ["const"], additionalProperties: false, properties: { const: {} } }] } }],
                },
                error: path,
                progress: path,
            },
        },
        policy: {
            type: "object",
            additionalProperties: false,
            properties: {
                submitTimeoutMs: posNum, pollTimeoutMs: posNum, cancelTimeoutMs: posNum, deadlineMs: posNum,
                idempotent: { type: "boolean" }, idempotencyKeyHeader: str, rejectOn5xx: { type: "boolean" },
                maxSubmitAttempts: posNum, retryBaseMs: posNum, retryMaxMs: posNum, maxPollFailures: posNum, concurrency: posNum,
                minSubmitIntervalMs: posNum, submitRateLimitKey: str,
            },
        },
        secretDecl: {
            type: "object",
            additionalProperties: false,
            properties: { description: { type: "string" }, required: { type: "boolean", description: "Default true." } },
        },
        configDecl: {
            type: "object",
            additionalProperties: false,
            properties: { type: { enum: ["string", "number", "boolean"] }, default: scalar, required: { type: "boolean" }, description: { type: "string" }, pattern: { type: "string" }, enum: { type: "array", minItems: 1, items: scalar } },
        },
        check: {
            type: "object",
            required: ["kind"],
            additionalProperties: false,
            properties: {
                kind: { enum: ["pixelArea", "count"] },
                field: str,
                min: { type: "number", minimum: 0 },
                max: { type: "number", minimum: 0 },
                ratio: { type: "array", items: { type: "number", exclusiveMinimum: 0 }, minItems: 2, maxItems: 2 },
                where: { type: "object", additionalProperties: { anyOf: [scalar, { type: "array", items: scalar, minItems: 1 }] } },
                label: str,
            },
        },
        scenario: {
            type: "object",
            additionalProperties: false,
            patternProperties: EXT,
            properties: {
                summary: { type: "string" },
                when: { type: "string" },
                input: { type: "object", additionalProperties: false, properties: { required: strArray, properties: { type: "object", additionalProperties: { type: "object" } } } },
                omit: strArray,
                fixed: { type: "object" },
                checks: { type: "array", items: { $ref: "#/definitions/check" } },
                example: { type: "object" },
            },
        },
        rule: {
            type: "object",
            required: ["text"],
            additionalProperties: false,
            patternProperties: EXT,
            properties: { text: str, fields: { type: "array", minItems: 1, items: str }, scenarios: { type: "array", minItems: 1, items: str }, enforcedBy: { enum: ["sdk", "gateway", "upstream", "none"] }, verified: date, evidence: strArray },
        },
        errorRule: {
            type: "object",
            required: ["match", "hint"],
            additionalProperties: false,
            patternProperties: EXT,
            properties: {
                id: str,
                match: {
                    type: "object",
                    minProperties: 1,
                    additionalProperties: false,
                    properties: {
                        status: { anyOf: [{ type: "integer", minimum: 100, maximum: 599 }, { type: "array", minItems: 1, items: { type: "integer", minimum: 100, maximum: 599 } }] },
                        contains: str,
                        regex: str,
                        json: { type: "object", required: ["path", "equals"], additionalProperties: false, properties: { path, equals: scalar } },
                    },
                },
                scenarios: { type: "array", minItems: 1, items: str },
                hint: str,
                nextAction,
                retryable: { type: "boolean" },
            },
        },
        verified: { type: "object", required: ["date"], additionalProperties: false, properties: { date, evidence: strArray, notes: { type: "string" } } },
    },
};
let validator;
onValidatorEngineChange(() => (validator = undefined));
function compileMeta() {
    return (validator ??= validatorEngine().compile(capabilityMetaSchema, "meta"));
}
/** 用元 Schema 校验定义的结构。返回问题列表（空 = 通过）。`hooks` 不属于可移植定义，校验前剔除。 */
export function validateMeta(def) {
    const { hooks: _hooks, ...plain } = def;
    const data = clone(plain);
    const v = compileMeta();
    if (v(data))
        return [];
    const out = [];
    const seen = new Set();
    for (const e of v.errors ?? []) {
        // anyOf 的各分支错误只是噪音：留下 anyOf 本身
        if (e.schemaPath.includes("/anyOf/") && !e.schemaPath.endsWith("/anyOf"))
            continue;
        if (e.keyword === "if")
            continue;
        const where = e.instancePath ? e.instancePath.slice(1).replace(/\//g, ".") : "(root)";
        let msg;
        if (e.keyword === "additionalProperties") {
            const k = String(e.params.additionalProperty);
            const known = isPlainObject(e.parentSchema?.properties) ? Object.keys(e.parentSchema.properties) : [];
            const sug = closest(k, known);
            msg = `${where}: unknown key "${k}"${sug ? ` — did you mean "${sug}"?` : ""}${known.length ? ` Known keys: ${known.join(", ")}. Keys starting with "x-" are free for your own data.` : ""}`;
        }
        else if (e.keyword === "required") {
            msg = `${where}: missing required key "${e.params.missingProperty}"`;
        }
        else if (e.keyword === "enum") {
            msg = `${where} must be one of: ${e.params.allowedValues.map((x) => JSON.stringify(x)).join(", ")}`;
        }
        else {
            msg = `${where} ${e.message ?? "is invalid"}`;
        }
        if (!seen.has(msg)) {
            seen.add(msg);
            out.push(msg);
        }
    }
    return out;
}
