import { CapabilityError } from "./errors.js";
import type { CapabilityDef, ExecutionDef } from "./types.js";

/** 作者写的是哪个键：用于报错/标签里保持与定义一致（`execution.submit.url` 或 `http.submit.url`） */
export const execKey = (def: CapabilityDef): "execution" | "http" => (def.execution ? "execution" : "http");

/** 统一取执行定义：`execution`（权威写法）或 `http`（简写，driver 为 http） */
export function execOf(def: CapabilityDef): ExecutionDef & { driver: "http" } {
  const e = def.execution ?? def.http;
  if (!e) throw new CapabilityError(`Capability "${def.id}" has no "execution" (or its shorthand "http")`);
  return { ...(e as ExecutionDef), driver: "http" };
}

/** 目前内置的执行方式 */
export const DRIVERS = ["http"] as const;
