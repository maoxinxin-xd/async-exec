import { classifyPollStatus, classifySubmitStatus, taskError } from "../driver.js";
import { buildRequest, classifyFetchError, parseRetryAfter, send } from "../http.js";
import { isPlainObject } from "../util.js";
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const toReply = (r) => ({ status: r.status, text: r.text, json: r.json });
/**
 * 官方 driver：HTTP。
 * execution: { driver?: "http", submit: HttpRequestDef, poll?: PollDef, cancel?: HttpRequestDef }
 * （顶层 `http: {…}` 是它的简写）
 */
export function httpDriver(opts = {}) {
    const fetchImpl = async (hctx) => opts.resolveFetch ? await opts.resolveFetch(hctx) : (opts.fetch ?? globalThis.fetch);
    const makeHttpCtx = (phase, ctx) => ({
        phase,
        taskId: ctx.taskId,
        capabilityId: ctx.capabilityId,
        ...(ctx.scenario !== undefined ? { scenario: ctx.scenario } : {}),
        ...(ctx.scope !== undefined ? { scope: ctx.scope } : {}),
        driver: "http",
        signal: ctx.signal,
        redact: ctx.redact,
    });
    const applyTransformReq = async (req, hctx) => {
        if (!opts.transformRequest)
            return { ok: true, req };
        try {
            const next = await opts.transformRequest(req, hctx);
            return { ok: true, req: next };
        }
        catch (err) {
            const msg = err?.message ?? String(err);
            return { ok: false, message: hctx.redact(`transformRequest failed: ${msg}`) };
        }
    };
    const applyTransformRes = async (res, hctx) => {
        if (!opts.transformResponse)
            return { ok: true, res };
        try {
            const next = await opts.transformResponse(res, hctx);
            return { ok: true, res: next };
        }
        catch (err) {
            const msg = err?.message ?? String(err);
            return { ok: false, message: hctx.redact(`transformResponse failed: ${msg}`) };
        }
    };
    const checkUrl = async (rawUrl, ctx) => {
        if (!opts.validateUrl)
            return undefined;
        try {
            const parsed = new URL(rawUrl);
            await opts.validateUrl(parsed, ctx);
            return undefined;
        }
        catch (err) {
            const msg = err?.message ?? String(err);
            return ctx.redact(`URL blocked by validateUrl: ${msg}`);
        }
    };
    const checkReq = (name, r, p) => {
        if (!isPlainObject(r))
            return void p.push(`${name} is required`);
        if (!METHODS.has(String(r.method)))
            p.push(`${name}.method must be one of ${[...METHODS].join("/")}`);
        if (typeof r.url !== "string" || !r.url)
            p.push(`${name}.url must be a non-empty string`);
    };
    /** 把一次 fetch 的异常归类：确定没发出去 / 本地配置问题 / 结果不明 */
    const fetchFailure = (err, ctx) => {
        const kind = classifyFetchError(err);
        const e = err;
        const msg = ctx.redact(`${e?.message ?? String(err)}${e?.cause?.code ? ` (${e.cause.code})` : ""}`);
        if (kind === "config")
            return { kind: "fatal", error: taskError("CONFIG", msg, false) };
        if (kind === "pre-send")
            return { kind: "rejected", retry: true, error: taskError("NETWORK", `Could not reach upstream: ${msg}`, false) };
        return { kind: "ambiguous", error: taskError("OUTCOME_UNKNOWN", `No definitive response from upstream (${msg}); the request may have been accepted. Not resent.`, "unknown") };
    };
    return {
        name: "http",
        validate(exec, { label, mode }) {
            const p = [];
            for (const k of Object.keys(exec))
                if (!["driver", "submit", "poll", "cancel"].includes(k))
                    p.push(`${label}: unknown key "${k}" (http driver supports submit, poll, cancel)`);
            checkReq(`${label}.submit`, exec.submit, p);
            if (mode === "poll")
                checkReq(`${label}.poll`, exec.poll, p);
            if (exec.cancel !== undefined)
                checkReq(`${label}.cancel`, exec.cancel, p);
            // URL 的字面前缀必须是 http(s)://，或整串由一个引用提供
            for (const phase of ["submit", "poll", "cancel"]) {
                const r = exec[phase];
                if (isPlainObject(r) && typeof r.url === "string" && r.url && !r.url.startsWith("{{") && !/^https?:\/\//i.test(r.url)) {
                    p.push(`${label}.${phase}.url must start with http:// or https:// (or be a single {{…}} reference), got "${r.url}"`);
                }
            }
            return p;
        },
        templates(exec, label) {
            const out = [];
            for (const phase of ["submit", "poll", "cancel"]) {
                const r = exec[phase];
                if (!isPlainObject(r))
                    continue;
                out.push({ where: `${label}.${phase}.url`, value: r.url, phase, url: true });
                out.push({ where: `${label}.${phase}.headers`, value: r.headers, phase });
                out.push({ where: `${label}.${phase}.query`, value: r.query, phase });
                out.push({ where: `${label}.${phase}.body`, value: r.body, phase });
            }
            return out;
        },
        supportsCancel: (exec) => isPlainObject(exec.cancel),
        pollTiming(exec) {
            const p = (exec.poll ?? {});
            return { intervalMs: p.intervalMs, backoff: p.backoff, maxIntervalMs: p.maxIntervalMs };
        },
        async submit(exec, ctx) {
            const pol = ctx.policy;
            const extra = pol.idempotencyKeyHeader ? { [pol.idempotencyKeyHeader]: ctx.taskId } : {};
            const hctx = makeHttpCtx("submit", ctx);
            const rawReq = await buildRequest(exec.submit, ctx.template, extra);
            const tr = await applyTransformReq(rawReq, hctx);
            if (!tr.ok)
                return { kind: "fatal", error: taskError("CONFIG", tr.message, false) };
            const req = tr.req;
            const blocked = await checkUrl(req.url, ctx);
            if (blocked)
                return { kind: "fatal", error: taskError("CONFIG", blocked, false) };
            let res;
            try {
                const f = await fetchImpl(hctx);
                res = await send(req, f, AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]));
            }
            catch (err) {
                if (ctx.signal.aborted)
                    return { kind: "aborted" };
                return fetchFailure(err, ctx);
            }
            const tres = await applyTransformRes(res, hctx);
            if (!tres.ok)
                return { kind: "ambiguous", error: taskError("OUTCOME_UNKNOWN", tres.message, "unknown") };
            res = tres.res;
            if (res.status >= 200 && res.status < 300)
                return { kind: "accepted", reply: toReply(res) };
            return classifySubmitStatus({ ...toReply(res), status: res.status }, ctx, parseRetryAfter(res.headers, ctx.now()));
        },
        async poll(exec, ctx) {
            const hctx = makeHttpCtx("poll", ctx);
            const rawReq = await buildRequest(exec.poll, ctx.template);
            const tr = await applyTransformReq(rawReq, hctx);
            if (!tr.ok)
                return { kind: "fatal", error: taskError("CONFIG", tr.message, true) };
            const req = tr.req;
            const blocked = await checkUrl(req.url, ctx);
            if (blocked)
                return { kind: "fatal", error: taskError("CONFIG", blocked, true) };
            let res;
            try {
                const f = await fetchImpl(hctx);
                res = await send(req, f, AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]));
            }
            catch (err) {
                if (ctx.signal.aborted)
                    return { kind: "aborted" };
                return { kind: "transient", error: taskError("NETWORK", `Poll request failed: ${ctx.redact(err.message)}`, true) };
            }
            if (ctx.signal.aborted)
                return { kind: "aborted" };
            const tres = await applyTransformRes(res, hctx);
            if (!tres.ok)
                return { kind: "transient", error: taskError("UPSTREAM_ERROR", tres.message, true) };
            res = tres.res;
            if (res.status >= 200 && res.status < 300)
                return { kind: "reply", reply: toReply(res) };
            return classifyPollStatus({ ...toReply(res), status: res.status }, ctx, parseRetryAfter(res.headers, ctx.now()));
        },
        async cancel(exec, ctx) {
            const hctx = makeHttpCtx("cancel", ctx);
            const rawReq = await buildRequest(exec.cancel, ctx.template);
            const tr = await applyTransformReq(rawReq, hctx);
            if (!tr.ok)
                throw new Error(tr.message);
            const req = tr.req;
            const blocked = await checkUrl(req.url, ctx);
            if (blocked)
                throw new Error(blocked);
            const f = await fetchImpl(hctx);
            let res = await send(req, f, AbortSignal.timeout(ctx.timeoutMs));
            const tres = await applyTransformRes(res, hctx);
            if (!tres.ok)
                throw new Error(tres.message);
            res = tres.res;
            return res.status >= 200 && res.status < 300;
        },
    };
}
