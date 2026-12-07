import { defaultNextAction } from "./catalog.js";
import type { ResolvedPolicy } from "./schema.js";
import type { TemplateContext } from "./template.js";
import type { ErrorCode, TaskError, TaskScope } from "./types.js";
import { truncate } from "./util.js";

/**
 * 执行方式（driver）。HTTP 只是其中一种实现。
 *
 * 职责划分（边界）：
 *  - driver 只管“怎么把一次请求发出去、怎么问状态、怎么取消”，以及把它自己的失败形态归类成统一的结果；
 *  - 任务生命周期、重试与幂等策略、`unknown` 绝不重发、结果提取与校验、错误目录、密钥打码，一律由执行器负责；
 *  - driver 拿到的是**已绑定上下文的模板渲染器**，自己不碰密钥来源与配置来源。
 */
export interface Driver {
  readonly name: string;
  /**
   * 注册时的结构校验：execution 段里 driver 专属的字段。返回问题列表（带位置，用 label 作为前缀）。
   * mode 是 completion.mode，driver 据此判断是否需要 poll 定义、自己是否支持该模式。
   */
  validate(execution: Record<string, unknown>, ctx: { label: string; mode: "sync" | "poll" | undefined }): string[];
  /** 静态分析：哪些值是模板、属于哪个阶段（{{remoteId}} 只允许出现在 poll / cancel） */
  templates(execution: Record<string, unknown>, label: string): DriverTemplate[];
  supportsCancel(execution: Record<string, unknown>): boolean;
  /** 轮询节奏（缺省 2s 起、×1.5、上限 15s） */
  pollTiming?(execution: Record<string, unknown>): Partial<PollTiming>;
  submit(execution: Record<string, unknown>, ctx: DriverContext): Promise<SubmitResult>;
  poll?(execution: Record<string, unknown>, ctx: DriverContext): Promise<PollResult>;
  /** 尽力而为；返回上游是否确认取消 */
  cancel?(execution: Record<string, unknown>, ctx: DriverContext): Promise<boolean>;
}

export interface DriverTemplate {
  where: string;
  value: unknown;
  phase: "submit" | "poll" | "cancel";
  /** 必须渲染成 http(s) URL 的模板（用于注册时检查字面前缀） */
  url?: boolean;
}

export interface PollTiming {
  intervalMs: number;
  backoff: number;
  maxIntervalMs: number;
}

export interface DriverContext {
  taskId: string;
  /** 当前执行的能力 ID（如 "image.gpt-image-2-6-flare"） */
  capabilityId: string;
  scenario?: string;
  /** 任务级非敏感路由/租户作用域（如有） */
  scope?: TaskScope;
  policy: ResolvedPolicy;
  /** 已绑定 input / taskId / remoteId / secret / config 的模板上下文 */
  template: TemplateContext;
  /** 本次操作的中止信号（取消任务或执行器停止） */
  signal: AbortSignal;
  /** 本次操作的超时 */
  timeoutMs: number;
  now: () => number;
  /** 把文本里出现的密钥明文打码（报错信息里带上游原文时用） */
  redact: (text: string) => string;
}

/** 上游的一次回复（任何协议都归一成这样），用于结果提取、debug 快照与错误目录匹配 */
export interface DriverReply {
  /** HTTP 状态码或等价的结果类别码（没有就不填） */
  status?: number;
  text: string;
  json?: unknown;
}

export type SubmitResult =
  | { kind: "accepted"; reply: DriverReply }
  /** 确定没被上游接单（或上游明确拒绝）。retry = 按策略可以自动重试 */
  | { kind: "rejected"; error: TaskError; retry: boolean; retryAfterMs?: number; reply?: DriverReply }
  /** 请求可能已到达上游、结果不明：执行器只在幂等时重试，否则标 unknown */
  | { kind: "ambiguous"; error: TaskError; reply?: DriverReply }
  /** 本地问题（配置、模板、权限），重试没有意义 */
  | { kind: "fatal"; error: TaskError }
  | { kind: "aborted" };

export type PollResult =
  /** 拿到一份可以解读的回复（状态、进度、结果由执行器按 completion 提取） */
  | { kind: "reply"; reply: DriverReply }
  /** 暂时性失败：执行器退避后再问，连续失败超过上限才判失败 */
  | { kind: "transient"; error: TaskError; retryAfterMs?: number; reply?: DriverReply }
  | { kind: "fatal"; error: TaskError; reply?: DriverReply }
  | { kind: "aborted" };

/** 构造统一错误（每个错误都带默认 nextAction） */
export const taskError = (
  code: ErrorCode,
  message: string,
  acceptedByUpstream: TaskError["acceptedByUpstream"],
  extra: Partial<TaskError> = {},
): TaskError => ({ code, message, retryable: false, acceptedByUpstream, nextAction: defaultNextAction(code), ...extra });

/**
 * 按 HTTP 语义给“提交得到了非 2xx 回复”归类。网关类 driver（http，以及转发 HTTP 状态的第三方 driver）共用这一套，
 * 保证同一个上游错误不管走哪条通道，得到的错误码与重试决定都一样。
 *   429 → RATE_LIMIT，可重试（未接单）
 *   401/403 → AUTH；其他 4xx → UPSTREAM_REJECTED（未接单、不重试）
 *   5xx / 3xx → 幂等或 rejectOn5xx 时可重试；否则结果不明（绝不重发）
 */
export function classifySubmitStatus(reply: DriverReply & { status: number }, ctx: Pick<DriverContext, "policy" | "redact">, retryAfterMs?: number, label = "HTTP"): SubmitResult {
  const s = reply.status;
  const detail = `${label} ${s}: ${ctx.redact(truncate(reply.text, 8192)).slice(0, 300)}`;
  const pol = ctx.policy;
  if (s === 429) return { kind: "rejected", retry: true, retryAfterMs, reply, error: taskError("RATE_LIMIT", detail, false, { httpStatus: s }) };
  if (s === 401 || s === 403) return { kind: "rejected", retry: false, reply, error: taskError("AUTH", detail, false, { httpStatus: s }) };
  if (s >= 400 && s < 500) return { kind: "rejected", retry: false, reply, error: taskError("UPSTREAM_REJECTED", detail, false, { httpStatus: s }) };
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
export function classifyPollStatus(reply: DriverReply & { status: number }, ctx: Pick<DriverContext, "redact">, retryAfterMs?: number, label = "Poll got HTTP"): PollResult {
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

export const DEFAULT_POLL_TIMING: PollTiming = { intervalMs: 2000, backoff: 1.5, maxIntervalMs: 15_000 };

/** 执行器持有的 driver 表 */
export type DriverRegistry = ReadonlyMap<string, Driver>;
