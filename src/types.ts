export type JsonSchema = Record<string, unknown>;

/** 对外可见的 6 种状态。`unknown` = 结果不明（请求可能已被上游接受），绝不自动重发。 */
export type TaskStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "unknown"
  | "cancelled";

export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
]);

export const isTerminal = (s: TaskStatus): boolean => TERMINAL_STATUSES.has(s);

export type ErrorCode =
  | "VALIDATION" // 入参不符合 Schema
  | "CONFIG" // 能力定义/模板有问题
  | "AUTH"
  | "RATE_LIMIT"
  | "UPSTREAM_REJECTED" // 4xx
  | "UPSTREAM_ERROR" // 5xx / 轮询持续失败
  | "REMOTE_TASK_FAILED" // 上游任务自己报告失败
  | "RESULT_INVALID" // 响应/结果不符合预期
  | "ARTIFACT_ERROR"
  | "NETWORK"
  | "TIMEOUT"
  | "OUTCOME_UNKNOWN";

export interface TaskError {
  code: ErrorCode;
  message: string;
  /** 调用方重新提交一个新任务是否有意义（SDK 自己不会再重试了） */
  retryable: boolean;
  /** 上游是否确认接单：true=已接，false=确定没接，"unknown"=不清楚 */
  acceptedByUpstream: boolean | "unknown";
  httpStatus?: number;
  details?: unknown;
}

/** 对外的任务视图 */
export interface Task {
  id: string;
  capabilityId: string;
  capabilityVersion: string;
  status: TaskStatus;
  /** 补全默认值之后的最终入参（校验失败时为原始入参） */
  input: unknown;
  remoteId?: string;
  /** 0..1 */
  progress?: number;
  result?: unknown;
  error?: TaskError;
  /** 取消时远端是否确实收到并接受了取消 */
  remoteCancelled?: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

// ───────────────────────── 能力定义（Schema） ─────────────────────────

export interface HttpRequestDef {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** 必须渲染成绝对 http(s) URL。插值会自动 URL 编码；整串 `{{x}}` 则原样使用。 */
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
  /** 对象/数组按 JSON 发送；字符串原样发送。 */
  body?: unknown;
}

export interface PollDef extends HttpRequestDef {
  intervalMs?: number; // 默认 2000
  backoff?: number; // 默认 1.5
  maxIntervalMs?: number; // 默认 15000
}

export interface CompletionDef {
  mode: "sync" | "poll";
  /** poll：从提交响应里取远端 id（JSONPath） */
  remoteId?: string;
  /** poll：从轮询响应里取状态并映射到统一状态 */
  status?: {
    path: string;
    map: Record<string, "running" | "succeeded" | "failed">;
    /** 遇到 map 里没有的值时的处理；缺省则判 RESULT_INVALID */
    default?: "running" | "succeeded" | "failed";
  };
  /** 结果提取路径；缺省取整个响应体 */
  result?: string;
  /** 远端失败时的错误信息路径 */
  error?: string;
  /** 进度路径，值需在 0..1 */
  progress?: string;
}

export interface Policy {
  submitTimeoutMs?: number; // 默认 60000
  pollTimeoutMs?: number; // 默认 30000
  cancelTimeoutMs?: number; // 默认 15000
  deadlineMs?: number; // 默认 600000（从开始提交起算）
  /** 重复提交同一 taskId 是否安全。false 时结果不明一律标 unknown，不重发。 */
  idempotent?: boolean;
  /** 若提供，则把 taskId 放进该请求头作为幂等键 */
  idempotencyKeyHeader?: string;
  /** 上游保证 5xx 代表“未接单”（原子拒绝）时设为 true，非幂等接口也可重试 5xx */
  rejectOn5xx?: boolean;
  maxSubmitAttempts?: number; // 默认 3
  retryBaseMs?: number; // 默认 500
  retryMaxMs?: number; // 默认 10000
  maxPollFailures?: number; // 连续轮询失败上限，默认 10
  /** 该能力的最大在途任务数 */
  concurrency?: number;
}

export type ConfigValue = string | number | boolean;

/**
 * 能力声明的部署期配置（非密钥），用 `{{config.NAME}}` 引用。
 * 取值优先级：capabilityConfig[能力 id] > 全局 config > 这里的 default。
 * 值在每次发请求时从运行中的 executor 读取，不随任务快照；因此改 base URL 后重启即对在途任务生效。
 */
export interface ConfigDecl {
  type?: "string" | "number" | "boolean"; // 默认 string
  default?: ConfigValue;
  /** 缺省：没有 default 则必填。置 false 表示可选（引用时需写 `?` 或接受缺失报错）。 */
  required?: boolean;
  description?: string;
  /** 仅 string：正则（整串匹配由作者自己写 ^$） */
  pattern?: string;
  enum?: ConfigValue[];
}

export interface CapabilityDef {
  id: string;
  version?: string; // 默认 "1"
  description?: string;
  /** 部署期配置声明（如 base URL）。密钥请用 `{{secret.NAME}}`，不要放这里。 */
  config?: Record<string, ConfigDecl>;
  /** 根必须是 type: object。未声明 additionalProperties 的对象一律按 false 处理（严格拒绝未知字段）。 */
  input: JsonSchema;
  output?: JsonSchema;
  /**
   * 意图映射：字段名 → 取值 → 要补充的入参片段。
   * 例：{ tier: { best: { quality: "high" } } }
   * 只补充调用方/部署层没给的字段。
   */
  intentMap?: Record<string, Record<string, Record<string, unknown>>>;
  http: {
    submit: HttpRequestDef;
    poll?: PollDef;
    cancel?: HttpRequestDef;
  };
  completion: CompletionDef;
  policy?: Policy;
}

export interface SubmitOptions {
  /** 同一能力下相同的 clientRequestId 重复提交，返回已有任务 */
  clientRequestId?: string;
}

// ───────────────────────── 存储层 ─────────────────────────

/** 存储层完整记录（含内部字段） */
export interface TaskRecord {
  id: string;
  capabilityId: string;
  capabilityVersion: string;
  /** 提交时的能力定义快照：之后改 Schema 不影响在途任务 */
  capabilitySnapshot: CapabilityDef;
  status: TaskStatus;
  /** true = 正在发送提交请求；崩溃恢复时据此判断“是否可能已发出” */
  submitting: boolean;
  input: unknown;
  clientRequestId?: string;
  remoteId?: string;
  progress?: number;
  result?: unknown;
  error?: TaskError;
  remoteCancelled?: boolean;
  /** 最近一次上游响应（已脱敏、已截断），用于排查 */
  debug?: unknown;
  submitAttempts: number;
  pollCount: number;
  pollFailures: number;
  nextPollAt?: number;
  deadlineAt?: number;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
  finishedAt?: number;
}

export type MaybePromise<T> = T | Promise<T>;

export interface ListFilter {
  status?: TaskStatus | TaskStatus[];
  capabilityId?: string;
  limit?: number; // 默认 50，最大 500
  cursor?: string;
}

export interface Store {
  insert(rec: TaskRecord): MaybePromise<void>;
  get(id: string): MaybePromise<TaskRecord | undefined>;
  /**
   * 条件更新。onlyIfStatusIn 不满足（含任务不存在）时返回 undefined，且不写入。
   * 成功返回更新后的完整记录。
   */
  update(
    id: string,
    patch: Partial<Omit<TaskRecord, "id">>,
    opts?: { onlyIfStatusIn?: TaskStatus[] },
  ): MaybePromise<TaskRecord | undefined>;
  findByClientRequestId(capabilityId: string, key: string): MaybePromise<TaskRecord | undefined>;
  list(filter: ListFilter): MaybePromise<{ items: TaskRecord[]; nextCursor?: string }>;
  /** 按状态取全部（崩溃恢复用），按 createdAt 升序 */
  listByStatuses(statuses: TaskStatus[]): MaybePromise<TaskRecord[]>;
  deleteFinishedBefore(ts: number): MaybePromise<number>;
  close(): MaybePromise<void>;
}

// ───────────────────────── 钩子 / 注入 ─────────────────────────

export type SecretProvider = (name: string) => MaybePromise<string | undefined>;

export interface ArtifactHooks {
  /** 提交前把入参里的素材引用解析成上游可用的形式。不改写落库的 input。 */
  resolveInput?(input: any, ctx: { taskId: string; capabilityId: string }): MaybePromise<any>;
  /** 提取结果后、校验 output 前，把结果里的素材归档/转存。 */
  materializeOutput?(result: any, ctx: { taskId: string; capabilityId: string }): MaybePromise<any>;
}

export interface LogEvent {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  taskId?: string;
  [k: string]: unknown;
}
export type Logger = (e: LogEvent) => void;
