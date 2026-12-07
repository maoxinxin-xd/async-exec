import { classifyPollStatus, classifySubmitStatus, taskError, type Driver, type DriverContext, type DriverReply, type PollResult, type SubmitResult } from "../driver.js";
import { buildRequest, classifyFetchError, parseRetryAfter, send, type BuiltRequest, type HttpResult } from "../http.js";
import type { HttpRequestDef, MaybePromise, PollDef, TaskScope } from "../types.js";
import { isPlainObject } from "../util.js";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

const toReply = (r: HttpResult): DriverReply => ({ status: r.status, text: r.text, json: r.json });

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
export function httpDriver(opts: HttpDriverOptions = {}): Driver {
  const fetchImpl = async (hctx: HttpHookContext): Promise<typeof fetch> =>
    opts.resolveFetch ? await opts.resolveFetch(hctx) : (opts.fetch ?? globalThis.fetch);

  const makeHttpCtx = (phase: HttpHookContext["phase"], ctx: DriverContext): HttpHookContext => ({
    phase,
    taskId: ctx.taskId,
    capabilityId: ctx.capabilityId,
    ...(ctx.scenario !== undefined ? { scenario: ctx.scenario } : {}),
    ...(ctx.scope !== undefined ? { scope: ctx.scope } : {}),
    driver: "http",
    signal: ctx.signal,
    redact: ctx.redact,
  });

  const applyTransformReq = async (
    req: BuiltRequest,
    hctx: HttpHookContext,
  ): Promise<{ ok: true; req: BuiltRequest } | { ok: false; message: string }> => {
    if (!opts.transformRequest) return { ok: true, req };
    try {
      const next = await opts.transformRequest(req, hctx);
      return { ok: true, req: next };
    } catch (err) {
      const msg = (err as { message?: string })?.message ?? String(err);
      return { ok: false, message: hctx.redact(`transformRequest failed: ${msg}`) };
    }
  };

  const applyTransformRes = async (
    res: HttpResult,
    hctx: HttpHookContext,
  ): Promise<{ ok: true; res: HttpResult } | { ok: false; message: string }> => {
    if (!opts.transformResponse) return { ok: true, res };
    try {
      const next = await opts.transformResponse(res, hctx);
      return { ok: true, res: next };
    } catch (err) {
      const msg = (err as { message?: string })?.message ?? String(err);
      return { ok: false, message: hctx.redact(`transformResponse failed: ${msg}`) };
    }
  };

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
      const hctx = makeHttpCtx("submit", ctx);
      const rawReq = await buildRequest(exec.submit as HttpRequestDef, ctx.template, extra);
      const tr = await applyTransformReq(rawReq, hctx);
      if (!tr.ok) return { kind: "fatal", error: taskError("CONFIG", tr.message, false) };
      const req = tr.req;
      const blocked = await checkUrl(req.url, ctx);
      if (blocked) return { kind: "fatal", error: taskError("CONFIG", blocked, false) };
      let res: HttpResult;
      try {
        const f = await fetchImpl(hctx);
        res = await send(req, f, AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]));
      } catch (err) {
        if (ctx.signal.aborted) return { kind: "aborted" };
        return fetchFailure(err, ctx);
      }
      const tres = await applyTransformRes(res, hctx);
      if (!tres.ok) return { kind: "ambiguous", error: taskError("OUTCOME_UNKNOWN", tres.message, "unknown") };
      res = tres.res;
      if (res.status >= 200 && res.status < 300) return { kind: "accepted", reply: toReply(res) };
      return classifySubmitStatus({ ...toReply(res), status: res.status }, ctx, parseRetryAfter(res.headers, ctx.now()));
    },

    async poll(exec, ctx): Promise<PollResult> {
      const hctx = makeHttpCtx("poll", ctx);
      const rawReq = await buildRequest(exec.poll as HttpRequestDef, ctx.template);
      const tr = await applyTransformReq(rawReq, hctx);
      if (!tr.ok) return { kind: "fatal", error: taskError("CONFIG", tr.message, true) };
      const req = tr.req;
      const blocked = await checkUrl(req.url, ctx);
      if (blocked) return { kind: "fatal", error: taskError("CONFIG", blocked, true) };
      let res: HttpResult;
      try {
        const f = await fetchImpl(hctx);
        res = await send(req, f, AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]));
      } catch (err) {
        if (ctx.signal.aborted) return { kind: "aborted" };
        return { kind: "transient", error: taskError("NETWORK", `Poll request failed: ${ctx.redact((err as Error).message)}`, true) };
      }
      if (ctx.signal.aborted) return { kind: "aborted" };
      const tres = await applyTransformRes(res, hctx);
      if (!tres.ok) return { kind: "transient", error: taskError("UPSTREAM_ERROR", tres.message, true) };
      res = tres.res;
      if (res.status >= 200 && res.status < 300) return { kind: "reply", reply: toReply(res) };
      return classifyPollStatus({ ...toReply(res), status: res.status }, ctx, parseRetryAfter(res.headers, ctx.now()));
    },

    async cancel(exec, ctx) {
      const hctx = makeHttpCtx("cancel", ctx);
      const rawReq = await buildRequest(exec.cancel as HttpRequestDef, ctx.template);
      const tr = await applyTransformReq(rawReq, hctx);
      if (!tr.ok) throw new Error(tr.message);
      const req = tr.req;
      const blocked = await checkUrl(req.url, ctx);
      if (blocked) throw new Error(blocked);
      const f = await fetchImpl(hctx);
      let res = await send(req, f, AbortSignal.timeout(ctx.timeoutMs));
      const tres = await applyTransformRes(res, hctx);
      if (!tres.ok) throw new Error(tres.message);
      res = tres.res;
      return res.status >= 200 && res.status < 300;
    },
  };
}
