export type JsonSchema = Record<string, unknown>;
/** 对外可见的 6 种状态。`unknown` = 结果不明（请求可能已被上游接受），绝不自动重发。 */
export type TaskStatus = "pending" | "running" | "succeeded" | "failed" | "unknown" | "cancelled";
export declare const TERMINAL_STATUSES: ReadonlySet<TaskStatus>;
export declare const isTerminal: (s: TaskStatus) => boolean;
export type ErrorCode = "VALIDATION" | "CONFIG" | "AUTH" | "RATE_LIMIT" | "UPSTREAM_REJECTED" | "UPSTREAM_ERROR" | "REMOTE_TASK_FAILED" | "RESULT_INVALID" | "ARTIFACT_ERROR" | "NETWORK" | "TIMEOUT" | "OUTCOME_UNKNOWN";
/** 给调用方（人或 agent）的“下一步该做什么”建议。SDK 不据此改变任何自动行为，只是说明。 */
export type NextAction = "fix_input" | "retry" | "wait" | "ask_user" | "abort";
export interface TaskError {
    code: ErrorCode;
    message: string;
    /** 下一步建议；每个错误都有默认值，错误目录（errors）可以覆盖 */
    nextAction?: NextAction;
    /** 错误目录里匹配到的说明，给人和 agent 读 */
    hint?: string;
    /** 匹配到的错误目录条目 id */
    rule?: string;
    /** 调用方重新提交一个新任务是否有意义（SDK 自己不会再重试了） */
    retryable: boolean;
    /** 上游是否确认接单：true=已接，false=确定没接，"unknown"=不清楚 */
    acceptedByUpstream: boolean | "unknown";
    httpStatus?: number;
    details?: unknown;
}
/** 任务级非敏感路由/租户上下文（如 `{ tenantId, channelId, region }`）。随任务持久化，严禁放明文密钥。 */
export type TaskScope = Record<string, string>;
/** 对外的任务视图 */
export interface Task {
    id: string;
    capabilityId: string;
    /** 提交时选择的场景（能力定义了 scenarios 时必有） */
    scenario?: string;
    capabilityVersion: string;
    status: TaskStatus;
    /** 提交时附带的非敏感作用域（如租户/渠道引用） */
    scope?: TaskScope;
    /** 补全默认值、并合入场景 `fixed` 之后的最终入参（校验失败时为原始入参） */
    input: unknown;
    remoteId?: string;
    /** 0..1 */
    progress?: number;
    result?: unknown;
    error?: TaskError;
    /** 取消时远端是否确实收到并接受了取消 */
    remoteCancelled?: boolean;
    /** 若该任务曾是 `unknown` 并经人工/外部核对后被 resolve()，这里记录结论与审计信息 */
    resolution?: Resolution;
    /**
     * true = 提交请求已发出、正在等上游答复（同步模式下这段时间状态仍是 pending）。
     * 用来区分“还在排队”和“已经在等上游”。终态时为 false。
     */
    submitting: boolean;
    /** 有值 = status 仍是 running，但轮询已暂停，等待 resumeWaiting()。不落库，重启后重新判断 */
    waitingForCredentials?: CredentialWait;
    /** 第一次发出提交请求的时间；还在排队时没有 */
    startedAt?: number;
    createdAt: number;
    updatedAt: number;
    finishedAt?: number;
}
/** 远端任务仍在，本地因凭证问题暂停轮询（见 ExecutorOptions.onCredentialFailure） */
export interface CredentialWait {
    /** missing_secret：SecretProvider 没有提供；auth_rejected：上游以 401/403（AUTH）拒绝了轮询 */
    reason: "missing_secret" | "auth_rejected";
    /** 缺少的密钥名；auth_rejected 时没有 */
    secret?: string;
    /** 已脱敏的说明 */
    message: string;
}
/** Executor.resumeWaiting 的筛选条件；都不写表示全部。多个条件需同时满足 */
export interface ResumeWaitingFilter {
    taskIds?: string[];
    /** 作用域子集匹配 */
    scope?: TaskScope;
}
/** 对账结论（见 Executor.resolve） */
export interface Resolution {
    outcome: "succeeded" | "failed" | "track";
    note?: string;
    by?: string;
    at: number;
}
/**
 * 对 `unknown` 任务的核对结论。SDK 无法自己判断“上游到底执行没有”，只能由人或外部对账流程到上游核对后告知：
 *  - succeeded：确认已成功，并提供结果（按 output Schema 校验）
 *  - failed：确认上游**没有**执行（也没计费），可以安全地重新提交；必须写明依据
 *  - track：确认上游有这个任务（给出 remoteId），接上继续轮询（仅轮询模式的能力）
 */
export type ResolveInput = {
    outcome: "succeeded";
    result: unknown;
    note?: string;
    by?: string;
} | {
    outcome: "failed";
    note: string;
    by?: string;
} | {
    outcome: "track";
    remoteId: string;
    note?: string;
    by?: string;
};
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
    intervalMs?: number;
    backoff?: number;
    maxIntervalMs?: number;
}
export type PollMappedStatus = "running" | "succeeded" | "failed" | "unknown";
export interface CompletionDef {
    mode: "sync" | "poll";
    /** poll：从提交响应里取远端 id（JSONPath） */
    remoteId?: string;
    /** poll：从轮询响应里取状态并映射到统一状态 */
    status?: {
        path: string;
        map: Record<string, PollMappedStatus>;
        /** 遇到 map 里没有的值时的处理；缺省则判 RESULT_INVALID */
        default?: PollMappedStatus;
    };
    /** 结果提取路径，或字段映射；缺省取整个响应体 */
    result?: string | ResultMap;
    /** 远端失败时的错误信息路径 */
    error?: string;
    /** 进度路径，值需在 0..1 */
    progress?: string;
}
export interface Policy {
    submitTimeoutMs?: number;
    pollTimeoutMs?: number;
    cancelTimeoutMs?: number;
    deadlineMs?: number;
    /** 重复提交同一 taskId 是否安全。false 时结果不明一律标 unknown，不重发。 */
    idempotent?: boolean;
    /** 若提供，则把 taskId 放进该请求头作为幂等键 */
    idempotencyKeyHeader?: string;
    /** 上游保证 5xx 代表“未接单”（原子拒绝）时设为 true，非幂等接口也可重试 5xx */
    rejectOn5xx?: boolean;
    maxSubmitAttempts?: number;
    retryBaseMs?: number;
    retryMaxMs?: number;
    maxPollFailures?: number;
    /** 该能力的最大在途任务数 */
    concurrency?: number;
    /** 同一限流桶内两次 submit 远端提交之间的最小间隔（毫秒）；只节流 submit，不影响提交后的并发 poll */
    minSubmitIntervalMs?: number;
    /** 声明式提交限流桶键；共享同一上游频控窗口的多个能力填写相同键即可共用节流桶（缺省按 capabilityId 分桶） */
    submitRateLimitKey?: string;
}
export type ConfigValue = string | number | boolean;
/**
 * 内置检查（声明式，可序列化）。取代“要在 JSON Schema 里写算术/跨字段逻辑”的需求。
 * pixelArea：`宽x高` 字符串的总像素与宽高比范围；不是 `宽x高` 形式的值（如档位 "1K"）跳过，由 Schema 负责。
 */
export interface PixelAreaCheck {
    kind: "pixelArea";
    field: string;
    min?: number;
    max?: number;
    ratio?: [number, number];
}
/**
 * count：数组字段里满足 where 条件的元素个数在 [min, max] 内（含端点）。用于“content 数组 + role”形式的接口，
 * 例如“首尾帧场景必须恰好 1 张首帧、1 张尾帧”。where 按元素的顶层键比较：值相等，或值在给定列表里；不写 where 统计全部元素。
 * 字段缺失或不是数组时按 0 个计。
 */
export interface CountCheck {
    kind: "count";
    field: string;
    where?: Record<string, string | number | boolean | Array<string | number | boolean>>;
    min?: number;
    max?: number;
    /** 报错里对这类元素的称呼，如 "首帧图片" */
    label?: string;
}
export type CheckDef = PixelAreaCheck | CountCheck;
/**
 * 场景：能力的一种用法。不用 allOf/if/then 描述“什么情况下哪些字段被禁用”，
 * 而是给每种用法一份自己的扁平 Schema：没声明的字段就是不允许（严格模式），必填/枚举各用各的。
 * 场景 = 能力的共享 `input` + 这里的增量，由 SDK 在注册时合并，不依赖 JSON Schema 关键字。
 */
export interface ScenarioDef {
    /** 一句话说明这个场景做什么（给人和 agent 看） */
    summary?: string;
    /** 什么时候该用、什么时候不该用 */
    when?: string;
    input?: {
        /** 替换共享 required（不写则沿用共享 required 中仍存在的字段） */
        required?: string[];
        /** 逐键覆盖/新增共享 properties */
        properties?: Record<string, JsonSchema>;
    };
    /** 从共享字段里去掉这些 */
    omit?: string[];
    /**
     * 固定值：校验通过后由 SDK 合入最终入参，调用方不可传也不必传（例如 { layer_decomposition: true }）。
     * 不能与场景可见的入参字段重名。
     */
    fixed?: Record<string, unknown>;
    checks?: CheckDef[];
    /** 最小可用示例。注册时会按本场景完整校验，示例写错直接拒绝注册。 */
    example?: Record<string, unknown>;
    [ext: `x-${string}`]: unknown;
}
/**
 * 代码钩子（最后手段，**不可移植**）：只在 TS 里可用，不能序列化，agent 与其他语言实现都看不到它的逻辑。
 * 因此必须附 `description` 文字说明它在做什么。能用场景结构或内置检查表达的，不要用它。
 */
export interface ValidationHook {
    description: string;
    /** 返回问题列表（空/undefined = 通过）；抛异常按 CONFIG 失败 */
    run(input: any, ctx: {
        scenario?: string;
    }): string[] | void | Promise<string[] | void>;
}
/**
 * 能力声明的部署期配置（非密钥），用 `{{config.NAME}}` 引用。
 * 取值优先级：capabilityConfig[能力 id] > 全局 config > 这里的 default。
 * 值在每次发请求时从运行中的 executor 读取，不随任务快照；因此改 base URL 后重启即对在途任务生效。
 */
export interface ConfigDecl {
    type?: "string" | "number" | "boolean";
    default?: ConfigValue;
    /** 缺省：没有 default 则必填。置 false 表示可选（引用时需写 `?` 或接受缺失报错）。 */
    required?: boolean;
    description?: string;
    /** 仅 string：正则（整串匹配由作者自己写 ^$） */
    pattern?: string;
    enum?: ConfigValue[];
}
/** 错误目录的匹配条件：写了的条件需要全部满足（AND） */
export interface ErrorMatch {
    /** 上游 HTTP 状态码（单个或列表） */
    status?: number | number[];
    /** 响应体文本包含（不区分大小写） */
    contains?: string;
    /** 响应体文本匹配的正则 */
    regex?: string;
    /** 响应体 JSON 里某个确定路径的值等于 */
    json?: {
        path: string;
        equals: string | number | boolean;
    };
}
/**
 * 错误目录条目：把上游的错误翻译成给人/agent 的说明。**只注释，不改行为**：
 * 不改变错误 code、状态、重试与幂等逻辑（这些由 SDK 和 policy 守住）。
 * 对 OUTCOME_UNKNOWN（结果不明）只允许加 hint，不能把 nextAction 改成 retry，也不能标 retryable（避免重复计费）。
 */
export interface ErrorRule {
    id?: string;
    match: ErrorMatch;
    /** 只对这些场景生效（缺省 = 全部） */
    scenarios?: string[];
    hint: string;
    nextAction?: NextAction;
    /** 调用方重新提交一个新任务是否有意义（建议性） */
    retryable?: boolean;
    [ext: `x-${string}`]: unknown;
}
/** 谁来保证这条规则：sdk = 本 SDK 在提交时校验；gateway/upstream = 只有网关/上游才会拦（可能计费）；none = 仅说明 */
export type EnforcedBy = "sdk" | "gateway" | "upstream" | "none";
export interface RuleDef {
    /** 一句自然语言规则（给人和 agent 读） */
    text: string;
    /** 涉及的入参字段；必须是某个场景里真实存在的字段（改名时会被静态检查抓到） */
    fields?: string[];
    scenarios?: string[];
    enforcedBy?: EnforcedBy;
    /** 最近一次验证日期 YYYY-MM-DD */
    verified?: string;
    /** 证据：仓库内相对路径（测试、固件）或 http(s) 链接 */
    evidence?: string[];
    [ext: `x-${string}`]: unknown;
}
export type Rule = string | RuleDef;
export interface Verified {
    date: string;
    evidence?: string[];
    notes?: string;
}
export type CapabilityStatus = "stable" | "experimental" | "deprecated";
/** 结果映射：键为结果里的字段名，值为响应体里的确定路径，或 { const } 常量 */
export type ResultMap = Record<string, string | {
    const: unknown;
}>;
/**
 * 结果整形钩子（最后手段，**不可移植**）：开发者自己决定任务结果里要什么字段、怎么算（比如自定义计费）。
 * 拿到“已按 completion.result 提取/映射的结果”和原始响应体，返回最终结果。必须附文字说明。
 */
export interface ResultHook {
    description: string;
    run(result: any, ctx: {
        body: any;
        input: any;
        scenario?: string;
        taskId: string;
    }): unknown | Promise<unknown>;
}
/** 密钥声明。值永远不在定义里，只在发请求时从 SecretProvider 取。 */
export interface SecretDecl {
    /** 给人看的说明：是什么密钥、去哪里拿。缺失时的报错会带上它 */
    description?: string;
    /** 缺省 true。false 表示可选（引用时写 `{{secret.X?}}`） */
    required?: boolean;
}
/** 官方 http driver 的执行定义 */
export interface HttpExecutionDef {
    /** 缺省 "http" */
    driver?: "http";
    submit: HttpRequestDef;
    poll?: PollDef;
    cancel?: HttpRequestDef;
}
/** 第三方 driver（名字必须以 x- 开头）：字段由该 driver 自己定义并校验 */
export interface CustomExecutionDef {
    driver: string;
    [key: string]: unknown;
}
export type ExecutionDef = HttpExecutionDef | CustomExecutionDef;
export interface CapabilityDef {
    /** 元 Schema 地址，给编辑器补全/校验用；SDK 忽略其值 */
    $schema?: string;
    /** 定义格式版本，目前只有 1 */
    schemaVersion?: 1;
    id: string;
    version?: string;
    status?: CapabilityStatus;
    tags?: string[];
    description?: string;
    /** 文字规则（带 enforcedBy 与证据）。字符串是最简写法。 */
    rules?: Rule[];
    /** 错误目录（见 ErrorRule） */
    errors?: ErrorRule[];
    /** 验证状态与证据 */
    verified?: Verified;
    /** `x-` 开头的键由开发者自由使用（如 x-billing），SDK 原样保留、不解释，说明卡里透出 */
    [ext: `x-${string}`]: unknown;
    /** 部署期配置声明（如 base URL）。密钥请用 `{{secret.NAME}}`，不要放这里。 */
    config?: Record<string, ConfigDecl>;
    /**
     * 根必须是 type: object。未声明 additionalProperties 的对象一律按 false 处理（严格拒绝未知字段）。
     * 定义了 `scenarios` 时，这里是各场景**共享**的字段，场景在此基础上增量覆盖。
     */
    input: JsonSchema;
    /** 场景（见 ScenarioDef）。定义后调用必须写成 `能力id#场景名`。 */
    scenarios?: Record<string, ScenarioDef>;
    /** 代码钩子（最后手段，不可移植，不进快照/JSON） */
    hooks?: {
        validate?: ValidationHook;
        result?: ResultHook;
    };
    output?: JsonSchema;
    /**
     * 意图映射：字段名 → 取值 → 要补充的入参片段。
     * 例：{ tier: { best: { quality: "high" } } }
     * 只补充调用方/部署层没给的字段。
     */
    intentMap?: Record<string, Record<string, Record<string, unknown>>>;
    /**
     * 执行方式（权威写法）。`driver` 指名执行方式：内置只有 http；其他执行方式（命名为 x-…）由独立的包提供，经 ExecutorOptions.drivers 注册。
     * 与 `http` 二选一。
     */
    execution?: ExecutionDef;
    /** `execution`（driver 为 http）的简写，二选一。 */
    http?: Omit<HttpExecutionDef, "driver">;
    /** 声明用到的密钥（与 `config` 对称）：用 `{{secret.NAME}}` 引用的密钥必须先在这里声明。 */
    secrets?: Record<string, SecretDecl>;
    completion: CompletionDef;
    policy?: Policy;
}
export interface SubmitOptions {
    /** 同一能力下相同的 clientRequestId 重复提交，返回已有任务 */
    clientRequestId?: string;
    /** 非敏感路由/租户引用（如 `{ tenantId, channelId }`），随任务落库，重启恢复或无状态轮询时保留；严禁放明文密钥 */
    scope?: TaskScope;
}
/** 存储层完整记录（含内部字段） */
export interface TaskRecord {
    id: string;
    capabilityId: string;
    scenario?: string;
    capabilityVersion: string;
    /** 提交时的能力定义快照：之后改 Schema 不影响在途任务 */
    capabilitySnapshot: CapabilityDef;
    status: TaskStatus;
    /** true = 正在发送提交请求；崩溃恢复时据此判断“是否可能已发出” */
    submitting: boolean;
    /** 提交时附带的非敏感作用域（如租户/渠道引用） */
    scope?: TaskScope;
    input: unknown;
    clientRequestId?: string;
    remoteId?: string;
    progress?: number;
    result?: unknown;
    error?: TaskError;
    remoteCancelled?: boolean;
    resolution?: Resolution;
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
    scenario?: string;
    /** 作用域子集匹配：过滤出 `rec.scope` 包含该对象全部键值对的任务 */
    scope?: TaskScope;
    limit?: number;
    cursor?: string;
}
export interface StoreUpdateOptions {
    onlyIfStatusIn?: TaskStatus[];
    /** 原子检查当前 submitting 标志，防止多实例并发重复提交 */
    onlyIfSubmitting?: boolean;
    /** 原子检查当前 `nextPollAt === undefined || nextPollAt <= ts`，防止多实例并发重复轮询 */
    onlyIfNextPollAtLte?: number;
}
/**
 * 任务存储。内置 MemoryStore / SqliteStore / PgStore；自己实现时用 `@miragari/async-exec/testing` 的
 * `runStoreConformance()` 验证，下面每一条都有对应用例。
 *
 * **默认单实例（worker 模式）**：一个存储同一时间只能由一个 worker 执行器使用。执行器启动时会接管存储里所有未完成的任务（崩溃恢复），
 * 两个 worker 执行器共用一个存储会重复轮询、甚至把对方正在提交的任务判成 unknown。持久化的实现在默认 `exclusive: true` 下打开即独占
 * （SqliteStore：锁文件；PgStore：advisory lock），被占用时抛 `StoreInUseError`。
 * 在 `stateless` 多实例无状态模式下，可显式关闭独占锁，并通过 `update()` 的原子 CAS 条件协调并发步进。
 *
 * 契约：
 * - 读出的记录是**副本**：调用方改它不影响存储；`insert` 之后再改传入的对象也不影响存储。
 * - 值为 `undefined` 的字段不出现在读出的记录里；JSON 字段（input / result / error / …）原样往返。
 */
export interface Store {
    /**
     * 插入新任务。`id` 重复时抛错；（capabilityId, scenario ?? "", clientRequestId）在 clientRequestId 存在时**唯一**，
     * 冲突时必须抛 `ClientRequestConflictError`。检查与写入必须是原子的（并发插入只能成功一个）。
     */
    insert(rec: TaskRecord): MaybePromise<void>;
    get(id: string): MaybePromise<TaskRecord | undefined>;
    /**
     * 条件更新，必须是原子的（比较条件与写入不可被打断）：opts 任一条件不满足（含任务不存在）时返回 undefined，且不写入；
     * 成功返回更新后的完整记录。patch 里值为 `undefined` 的字段表示**清空**该字段；patch 里没有的字段不变。
     */
    update(id: string, patch: Partial<Omit<TaskRecord, "id">>, opts?: StoreUpdateOptions): MaybePromise<TaskRecord | undefined>;
    /** 按去重键查找；scenario 缺省与空串等价 */
    findByClientRequestId(capabilityId: string, key: string, scenario?: string): MaybePromise<TaskRecord | undefined>;
    /**
     * 按 createdAt 降序、同时间按 id 降序分页。limit 缺省 50、限制在 1–500。nextCursor 只在还有下一页时给出；
     * 游标格式由实现决定，但无法解析时必须抛错。翻页不重不漏（即使 createdAt 相同）。
     */
    list(filter: ListFilter): MaybePromise<{
        items: TaskRecord[];
        nextCursor?: string;
    }>;
    /** 按状态取全部（崩溃恢复用），按 createdAt 升序、同时间按 id 升序 */
    listByStatuses(statuses: TaskStatus[]): MaybePromise<TaskRecord[]>;
    /**
     * 可选优化：按到期时间查询待轮询的 `running` 任务（`nextPollAt === undefined || nextPollAt <= now`），
     * 按 `nextPollAt ?? 0` 升序、同时间按 `createdAt` / `id` 升序。未实现时执行器回落到 `listByStatuses(["running"])`。
     */
    listDue?(now: number, limit?: number): MaybePromise<TaskRecord[]>;
    /**
     * 过期清理：删除 finishedAt 早于 ts 的任务，返回删除数。没有 finishedAt 的任务不删；
     * **status 为 unknown 的任务不删**——它们在 resolve() 给出结论之前是对账依据（resolve 会把 finishedAt 更新为对账时间）。
     */
    deleteFinishedBefore(ts: number): MaybePromise<number>;
    /** 释放资源与独占；重复调用无害 */
    close(): MaybePromise<void>;
}
/** 动态解析密钥或部署期配置时的上下文 */
export interface ResolveContext {
    /** verifySecrets() 启动预检时无具体任务，此时为空 */
    taskId?: string;
    capabilityId: string;
    scenario?: string;
    scope?: TaskScope;
    phase?: "submit" | "poll" | "cancel" | "artifact";
}
export type SecretProvider = (name: string, ctx?: ResolveContext) => MaybePromise<string | undefined>;
export type ConfigProvider = (name: string, ctx: ResolveContext) => MaybePromise<ConfigValue | undefined>;
export interface ArtifactHookContext {
    taskId: string;
    capabilityId: string;
    scenario?: string;
    /** 提交时附带的非敏感作用域（可用于按租户路径归档产物） */
    scope?: TaskScope;
    /** 目标能力使用的执行驱动名（如 "http" / "x-mivo" / "x-workflow"） */
    driver: string;
    /** 按能力声明解析出的部署期配置快照（不含密钥） */
    config: Readonly<Record<string, ConfigValue>>;
    /** 当前提交/轮询阶段的取消信号（如有） */
    signal?: AbortSignal;
}
export interface ArtifactHooks {
    /** 提交前把入参里的素材引用解析成上游可用的形式。不改写落库的 input。 */
    resolveInput?(input: any, ctx: ArtifactHookContext): MaybePromise<any>;
    /** 提取结果后、校验 output 前，把结果里的素材归档/转存。 */
    materializeOutput?(result: any, ctx: ArtifactHookContext): MaybePromise<any>;
}
/** `ExecutorHooks.beforeSubmit` 上下文 */
export interface BeforeSubmitContext {
    address: string;
    capabilityId: string;
    scenario?: string;
    input: unknown;
    scope?: TaskScope;
    clientRequestId?: string;
    /** true 表示来自 submitNow()，false 表示来自 submit() */
    immediate: boolean;
}
/** `ExecutorHooks.beforeSubmit` 返回决策 */
export type BeforeSubmitDecision = {
    /** 合并写入任务 `scope` 并持久化（如动态选定并锁定上游 `channelId`，保证 submit/poll/cancel 粘性路由） */
    scopePatch?: TaskScope;
    /** 覆盖或微调入参（校验与落库前生效） */
    input?: unknown;
} | {
    /** 显式拒绝本次提交：不落库、不调用上游，抛出 `SubmitRejectedError` */
    reject: {
        code: ErrorCode | (string & {});
        message: string;
        httpStatus?: number;
        retryAfterMs?: number;
        details?: unknown;
    };
};
/** `ExecutorHooks.onAttemptResult` 上下文（每次 submit / poll 远端尝试结束后触发） */
export interface AttemptResultContext {
    phase: "submit" | "poll";
    taskId: string;
    capabilityId: string;
    scenario?: string;
    scope?: TaskScope;
    attempt: number;
    durationMs: number;
    outcome: "accepted" | "reply" | "rejected" | "transient" | "ambiguous" | "fatal" | "aborted";
    httpStatus?: number;
    error?: TaskError;
    retryAfterMs?: number;
}
/** `ExecutorHooks.afterTerminal` 上下文（任务原子进入终态或 resolve 结单后触发一次） */
export interface AfterTerminalContext {
    task: Task;
    reason: "finish" | "cancel" | "resolve" | "validation_failed";
}
/** 可组合的任务生命周期插件钩子（限流、渠道选择、计费结算、渠道熔断、Webhook、可观测指标） */
export interface ExecutorHooks {
    beforeSubmit?(ctx: BeforeSubmitContext): MaybePromise<BeforeSubmitDecision | void>;
    onAttemptResult?(ctx: AttemptResultContext): MaybePromise<void>;
    afterTerminal?(ctx: AfterTerminalContext): MaybePromise<void>;
}
export interface LogEvent {
    level: "debug" | "info" | "warn" | "error";
    msg: string;
    taskId?: string;
    [k: string]: unknown;
}
export type Logger = (e: LogEvent) => void;
/** 给人和 agent 读的能力说明卡：`inputSchema` 就是校验用的那份（场景下已合并为扁平 Schema，无条件关键字）。 */
export interface CapabilityCard {
    id: string;
    /** 调用地址：`id` 或 `id#场景` */
    address: string;
    scenario?: string;
    version: string;
    description?: string;
    summary?: string;
    when?: string;
    inputSchema: JsonSchema;
    /** 场景固定值（SDK 自动合入，调用方无需传） */
    fixed: Record<string, unknown>;
    checks: CheckDef[];
    example?: Record<string, unknown>;
    outputSchema?: JsonSchema;
    status?: CapabilityStatus;
    tags: string[];
    /** 适用于本场景的规则（字符串写法已规范成对象，缺省 enforcedBy 为 none） */
    rules: RuleDef[];
    /** 适用于本场景的错误目录 */
    errors: ErrorRule[];
    verified?: Verified;
    /** 能力级与场景级的 `x-` 自定义字段（场景级覆盖能力级同名键），SDK 不解释 */
    extensions: Record<string, unknown>;
    /** 是否依赖不可移植的代码钩子 */
    portable: boolean;
}
