/**
 * Node 主入口 `@miragari/async-exec`：可移植核心 + 从文件加载能力定义 + 生成预编译校验器。
 * 存储：SqliteStore 在 `@miragari/async-exec/sqlite`，PgStore 在 `@miragari/async-exec/pg`，MemoryStore 在这里。
 */
export * from "./core.js";
export { loadCapability, loadCapabilityDir, registerFile, registerDir, checkEvidence, CAPABILITY_FILE_NAMES, type LoadedCapability } from "./loader.js";
export { generateStandaloneValidators } from "./standalone.js";
