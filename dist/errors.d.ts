export declare class CapabilityError extends Error {
    readonly problems: string[];
    constructor(message: string, problems?: string[]);
}
export declare class CapabilityNotFoundError extends Error {
    constructor(id: string);
}
/** 地址写错：能力有场景却没写 `#场景`、场景不存在、或给没有场景的能力写了 `#场景`。是调用方式的错误，不是入参校验失败，直接抛。 */
export declare class ScenarioError extends Error {
    constructor(message: string);
}
export declare class TemplateError extends Error {
    constructor(message: string);
}
export declare class SecretNotFoundError extends Error {
    /** 缺少的密钥名（不含值） */
    readonly secretName: string;
    constructor(name: string, description?: string);
}
/** 模板语法错误（注册时由静态检查抛出；运行时遇到则按 CONFIG 处理） */
export declare class TemplateSyntaxError extends TemplateError {
    constructor(message: string);
}
/** 对账（resolve）的调用有误：任务不存在、不是 unknown、参数不合法、结果不符合 output Schema 等 */
export declare class ResolveError extends Error {
    constructor(message: string);
}
/**
 * Store 契约：`insert` 遇到（能力 id, 场景, clientRequestId）已存在时**必须**抛出它（而不是普通错误），
 * 执行器据此把并发的重复提交收敛到同一个任务。
 */
export declare class ClientRequestConflictError extends Error {
    readonly capabilityId: string;
    readonly clientRequestId: string;
    readonly scenario?: string | undefined;
    constructor(capabilityId: string, clientRequestId: string, scenario?: string | undefined);
}
/**
 * 存储已被另一个执行器占用。async-exec **只支持单实例**：一个存储（一个库 / 一张表）同一时间只能由一个执行器使用，
 * 无论它们在同一进程还是不同进程、不同机器。
 */
export declare class StoreInUseError extends Error {
    constructor(message: string);
}
/**
 * 由 `ExecutorHooks.beforeSubmit` 显式拒绝本次提交（如租户限流、渠道全满、余额不足、策略拦截）。
 * 此时任务未落库、未调用上游、零扣费。
 */
export declare class SubmitRejectedError extends Error {
    readonly code: string;
    readonly httpStatus?: number;
    readonly retryAfterMs?: number;
    readonly details?: unknown;
    constructor(opts: {
        code: string;
        message: string;
        httpStatus?: number;
        retryAfterMs?: number;
        details?: unknown;
    });
}
