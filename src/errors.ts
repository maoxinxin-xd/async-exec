export class CapabilityError extends Error {
  constructor(message: string, public readonly problems: string[] = []) {
    super(problems.length ? `${message}:\n  - ${problems.join("\n  - ")}` : message);
    this.name = "CapabilityError";
  }
}

export class CapabilityNotFoundError extends Error {
  constructor(id: string) {
    super(`Capability "${id}" is not registered`);
    this.name = "CapabilityNotFoundError";
  }
}

/** 地址写错：能力有场景却没写 `#场景`、场景不存在、或给没有场景的能力写了 `#场景`。是调用方式的错误，不是入参校验失败，直接抛。 */
export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioError";
  }
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export class SecretNotFoundError extends Error {
  /** 缺少的密钥名（不含值） */
  readonly secretName: string;
  constructor(name: string, description?: string) {
    super(`Secret "${name}" is not available${description ? ` (${description})` : ""}; provide it through the SecretProvider`);
    this.name = "SecretNotFoundError";
    this.secretName = name;
  }
}

/** 模板语法错误（注册时由静态检查抛出；运行时遇到则按 CONFIG 处理） */
export class TemplateSyntaxError extends TemplateError {
  constructor(message: string) {
    super(message);
    this.name = "TemplateSyntaxError";
  }
}

/** 对账（resolve）的调用有误：任务不存在、不是 unknown、参数不合法、结果不符合 output Schema 等 */
export class ResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResolveError";
  }
}

/**
 * Store 契约：`insert` 遇到（能力 id, 场景, clientRequestId）已存在时**必须**抛出它（而不是普通错误），
 * 执行器据此把并发的重复提交收敛到同一个任务。
 */
export class ClientRequestConflictError extends Error {
  constructor(
    public readonly capabilityId: string,
    public readonly clientRequestId: string,
    public readonly scenario?: string,
  ) {
    super(`A task with clientRequestId "${clientRequestId}" already exists for ${capabilityId}${scenario ? `#${scenario}` : ""}`);
    this.name = "ClientRequestConflictError";
  }
}

/**
 * 存储已被另一个执行器占用。async-exec **只支持单实例**：一个存储（一个库 / 一张表）同一时间只能由一个执行器使用，
 * 无论它们在同一进程还是不同进程、不同机器。
 */
export class StoreInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreInUseError";
  }
}

/**
 * 由 `ExecutorHooks.beforeSubmit` 显式拒绝本次提交（如租户限流、渠道全满、余额不足、策略拦截）。
 * 此时任务未落库、未调用上游、零扣费。
 */
export class SubmitRejectedError extends Error {
  public readonly code: string;
  public readonly httpStatus?: number;
  public readonly retryAfterMs?: number;
  public readonly details?: unknown;

  constructor(opts: {
    code: string;
    message: string;
    httpStatus?: number;
    retryAfterMs?: number;
    details?: unknown;
  }) {
    super(opts.message);
    this.name = "SubmitRejectedError";
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.retryAfterMs = opts.retryAfterMs;
    this.details = opts.details;
  }
}
