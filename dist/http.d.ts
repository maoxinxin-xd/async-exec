import { type TemplateContext } from "./template.js";
import type { HttpRequestDef } from "./types.js";
export interface BuiltRequest {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: string;
}
export declare function buildRequest(def: HttpRequestDef, ctx: TemplateContext, extraHeaders?: Record<string, string>): Promise<BuiltRequest>;
export interface HttpResult {
    status: number;
    headers: Headers;
    text: string;
    /** JSON 解析成功则为对象，否则为 undefined */
    json: unknown;
}
export declare function send(req: BuiltRequest, fetchImpl: typeof fetch, signal: AbortSignal): Promise<HttpResult>;
/**
 * 发送阶段的异常分类：
 *  pre-send  = 确定请求没有发出去（连接被拒、DNS 失败），可安全重试
 *  config    = 本地配置问题（URL 非法等）
 *  ambiguous = 请求可能已到达上游（超时、连接中断…），结果不明
 */
export declare function classifyFetchError(err: unknown): "pre-send" | "config" | "ambiguous";
export declare function parseRetryAfter(h: Headers, now: number): number | undefined;
export declare const debugSnapshot: (r: {
    status?: number;
    text: string;
}, redactFn: (s: string) => string) => {
    status: number | undefined;
    body: string;
};
