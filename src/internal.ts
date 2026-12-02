/**
 * 仓库内部使用（测试、构建脚本）的实现细节。**不在包的 exports 里**，不属于公开 API，随时可能变化。
 */
export { Emitter } from "./emitter.js";
export { toPublic } from "./executor.js";
export { strictify } from "./schema.js";
export { parseTemplateString, parseRef, collectRefs, type Ref, type Segment } from "./template-lang.js";
export { parseAddress, addressOf, project, runChecks } from "./scenario.js";
export { renderMetaSchemaJson } from "./docs.js";
export { matchErrorRule, annotate, defaultNextAction, normalizeRules } from "./catalog.js";
export { execOf } from "./execution.js";
export { decodeHostReply, classifyHostError } from "./drivers/cindy-media.js";
export { builtinDrivers, builtinRegistry } from "./drivers/index.js";
export { schemaKey, AJV_OPTIONS } from "./validation.js";
export { schemasFor } from "./standalone.js";
export type { DriverRegistry } from "./driver.js";
