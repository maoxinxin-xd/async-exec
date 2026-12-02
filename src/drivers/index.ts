import type { Driver, DriverRegistry } from "../driver.js";
import { httpDriver } from "./http.js";

/** 内置 driver：只有 http（fetch）。其他执行方式由独立的包提供（名字必须以 x- 开头）。 */
export function builtinDrivers(opts: { fetch?: typeof fetch } = {}): Driver[] {
  return [httpDriver({ fetch: opts.fetch })];
}

export const builtinRegistry = (opts: { fetch?: typeof fetch } = {}): DriverRegistry => new Map(builtinDrivers(opts).map((d) => [d.name, d]));
