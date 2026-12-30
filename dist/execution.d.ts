import type { CapabilityDef } from "./types.js";
/** 作者写的是哪个键：用于报错/标签里保持与定义一致（`execution.submit.url` 或 `http.submit.url`） */
export declare const execKey: (def: CapabilityDef) => "execution" | "http";
/** 统一取执行定义：`execution`（权威写法，driver 缺省 http）或 `http`（简写） */
export declare function execOf(def: CapabilityDef): Record<string, unknown> & {
    driver: string;
};
