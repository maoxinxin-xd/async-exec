import { type Driver, type DriverContext } from "../driver.js";
import { type BuiltRequest, type HttpResult } from "../http.js";
import type { MaybePromise, TaskScope } from "../types.js";
/** 出站 URL 安全校验钩子（如防 SSRF：限制仅 https、拦截私网/回环 IP）。抛出异常即阻断本次请求并返回 fatal CONFIG 错误。 */
export type UrlValidator = (url: URL, ctx: DriverContext) => MaybePromise<void>;
/** HTTP 传输层钩子上下文（覆盖 submit / poll / cancel 三阶段） */
export interface HttpHookContext {
    phase: "submit" | "poll" | "cancel";
    taskId: string;
    capabilityId: string;
    scenario?: string;
    scope?: TaskScope;
    driver: "http";
    signal: AbortSignal;
    redact: (text: string) => string;
}
/** 按请求上下文动态选择 fetch 实现（如按渠道切换香港代理 ProxyAgent、自定义连接池或埋点包装） */
export type HttpFetchResolver = (ctx: HttpHookContext) => MaybePromise<typeof fetch>;
/** 请求发出前改写钩子（如模型 ID 映射、Auth 方式转换、动态请求签名、中转商字段微调）；在其后执行 `validateUrl` SSRF 校验 */
export type HttpRequestTransformer = (req: BuiltRequest, ctx: HttpHookContext) => MaybePromise<BuiltRequest>;
/** 收到上游 HTTP 响应后的改写/解包钩子（如剥离中转站自定义外层信封或归一化非标准错误结构） */
export type HttpResponseTransformer = (res: HttpResult, ctx: HttpHookContext) => MaybePromise<HttpResult>;
export interface HttpDriverOptions {
    fetch?: typeof fetch;
    /** 按上下文动态解析 fetch（优先于静态 `fetch`，可用于按渠道切换出站代理/连接池） */
    resolveFetch?: HttpFetchResolver;
    /** 发请求前校验最终渲染（及 transformRequest 改写）后的 URL；抛错时直接阻断请求、不重试、不进 unknown */
    validateUrl?: UrlValidator;
    /** 发请求前的通用改写钩子（在 `validateUrl` 之前运行） */
    transformRequest?: HttpRequestTransformer;
    /** 收到上游响应后的通用改写钩子（在状态分类与结果提取之前运行） */
    transformResponse?: HttpResponseTransformer;
}
/**
 * 官方 driver：HTTP。
 * execution: { driver?: "http", submit: HttpRequestDef, poll?: PollDef, cancel?: HttpRequestDef }
 * （顶层 `http: {…}` 是它的简写）
 */
export declare function httpDriver(opts?: HttpDriverOptions): Driver;
