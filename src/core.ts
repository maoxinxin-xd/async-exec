/**
 * 可移植入口 `@miragari/async-exec/core`：不依赖 Node（无 node:fs / node:crypto / 原生模块），
 * 可打包进浏览器或插件沙箱。禁止动态代码的环境里配合 precompiledEngine + 构建期生成的校验器使用。
 */

// 执行器
export {
  Executor,
  createExecutor,
  composeArtifactHooks,
  composeExecutorHooks,
  envSecrets,
  envConfig,
  type ExecutorMode,
  type ExecutorOptions,
  type PollOnceOptions,
  type SweepDueTasksOptions,
  type SweepDueTasksResult,
} from "./executor.js";
export { MemoryStore } from "./memory-store.js";

// 能力定义
export { defineCapability } from "./schema.js";
export { analyzeCapability, type CapabilityReport } from "./analyze.js";
export { parseCapability, exportCapability, type CapabilityFormat } from "./format.js";
export { capabilityMetaSchema, CAPABILITY_SCHEMA_URL, validateMeta } from "./meta-schema.js";
export { renderCapabilityMarkdown } from "./docs.js";
export { NEXT_ACTIONS } from "./catalog.js";

// 任务与类型
export { isTerminal, TERMINAL_STATUSES } from "./types.js";
export type * from "./types.js";

// 错误
export {
  CapabilityError,
  CapabilityNotFoundError,
  ScenarioError,
  ResolveError,
  TemplateError,
  TemplateSyntaxError,
  SecretNotFoundError,
  ClientRequestConflictError,
  StoreInUseError,
  SubmitRejectedError,
} from "./errors.js";

// 执行方式（driver）
export {
  taskError,
  classifySubmitStatus,
  classifyPollStatus,
  DEFAULT_POLL_TIMING,
  type Driver,
  type DriverContext,
  type DriverReply,
  type DriverTemplate,
  type SubmitResult,
  type PollResult,
  type PollTiming,
} from "./driver.js";
export {
  httpDriver,
  type HttpDriverOptions,
  type HttpFetchResolver,
  type HttpHookContext,
  type HttpRequestTransformer,
  type HttpResponseTransformer,
  type UrlValidator,
} from "./drivers/http.js";
export type { BuiltRequest, HttpResult } from "./http.js";
// 给 driver 作者：按 SDK 的模板语义渲染 execution 里的模板（ctx 用 DriverContext.template）
export { render as renderTemplate, type TemplateContext } from "./template.js";

// 校验引擎
export { ajvEngine, precompiledEngine, setValidatorEngine, validatorEngine, type ValidatorEngine, type Validator, type SchemaKind } from "./validation.js";
