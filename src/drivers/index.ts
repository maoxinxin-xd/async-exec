import type { Driver, DriverRegistry } from "../driver.js";
import { httpDriver, type HttpDriverOptions } from "./http.js";

/** 内置 driver：只有 http（fetch）。其他执行方式由独立的包提供（名字必须以 x- 开头）。 */
export function builtinDrivers(opts: HttpDriverOptions = {}): Driver[] {
  return [
    httpDriver({
      fetch: opts.fetch,
      resolveFetch: opts.resolveFetch,
      validateUrl: opts.validateUrl,
      transformRequest: opts.transformRequest,
      transformResponse: opts.transformResponse,
    }),
  ];
}

export const builtinRegistry = (opts: HttpDriverOptions = {}): DriverRegistry => new Map(builtinDrivers(opts).map((d) => [d.name, d]));
