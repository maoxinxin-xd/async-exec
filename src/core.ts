/**
 * 可移植入口：不依赖 Node（无 node:fs / node:crypto / 原生模块），可打包进浏览器沙箱（例如 Cindy 插件的 main.js）。
 * 在禁止动态代码的环境里，配合 precompiledEngine + 构建期生成的校验器使用（见 validation.ts）。
 * Node 下用 "async-exec"（index）入口，它在此之上加了 SQLite 存储、文件加载与校验器生成。
 */
export { Emitter } from "./emitter.js";
export { Executor, createExecutor, envSecrets, envConfig, toPublic, type ExecutorOptions } from "./executor.js";
export { MemoryStore } from "./memory-store.js";
export { defineCapability, strictify } from "./schema.js";
export { analyzeCapability, type CapabilityReport } from "./analyze.js";
export { parseTemplateString, parseRef, collectRefs, type Ref, type Segment } from "./template-lang.js";
export { CapabilityError, CapabilityNotFoundError, ScenarioError, ResolveError, TemplateError, TemplateSyntaxError, SecretNotFoundError, ClientRequestConflictError, StoreInUseError } from "./errors.js";
export { parseAddress, addressOf, project, runChecks } from "./scenario.js";
export { isTerminal, TERMINAL_STATUSES } from "./types.js";
export type * from "./types.js";
export { parseCapability, exportCapability, type CapabilityFormat } from "./format.js";
export { capabilityMetaSchema, CAPABILITY_SCHEMA_URL, validateMeta } from "./meta-schema.js";
export { renderCapabilityMarkdown, renderMetaSchemaJson } from "./docs.js";
export { matchErrorRule, annotate, defaultNextAction, normalizeRules, NEXT_ACTIONS } from "./catalog.js";
export { execOf } from "./execution.js";
export { taskError, classifySubmitStatus, classifyPollStatus, DEFAULT_POLL_TIMING, type Driver, type DriverContext, type DriverReply, type DriverTemplate, type DriverRegistry, type SubmitResult, type PollResult, type PollTiming } from "./driver.js";
export { httpDriver } from "./drivers/http.js";
export { cindyMediaDriver, decodeHostReply, classifyHostError, CINDY_MEDIA_OPERATIONS, type CindySend } from "./drivers/cindy-media.js";
export { builtinDrivers, builtinRegistry } from "./drivers/index.js";
export { ajvEngine, precompiledEngine, setValidatorEngine, validatorEngine, schemaKey, AJV_OPTIONS, type ValidatorEngine, type Validator, type SchemaKind } from "./validation.js";
