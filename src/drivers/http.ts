import { classifyPollStatus, classifySubmitStatus, taskError, type Driver, type DriverContext, type DriverReply, type PollResult, type SubmitResult } from "../driver.js";
import { buildRequest, classifyFetchError, parseRetryAfter, send, type HttpResult } from "../http.js";
import type { HttpRequestDef, MaybePromise, PollDef } from "../types.js";
import { isPlainObject } from "../util.js";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

const toReply = (r: HttpResult): DriverReply => ({ status: r.status, text: r.text, json: r.json });

/** 出站 URL 安全校验钩子（如防 SSRF：限制仅 https、拦截私网/回环 IP）。抛出异常即阻断本次请求并返回 fatal CONFIG 错误。 */
export type UrlValidator = (url: URL, ctx: DriverContext) => MaybePromise<void>;

export interface HttpDriverOptions {
  fetch?: typeof fetch;
  /** 发请求前校验最终渲染出的 URL；抛错时直接阻断请求、不重试、不进 unknown */
  validateUrl?: UrlValidator;
}

/**
 * 官方 driver：HTTP。
 * execution: { driver?: "http", submit: HttpRequestDef, poll?: PollDef, cancel?: HttpRequestDef }
 * （顶层 `http: {…}` 是它的简写）
 */
export function httpDriver(opts: HttpDriverOptions = {}): Driver {
  const fetchImpl = (): typeof fetch => opts.fetch ?? globalThis.fetch;

  const checkUrl = async (rawUrl: string, ctx: DriverContext): Promise<string | undefined> => {
    if (!opts.validateUrl) return undefined;
    try {
      const parsed = new URL(rawUrl);
      await opts.validateUrl(parsed, ctx);
      return undefined;
    } catch (err) {
      const msg = (err as { message?: string })?.message ?? String(err);
      return ctx.redact(`URL blocked by validateUrl: ${msg}`);
    }
  };

  const checkReq = (name: string, r: unknown, p: string[]) => {
    if (!isPlainObject(r)) return void p.push(`${name} is required`);
    if (!METHODS.has(String(r.method))) p.push(`${name}.method must be one of ${[...METHODS].join("/")}`);
    if (typeof r.url !== "string" || !r.url) p.push(`${name}.url must be a non-empty string`);
  };

  /** 把一次 fetch 的异常归类：确定没发出去 / 本地配置问题 / 结果不明 */
  const fetchFailure = (err: unknown, ctx: DriverContext): SubmitResult => {
    const kind = classifyFetchError(err);
    const e = err as { message?: string; cause?: { code?: string } };
    const msg = ctx.redact(`${e?.message ?? String(err)}${e?.cause?.code ? ` (${e.cause.code})` : ""}`);
    if (kind === "config") return { kind: "fatal", error: taskError("CONFIG", msg, false) };
    if (kind === "pre-send") return { kind: "rejected", retry: true, error: taskError("NETWORK", `Could not reach upstream: ${msg}`, false) };
    return { kind: "ambiguous", error: taskError("OUTCOME_UNKNOWN", `No definitive response from upstream (${msg}); the request may have been accepted. Not resent.`, "unknown") };
  };

  return {
    name: "http",

    validate(exec, { label, mode }) {
      const p: string[] = [];
      for (const k of Object.keys(exec)) if (!["driver", "submit", "poll", "cancel"].includes(k)) p.push(`${label}: unknown key "${k}" (http driver supports submit, poll, cancel)`);
      checkReq(`${label}.submit`, exec.submit, p);
      if (mode === "poll") checkReq(`${label}.poll`, exec.poll, p);
      if (exec.cancel !== undefined) checkReq(`${label}.cancel`, exec.cancel, p);
      // URL 的字面前缀必须是 http(s)://，或整串由一个引用提供
      for (const phase of ["submit", "poll", "cancel"] as const) {
        const r = exec[phase];
        if (isPlainObject(r) && typeof r.url === "string" && r.url && !r.url.startsWith("{{") && !/^https?:\/\//i.test(r.url)) {
          p.push(`${label}.${phase}.url must start with http:// or https:// (or be a single {{…}} reference), got "${r.url}"`);
        }
      }
      return p;
    },

    templates(exec, label) {
      const out: ReturnType<Driver["templates"]> = [];
      for (const phase of ["submit", "poll", "cancel"] as const) {
        const r = exec[phase];
        if (!isPlainObject(r)) continue;
        out.push({ where: `${label}.${phase}.url`, value: r.url, phase, url: true });
        out.push({ where: `${label}.${phase}.headers`, value: r.headers, phase });
        out.push({ where: `${label}.${phase}.query`, value: r.query, phase });
        out.push({ where: `${label}.${phase}.body`, value: r.body, phase });
      }
      return out;
    },

    supportsCancel: (exec) => isPlainObject(exec.cancel),

    pollTiming(exec) {
      const p = (exec.poll ?? {}) as PollDef;
      return { intervalMs: p.intervalMs, backoff: p.backoff, maxIntervalMs: p.maxIntervalMs };
    },

    async submit(exec, ctx) {
      const pol = ctx.policy;
      const extra = pol.idempotencyKeyHeader ? { [pol.idempotencyKeyHeader]: ctx.taskId } : {};
      const req = await buildRequest(exec.submit as HttpRequestDef, ctx.template, extra);
      const blocked = await checkUrl(req.url, ctx);
      if (blocked) return { kind: "fatal", error: taskError("CONFIG", blocked, false) };
      let res: HttpResult;
      try {
        res = await send(req, fetchImpl(), AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]));
      } catch (err) {
        if (ctx.signal.aborted) return { kind: "aborted" };
        return fetchFailure(err, ctx);
      }
      if (res.status >= 200 && res.status < 300) return { kind: "accepted", reply: toReply(res) };
      return classifySubmitStatus({ ...toReply(res), status: res.status }, ctx, parseRetryAfter(res.headers, ctx.now()));
    },

    async poll(exec, ctx): Promise<PollResult> {
      const req = await buildRequest(exec.poll as HttpRequestDef, ctx.template);
      const blocked = await checkUrl(req.url, ctx);
      if (blocked) return { kind: "fatal", error: taskError("CONFIG", blocked, true) };
      let res: HttpResult;
      try {
        res = await send(req, fetchImpl(), AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]));
      } catch (err) {
        if (ctx.signal.aborted) return { kind: "aborted" };
        return { kind: "transient", error: taskError("NETWORK", `Poll request failed: ${ctx.redact((err as Error).message)}`, true) };
      }
      if (ctx.signal.aborted) return { kind: "aborted" };
      if (res.status >= 200 && res.status < 300) return { kind: "reply", reply: toReply(res) };
      return classifyPollStatus({ ...toReply(res), status: res.status }, ctx, parseRetryAfter(res.headers, ctx.now()));
    },

    async cancel(exec, ctx) {
      const req = await buildRequest(exec.cancel as HttpRequestDef, ctx.template);
      const blocked = await checkUrl(req.url, ctx);
      if (blocked) throw new Error(blocked);
      const res = await send(req, fetchImpl(), AbortSignal.timeout(ctx.timeoutMs));
      return res.status >= 200 && res.status < 300;
    },
  };
}
