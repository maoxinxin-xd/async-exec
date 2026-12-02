import type { Driver, DriverRegistry } from "../driver.js";
import { cindyMediaDriver } from "./cindy-media.js";
import { httpDriver } from "./http.js";

/** 官方内置 driver：http（fetch）与 cindy-media（插件宿主的媒体直调，运行时才取 globalThis.cindy） */
export function builtinDrivers(opts: { fetch?: typeof fetch } = {}): Driver[] {
  return [httpDriver({ fetch: opts.fetch }), cindyMediaDriver()];
}

export const builtinRegistry = (opts: { fetch?: typeof fetch } = {}): DriverRegistry => new Map(builtinDrivers(opts).map((d) => [d.name, d]));
