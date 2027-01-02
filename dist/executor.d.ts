import { Emitter } from "./emitter.js";
import type { CapabilityReport } from "./analyze.js";
import { type Driver } from "./driver.js";
import type { HttpFetchResolver, HttpRequestTransformer, HttpResponseTransformer, UrlValidator } from "./drivers/http.js";
import { type ArtifactHooks, type CapabilityCard, type CapabilityDef, type ConfigProvider, type ConfigValue, type ExecutorHooks, type ListFilter, type Logger, type ResumeWaitingFilter, type SecretProvider, type Store, type SubmitOptions, type Task, type TaskRecord, type TaskScope, type ResolveInput } from "./types.js";
/**
 * 执行器运行模式：
 * - `worker`（默认）：单实例后台执行模式，启动时独占 Store、做崩溃恢复并用内存定时器自动排队/轮询。
 * - `stateless`：无状态多实例模式（适用于 Serverless / 多 Pod 网关），不独占 Store、不启内存定时器，
 *   通过 `submitNow()` / `pollOnce()` / `sweepDueTasks()` 配合存储层原子 CAS 步进。
 */
export type ExecutorMode = "worker" | "stateless";
export interface PollOnceOptions {
    /** 忽略 nextPollAt 节流立即向远端查询一次（默认 false） */
    force?: boolean;
    /** 原子认领租约时长（毫秒），防止多实例并发重复查询同一任务 */
    leaseMs?: number;
}
export interface SweepDueTasksOptions {
    /** 单次最多巡检的到期 running 任务数（默认 50，范围 1–500） */
    limit?: number;
    /** 传给 pollOnce 的原子租约时长（毫秒） */
    leaseMs?: number;
    /** 是否顺带清理已过保留期的终态任务（默认 false） */
    runRetention?: boolean;
}
export interface SweepDueTasksResult {
    checked: number;
    polled: number;
    finished: Task[];
    markedUnknown: Task[];
    deleted: number;
}
export interface ExecutorOptions {
    store: Store;
    /** 运行模式：默认 `"worker"`；多实例无状态后端（如 CloudRun / Serverless）使用 `"stateless"` */
    mode?: ExecutorMode;
    /** 密钥提供者；密钥只在发请求时取用，不落库；接收 `(name, ctx?)` 支持按任务 scope 动态取密钥 */
    secrets?: SecretProvider;
    /**
     * 轮询时缺密钥（SecretProvider 返回 undefined），或上游以 401/403 拒绝时怎么办：
     * - `fail`（默认）：任务以 failed 结束；
     * - `wait`（仅 worker 模式）：任务保持 running，停止轮询并让出并发槽位，`task.waitingForCredentials` 说明原因；
     *   补齐凭证后调用 `resumeWaiting()`，沿用原 taskId 继续。暂停和执行器未运行的时间不计入 deadline。
     * 只影响轮询。提交阶段缺密钥仍直接失败（请求没有发出）。
     */
    onCredentialFailure?: "fail" | "wait";
    /** 动态部署期配置提供者（按任务 scope / capabilityId 实时返回如 BASE_URL），优先级最高：configProvider > capabilityConfig > config > Schema default */
    configProvider?: ConfigProvider;
    fetch?: typeof fetch;
    /** 按请求上下文动态选择 fetch（优先于静态 fetch，可用于按渠道切换香港代理 ProxyAgent 或连接池） */
    resolveFetch?: HttpFetchResolver;
    /** 出站 HTTP URL 安全校验钩子（透传给内置 httpDriver，可用于防 SSRF；在 transformRequest 之后执行） */
    validateUrl?: UrlValidator;
    /** 出站 HTTP 请求改写钩子（透传给内置 httpDriver，可用于模型 ID 映射、Auth 方式转换、动态签名等） */
    transformRequest?: HttpRequestTransformer;
    /** 上游 HTTP 响应改写钩子（透传给内置 httpDriver，可用于剥离自定义信封或归一化非标准响应） */
    transformResponse?: HttpResponseTransformer;
    /** 任务级生命周期插件钩子（单个或按顺序执行的链）：beforeSubmit / onAttemptResult / afterTerminal */
    hooks?: ExecutorHooks | ExecutorHooks[];
    /**
     * 部署层默认值（键为能力 id，或 `id#场景` 仅对该场景生效，后者优先）：优先级低于调用方、高于 intentMap 与 Schema default。
     * 只补该场景可见的字段，其余静默忽略（不会因此破坏其他场景）。
     */
    defaults?: Record<string, Record<string, unknown>>;
    /**
     * 部署期配置（非密钥），供 `{{config.NAME}}` 引用，如 base URL。值可以是字符串（例如来自环境变量），
     * 会按能力里的声明转成 number/boolean。优先级：configProvider > capabilityConfig > config > 能力声明的 default。
     * 每次发请求时读取，不随任务快照。
     */
    config?: Record<string, ConfigValue>;
    /** 按能力 id 覆盖的配置 */
    capabilityConfig?: Record<string, Record<string, ConfigValue>>;
    /**
     * 素材/文件转换插件（单个或按顺序执行的插件链）：
     * - resolveInput：提交前将输入引用实时转换为上游可用形式（不污染落库快照）
     * - materializeOutput：结果提取后、校验前将产物归档/规范化
     */
    artifacts?: ArtifactHooks | ArtifactHooks[];
    /**
     * 额外的执行方式（driver）。内置只有 http；其他 driver 必须以 x- 命名；与内置同名会替换内置实现（例如测试注入）。
     * 能力定义里 `execution.driver` 指名使用哪一个。
     */
    drivers?: Driver[];
    /** 全局最大在途任务数，默认 32（worker 模式） */
    maxConcurrency?: number;
    /**
     * 并发槽位分组键（worker 模式）。默认按 `capabilityId` 分组；
     * 可自定义为 `${capabilityId}:${scope?.channelId ?? "default"}` 以隔离平台渠道池与用户 BYOK 渠道。
     */
    concurrencyKey?: (ctx: {
        capabilityId: string;
        scenario?: string;
        scope?: TaskScope;
    }) => string;
    /**
     * 提交限流桶分组键（配合 `Policy.minSubmitIntervalMs` 使用）。
     * 缺省优先采用能力声明的 `policy.submitRateLimitKey`，其次按 `capabilityId` 分桶；
     * 可自定义为 `${policyKey ?? driver}:${scope?.tenantId ?? "default"}` 以按租户/账号隔离提交频控桶。
     */
    submitRateLimitKey?: (ctx: {
        capabilityId: string;
        scenario?: string;
        driver: string;
        scope?: TaskScope;
        policyKey?: string;
    }) => string;
    /** 终态任务保留时长，默认 30 天。unknown 任务不参与清理，直到 resolve() 给出结论（之后从对账时间起算） */
    retentionMs?: number;
    logger?: Logger;
    now?: () => number;
    random?: () => number;
}
/** 从环境变量收集配置：只取以 prefix 开头的变量，并去掉前缀。例：envConfig("MYAPP_") 读 MYAPP_BASE_URL → { BASE_URL } */
export declare const envConfig: (prefix?: string, env?: Record<string, string | undefined>) => Record<string, string>;
export declare const envSecrets: (prefix?: string) => SecretProvider;
/** 将多个 ArtifactHooks 按顺序组合成一条管道；未定义或无对应钩子的项自动跳过。 */
export declare function composeArtifactHooks(...list: Array<ArtifactHooks | undefined>): ArtifactHooks;
/** 将多个 ExecutorHooks 按顺序组合成一条管道；beforeSubmit 顺序合并 scopePatch/input 并在 reject 时立即短路。 */
export declare function composeExecutorHooks(...list: Array<ExecutorHooks | undefined>): ExecutorHooks;
export declare function toPublic(r: TaskRecord): Task;
export declare class Executor extends Emitter {
    private readonly store;
    private readonly mode;
    private readonly secrets;
    private readonly waitForCredentials;
    private readonly configProvider?;
    private readonly drivers;
    private readonly defaults;
    private readonly artifacts;
    private readonly lifecycleHooks;
    private readonly config;
    private readonly capabilityConfig;
    private readonly maxConcurrency;
    private readonly concurrencyKey?;
    private readonly submitRateLimitKey?;
    /** 按限流桶维护下一次允许发起 submit 的时间戳（毫秒）与上游 429 冷却截止时间，仅作用于 submit，不阻塞 poll */
    private readonly submitBuckets;
    private readonly retentionMs;
    private readonly log;
    private readonly now;
    private readonly random;
    private caps;
    private hooks;
    private queue;
    private slotOf;
    private activeBy;
    private timers;
    private controllers;
    private waiting;
    private wakeSeq;
    private housekeeping?;
    private started;
    private stopped;
    constructor(opts: ExecutorOptions);
    /** 注册能力。定义有问题（语法、引用不存在等）会抛 CapabilityError；可疑之处通过返回值与 logger 报告。 */
    register(def: CapabilityDef): CapabilityReport;
    /**
     * 检查所有已注册能力声明的必填密钥，SecretProvider 是否都能提供。适合启动时调用，早一点发现缺密钥。
     * **只返回缺失的名字（和说明），从不返回密钥的值。**
     */
    verifySecrets(): Promise<{
        ok: boolean;
        missing: Array<{
            capabilityId: string;
            secret: string;
            description?: string;
        }>;
    }>;
    /** 崩溃恢复并开始工作。createExecutor() 会自动调用。stateless 模式下不独占 Store、不启后台定时器。 */
    start(): Promise<void>;
    /**
     * 停止后台工作：清定时器、中断在途请求，但不修改任务状态（下次 start 时按崩溃恢复规则处理）。
     * 不关闭 store。
     */
    stop(): void;
    private createTaskRecord;
    /**
     * 立即返回 taskId。入参不合法时任务直接是 failed(VALIDATION)，调用方只需一条处理路径。
     * `address` 是能力 id；能力定义了场景时写成 `id#场景`（地址写错属于调用方式错误，直接抛 ScenarioError）。
     * - `worker` 模式下自动入队并后台提交；
     * - `stateless` 模式下仅落库 `pending`（若希望在当前请求内直接发上游，请调用 `submitNow()`）。
     */
    submit(address: string, params: unknown, opts?: SubmitOptions): Promise<{
        taskId: string;
    }>;
    /**
     * 无状态立即提交（同时兼容 `stateless` 与 `worker` 模式）：
     * 校验入参 → 落库 → 原子认领（`submitting: false → true`）→ 立即向远端发出 submit 请求。
     * - 异步轮询型能力拿到 `remoteId` 后保存 `running` 并立即返回（`stateless` 模式不挂内存定时器）；
     * - 同步阻塞型能力等待上游完成、转存资产并保存终态后返回；
     * - 重复 `clientRequestId` 直接收敛到已有任务，绝不重复提交。
     */
    submitNow(address: string, params: unknown, opts?: SubmitOptions): Promise<Task>;
    /**
     * 人工/外部对账：给一个 `unknown`（结果不明）的任务一个确定的结论。
     *
     * SDK 无法自己判断“上游到底执行没有”（那会重复计费或丢结果），只能由人或外部对账流程到上游核对后告知：
     *  - `succeeded`：确认已成功，并提供结果（按 output Schema 校验，不符则抛 ResolveError、不改任务）
     *  - `failed`：确认上游**没有**执行，可以安全重新提交；必须写 `note` 说明依据
     *  - `track`：确认上游有这个任务（给 `remoteId`），接上继续轮询（仅轮询模式的能力）
     *
     * 只能作用于 `unknown`；结论与审计信息（`note`、`by`、时间）记在 `task.resolution`。
     * 用 `list({ status: "unknown" })` 找出待对账的任务。
     */
    resolve(taskId: string, input: ResolveInput): Promise<Task>;
    /** 说明卡：`inputSchema` 就是校验用的那份（场景下已合并为扁平 Schema，没有 allOf/if/then）。地址不存在返回 undefined。 */
    describe(address: string): CapabilityCard | undefined;
    /** 全部可调用的地址（有场景的能力每个场景一张卡）。 */
    listCapabilities(): CapabilityCard[];
    get(taskId: string): Promise<Task | undefined>;
    list(filter?: ListFilter): Promise<{
        items: Task[];
        nextCursor?: string;
    }>;
    /** 等任务到终态或超时。超时不抛错，返回最新状态（调用方自行检查 status）。 */
    wait(taskId: string, opts?: {
        timeoutMs?: number;
    }): Promise<Task | undefined>;
    /**
     * 凭证补齐后，让因凭证暂停的任务继续轮询（见 `onCredentialFailure: "wait"`）。只查询，不会重新提交。
     * 仍然缺密钥的任务继续等待。返回实际恢复的 taskId。
     */
    resumeWaiting(filter?: ResumeWaitingFilter): Promise<string[]>;
    cancel(taskId: string): Promise<Task | undefined>;
    /**
     * 无状态按需懒轮询（给 `GET /v1/tasks/:id` 或外部调度器调用）：
     * - 任务不存在返回 `undefined`；已终态或非 `running` 直接返回最新状态；
     * - 未到 `nextPollAt`（且未超 `deadlineAt`、未设 `force: true`）直接返回缓存状态（防刷保护）；
     * - 到达轮询时间后通过存储原子 CAS 抢占租约，保证多实例并发查询时仅 1 个实例访问上游，终态自动执行 `artifactHooks`。
     */
    pollOnce(taskId: string, opts?: PollOnceOptions): Promise<Task | undefined>;
    /**
     * 无状态兜底巡检（给定时触发器 / Cron 调用）：
     * 1. 批量拉取到期 `running` 任务并调用 `pollOnce` 推进（转存资产 / 标记终态 / 处理超时）；
     * 2. 检查因无状态实例在提交途中崩溃而超时的 `pending(submitting=true)` 任务：非幂等一律转 `unknown`，绝不自动重发；
     * 3. 可选清理超过 `retentionMs` 的历史终态记录（不删 `unknown`）。
     */
    sweepDueTasks(opts?: SweepDueTasksOptions): Promise<SweepDueTasksResult>;
    /**
     * 同步静态部分（注册时校验示例也用它）：补默认值 → Schema 校验 → 内置检查。不含钩子，不合入 fixed。
     * 优先级：调用方 > 部署层覆盖 > intentMap > Schema default（Ajv useDefaults 在校验时补）。
     */
    private prepareStatic;
    /** 完整流水线：静态校验 → 代码钩子（如有） → 合入场景 fixed */
    private prepareInput;
    private poolKey;
    private resolveSubmitBucketKey;
    /**
     * 按限流桶为 submit 预约放行时间片（原子计算 `nextSlotAt` 避免并发竞态）：
     * 仅节流 `submit`，不影响提交后的并发 `poll`；等待期间响应 `signal` 中止；
     * 若等待期间同桶其他任务收到上游 429 并推高了 `cooldownUntil`，醒来后自动顺延。
     */
    private waitSubmitPace;
    private bumpSubmitBucketCooldown;
    private enqueue;
    private acquireSlot;
    private releaseSlot;
    private dispatch;
    /** 提交流程异常中断（通常是存储写入失败）。已写下 submitting 说明请求可能发出过，只能是 unknown。 */
    private failCrashedSubmit;
    private backoffMs;
    private runTask;
    /** 按声明解析某能力的静态部署配置：capabilityConfig > config > default；allowMissingDynamic=true 时跳过缺失必填检查（交由 configProvider 运行时解析） */
    private resolveConfig;
    /** 运行时解析单个配置项：configProvider > capabilityConfig > config > Schema default，均经过声明强校验 */
    private resolveConfigValue;
    private resolveConfigMap;
    private makeResolveCtx;
    private makeCtx;
    private artifactCtx;
    private attemptSubmit;
    private driverOf;
    private driverCtx;
    private pollTiming;
    private onAccepted;
    /** 对外视图：附上不落库的等待状态 */
    private view;
    private credentialWait;
    /** 不发请求，先看轮询模板必需的密钥是否都能取到。取密钥时的其他异常留给正常轮询去归类。 */
    private missingPollSecret;
    /** 没有在跟踪的时间（暂停或执行器未运行）不计入 deadline；updatedAt 是最后一次推进的时间 */
    private pausedDeadline;
    /** 暂停轮询并让出槽位，避免挡住凭证正常的任务 */
    private beginWait;
    /** 结束等待并重新占用槽位（与重启恢复一致，不受并发上限阻塞）；由调用方安排轮询 */
    private endWait;
    private schedulePoll;
    private pollDelay;
    private pollTask;
    private pollFailure;
    private completeWithBody;
    /** 尽力而为的远端取消；返回远端是否确认接受 */
    private sendRemoteCancel;
    private save;
    private finish;
    private notifyAttempt;
    private notifyTerminal;
    private cleanup;
    private emitUpdate;
}
export declare function createExecutor(opts: ExecutorOptions, capabilities?: CapabilityDef[]): Promise<Executor>;
