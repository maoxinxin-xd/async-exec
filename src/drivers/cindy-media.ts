import { classifySubmitStatus, taskError, type Driver, type DriverContext, type DriverReply, type SubmitResult } from "../driver.js";
import { render } from "../template.js";
import { isPlainObject } from "../util.js";

/** 宿主桥：插件沙箱里的 `cindy.send` */
export type CindySend = (message: Record<string, unknown>) => Promise<unknown>;

/** 目前支持的操作：都是同步返回的。视频的 jobRef 轮询尚未实现（无法验证前不提供） */
export const CINDY_MEDIA_OPERATIONS = ["image.generate", "audio.speech"] as const;

const ABORTED = Symbol("aborted");
const TIMEOUT = Symbol("timeout");

function withAbortAndTimeout<T>(p: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(ABORTED);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      reject(TIMEOUT);
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(ABORTED);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        clearTimeout(t);
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** base64 → UTF-8 文本（atob 在浏览器与 Node ≥ 16 都有） */
function base64ToText(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** 把宿主回的 { status, contentType, encoding, body } 解成统一回复 */
export function decodeHostReply(res: Record<string, unknown>): DriverReply {
  const status = Number(res.status);
  const contentType = String(res.contentType ?? "");
  const textual = /json|text|xml|javascript/i.test(contentType) || contentType === "";
  const body = res.body;
  let text = "";
  let json: unknown;
  if (typeof body === "string" && res.encoding === "base64") {
    if (textual) text = base64ToText(body);
    // 二进制（如音频）：原样交给结果映射，SDK 不解释
    else json = { contentType, encoding: "base64", data: body };
  } else if (typeof body === "string") {
    text = body;
  } else if (body !== undefined && body !== null) {
    json = body;
    text = JSON.stringify(body);
  }
  if (json === undefined && text) {
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON 文本 */
    }
  }
  return { status: Number.isFinite(status) ? status : undefined, text, json };
}

/**
 * 宿主拒绝（ok:false）时的归类。宿主契约：结果不明时一定给 OUTCOME_UNKNOWN；其他错误码表示确定的结局。
 * 归类只决定错误码与是否可自动重试，原始 errorCode 保留在 details.hostErrorCode。
 */
export function classifyHostError(errorCode: string, message: string, ctx: Pick<DriverContext, "redact">): SubmitResult {
  const code = errorCode.toUpperCase();
  const text = ctx.redact(`${errorCode}: ${message}`);
  const reply: DriverReply = { text, json: { ok: false, errorCode, message } };
  const details = { hostErrorCode: errorCode };
  if (/OUTCOME_UNKNOWN|TIMEOUT|TIMED_OUT/.test(code)) {
    return { kind: "ambiguous", reply, error: taskError("OUTCOME_UNKNOWN", `Cindy host: ${text}; the media request may have been submitted. Not resent.`, "unknown", { details }) };
  }
  if (/PERMISSION|DENIED|NOT_DECLARED|UNSUPPORTED|NOT_SUPPORTED|CLIENT_TOO_OLD|UPDATE_REQUIRED/.test(code)) {
    return { kind: "fatal", error: taskError("CONFIG", `Cindy host refused the media request: ${text}`, false, { details }) };
  }
  if (/AUTH|LOGIN|ACCOUNT|QUOTA|INSUFFICIENT|BALANCE|CREDIT/.test(code)) {
    return { kind: "rejected", retry: false, reply, error: taskError("AUTH", `Cindy host: ${text}`, false, { details }) };
  }
  if (/RATE|TOO_MANY|THROTTL/.test(code)) {
    return { kind: "rejected", retry: true, reply, error: taskError("RATE_LIMIT", `Cindy host: ${text}`, false, { details }) };
  }
  return { kind: "rejected", retry: false, reply, error: taskError("UPSTREAM_REJECTED", `Cindy host: ${text}`, false, { details }) };
}

/**
 * 官方 driver：cindy-media —— 经 Cindy 插件宿主的媒体直调（`cindy-request` / `media_request`）。
 * 只能在 Cindy 插件里用（或注入 send 做测试）。网关地址、凭证、计费由宿主管理，能力定义里不出现。
 *
 * execution: {
 *   driver: "cindy-media",
 *   submit: { operation: "image.generate", model: "bytedance-seed/seedream-5-pro", body: "{{input}}" }
 * }
 * 插件清单需声明 `"cindy": { "models": ["media_request"] }` 并经用户安装审批。
 */
export function cindyMediaDriver(opts: { send?: CindySend } = {}): Driver {
  /** 运行时才取：插件沙箱里的全局 cindy；测试时可注入 */
  const resolveSend = (): CindySend | undefined => {
    if (opts.send) return opts.send;
    const host = (globalThis as { cindy?: { send?: (m: Record<string, unknown>) => Promise<unknown> } }).cindy;
    return host && typeof host.send === "function" ? (m) => host.send!(m) : undefined;
  };

  return {
    name: "cindy-media",

    validate(exec, { label, mode }) {
      const p: string[] = [];
      for (const k of Object.keys(exec)) {
        if (k === "driver" || k === "submit") continue;
        if (k === "poll" || k === "cancel") p.push(`${label}.${k} is not supported by the cindy-media driver yet (only synchronous operations: ${CINDY_MEDIA_OPERATIONS.join(", ")})`);
        else p.push(`${label}: unknown key "${k}" (cindy-media driver supports submit)`);
      }
      if (mode === "poll") p.push(`${label}: the cindy-media driver only supports completion.mode "sync" for now`);
      const s = exec.submit;
      if (!isPlainObject(s)) {
        p.push(`${label}.submit is required: { operation, model, body? }`);
        return p;
      }
      for (const k of Object.keys(s)) if (!["operation", "model", "body"].includes(k)) p.push(`${label}.submit: unknown key "${k}" (supported: operation, model, body)`);
      if (!(CINDY_MEDIA_OPERATIONS as readonly string[]).includes(String(s.operation))) {
        p.push(`${label}.submit.operation must be one of ${CINDY_MEDIA_OPERATIONS.join(", ")} (got ${JSON.stringify(s.operation)})`);
      }
      if (typeof s.model !== "string" || !s.model.trim()) p.push(`${label}.submit.model must be a non-empty string (the Cindy AI model id, e.g. "bytedance-seed/seedream-5-pro")`);
      if (s.body !== undefined && !isPlainObject(s.body) && typeof s.body !== "string") p.push(`${label}.submit.body must be an object template or a single {{…}} reference`);
      return p;
    },

    templates(exec, label) {
      const s = isPlainObject(exec.submit) ? exec.submit : {};
      return [
        { where: `${label}.submit.model`, value: s.model, phase: "submit" },
        { where: `${label}.submit.body`, value: s.body, phase: "submit" },
      ];
    },

    supportsCancel: () => false,

    async submit(exec, ctx) {
      const send = resolveSend();
      if (!send) {
        return { kind: "fatal", error: taskError("CONFIG", "The cindy-media driver needs the Cindy plugin runtime (globalThis.cindy.send) or an injected send function", false) };
      }
      const s = exec.submit as { operation: string; model: unknown; body?: unknown };
      const model = await render(s.model, ctx.template);
      if (typeof model !== "string" || !model.trim()) return { kind: "fatal", error: taskError("CONFIG", "cindy-media: model rendered to an empty value", false) };
      const body = s.body === undefined ? {} : await render(s.body, ctx.template);
      if (!isPlainObject(body)) return { kind: "fatal", error: taskError("CONFIG", "cindy-media: body must render to an object", false) };
      if (ctx.signal.aborted) return { kind: "aborted" };

      let res: unknown;
      try {
        res = await withAbortAndTimeout(send({ type: "cindy-request", kind: "media_request", operation: s.operation, model, body }), ctx.signal, ctx.timeoutMs);
      } catch (e) {
        if (e === ABORTED) return { kind: "aborted" };
        const why = e === TIMEOUT ? `no reply from the Cindy host within ${ctx.timeoutMs}ms` : ctx.redact(String((e as Error)?.message ?? e));
        return { kind: "ambiguous", error: taskError("OUTCOME_UNKNOWN", `cindy-media: ${why}; the media request may have been submitted. Not resent.`, "unknown") };
      }
      if (!isPlainObject(res)) {
        return { kind: "ambiguous", error: taskError("OUTCOME_UNKNOWN", "cindy-media: unexpected reply from the Cindy host; the media request may have been submitted. Not resent.", "unknown") };
      }
      if (res.ok === false) return classifyHostError(String(res.errorCode ?? "UNKNOWN"), String(res.message ?? ""), ctx);

      const reply = decodeHostReply(res);
      if (reply.status === undefined) {
        return { kind: "ambiguous", reply, error: taskError("OUTCOME_UNKNOWN", "cindy-media: the host reply has no upstream status; the media request may have been submitted. Not resent.", "unknown") };
      }
      if (reply.status >= 200 && reply.status < 300) return { kind: "accepted", reply };
      // 上游的非 2xx：与 http driver 同一套分类
      return classifySubmitStatus({ ...reply, status: reply.status }, ctx);
    },
  };
}
