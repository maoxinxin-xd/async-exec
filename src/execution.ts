import { CapabilityError } from "./errors.js";
import type { CapabilityDef } from "./types.js";

/** 作者写的是哪个键：用于报错/标签里保持与定义一致（`execution.submit.url` 或 `http.submit.url`） */
export const execKey = (def: CapabilityDef): "execution" | "http" => (def.execution ? "execution" : "http");

/** 统一取执行定义：`execution`（权威写法，driver 缺省 http）或 `http`（简写） */
export function execOf(def: CapabilityDef): Record<string, unknown> & { driver: string } {
  if (def.execution) return { ...(def.execution as Record<string, unknown>), driver: (def.execution.driver as string | undefined) ?? "http" };
  if (def.http) return { ...(def.http as unknown as Record<string, unknown>), driver: "http" };
  throw new CapabilityError(`Capability "${def.id}" has no "execution" (or its shorthand "http")`);
}
