import { TemplateError } from "./errors.js";
import { render, type TemplateContext } from "./template.js";
import type { HttpRequestDef } from "./types.js";
import { truncate } from "./util.js";

export interface BuiltRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export async function buildRequest(def: HttpRequestDef, ctx: TemplateContext, extraHeaders: Record<string, string> = {}): Promise<BuiltRequest> {
  const urlRaw = await render(def.url, { ...ctx, encode: true });
  if (typeof urlRaw !== "string") throw new TemplateError("url did not render to a string");
  let url: URL;
  try {
    url = new URL(urlRaw);
  } catch {
    throw new TemplateError(`url is not a valid absolute URL: ${urlRaw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TemplateError(`unsupported protocol ${url.protocol}`);

  if (def.query) {
    const q = (await render(def.query, { ...ctx, encode: false })) as Record<string, unknown>;
    for (const [k, v] of Object.entries(q ?? {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, String(x)));
      else url.searchParams.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
  }

  const headers: Record<string, string> = {};
  if (def.headers) {
    const h = (await render(def.headers, { ...ctx, encode: false })) as Record<string, unknown>;
    for (const [k, v] of Object.entries(h ?? {})) if (v !== undefined && v !== null) headers[k] = String(v);
  }
  Object.assign(headers, extraHeaders);

  let body: string | undefined;
  if (def.body !== undefined && def.method !== "GET") {
    const b = await render(def.body, { ...ctx, encode: false });
    if (b !== undefined) {
      if (typeof b === "string") body = b;
      else {
        body = JSON.stringify(b);
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
      }
    }
  }
  return { method: def.method, url: url.toString(), headers, body };
}

export interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  /** JSON 解析成功则为对象，否则为 undefined */
  json: unknown;
}

export async function send(req: BuiltRequest, fetchImpl: typeof fetch, signal: AbortSignal): Promise<HttpResult> {
  const res = await fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body, signal });
  const text = await res.text();
  let json: unknown;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

/**
 * 发送阶段的异常分类：
 *  pre-send  = 确定请求没有发出去（连接被拒、DNS 失败），可安全重试
 *  config    = 本地配置问题（URL 非法等）
 *  ambiguous = 请求可能已到达上游（超时、连接中断…），结果不明
 */
export function classifyFetchError(err: unknown): "pre-send" | "config" | "ambiguous" {
  const e = err as { code?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code ?? e?.code;
  // undici 在发送前就拒绝的情况（被禁用端口等）：根本没发出去，属于本地配置问题
  if (e?.cause?.message === "bad port") return "config";
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN") return "pre-send";
  if (code === "ERR_INVALID_URL" || code === "ERR_INVALID_ARG_VALUE") return "config";
  return "ambiguous";
}

export function parseRetryAfter(h: Headers, now: number): number | undefined {
  const v = h.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - now) : undefined;
}

export const debugSnapshot = (r: { status?: number; text: string }, redactFn: (s: string) => string) => ({
  status: r.status,
  body: redactFn(truncate(r.text, 8192)),
});
