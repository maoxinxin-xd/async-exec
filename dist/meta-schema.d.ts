import type { CapabilityDef } from "./types.js";
/** 元 Schema 的地址：能力定义的 `$schema` 字段指向它，编辑器据此补全与校验 */
export declare const CAPABILITY_SCHEMA_URL = "https://raw.githubusercontent.com/maoxinxin-xd/async-exec/main/schema/capability.schema.json";
/**
 * 能力定义（capability.json / .yaml）的元 Schema（JSON Schema draft-07）。
 * 单一事实来源：SDK 注册时用它校验结构（未知键 = 拼写错误），`schema/capability.schema.json` 由它生成。
 * 不含 `hooks`：代码钩子只存在于 TS 里，不属于可移植的定义。
 */
export declare const capabilityMetaSchema: {
    readonly $schema: "http://json-schema.org/draft-07/schema#";
    readonly $id: "https://raw.githubusercontent.com/maoxinxin-xd/async-exec/main/schema/capability.schema.json";
    readonly title: "async-exec capability definition";
    readonly description: "Portable, pure-data definition of a capability for async-exec. Keys starting with `x-` are free for developers.";
    readonly type: "object";
    readonly required: readonly ["id", "input", "completion"];
    readonly not: {
        readonly required: readonly ["execution", "http"];
    };
    readonly additionalProperties: false;
    readonly patternProperties: {
        "^x-": {};
    };
    readonly properties: {
        readonly $schema: {
            readonly type: "string";
        };
        readonly schemaVersion: {
            readonly enum: readonly [1];
            readonly description: "Definition format version.";
        };
        readonly id: {
            readonly type: "string";
            readonly pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$";
        };
        readonly version: {
            type: string;
            minLength: number;
        };
        readonly status: {
            readonly enum: readonly ["stable", "experimental", "deprecated"];
        };
        readonly tags: {
            readonly type: "array";
            readonly items: {
                readonly type: "string";
                readonly pattern: "^[a-z0-9][a-z0-9._-]{0,39}$";
            };
            readonly uniqueItems: true;
        };
        readonly description: {
            readonly type: "string";
        };
        readonly config: {
            readonly type: "object";
            readonly additionalProperties: {
                readonly $ref: "#/definitions/configDecl";
            };
        };
        readonly input: {
            readonly type: "object";
            readonly required: readonly ["type"];
            readonly properties: {
                readonly type: {
                    readonly enum: readonly ["object"];
                };
            };
            readonly description: "JSON Schema of the (shared) input; root must be type object.";
        };
        readonly scenarios: {
            readonly type: "object";
            readonly minProperties: 1;
            readonly propertyNames: {
                readonly pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$";
            };
            readonly additionalProperties: {
                readonly $ref: "#/definitions/scenario";
            };
        };
        readonly intentMap: {
            readonly type: "object";
            readonly additionalProperties: {
                readonly type: "object";
                readonly additionalProperties: {
                    readonly type: "object";
                };
            };
        };
        readonly rules: {
            readonly type: "array";
            readonly items: {
                readonly anyOf: readonly [{
                    type: string;
                    minLength: number;
                }, {
                    readonly $ref: "#/definitions/rule";
                }];
            };
        };
        readonly errors: {
            readonly type: "array";
            readonly items: {
                readonly $ref: "#/definitions/errorRule";
            };
        };
        readonly verified: {
            readonly $ref: "#/definitions/verified";
        };
        readonly secrets: {
            readonly type: "object";
            readonly propertyNames: {
                readonly pattern: "^[A-Za-z_][A-Za-z0-9_]*$";
            };
            readonly additionalProperties: {
                readonly $ref: "#/definitions/secretDecl";
            };
        };
        readonly execution: {
            readonly type: "object";
            readonly description: "How the capability is executed. driver defaults to \"http\" (the only built-in driver). Other drivers come from separate packages, must be named x-… and validate their own fields.";
            readonly properties: {
                readonly driver: {
                    readonly anyOf: readonly [{
                        readonly const: "http";
                    }, {
                        readonly type: "string";
                        readonly pattern: "^x-[a-z0-9][a-z0-9-]{0,61}$";
                    }];
                };
            };
            readonly allOf: readonly [{
                readonly if: {
                    readonly anyOf: readonly [{
                        readonly not: {
                            readonly required: readonly ["driver"];
                        };
                    }, {
                        readonly required: readonly ["driver"];
                        readonly properties: {
                            readonly driver: {
                                readonly const: "http";
                            };
                        };
                    }];
                };
                readonly then: {
                    readonly $ref: "#/definitions/httpExecution";
                };
            }];
        };
        readonly http: {
            readonly type: "object";
            readonly required: readonly ["submit"];
            readonly additionalProperties: false;
            readonly description: "Shorthand for `execution` with driver http. Use one or the other.";
            readonly properties: {
                readonly submit: {
                    readonly $ref: "#/definitions/httpRequest";
                };
                readonly poll: {
                    readonly $ref: "#/definitions/poll";
                };
                readonly cancel: {
                    readonly $ref: "#/definitions/httpRequest";
                };
            };
        };
        readonly completion: {
            readonly $ref: "#/definitions/completion";
        };
        readonly output: {
            readonly type: "object";
            readonly description: "JSON Schema of the task result (after completion.result shaping).";
        };
        readonly policy: {
            readonly $ref: "#/definitions/policy";
        };
    };
    readonly definitions: {
        readonly httpExecution: {
            readonly type: "object";
            readonly required: readonly ["submit"];
            readonly additionalProperties: false;
            readonly properties: {
                readonly driver: {
                    readonly const: "http";
                };
                readonly submit: {
                    readonly $ref: "#/definitions/httpRequest";
                };
                readonly poll: {
                    readonly $ref: "#/definitions/poll";
                };
                readonly cancel: {
                    readonly $ref: "#/definitions/httpRequest";
                };
            };
        };
        readonly httpRequest: {
            readonly type: "object";
            readonly required: readonly ["method", "url"];
            readonly additionalProperties: false;
            readonly properties: {
                method: {
                    enum: string[];
                };
                url: {
                    type: string;
                    minLength: number;
                };
                headers: {
                    type: string;
                    additionalProperties: {
                        type: string;
                    };
                };
                query: {
                    type: string;
                };
                body: {};
            };
        };
        readonly poll: {
            readonly type: "object";
            readonly required: readonly ["method", "url"];
            readonly additionalProperties: false;
            readonly properties: {
                readonly intervalMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly backoff: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly maxIntervalMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly method: {
                    enum: string[];
                };
                readonly url: {
                    type: string;
                    minLength: number;
                };
                readonly headers: {
                    type: string;
                    additionalProperties: {
                        type: string;
                    };
                };
                readonly query: {
                    type: string;
                };
                readonly body: {};
            };
        };
        readonly completion: {
            readonly type: "object";
            readonly required: readonly ["mode"];
            readonly additionalProperties: false;
            readonly properties: {
                readonly mode: {
                    readonly enum: readonly ["sync", "poll"];
                };
                readonly remoteId: {
                    type: string;
                };
                readonly status: {
                    readonly type: "object";
                    readonly required: readonly ["path", "map"];
                    readonly additionalProperties: false;
                    readonly properties: {
                        readonly path: {
                            type: string;
                        };
                        readonly map: {
                            readonly type: "object";
                            readonly additionalProperties: {
                                readonly enum: readonly ["running", "succeeded", "failed", "unknown"];
                            };
                        };
                        readonly default: {
                            readonly enum: readonly ["running", "succeeded", "failed", "unknown"];
                        };
                    };
                };
                readonly result: {
                    readonly description: "A deterministic path, or a map { field: path | { const } } to shape the task result.";
                    readonly anyOf: readonly [{
                        type: string;
                    }, {
                        readonly type: "object";
                        readonly minProperties: 1;
                        readonly additionalProperties: {
                            readonly anyOf: readonly [{
                                type: string;
                            }, {
                                readonly type: "object";
                                readonly required: readonly ["const"];
                                readonly additionalProperties: false;
                                readonly properties: {
                                    readonly const: {};
                                };
                            }];
                        };
                    }];
                };
                readonly error: {
                    type: string;
                };
                readonly progress: {
                    type: string;
                };
            };
        };
        readonly policy: {
            readonly type: "object";
            readonly additionalProperties: false;
            readonly properties: {
                readonly submitTimeoutMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly pollTimeoutMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly cancelTimeoutMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly deadlineMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly idempotent: {
                    readonly type: "boolean";
                };
                readonly idempotencyKeyHeader: {
                    type: string;
                    minLength: number;
                };
                readonly rejectOn5xx: {
                    readonly type: "boolean";
                };
                readonly maxSubmitAttempts: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly retryBaseMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly retryMaxMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly maxPollFailures: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly concurrency: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly minSubmitIntervalMs: {
                    type: string;
                    exclusiveMinimum: number;
                };
                readonly submitRateLimitKey: {
                    type: string;
                    minLength: number;
                };
            };
        };
        readonly secretDecl: {
            readonly type: "object";
            readonly additionalProperties: false;
            readonly properties: {
                readonly description: {
                    readonly type: "string";
                };
                readonly required: {
                    readonly type: "boolean";
                    readonly description: "Default true.";
                };
            };
        };
        readonly configDecl: {
            readonly type: "object";
            readonly additionalProperties: false;
            readonly properties: {
                readonly type: {
                    readonly enum: readonly ["string", "number", "boolean"];
                };
                readonly default: {
                    type: string[];
                };
                readonly required: {
                    readonly type: "boolean";
                };
                readonly description: {
                    readonly type: "string";
                };
                readonly pattern: {
                    readonly type: "string";
                };
                readonly enum: {
                    readonly type: "array";
                    readonly minItems: 1;
                    readonly items: {
                        type: string[];
                    };
                };
            };
        };
        readonly check: {
            readonly type: "object";
            readonly required: readonly ["kind"];
            readonly additionalProperties: false;
            readonly properties: {
                readonly kind: {
                    readonly enum: readonly ["pixelArea", "count"];
                };
                readonly field: {
                    type: string;
                    minLength: number;
                };
                readonly min: {
                    readonly type: "number";
                    readonly minimum: 0;
                };
                readonly max: {
                    readonly type: "number";
                    readonly minimum: 0;
                };
                readonly ratio: {
                    readonly type: "array";
                    readonly items: {
                        readonly type: "number";
                        readonly exclusiveMinimum: 0;
                    };
                    readonly minItems: 2;
                    readonly maxItems: 2;
                };
                readonly where: {
                    readonly type: "object";
                    readonly additionalProperties: {
                        readonly anyOf: readonly [{
                            type: string[];
                        }, {
                            readonly type: "array";
                            readonly items: {
                                type: string[];
                            };
                            readonly minItems: 1;
                        }];
                    };
                };
                readonly label: {
                    type: string;
                    minLength: number;
                };
            };
        };
        readonly scenario: {
            readonly type: "object";
            readonly additionalProperties: false;
            readonly patternProperties: {
                "^x-": {};
            };
            readonly properties: {
                readonly summary: {
                    readonly type: "string";
                };
                readonly when: {
                    readonly type: "string";
                };
                readonly input: {
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly properties: {
                        readonly required: {
                            type: string;
                            items: {
                                type: string;
                                minLength: number;
                            };
                        };
                        readonly properties: {
                            readonly type: "object";
                            readonly additionalProperties: {
                                readonly type: "object";
                            };
                        };
                    };
                };
                readonly omit: {
                    type: string;
                    items: {
                        type: string;
                        minLength: number;
                    };
                };
                readonly fixed: {
                    readonly type: "object";
                };
                readonly checks: {
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "#/definitions/check";
                    };
                };
                readonly example: {
                    readonly type: "object";
                };
            };
        };
        readonly rule: {
            readonly type: "object";
            readonly required: readonly ["text"];
            readonly additionalProperties: false;
            readonly patternProperties: {
                "^x-": {};
            };
            readonly properties: {
                readonly text: {
                    type: string;
                    minLength: number;
                };
                readonly fields: {
                    readonly type: "array";
                    readonly minItems: 1;
                    readonly items: {
                        type: string;
                        minLength: number;
                    };
                };
                readonly scenarios: {
                    readonly type: "array";
                    readonly minItems: 1;
                    readonly items: {
                        type: string;
                        minLength: number;
                    };
                };
                readonly enforcedBy: {
                    readonly enum: readonly ["sdk", "gateway", "upstream", "none"];
                };
                readonly verified: {
                    type: string;
                    pattern: string;
                };
                readonly evidence: {
                    type: string;
                    items: {
                        type: string;
                        minLength: number;
                    };
                };
            };
        };
        readonly errorRule: {
            readonly type: "object";
            readonly required: readonly ["match", "hint"];
            readonly additionalProperties: false;
            readonly patternProperties: {
                "^x-": {};
            };
            readonly properties: {
                readonly id: {
                    type: string;
                    minLength: number;
                };
                readonly match: {
                    readonly type: "object";
                    readonly minProperties: 1;
                    readonly additionalProperties: false;
                    readonly properties: {
                        readonly status: {
                            readonly anyOf: readonly [{
                                readonly type: "integer";
                                readonly minimum: 100;
                                readonly maximum: 599;
                            }, {
                                readonly type: "array";
                                readonly minItems: 1;
                                readonly items: {
                                    readonly type: "integer";
                                    readonly minimum: 100;
                                    readonly maximum: 599;
                                };
                            }];
                        };
                        readonly contains: {
                            type: string;
                            minLength: number;
                        };
                        readonly regex: {
                            type: string;
                            minLength: number;
                        };
                        readonly json: {
                            readonly type: "object";
                            readonly required: readonly ["path", "equals"];
                            readonly additionalProperties: false;
                            readonly properties: {
                                readonly path: {
                                    type: string;
                                };
                                readonly equals: {
                                    type: string[];
                                };
                            };
                        };
                    };
                };
                readonly scenarios: {
                    readonly type: "array";
                    readonly minItems: 1;
                    readonly items: {
                        type: string;
                        minLength: number;
                    };
                };
                readonly hint: {
                    type: string;
                    minLength: number;
                };
                readonly nextAction: {
                    enum: string[];
                };
                readonly retryable: {
                    readonly type: "boolean";
                };
            };
        };
        readonly verified: {
            readonly type: "object";
            readonly required: readonly ["date"];
            readonly additionalProperties: false;
            readonly properties: {
                readonly date: {
                    type: string;
                    pattern: string;
                };
                readonly evidence: {
                    type: string;
                    items: {
                        type: string;
                        minLength: number;
                    };
                };
                readonly notes: {
                    readonly type: "string";
                };
            };
        };
    };
};
/** 用元 Schema 校验定义的结构。返回问题列表（空 = 通过）。`hooks` 不属于可移植定义，校验前剔除。 */
export declare function validateMeta(def: CapabilityDef): string[];
