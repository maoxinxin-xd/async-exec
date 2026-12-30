import { defaultNextAction } from "./catalog.js";
import { truncate } from "./util.js";
/** 构造统一错误（每个错误都带默认 nextAction） */
export const taskError = (code, message, acceptedByUpstream, extra = {}) => ({ code, message, retryable: false, acceptedByUpstream, nextAction: defaultNextAction(code), ...extra });
/**
 * 按 HTTP 语义给“提交得到了非 2xx 回复”归类。网关类 driver（http，以及转发 HTTP 状态的第三方 driver）共用这一套，
 * 保证同一个上游错误不管走哪条通道，得到的错误码与重试决定都一样。
 *   429 → RATE_LIMIT，可重试（未接单）
 *   401/403 → AUTH；其他 4xx → UPSTREAM_REJECTED（未接单、不重试）
 *   5xx / 3xx → 幂等或 rejectOn5xx 时可重试；否则结果不明（绝不重发）
 */
export function classifySubmitStatus(reply, ctx, retryAfterMs, label = "HTTP") {
    const s = reply.status;
    const detail = `${label} ${s}: ${ctx.redact(truncate(reply.text, 8192)).slice(0, 300)}`;
    const pol = ctx.policy;
    if (s === 429)
        return { kind: "rejected", retry: true, retryAfterMs, reply, error: taskError("RATE_LIMIT", detail, false, { httpStatus: s }) };
    if (s === 401 || s === 403)
        return { kind: "rejected", retry: false, reply, error: taskError("AUTH", detail, false, { httpStatus: s }) };
    if (s >= 400 && s < 500)
        return { kind: "rejected", retry: false, reply, error: taskError("UPSTREAM_REJECTED", detail, false, { httpStatus: s }) };
    if (pol.idempotent || pol.rejectOn5xx) {
        return { kind: "rejected", retry: true, reply, error: taskError("UPSTREAM_ERROR", detail, pol.rejectOn5xx ? false : "unknown", { httpStatus: s }) };
    }
    return {
        kind: "ambiguous",
        reply,
        error: taskError("OUTCOME_UNKNOWN", `Upstream returned ${detail}; it may have accepted the request. Not resent.`, "unknown", { httpStatus: s }),
    };
}
/** 轮询得到非 2xx 回复时的归类：429/5xx 暂时性；401/403 AUTH；其他 4xx 失败（远端任务已接单） */
export function classifyPollStatus(reply, ctx, retryAfterMs, label = "Poll got HTTP") {
    const s = reply.status;
    if (s === 429 || s >= 500) {
        return { kind: "transient", retryAfterMs, reply, error: taskError(s === 429 ? "RATE_LIMIT" : "UPSTREAM_ERROR", `${label} ${s}`, true, { httpStatus: s }) };
    }
    return {
        kind: "fatal",
        reply,
        error: taskError(s === 401 || s === 403 ? "AUTH" : "UPSTREAM_REJECTED", `${label} ${s}: ${ctx.redact(truncate(reply.text, 8192)).slice(0, 300)}`, true, { httpStatus: s }),
    };
}
export const DEFAULT_POLL_TIMING = { intervalMs: 2000, backoff: 1.5, maxIntervalMs: 15_000 };
