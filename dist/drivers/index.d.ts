import type { Driver, DriverRegistry } from "../driver.js";
import { type HttpDriverOptions } from "./http.js";
/** 内置 driver：只有 http（fetch）。其他执行方式由独立的包提供（名字必须以 x- 开头）。 */
export declare function builtinDrivers(opts?: HttpDriverOptions): Driver[];
export declare const builtinRegistry: (opts?: HttpDriverOptions) => DriverRegistry;
