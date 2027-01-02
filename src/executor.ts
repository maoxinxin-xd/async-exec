import { annotate, defaultNextAction, normalizeRules, type MatchCtx } from "./catalog.js";
import { execOf } from "./execution.js";
import { Emitter } from "./emitter.js";
import type { CapabilityReport } from "./analyze.js";
import { CapabilityError, CapabilityNotFoundError, ClientRequestConflictError, ResolveError, ScenarioError, SecretNotFoundError, StoreInUseError, SubmitRejectedError, TemplateError } from "./errors.js";
import { DEFAULT_POLL_TIMING, taskError, type Driver, type DriverContext, type DriverRegistry, type DriverReply, type PollResult, type SubmitResult } from "./driver.js";
import { builtinDrivers } from "./drivers/index.js";
import type { HttpFetchResolver, HttpRequestTransformer, HttpResponseTransformer, UrlValidator } from "./drivers/http.js";
import { debugSnapshot } from "./http.js";
import {
  capabilityVersion,
  coerceConfig,
  compile,
  explainInputErrors,
  formatAjvErrors,
  hashDef,
  resolvePolicy,
  strictify,
  validateCapability,
  visibleFields,
  type ResolvedPolicy,
} from "./schema.js";
import { addressOf, parseAddress, project, runChecks, scenarioNames } from "./scenario.js";
import type { TemplateContext } from "./template.js";
import { collectRefs, type RefUse } from "./template-lang.js";
import {
  isTerminal,
  type AfterTerminalContext,
  type ArtifactHookContext,
  type ArtifactHooks,
  type AttemptResultContext,
  type BeforeSubmitContext,
  type BeforeSubmitDecision,
  type CapabilityCard,
  type CapabilityDef,
  type ConfigProvider,
  type ConfigValue,
  type CredentialWait,
  type ErrorCode,
  type ExecutorHooks,
  type ListFilter,
  type Logger,
  type ResolveContext,
  type ResumeWaitingFilter,
  type SecretProvider,
  type Store,
  type StoreUpdateOptions,
  type SubmitOptions,
  type Task,
  type TaskError,
  type TaskRecord,
  type TaskScope,
  type TaskStatus,
  type Resolution,
  type ResolveInput,
  type ResultHook,
  type ValidationHook,
} from "./types.js";
import { clone, extract, fillMissing, isPlainObject, matchesScope, redact, redactDeep, sleep, uuidv7 } from "./util.js";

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
  concurrencyKey?: (ctx: { capabilityId: string; scenario?: string; scope?: TaskScope }) => string;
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

type SubmitOutcome =
  | { kind: "accepted"; reply: DriverReply; used: Set<string> }
  | { kind: "rejected"; error: TaskError; retry: boolean; retryAfterMs?: number; debug?: unknown; match?: MatchCtx }
  | { kind: "ambiguous"; error: TaskError; debug?: unknown; match?: MatchCtx }
  | { kind: "fatal"; error: TaskError }
  | { kind: "aborted" };

const DAY = 86_400_000;

/** 从环境变量收集配置：只取以 prefix 开头的变量，并去掉前缀。例：envConfig("MYAPP_") 读 MYAPP_BASE_URL → { BASE_URL } */
export const envConfig = (prefix = "", env: Record<string, string | undefined> = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && k.startsWith(prefix) && k.length > prefix.length) out[k.slice(prefix.length)] = v;
  return out;
};

export const envSecrets =
  (prefix = ""): SecretProvider =>
  (name) =>
    (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env[`${prefix}${name}`];

/** 将多个 ArtifactHooks 按顺序组合成一条管道；未定义或无对应钩子的项自动跳过。 */
export function composeArtifactHooks(...list: Array<ArtifactHooks | undefined>): ArtifactHooks {
  const active = list.filter((h): h is ArtifactHooks => Boolean(h));
  const inputHooks = active.filter((h) => typeof h.resolveInput === "function");
  const outputHooks = active.filter((h) => typeof h.materializeOutput === "function");
  return {
    ...(inputHooks.length
      ? {
          async resolveInput(input: any, ctx: ArtifactHookContext) {
            let current = input;
            for (const h of inputHooks) {
              current = await h.resolveInput!(current, ctx);
            }
            return current;
          },
        }
      : {}),
    ...(outputHooks.length
      ? {
          async materializeOutput(result: any, ctx: ArtifactHookContext) {
            let current = result;
            for (const h of outputHooks) {
              current = await h.materializeOutput!(current, ctx);
            }
            return current;
          },
        }
      : {}),
  };
}

/** 将多个 ExecutorHooks 按顺序组合成一条管道；beforeSubmit 顺序合并 scopePatch/input 并在 reject 时立即短路。 */
export function composeExecutorHooks(...list: Array<ExecutorHooks | undefined>): ExecutorHooks {
  const active = list.filter((h): h is ExecutorHooks => Boolean(h));
  const beforeHooks = active.filter((h) => typeof h.beforeSubmit === "function");
  const attemptHooks = active.filter((h) => typeof h.onAttemptResult === "function");
  const terminalHooks = active.filter((h) => typeof h.afterTerminal === "function");
  return {
    ...(beforeHooks.length
      ? {
          async beforeSubmit(ctx: BeforeSubmitContext): Promise<BeforeSubmitDecision | void> {
            let currentScope = ctx.scope ? { ...ctx.scope } : undefined;
            let currentInput = ctx.input;
            let mergedPatch: TaskScope | undefined;
            let inputChanged = false;
            for (const h of beforeHooks) {
              const decision = await h.beforeSubmit!({
                ...ctx,
                input: currentInput,
                ...(currentScope !== undefined ? { scope: { ...currentScope } } : {}),
              });
              if (!decision) continue;
              if ("reject" in decision) return decision;
              if (decision.scopePatch) {
                mergedPatch = { ...(mergedPatch ?? {}), ...decision.scopePatch };
                currentScope = { ...(currentScope ?? {}), ...decision.scopePatch };
              }
              if ("input" in decision && decision.input !== undefined) {
                currentInput = decision.input;
                inputChanged = true;
              }
            }
            if (!mergedPatch && !inputChanged) return undefined;
            return {
              ...(mergedPatch ? { scopePatch: mergedPatch } : {}),
              ...(inputChanged ? { input: currentInput } : {}),
            };
          },
        }
      : {}),
    ...(attemptHooks.length
      ? {
          async onAttemptResult(ctx: AttemptResultContext) {
            for (const h of attemptHooks) {
              await h.onAttemptResult!(ctx);
            }
          },
        }
      : {}),
    ...(terminalHooks.length
      ? {
          async afterTerminal(ctx: AfterTerminalContext) {
            for (const h of terminalHooks) {
              await h.afterTerminal!(ctx);
            }
          },
        }
      : {}),
  };
}

const mkErr = taskError;

const extensionsOf = (o: object): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => k.startsWith("x-")));

function normalizeScope(scope: TaskScope | undefined): TaskScope | undefined {
  if (scope === undefined) return undefined;
  if (!isPlainObject(scope)) throw new Error("SubmitOptions.scope must be a plain Record<string, string>");
  const out: TaskScope = {};
  for (const [k, v] of Object.entries(scope)) {
    if (typeof v !== "string") throw new Error(`SubmitOptions.scope["${k}"] must be a string`);
    out[k] = v;
  }
  return out;
}

export function toPublic(r: TaskRecord): Task {
  return {
    id: r.id,
    capabilityId: r.capabilityId,
    scenario: r.scenario,
    capabilityVersion: r.capabilityVersion,
    status: r.status,
    ...(r.scope !== undefined ? { scope: clone(r.scope) } : {}),
    input: r.input,
    remoteId: r.remoteId,
    progress: r.progress,
    result: r.result,
    error: r.error,
    remoteCancelled: r.remoteCancelled,
    resolution: r.resolution,
    submitting: r.submitting && !isTerminal(r.status),
    startedAt: r.startedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    finishedAt: r.finishedAt,
  };
}

/** 每个 Store 对象当前归哪个执行器（单实例：同一个存储不能被两个 worker 执行器同时使用） */
const storeOwners = new WeakMap<object, object>();

export class Executor extends Emitter {
  private readonly store: Store;
  private readonly mode: ExecutorMode;
  private readonly secrets: SecretProvider;
  private readonly waitForCredentials: boolean;
  private readonly configProvider?: ConfigProvider;
  private readonly drivers: DriverRegistry;
  private readonly defaults: Record<string, Record<string, unknown>>;
  private readonly artifacts: ArtifactHooks;
  private readonly lifecycleHooks: ExecutorHooks;
  private readonly config: Record<string, ConfigValue>;
  private readonly capabilityConfig: Record<string, Record<string, ConfigValue>>;
  private readonly maxConcurrency: number;
  private readonly concurrencyKey?: (ctx: { capabilityId: string; scenario?: string; scope?: TaskScope }) => string;
  private readonly submitRateLimitKey?: (ctx: {
    capabilityId: string;
    scenario?: string;
    driver: string;
    scope?: TaskScope;
    policyKey?: string;
  }) => string;
  /** 按限流桶维护下一次允许发起 submit 的时间戳（毫秒）与上游 429 冷却截止时间，仅作用于 submit，不阻塞 poll */
  private readonly submitBuckets = new Map<string, { nextSlotAt: number; cooldownUntil: number }>();
  private readonly retentionMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly random: () => number;

  private caps = new Map<string, CapabilityDef>();
  private hooks = new Map<string, { validate?: ValidationHook; result?: ResultHook }>(); // 函数不能进 JSON 快照，单独存
  private queue: Array<{ id: string; poolKey: string; limit: number }> = [];
  private slotOf = new Map<string, string>(); // taskId → poolKey
  private activeBy = new Map<string, number>(); // poolKey → 在途数
  private timers = new Map<string, NodeJS.Timeout>();
  private controllers = new Map<string, AbortController>();
  private waiting = new Map<string, CredentialWait>(); // 因凭证暂停轮询的 running 任务：没有定时器，也不占槽位
  private wakeSeq = 0; // 每次 resumeWaiting 加一：在途轮询据此发现“拿到旧凭证之后又被唤醒过”
  private housekeeping?: NodeJS.Timeout;
  private started = false;
  private stopped = false;

  constructor(opts: ExecutorOptions) {
    super();
    this.setMaxListeners(0);
    this.store = opts.store;
    this.mode = opts.mode ?? "worker";
    this.secrets = opts.secrets ?? (() => undefined);
    this.waitForCredentials = opts.onCredentialFailure === "wait";
    if (this.waitForCredentials && this.mode === "stateless") {
      throw new Error('onCredentialFailure: "wait" needs worker mode (waiting tasks are tracked in memory)');
    }
    this.configProvider = opts.configProvider;
    const reg = new Map<string, Driver>();
    for (const d of builtinDrivers({
      fetch: opts.fetch,
      resolveFetch: opts.resolveFetch,
      validateUrl: opts.validateUrl,
      transformRequest: opts.transformRequest,
      transformResponse: opts.transformResponse,
    })) reg.set(d.name, d);
    for (const d of opts.drivers ?? []) {
      // 同名替换官方实现（例如测试注入）；新增的第三方 driver 必须在 x- 命名空间里，外部契约只认官方 driver 的形状
      if (!reg.has(d.name) && !/^x-[a-z0-9][a-z0-9-]{0,61}$/.test(d.name)) {
        throw new Error(`Custom driver "${d.name}" must be named x-… (official drivers: ${[...reg.keys()].join(", ")})`);
      }
      reg.set(d.name, d);
    }
    this.drivers = reg;
    this.defaults = opts.defaults ?? {};
    this.artifacts = Array.isArray(opts.artifacts) ? composeArtifactHooks(...opts.artifacts) : (opts.artifacts ?? {});
    this.lifecycleHooks = Array.isArray(opts.hooks) ? composeExecutorHooks(...opts.hooks) : (opts.hooks ?? {});
    this.config = opts.config ?? {};
    this.capabilityConfig = opts.capabilityConfig ?? {};
    this.maxConcurrency = opts.maxConcurrency ?? 32;
    this.concurrencyKey = opts.concurrencyKey;
    this.submitRateLimitKey = opts.submitRateLimitKey;
    this.retentionMs = opts.retentionMs ?? 30 * DAY;
    this.log = opts.logger ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    if (this.mode === "stateless") this.started = true;
  }

  // ───────────────────────── 注册 ─────────────────────────

  /** 注册能力。定义有问题（语法、引用不存在等）会抛 CapabilityError；可疑之处通过返回值与 logger 报告。 */
  register(def: CapabilityDef): CapabilityReport {
    const report = validateCapability(def, { drivers: this.drivers });
    const { problems } = this.resolveConfig(def, Boolean(this.configProvider));
    if (problems.length) throw new CapabilityError(`Invalid configuration for capability "${def.id}"`, problems);
    const existing = this.caps.get(def.id);
    if (existing && capabilityVersion(existing) === capabilityVersion(def) && hashDef(existing) !== hashDef(def)) {
      throw new CapabilityError(`Capability "${def.id}" version "${capabilityVersion(def)}" is already registered with different content; bump the version`);
    }
    // 示例必须按本场景完整校验通过（示例写错 = 给 agent 教错，直接拒绝注册）
    const bad: string[] = [];
    for (const [name, sc] of Object.entries(def.scenarios ?? {})) {
      if (!sc.example) continue;
      const r = this.prepareStatic(def, name, sc.example);
      if (!r.ok) bad.push(`scenarios.${name}.example is invalid: ${r.error.message}`);
    }
    if (bad.length) throw new CapabilityError(`Invalid capability "${def.id}"`, bad);

    this.caps.set(def.id, clone(def));
    if (def.hooks?.validate || def.hooks?.result) this.hooks.set(def.id, { validate: def.hooks.validate, result: def.hooks.result });
    else this.hooks.delete(def.id);
    for (const w of report.warnings) this.log({ level: "warn", msg: "capability warning", capabilityId: def.id, warning: w });
    return report;
  }

  /**
   * 检查所有已注册能力声明的必填密钥，SecretProvider 是否都能提供。适合启动时调用，早一点发现缺密钥。
   * **只返回缺失的名字（和说明），从不返回密钥的值。**
   */
  async verifySecrets(): Promise<{ ok: boolean; missing: Array<{ capabilityId: string; secret: string; description?: string }> }> {
    const missing: Array<{ capabilityId: string; secret: string; description?: string }> = [];
    const cacheByName = this.secrets.length <= 1;
    const cache = new Map<string, boolean>();
    for (const def of this.caps.values()) {
      for (const [name, decl] of Object.entries(def.secrets ?? {})) {
        if (decl.required === false) continue;
        let has = cacheByName ? cache.get(name) : undefined;
        if (has === undefined) {
          const v = await this.secrets(name, { capabilityId: def.id });
          has = v !== undefined && v !== "";
          if (cacheByName) cache.set(name, has);
        }
        if (!has) {
          missing.push({ capabilityId: def.id, secret: name, ...(decl.description ? { description: decl.description } : {}) });
        }
      }
    }
    return { ok: missing.length === 0, missing };
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  /** 崩溃恢复并开始工作。createExecutor() 会自动调用。stateless 模式下不独占 Store、不启后台定时器。 */
  async start(): Promise<void> {
    if (this.mode === "stateless") {
      this.started = true;
      this.stopped = false;
      return;
    }
    if (this.started) return;
    const owner = storeOwners.get(this.store);
    if (owner && owner !== this) {
      throw new StoreInUseError("This store is already used by another running executor. async-exec supports a single executor per store; stop() the other one first.");
    }
    storeOwners.set(this.store, this);
    this.started = true;
    this.stopped = false;
    const now = this.now();

    // 先恢复在途（占用并发槽位），再排队未开始的
    for (const rec of await this.store.listByStatuses(["running"])) {
      if (this.waitForCredentials) {
        const wait = await this.missingPollSecret(rec);
        if (wait) {
          this.waiting.set(rec.id, wait);
          continue;
        }
        await this.save(rec.id, this.pausedDeadline(rec), ["running"]);
      }
      this.acquireSlot(rec.id, this.poolKey(rec.capabilityId, rec.scenario, rec.scope));
      this.schedulePoll(rec.id, Math.max(0, (rec.nextPollAt ?? now) - now));
    }
    for (const rec of await this.store.listByStatuses(["pending"])) {
      if (rec.submitting) {
        // 崩溃时请求可能已发出
        if (resolvePolicy(rec.capabilitySnapshot).idempotent) {
          await this.save(rec.id, { submitting: false }, ["pending"]);
        } else {
          await this.finish(rec.id, "unknown", {
            error: mkErr("OUTCOME_UNKNOWN", "Process stopped while the submit request was in flight; the upstream may have accepted it. Not resent.", "unknown"),
          });
          continue;
        }
      }
      this.enqueue(rec);
    }

    const sweep = () => {
      Promise.resolve(this.store.deleteFinishedBefore(this.now() - this.retentionMs)).catch((e) =>
        this.log({ level: "warn", msg: "retention sweep failed", error: String(e) }),
      );
    };
    sweep();
    this.housekeeping = setInterval(sweep, 3_600_000);
    (this.housekeeping as { unref?: () => void }).unref?.(); // 只在 Node 下有；浏览器沙箱里是数字句柄
    this.dispatch();
  }

  /**
   * 停止后台工作：清定时器、中断在途请求，但不修改任务状态（下次 start 时按崩溃恢复规则处理）。
   * 不关闭 store。
   */
  stop(): void {
    if (storeOwners.get(this.store) === this) storeOwners.delete(this.store);
    this.stopped = true;
    this.started = false;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const c of this.controllers.values()) c.abort();
    this.controllers.clear();
    if (this.housekeeping) clearInterval(this.housekeeping);
    this.queue = [];
    this.slotOf.clear();
    this.activeBy.clear();
    this.waiting.clear();
  }

  // ───────────────────────── 对外 API ─────────────────────────

  private async createTaskRecord(
    address: string,
    params: unknown,
    opts: SubmitOptions,
    immediate: boolean,
  ): Promise<{ rec: TaskRecord; existed: boolean; inputValid: boolean }> {
    const { id, scenario } = parseAddress(address);
    const def = this.caps.get(id);
    if (!def) throw new CapabilityNotFoundError(id);
    if (def.scenarios) {
      const names = Object.keys(def.scenarios);
      if (!scenario) throw new ScenarioError(`Capability "${id}" has scenarios (${names.join(", ")}); use "${id}#<scenario>", e.g. "${id}#${names[0]}"`);
      if (!def.scenarios[scenario]) throw new ScenarioError(`Capability "${id}" has no scenario "${scenario}"; available: ${names.join(", ")}`);
    } else if (scenario !== undefined) {
      throw new ScenarioError(`Capability "${id}" has no scenarios; use "${id}" without "#${scenario}"`);
    }

    let scope = normalizeScope(opts.scope);

    if (opts.clientRequestId) {
      const dup = await this.store.findByClientRequestId(id, opts.clientRequestId, scenario);
      if (dup) return { rec: dup, existed: true, inputValid: dup.status !== "failed" };
    }

    let effectiveParams = params;
    if (this.lifecycleHooks.beforeSubmit) {
      const decision = await this.lifecycleHooks.beforeSubmit({
        address: addressOf(def.id, scenario),
        capabilityId: def.id,
        ...(scenario !== undefined ? { scenario } : {}),
        input: effectiveParams,
        ...(scope !== undefined ? { scope: { ...scope } } : {}),
        ...(opts.clientRequestId !== undefined ? { clientRequestId: opts.clientRequestId } : {}),
        immediate,
      });
      if (decision) {
        if ("reject" in decision) {
          throw new SubmitRejectedError(decision.reject);
        }
        if (decision.scopePatch) {
          scope = normalizeScope({ ...(scope ?? {}), ...decision.scopePatch });
        }
        if ("input" in decision && decision.input !== undefined) {
          effectiveParams = decision.input;
        }
      }
    }

    const prepared = await this.prepareInput(def, scenario, effectiveParams);
    const now = this.now();
    const rec: TaskRecord = {
      id: uuidv7(now),
      capabilityId: def.id,
      scenario,
      capabilityVersion: capabilityVersion(def),
      capabilitySnapshot: def,
      status: prepared.ok ? "pending" : "failed",
      submitting: false,
      ...(scope !== undefined ? { scope } : {}),
      input: prepared.ok ? prepared.input : prepared.raw,
      clientRequestId: opts.clientRequestId,
      error: prepared.ok ? undefined : prepared.error,
      submitAttempts: 0,
      pollCount: 0,
      pollFailures: 0,
      createdAt: now,
      updatedAt: now,
      finishedAt: prepared.ok ? undefined : now,
    };
    try {
      await this.store.insert(rec); // 先落库，再返回
    } catch (e) {
      // 并发的重复提交：先查重时都没看到，插入时只有一个能成功 → 其余收敛到已有任务
      if (e instanceof ClientRequestConflictError && opts.clientRequestId) {
        const dup = await this.store.findByClientRequestId(id, opts.clientRequestId, scenario);
        if (dup) return { rec: dup, existed: true, inputValid: dup.status !== "failed" };
      }
      throw e;
    }
    this.emitUpdate(rec);
    if (!prepared.ok) {
      await this.notifyTerminal(rec, "validation_failed");
    }
    return { rec, existed: false, inputValid: prepared.ok };
  }

  /**
   * 立即返回 taskId。入参不合法时任务直接是 failed(VALIDATION)，调用方只需一条处理路径。
   * `address` 是能力 id；能力定义了场景时写成 `id#场景`（地址写错属于调用方式错误，直接抛 ScenarioError）。
   * - `worker` 模式下自动入队并后台提交；
   * - `stateless` 模式下仅落库 `pending`（若希望在当前请求内直接发上游，请调用 `submitNow()`）。
   */
  async submit(address: string, params: unknown, opts: SubmitOptions = {}): Promise<{ taskId: string }> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
    const { rec, existed, inputValid } = await this.createTaskRecord(address, params, opts, false);
    if (!existed && inputValid && this.mode === "worker") {
      this.enqueue(rec);
      this.dispatch();
    }
    return { taskId: rec.id };
  }

  /**
   * 无状态立即提交（同时兼容 `stateless` 与 `worker` 模式）：
   * 校验入参 → 落库 → 原子认领（`submitting: false → true`）→ 立即向远端发出 submit 请求。
   * - 异步轮询型能力拿到 `remoteId` 后保存 `running` 并立即返回（`stateless` 模式不挂内存定时器）；
   * - 同步阻塞型能力等待上游完成、转存资产并保存终态后返回；
   * - 重复 `clientRequestId` 直接收敛到已有任务，绝不重复提交。
   */
  async submitNow(address: string, params: unknown, opts: SubmitOptions = {}): Promise<Task> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
    const { rec, existed, inputValid } = await this.createTaskRecord(address, params, opts, true);
    if (!inputValid) return this.view(rec);
    if (existed && (rec.status !== "pending" || rec.submitting)) {
      return this.view(rec);
    }
    await this.runTask(rec.id, { atomicClaim: true });
    const latest = await this.store.get(rec.id);
    return this.view(latest ?? rec);
  }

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
  async resolve(taskId: string, input: ResolveInput): Promise<Task> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
    const rec = await this.store.get(taskId);
    if (!rec) throw new ResolveError(`Task "${taskId}" not found`);
    if (rec.status !== "unknown") throw new ResolveError(`Task "${taskId}" is "${rec.status}"; only tasks in "unknown" can be resolved`);
    if (!isPlainObject(input)) throw new ResolveError("resolve() needs { outcome, … }");
    for (const [k, max] of [["note", 2000], ["by", 200]] as const) {
      const v = (input as Record<string, unknown>)[k];
      if (v !== undefined && (typeof v !== "string" || v.length > max)) throw new ResolveError(`${k} must be a string of at most ${max} characters`);
    }
    const at = this.now();
    const resolution: Resolution = { outcome: input.outcome, at, ...(input.note !== undefined ? { note: input.note } : {}), ...(input.by !== undefined ? { by: input.by } : {}) };
    const def = rec.capabilitySnapshot;

    let patch: Partial<Omit<TaskRecord, "id">>;
    switch (input.outcome) {
      case "succeeded": {
        if (input.result === undefined) throw new ResolveError('outcome "succeeded" needs a result');
        let result: unknown;
        try {
          result = clone(input.result);
        } catch {
          throw new ResolveError("result is not JSON-serializable");
        }
        const { validateOutput } = compile(def, rec.scenario);
        if (validateOutput && !validateOutput(result)) throw new ResolveError(`result does not match the output schema: ${formatAjvErrors(validateOutput.errors)}`);
        patch = { status: "succeeded", result, progress: 1, error: undefined, finishedAt: at };
        break;
      }
      case "failed": {
        if (typeof input.note !== "string" || !input.note.trim()) throw new ResolveError('outcome "failed" needs a note saying how you confirmed the upstream did not execute it');
        patch = {
          status: "failed",
          error: { code: "UPSTREAM_REJECTED", message: `Reconciled as not executed upstream: ${input.note.trim()}`, retryable: true, acceptedByUpstream: false, nextAction: "retry" },
          finishedAt: at,
        };
        break;
      }
      case "track": {
        if (def.completion.mode !== "poll") throw new ResolveError('outcome "track" only applies to poll-mode capabilities (this one is sync)');
        if (typeof input.remoteId !== "string" || !input.remoteId.trim()) throw new ResolveError('outcome "track" needs the upstream remoteId');
        patch = {
          status: "running", remoteId: input.remoteId.trim(), error: undefined, finishedAt: undefined, submitting: false,
          pollCount: 0, pollFailures: 0, nextPollAt: at, deadlineAt: at + resolvePolicy(def).deadlineMs,
        };
        break;
      }
      default:
        throw new ResolveError(`unknown outcome "${String((input as { outcome?: unknown }).outcome)}" (use succeeded, failed or track)`);
    }

    const done = await this.save(taskId, { ...patch, resolution }, ["unknown"]);
    if (!done) throw new ResolveError(`Task "${taskId}" changed while resolving; read it again`);
    if (input.outcome === "track" && this.mode === "worker") {
      this.acquireSlot(taskId, this.poolKey(rec.capabilityId, rec.scenario, rec.scope));
      this.schedulePoll(taskId, 0);
    } else if (input.outcome === "succeeded" || input.outcome === "failed") {
      await this.notifyTerminal(done, "resolve");
    }
    return this.view(done);
  }

  /** 说明卡：`inputSchema` 就是校验用的那份（场景下已合并为扁平 Schema，没有 allOf/if/then）。地址不存在返回 undefined。 */
  describe(address: string): CapabilityCard | undefined {
    const { id, scenario } = parseAddress(address);
    const def = this.caps.get(id);
    if (!def) return undefined;
    if (def.scenarios ? !scenario || !def.scenarios[scenario] : scenario !== undefined) return undefined;
    const pr = project(def, scenario);
    const sc = scenario ? def.scenarios![scenario] : undefined;
    return {
      id,
      address: addressOf(id, scenario),
      scenario,
      version: capabilityVersion(def),
      description: def.description,
      summary: sc?.summary,
      when: sc?.when,
      inputSchema: strictify(pr.schema),
      fixed: pr.fixed,
      checks: pr.checks,
      example: sc?.example ? clone(sc.example) : undefined,
      outputSchema: def.output,
      status: def.status,
      tags: [...(def.tags ?? [])],
      rules: normalizeRules(def).filter((r) => !r.scenarios || (scenario !== undefined && r.scenarios.includes(scenario))),
      errors: clone((def.errors ?? []).filter((r) => !r.scenarios || (scenario !== undefined && r.scenarios.includes(scenario)))),
      verified: def.verified ? clone(def.verified) : undefined,
      extensions: clone({ ...extensionsOf(def), ...(sc ? extensionsOf(sc) : {}) }),
      portable: !this.hooks.has(id),
    };
  }

  /** 全部可调用的地址（有场景的能力每个场景一张卡）。 */
  listCapabilities(): CapabilityCard[] {
    const out: CapabilityCard[] = [];
    for (const def of this.caps.values()) {
      for (const sc of scenarioNames(def)) {
        const card = this.describe(addressOf(def.id, sc));
        if (card) out.push(card);
      }
    }
    return out;
  }

  async get(taskId: string): Promise<Task | undefined> {
    const rec = await this.store.get(taskId);
    return rec ? this.view(rec) : undefined;
  }

  async list(filter: ListFilter = {}): Promise<{ items: Task[]; nextCursor?: string }> {
    const r = await this.store.list(filter);
    return { items: r.items.map((rec) => this.view(rec)), nextCursor: r.nextCursor };
  }

  /** 等任务到终态或超时。超时不抛错，返回最新状态（调用方自行检查 status）。 */
  async wait(taskId: string, opts: { timeoutMs?: number } = {}): Promise<Task | undefined> {
    const cur = await this.get(taskId);
    if (!cur || isTerminal(cur.status)) return cur;
    return new Promise<Task | undefined>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (t: Task | undefined) => {
        if (timer) clearTimeout(timer);
        this.off("update", onUpdate);
        resolve(t);
      };
      const onUpdate = (t: Task) => {
        if (t.id === taskId && isTerminal(t.status)) done(t);
      };
      this.on("update", onUpdate);
      if (opts.timeoutMs !== undefined) timer = setTimeout(() => void this.get(taskId).then(done), opts.timeoutMs);
      void this.get(taskId).then((t) => t && isTerminal(t.status) && done(t)); // 防竞态
    });
  }

  /**
   * 凭证补齐后，让因凭证暂停的任务继续轮询（见 `onCredentialFailure: "wait"`）。只查询，不会重新提交。
   * 仍然缺密钥的任务继续等待。返回实际恢复的 taskId。
   */
  async resumeWaiting(filter: ResumeWaitingFilter = {}): Promise<string[]> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
    this.wakeSeq++;
    const resumed: string[] = [];
    for (const id of [...this.waiting.keys()]) {
      if (filter.taskIds && !filter.taskIds.includes(id)) continue;
      const rec = await this.store.get(id);
      if (!rec || !matchesScope(rec.scope, filter.scope)) continue;
      const wait = await this.missingPollSecret(rec);
      if (this.stopped) break;
      if (!this.waiting.has(id)) continue; // 等待期间已取消，或被另一次调用恢复
      if (wait) this.waiting.set(id, wait);
      else if (await this.endWait(rec)) {
        this.schedulePoll(id, 0);
        resumed.push(id);
      }
    }
    return resumed;
  }

  async cancel(taskId: string): Promise<Task | undefined> {
    let rec = await this.store.get(taskId);
    if (!rec) return undefined;
    if (isTerminal(rec.status)) return this.view(rec);

    if (rec.status === "pending") {
      this.queue = this.queue.filter((q) => q.id !== taskId);
      this.controllers.get(taskId)?.abort(); // 正在发送提交请求的话，不再等待
      const done = await this.finish(taskId, "cancelled", { remoteCancelled: false }, ["pending"]);
      if (done) return this.view(done);
      rec = await this.store.get(taskId); // 刚好转成了 running
      if (!rec || isTerminal(rec.status)) return rec ? this.view(rec) : undefined;
    }

    // running
    this.controllers.get(taskId)?.abort();
    const t = this.timers.get(taskId);
    if (t) clearTimeout(t);
    this.timers.delete(taskId);
    const remoteCancelled = await this.sendRemoteCancel(rec);
    const done = await this.finish(taskId, "cancelled", { remoteCancelled }, ["running"]);
    return done ? this.view(done) : this.get(taskId);
  }

  /**
   * 无状态按需懒轮询（给 `GET /v1/tasks/:id` 或外部调度器调用）：
   * - 任务不存在返回 `undefined`；已终态或非 `running` 直接返回最新状态；
   * - 未到 `nextPollAt`（且未超 `deadlineAt`、未设 `force: true`）直接返回缓存状态（防刷保护）；
   * - 到达轮询时间后通过存储原子 CAS 抢占租约，保证多实例并发查询时仅 1 个实例访问上游，终态自动执行 `artifactHooks`。
   */
  async pollOnce(taskId: string, opts: PollOnceOptions = {}): Promise<Task | undefined> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
    const { task } = await this.pollTask(taskId, { force: opts.force, leaseMs: opts.leaseMs, fromWorker: false });
    return task;
  }

  /**
   * 无状态兜底巡检（给定时触发器 / Cron 调用）：
   * 1. 批量拉取到期 `running` 任务并调用 `pollOnce` 推进（转存资产 / 标记终态 / 处理超时）；
   * 2. 检查因无状态实例在提交途中崩溃而超时的 `pending(submitting=true)` 任务：非幂等一律转 `unknown`，绝不自动重发；
   * 3. 可选清理超过 `retentionMs` 的历史终态记录（不删 `unknown`）。
   */
  async sweepDueTasks(opts: SweepDueTasksOptions = {}): Promise<SweepDueTasksResult> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
    const now = this.now();
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const due = this.store.listDue
      ? await this.store.listDue(now, limit)
      : (await this.store.listByStatuses(["running"]))
          .filter((r) => r.nextPollAt === undefined || r.nextPollAt <= now)
          .slice(0, limit);

    let polled = 0;
    const finished: Task[] = [];
    for (const rec of due) {
      if (this.stopped) break;
      const r = await this.pollTask(rec.id, { leaseMs: opts.leaseMs, fromWorker: false });
      if (r.polled) polled++;
      if (r.polled && r.task && isTerminal(r.task.status)) finished.push(r.task);
    }

    const markedUnknown: Task[] = [];
    for (const rec of await this.store.listByStatuses(["pending"])) {
      if (this.stopped) break;
      if (!rec.submitting) continue;
      if (rec.deadlineAt === undefined || now < rec.deadlineAt) continue;
      if (resolvePolicy(rec.capabilitySnapshot).idempotent) {
        await this.save(rec.id, { submitting: false }, { onlyIfStatusIn: ["pending"], onlyIfSubmitting: true });
      } else {
        const unk = await this.save(
          rec.id,
          {
            status: "unknown",
            submitting: false,
            nextPollAt: undefined,
            finishedAt: now,
            error: mkErr("OUTCOME_UNKNOWN", "Submit did not finish before deadline while in flight; the upstream may have accepted it. Not resent.", "unknown"),
          },
          { onlyIfStatusIn: ["pending"], onlyIfSubmitting: true },
        );
        if (unk) markedUnknown.push(this.view(unk));
      }
    }

    const deleted = opts.runRetention ? await this.store.deleteFinishedBefore(now - this.retentionMs) : 0;
    return { checked: due.length, polled, finished, markedUnknown, deleted };
  }

  // ───────────────────────── 入参处理 ─────────────────────────

  /**
   * 同步静态部分（注册时校验示例也用它）：补默认值 → Schema 校验 → 内置检查。不含钩子，不合入 fixed。
   * 优先级：调用方 > 部署层覆盖 > intentMap > Schema default（Ajv useDefaults 在校验时补）。
   */
  private prepareStatic(
    def: CapabilityDef,
    scenario: string | undefined,
    params: unknown,
  ): { ok: true; input: Record<string, unknown> } | { ok: false; raw: unknown; error: TaskError } {
    let raw: unknown;
    try {
      raw = params === undefined ? {} : clone(params);
    } catch {
      return { ok: false, raw: null, error: mkErr("VALIDATION", "params is not JSON-serializable", false) };
    }
    if (!isPlainObject(raw)) return { ok: false, raw, error: mkErr("VALIDATION", "params must be an object", false) };

    const pr = project(def, scenario);
    const visible = new Set(visibleFields(def, scenario));
    // 部署层默认值 / intentMap 只补本场景可见的字段，不会因为“别的场景才有的字段”破坏本场景
    const only = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([k]) => visible.has(k) && !(k in pr.fixed)));

    const input = clone(raw);
    const overrides = [scenario ? this.defaults[addressOf(def.id, scenario)] : undefined, this.defaults[def.id]];
    for (const o of overrides) if (o) fillMissing(input, only(o));
    for (const [field, table] of Object.entries(def.intentMap ?? {})) {
      const v = input[field];
      const patch = v === undefined ? undefined : table[String(v)];
      if (patch) fillMissing(input, only(patch));
    }

    const { validateInput } = compile(def, scenario);
    if (!validateInput(input)) {
      const issues = explainInputErrors(validateInput.errors, def, scenario);
      return { ok: false, raw, error: mkErr("VALIDATION", issues.map((i) => i.message).join("; "), false, { details: issues }) };
    }
    const checkIssues = runChecks(pr.checks, input);
    if (checkIssues.length) {
      return { ok: false, raw, error: mkErr("VALIDATION", checkIssues.join("; "), false, { details: checkIssues.map((message) => ({ path: "", keyword: "check", message })) }) };
    }
    return { ok: true, input };
  }

  /** 完整流水线：静态校验 → 代码钩子（如有） → 合入场景 fixed */
  private async prepareInput(
    def: CapabilityDef,
    scenario: string | undefined,
    params: unknown,
  ): Promise<{ ok: true; input: Record<string, unknown> } | { ok: false; raw: unknown; error: TaskError }> {
    const r = this.prepareStatic(def, scenario, params);
    if (!r.ok) return r;
    const hook = this.hooks.get(def.id)?.validate;
    if (hook) {
      try {
        const issues = await hook.run(clone(r.input), { scenario });
        if (Array.isArray(issues) && issues.length) {
          return { ok: false, raw: params, error: mkErr("VALIDATION", issues.join("; "), false, { details: issues.map((message) => ({ path: "", keyword: "hook", message })) }) };
        }
      } catch (e) {
        return { ok: false, raw: params, error: mkErr("CONFIG", `validate hook threw: ${(e as Error).message}`, false) };
      }
    }
    return { ok: true, input: { ...r.input, ...clone(project(def, scenario).fixed) } };
  }

  // ───────────────────────── 调度 ─────────────────────────

  private poolKey(capabilityId: string, scenario?: string, scope?: TaskScope): string {
    if (!this.concurrencyKey) return capabilityId;
    return this.concurrencyKey({
      capabilityId,
      ...(scenario !== undefined ? { scenario } : {}),
      ...(scope !== undefined ? { scope: clone(scope) } : {}),
    });
  }

  private resolveSubmitBucketKey(def: CapabilityDef, rec: TaskRecord, pol: ResolvedPolicy): string {
    if (this.submitRateLimitKey) {
      return this.submitRateLimitKey({
        capabilityId: rec.capabilityId,
        ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
        driver: execOf(def).driver,
        ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
        ...(pol.submitRateLimitKey !== undefined ? { policyKey: pol.submitRateLimitKey } : {}),
      });
    }
    return pol.submitRateLimitKey ?? rec.capabilityId;
  }

  /**
   * 按限流桶为 submit 预约放行时间片（原子计算 `nextSlotAt` 避免并发竞态）：
   * 仅节流 `submit`，不影响提交后的并发 `poll`；等待期间响应 `signal` 中止；
   * 若等待期间同桶其他任务收到上游 429 并推高了 `cooldownUntil`，醒来后自动顺延。
   */
  private async waitSubmitPace(bucketKey: string, minIntervalMs: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let bucket = this.submitBuckets.get(bucketKey);
    if (!bucket) {
      bucket = { nextSlotAt: 0, cooldownUntil: 0 };
      this.submitBuckets.set(bucketKey, bucket);
    }
    while (!signal.aborted) {
      const now = this.now();
      const scheduledAt = Math.max(now, bucket.nextSlotAt, bucket.cooldownUntil);
      bucket.nextSlotAt = scheduledAt + minIntervalMs;
      const waitMs = scheduledAt - now;
      if (waitMs > 0) {
        await sleep(waitMs, signal);
        if (signal.aborted) return false;
      }
      if (this.now() >= bucket.cooldownUntil) return true;
    }
    return false;
  }

  private bumpSubmitBucketCooldown(bucketKey: string, retryAfterMs: number): void {
    const until = this.now() + retryAfterMs;
    const bucket = this.submitBuckets.get(bucketKey) ?? { nextSlotAt: 0, cooldownUntil: 0 };
    if (until > bucket.cooldownUntil) bucket.cooldownUntil = until;
    if (until > bucket.nextSlotAt) bucket.nextSlotAt = until;
    this.submitBuckets.set(bucketKey, bucket);
  }

  private enqueue(rec: TaskRecord): void {
    this.queue.push({
      id: rec.id,
      poolKey: this.poolKey(rec.capabilityId, rec.scenario, rec.scope),
      limit: resolvePolicy(rec.capabilitySnapshot).concurrency ?? Infinity,
    });
  }

  private acquireSlot(id: string, poolKey: string): void {
    this.slotOf.set(id, poolKey);
    this.activeBy.set(poolKey, (this.activeBy.get(poolKey) ?? 0) + 1);
  }

  private releaseSlot(id: string): void {
    const key = this.slotOf.get(id);
    if (key === undefined) return;
    this.slotOf.delete(id);
    this.activeBy.set(key, Math.max(0, (this.activeBy.get(key) ?? 1) - 1));
  }

  private dispatch(): void {
    if (this.stopped || this.mode !== "worker") return;
    for (let i = 0; i < this.queue.length; ) {
      if (this.slotOf.size >= this.maxConcurrency) break;
      const q = this.queue[i]!;
      if ((this.activeBy.get(q.poolKey) ?? 0) >= q.limit) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.acquireSlot(q.id, q.poolKey);
      void this.runTask(q.id).catch((e) => {
        this.log({ level: "error", msg: "runTask crashed", taskId: q.id, error: String(e) });
        void this.failCrashedSubmit(q.id, e).catch((err) => {
          // 存储不可用：记录保持原样，下次启动按崩溃恢复处理
          this.log({ level: "error", msg: "could not record crashed submit", taskId: q.id, error: String(err) });
          this.cleanup(q.id);
        });
      });
    }
  }

  /** 提交流程异常中断（通常是存储写入失败）。已写下 submitting 说明请求可能发出过，只能是 unknown。 */
  private async failCrashedSubmit(id: string, e: unknown): Promise<void> {
    const sent = (await this.store.get(id))?.submitting === true;
    await this.finish(id, sent ? "unknown" : "failed", {
      error: sent
        ? mkErr("OUTCOME_UNKNOWN", `Submit was interrupted by an internal error; the upstream may have accepted it. Not resent. (${String(e)})`, "unknown")
        : mkErr("CONFIG", `Internal error: ${String(e)}`, "unknown"),
    });
  }

  private backoffMs(pol: ResolvedPolicy, attempt: number): number {
    return Math.min(pol.retryMaxMs, pol.retryBaseMs * 2 ** (attempt - 1)) * (0.5 + this.random() * 0.5);
  }

  // ───────────────────────── 提交阶段 ─────────────────────────

  private async runTask(id: string, runOpts: { atomicClaim?: boolean } = {}): Promise<void> {
    const first = await this.store.get(id);
    if (!first || first.status !== "pending") {
      this.cleanup(id);
      return;
    }
    const def = first.capabilitySnapshot;
    const pol = resolvePolicy(def);
    const ctrl = new AbortController();
    this.controllers.set(id, ctrl);
    const startedAt = first.startedAt ?? this.now();
    const deadlineAt = first.deadlineAt ?? startedAt + pol.deadlineMs;

    for (let attempt = 1; ; attempt++) {
      if (this.stopped || ctrl.signal.aborted) return;
      const claimOpts: StoreUpdateOptions =
        runOpts.atomicClaim && attempt === 1
          ? { onlyIfStatusIn: ["pending"], onlyIfSubmitting: false }
          : { onlyIfStatusIn: ["pending"] };
      const rec = await this.save(
        id,
        { submitting: true, submitAttempts: first.submitAttempts + attempt, startedAt, deadlineAt },
        claimOpts,
      );
      if (!rec) {
        this.controllers.delete(id);
        return; // 已被取消或被其他无状态实例认领
      }

      const out = await this.attemptSubmit(rec, def, pol, deadlineAt, ctrl.signal);
      if (this.stopped || ctrl.signal.aborted || out.kind === "aborted") {
        this.controllers.delete(id);
        return;
      }

      switch (out.kind) {
        case "accepted":
          await this.onAccepted(rec, def, out.reply, out.used);
          return;
        case "fatal":
          await this.finish(id, "failed", { error: out.error });
          return;
        case "rejected": {
          const delay = out.retryAfterMs ?? this.backoffMs(pol, attempt);
          if (out.retry && attempt < pol.maxSubmitAttempts && this.now() + delay < deadlineAt) {
            await this.save(id, { submitting: false }, ["pending"]); // 确定没发出去
            await sleep(delay, ctrl.signal);
            continue;
          }
          const withDefaults = { ...out.error, retryable: out.error.code === "RATE_LIMIT" || out.error.code === "NETWORK" || out.error.code === "UPSTREAM_ERROR" };
          await this.finish(id, "failed", { error: out.match ? annotate(withDefaults, def.errors, out.match) : withDefaults, debug: out.debug });
          return;
        }
        case "ambiguous": {
          const delay = this.backoffMs(pol, attempt);
          if (pol.idempotent && attempt < pol.maxSubmitAttempts && this.now() + delay < deadlineAt) {
            await sleep(delay, ctrl.signal); // 幂等：用同一个 taskId 重发是安全的
            continue;
          }
          await this.finish(id, "unknown", { error: out.match ? annotate(out.error, def.errors, out.match) : out.error, debug: out.debug });
          return;
        }
      }
    }
  }

  /** 按声明解析某能力的静态部署配置：capabilityConfig > config > default；allowMissingDynamic=true 时跳过缺失必填检查（交由 configProvider 运行时解析） */
  private resolveConfig(def: CapabilityDef, allowMissingDynamic = false): { values: Record<string, ConfigValue>; problems: string[] } {
    const values: Record<string, ConfigValue> = {};
    const problems: string[] = [];
    for (const [name, decl] of Object.entries(def.config ?? {})) {
      const raw = this.capabilityConfig[def.id]?.[name] ?? this.config[name] ?? decl.default;
      if (raw === undefined) {
        if (!allowMissingDynamic && (decl.required ?? decl.default === undefined)) {
          problems.push(`config "${name}" is required but was not provided (pass it in ExecutorOptions.config / capabilityConfig, or declare a default)${decl.description ? ` — ${decl.description}` : ""}`);
        }
        continue;
      }
      const r = coerceConfig(decl, raw);
      if (r.ok) values[name] = r.value;
      else problems.push(`config "${name}": ${r.error}`);
    }
    return { values, problems };
  }

  /** 运行时解析单个配置项：configProvider > capabilityConfig > config > Schema default，均经过声明强校验 */
  private async resolveConfigValue(def: CapabilityDef, name: string, rctx: ResolveContext): Promise<ConfigValue | undefined> {
    const decl = def.config?.[name];
    if (!decl) return undefined;
    const provided = this.configProvider ? await this.configProvider(name, rctx) : undefined;
    const raw = provided ?? this.capabilityConfig[def.id]?.[name] ?? this.config[name] ?? decl.default;
    if (raw === undefined) return undefined;
    const r = coerceConfig(decl, raw);
    if (!r.ok) throw new TemplateError(`Invalid config "${name}": ${r.error}`);
    return r.value;
  }

  private async resolveConfigMap(def: CapabilityDef, rctx: ResolveContext): Promise<Record<string, ConfigValue>> {
    const out: Record<string, ConfigValue> = {};
    for (const name of Object.keys(def.config ?? {})) {
      const v = await this.resolveConfigValue(def, name, rctx);
      if (v !== undefined) out[name] = v;
    }
    return out;
  }

  private makeResolveCtx(rec: TaskRecord, phase: ResolveContext["phase"]): ResolveContext {
    return {
      taskId: rec.id,
      capabilityId: rec.capabilityId,
      ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
      ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
      phase,
    };
  }

  private makeCtx(vars: Record<string, unknown>, def: CapabilityDef, rctx: ResolveContext): { ctx: TemplateContext; used: Set<string> } {
    const used = new Set<string>();
    const cfgCache = new Map<string, ConfigValue | undefined>();
    return {
      used,
      ctx: {
        vars,
        config: async (name) => {
          if (cfgCache.has(name)) return cfgCache.get(name);
          const v = await this.resolveConfigValue(def, name, rctx);
          cfgCache.set(name, v);
          return v;
        },
        secret: async (name) => {
          const v = await this.secrets(name, rctx);
          if (v === undefined) throw new SecretNotFoundError(name, def.secrets?.[name]?.description);
          used.add(v);
          return v;
        },
      },
    };
  }

  private async artifactCtx(rec: TaskRecord, def: CapabilityDef, signal?: AbortSignal): Promise<ArtifactHookContext> {
    const rctx = this.makeResolveCtx(rec, "artifact");
    const values = await this.resolveConfigMap(def, rctx);
    return {
      taskId: rec.id,
      capabilityId: rec.capabilityId,
      ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
      ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
      driver: execOf(def).driver,
      config: Object.freeze({ ...values }),
      ...(signal ? { signal } : {}),
    };
  }

  private async attemptSubmit(
    rec: TaskRecord,
    def: CapabilityDef,
    pol: ResolvedPolicy,
    deadlineAt: number,
    signal: AbortSignal,
  ): Promise<SubmitOutcome> {
    let input: unknown = rec.input;
    if (this.artifacts.resolveInput) {
      try {
        input = await this.artifacts.resolveInput(clone(rec.input), await this.artifactCtx(rec, def, signal));
      } catch (e) {
        return { kind: "fatal", error: mkErr("ARTIFACT_ERROR", `resolveInput failed: ${(e as Error).message}`, false) };
      }
    }
    const rctx = this.makeResolveCtx(rec, "submit");
    const { ctx, used } = this.makeCtx({ input, taskId: rec.id }, def, rctx);
    const driver = this.driverOf(def);
    const paceIntervalMs = pol.minSubmitIntervalMs;
    const bucketKey = paceIntervalMs && paceIntervalMs > 0 ? this.resolveSubmitBucketKey(def, rec, pol) : undefined;
    if (bucketKey && paceIntervalMs && paceIntervalMs > 0) {
      const ok = await this.waitSubmitPace(bucketKey, paceIntervalMs, signal);
      if (!ok) return { kind: "aborted" };
    }
    const timeoutMs = Math.max(1, Math.min(pol.submitTimeoutMs, deadlineAt - this.now()));
    const t0 = this.now();
    let r: SubmitResult;
    try {
      r = await driver.submit(execOf(def) as Record<string, unknown>, this.driverCtx(rec, pol, ctx, used, signal, timeoutMs));
    } catch (e) {
      if (e instanceof TemplateError || e instanceof SecretNotFoundError) {
        const err = mkErr("CONFIG", e.message, false);
        await this.notifyAttempt({
          phase: "submit",
          taskId: rec.id,
          capabilityId: rec.capabilityId,
          ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
          ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
          attempt: Math.max(1, rec.submitAttempts),
          durationMs: Math.max(0, this.now() - t0),
          outcome: "fatal",
          error: err,
        });
        return { kind: "fatal", error: err };
      }
      throw e;
    }
    const durationMs = Math.max(0, this.now() - t0);
    await this.notifyAttempt({
      phase: "submit",
      taskId: rec.id,
      capabilityId: rec.capabilityId,
      ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
      ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
      attempt: Math.max(1, rec.submitAttempts),
      durationMs,
      outcome: signal.aborted ? "aborted" : r.kind,
      ...(r.kind === "accepted" && r.reply.status !== undefined
        ? { httpStatus: r.reply.status }
        : (r.kind === "rejected" || r.kind === "ambiguous") && r.reply?.status !== undefined
          ? { httpStatus: r.reply.status }
          : {}),
      ...(r.kind === "rejected" || r.kind === "ambiguous" || r.kind === "fatal" ? { error: r.error } : {}),
      ...(r.kind === "rejected" && r.retryAfterMs !== undefined ? { retryAfterMs: r.retryAfterMs } : {}),
    });
    if (signal.aborted || r.kind === "aborted") return { kind: "aborted" };
    if (r.kind === "accepted") return { kind: "accepted", reply: r.reply, used };
    if (r.kind === "fatal") return r;
    // 错误目录只做注释（hint / nextAction），不改错误码与重试逻辑。注释在最终失败时、默认值算完之后才应用（见 runTask）
    const debug = r.reply ? debugSnapshot(r.reply, (x) => redact(x, used)) : undefined;
    const match: MatchCtx | undefined = r.reply ? { scenario: rec.scenario, status: r.reply.status, text: redact(r.reply.text, used), json: r.reply.json } : undefined;
    if (r.kind === "rejected") {
      if (bucketKey && r.retryAfterMs && r.retryAfterMs > 0) {
        this.bumpSubmitBucketCooldown(bucketKey, r.retryAfterMs);
      }
      return { kind: "rejected", retry: r.retry, retryAfterMs: r.retryAfterMs, error: r.error, debug, match };
    }
    return { kind: "ambiguous", error: r.error, debug, match };
  }

  private driverOf(def: CapabilityDef): Driver {
    const name = execOf(def).driver;
    const d = this.drivers.get(name);
    // 注册时已经校验过；快照里的 driver 在本次运行中没有注册时走这里（例如换了宿主）
    if (!d) throw new TemplateError(`Execution driver "${name}" is not registered in this executor`);
    return d;
  }

  private driverCtx(rec: TaskRecord, pol: ResolvedPolicy, template: TemplateContext, used: Set<string>, signal: AbortSignal, timeoutMs: number): DriverContext {
    return {
      taskId: rec.id,
      capabilityId: rec.capabilityId,
      scenario: rec.scenario,
      ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
      policy: pol,
      template,
      signal,
      timeoutMs,
      now: this.now,
      redact: (x) => redact(x, used),
    };
  }

  private pollTiming(def: CapabilityDef) {
    const t = this.drivers.get(execOf(def).driver)?.pollTiming?.(execOf(def) as Record<string, unknown>) ?? {};
    return {
      intervalMs: t.intervalMs ?? DEFAULT_POLL_TIMING.intervalMs,
      backoff: t.backoff ?? DEFAULT_POLL_TIMING.backoff,
      maxIntervalMs: t.maxIntervalMs ?? DEFAULT_POLL_TIMING.maxIntervalMs,
    };
  }

  private async onAccepted(rec: TaskRecord, def: CapabilityDef, reply: DriverReply, used: Set<string>): Promise<void> {
    const debug = debugSnapshot(reply, (s) => redact(s, used));
    if (def.completion.mode === "sync") {
      await this.completeWithBody(rec, def, reply.json ?? reply.text, debug, used);
      return;
    }
    const raw = extract(reply.json, def.completion.remoteId!);
    if (raw === undefined || raw === null || raw === "") {
      await this.finish(rec.id, "unknown", {
        debug,
        error: mkErr("OUTCOME_UNKNOWN", `Upstream accepted the request but no remote id was found at ${def.completion.remoteId}; cannot track it.`, true),
      });
      return;
    }
    const remoteId = String(raw);
    const poll = this.pollTiming(def);
    const saved = await this.save(
      rec.id,
      { status: "running", submitting: false, remoteId, debug, nextPollAt: this.now() + poll.intervalMs },
      ["pending"],
    );
    if (!saved) {
      // 响应到达前被取消：远端任务已存在，尽力取消
      await this.sendRemoteCancel({ ...rec, remoteId });
      return;
    }
    this.controllers.delete(rec.id);
    if (this.mode === "worker") {
      if (!this.slotOf.has(rec.id)) this.acquireSlot(rec.id, this.poolKey(rec.capabilityId, rec.scenario, rec.scope));
      this.schedulePoll(rec.id, poll.intervalMs);
    }
  }

  // ───────────────────────── 轮询阶段 ─────────────────────────

  /** 对外视图：附上不落库的等待状态 */
  private view(r: TaskRecord): Task {
    const wait = r.status === "running" ? this.waiting.get(r.id) : undefined;
    return wait ? { ...toPublic(r), waitingForCredentials: { ...wait } } : toPublic(r);
  }

  private credentialWait(e: SecretNotFoundError): CredentialWait {
    return { reason: "missing_secret", secret: e.secretName, message: e.message };
  }

  /** 不发请求，先看轮询模板必需的密钥是否都能取到。取密钥时的其他异常留给正常轮询去归类。 */
  private async missingPollSecret(rec: TaskRecord): Promise<CredentialWait | undefined> {
    const def = rec.capabilitySnapshot;
    const exec = execOf(def);
    const uses: RefUse[] = [];
    for (const t of this.drivers.get(exec.driver)?.templates(exec, "") ?? []) if (t.phase === "poll") collectRefs(t.value, t.where, uses, []);
    const names = new Set(uses.flatMap(({ ref }) => (ref.kind === "secret" && !ref.optional ? [ref.name] : [])));
    for (const name of names) {
      try {
        if ((await this.secrets(name, this.makeResolveCtx(rec, "poll"))) === undefined) {
          return this.credentialWait(new SecretNotFoundError(name, def.secrets?.[name]?.description));
        }
      } catch (e) {
        return e instanceof SecretNotFoundError ? this.credentialWait(e) : undefined;
      }
    }
    return undefined;
  }

  /** 没有在跟踪的时间（暂停或执行器未运行）不计入 deadline；updatedAt 是最后一次推进的时间 */
  private pausedDeadline(rec: TaskRecord): Pick<Partial<TaskRecord>, "deadlineAt"> {
    return rec.deadlineAt === undefined ? {} : { deadlineAt: rec.deadlineAt + Math.max(0, this.now() - rec.updatedAt) };
  }

  /** 暂停轮询并让出槽位，避免挡住凭证正常的任务 */
  private async beginWait(id: string, wait: CredentialWait, wakeSeq: number): Promise<TaskRecord | undefined> {
    const rec = await this.store.get(id);
    if (this.stopped || rec?.status !== "running") return rec;
    if (this.wakeSeq !== wakeSeq) {
      this.schedulePoll(id, 0); // 这次用的可能是旧凭证，期间已有人唤醒：用新凭证再问一次，不丢唤醒
      return rec;
    }
    this.cleanup(id);
    this.waiting.set(id, wait);
    this.emitUpdate(rec);
    return rec;
  }

  /** 结束等待并重新占用槽位（与重启恢复一致，不受并发上限阻塞）；由调用方安排轮询 */
  private async endWait(rec: TaskRecord): Promise<TaskRecord | undefined> {
    const wait = this.waiting.get(rec.id);
    if (!wait) return undefined; // 已被另一次调用恢复
    this.waiting.delete(rec.id);
    let saved: TaskRecord | undefined;
    try {
      saved = await this.save(rec.id, { ...this.pausedDeadline(rec), nextPollAt: this.now() }, ["running"]);
    } catch (e) {
      if (!this.stopped) this.waiting.set(rec.id, wait); // 没写成就继续等待，可以再次唤醒
      throw e;
    }
    if (saved && !this.stopped) this.acquireSlot(rec.id, this.poolKey(rec.capabilityId, rec.scenario, rec.scope));
    return saved;
  }

  private schedulePoll(id: string, delayMs: number): void {
    if (this.stopped || this.mode !== "worker") return;
    const old = this.timers.get(id);
    if (old) clearTimeout(old);
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        void this.pollTask(id, { fromWorker: true }).catch((e) => {
          this.log({ level: "error", msg: "pollOnce crashed", taskId: id, error: String(e) });
          void this.finish(id, "failed", { error: mkErr("CONFIG", `Internal error: ${String(e)}`, true) }, ["running"]).catch((err) => {
            this.log({ level: "error", msg: "could not record crashed poll", taskId: id, error: String(err) });
            this.cleanup(id);
          });
        });
      }, Math.max(0, delayMs)),
    );
  }

  private pollDelay(def: CapabilityDef, pollCount: number): number {
    const p = this.pollTiming(def);
    const base = Math.min(p.maxIntervalMs, p.intervalMs * p.backoff ** pollCount);
    return Math.max(1, Math.round(base * (0.9 + this.random() * 0.2)));
  }

  private async pollTask(
    id: string,
    opts: { force?: boolean; leaseMs?: number; fromWorker: boolean },
  ): Promise<{ task: Task | undefined; polled: boolean }> {
    if (this.stopped) return { task: undefined, polled: false };
    let rec = await this.store.get(id);
    if (!rec) {
      this.cleanup(id);
      return { task: undefined, polled: false };
    }
    if (rec.status !== "running") {
      this.cleanup(id);
      return { task: this.view(rec), polled: false };
    }
    if (this.waiting.has(id)) rec = (await this.endWait(rec)) ?? rec; // 直接调用 pollOnce 等于主动重试
    const wakeSeq = this.wakeSeq;
    const def = rec.capabilitySnapshot;
    const pol = resolvePolicy(def);
    const now = this.now();
    const pastDeadline = rec.deadlineAt !== undefined && now >= rec.deadlineAt;

    if (!opts.fromWorker) {
      if (!opts.force && !pastDeadline && rec.nextPollAt !== undefined && now < rec.nextPollAt) {
        return { task: this.view(rec), polled: false };
      }
      const leaseMs = Math.max(100, opts.leaseMs ?? Math.max(pol.pollTimeoutMs + 5_000, 30_000));
      const claimLte = opts.force ? undefined : pastDeadline ? (rec.nextPollAt ?? now) : now;
      const leaseUntil = Math.max(now, rec.nextPollAt ?? now) + leaseMs;
      const claimed = await this.store.update(
        id,
        { nextPollAt: leaseUntil, updatedAt: now },
        {
          onlyIfStatusIn: ["running"],
          ...(claimLte !== undefined ? { onlyIfNextPollAtLte: claimLte } : {}),
        },
      );
      if (!claimed) {
        const latest = await this.store.get(id);
        return { task: latest ? this.view(latest) : undefined, polled: false };
      }
      rec = claimed;
    }

    let ctrl = this.controllers.get(id);
    if (!ctrl) this.controllers.set(id, (ctrl = new AbortController()));
    const signal = ctrl.signal;

    const resultOf = async (known?: TaskRecord): Promise<{ task: Task | undefined; polled: boolean }> => {
      if (opts.fromWorker || this.stopped) return { task: undefined, polled: true };
      return { task: known ? this.view(known) : await this.get(id), polled: true };
    };

    try {
      if (rec.deadlineAt !== undefined && this.now() >= rec.deadlineAt) {
        const remoteCancelled = await this.sendRemoteCancel(rec);
        const done = await this.finish(id, "failed", {
          remoteCancelled,
          error: mkErr("TIMEOUT", `Deadline of ${pol.deadlineMs}ms exceeded while the remote task was still running`, true, { retryable: true }),
        }, ["running"]);
        return resultOf(done);
      }

      const rctx = this.makeResolveCtx(rec, "poll");
      const { ctx, used } = this.makeCtx({ input: rec.input, taskId: rec.id, remoteId: rec.remoteId }, def, rctx);
      const driver = this.driverOf(def);
      if (!driver.poll) {
        const done = await this.finish(id, "failed", { error: mkErr("CONFIG", `Execution driver "${driver.name}" cannot poll`, true) }, ["running"]);
        return resultOf(done);
      }
      const t0 = this.now();
      let pr: PollResult;
      try {
        pr = await driver.poll(execOf(def) as Record<string, unknown>, this.driverCtx(rec, pol, ctx, used, signal, pol.pollTimeoutMs));
      } catch (e) {
        if (this.stopped || signal.aborted) return { task: undefined, polled: false };
        if (this.waitForCredentials && e instanceof SecretNotFoundError) {
          return resultOf(await this.beginWait(id, this.credentialWait(e), wakeSeq));
        }
        const err = mkErr("CONFIG", (e as Error).message, true);
        await this.notifyAttempt({
          phase: "poll",
          taskId: rec.id,
          capabilityId: rec.capabilityId,
          ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
          ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
          attempt: rec.pollCount + 1,
          durationMs: Math.max(0, this.now() - t0),
          outcome: "fatal",
          error: err,
        });
        const done = await this.finish(id, "failed", { error: err }, ["running"]);
        return resultOf(done);
      }
      await this.notifyAttempt({
        phase: "poll",
        taskId: rec.id,
        capabilityId: rec.capabilityId,
        ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
        ...(rec.scope !== undefined ? { scope: clone(rec.scope) } : {}),
        attempt: rec.pollCount + 1,
        durationMs: Math.max(0, this.now() - t0),
        outcome: this.stopped || signal.aborted ? "aborted" : pr.kind,
        ...(pr.kind === "reply" && pr.reply.status !== undefined
          ? { httpStatus: pr.reply.status }
          : (pr.kind === "transient" || pr.kind === "fatal") && pr.reply?.status !== undefined
            ? { httpStatus: pr.reply.status }
            : {}),
        ...(pr.kind === "transient" || pr.kind === "fatal" ? { error: pr.error } : {}),
        ...(pr.kind === "transient" && pr.retryAfterMs !== undefined ? { retryAfterMs: pr.retryAfterMs } : {}),
      });
      if (this.stopped || signal.aborted || pr.kind === "aborted") {
        return { task: undefined, polled: false };
      }

      const ann = (e: TaskError, reply?: DriverReply) =>
        reply ? annotate(e, def.errors, { scenario: rec.scenario, status: reply.status, text: redact(reply.text, used), json: reply.json }) : e;
      if (pr.kind === "transient") {
        await this.pollFailure(rec, pol, ann(pr.error, pr.reply), pr.retryAfterMs, pr.reply ? debugSnapshot(pr.reply, (x) => redact(x, used)) : undefined);
        return resultOf();
      }
      if (pr.kind === "fatal") {
        if (this.waitForCredentials && pr.error.code === "AUTH") {
          return resultOf(await this.beginWait(id, { reason: "auth_rejected", message: pr.error.message }, wakeSeq));
        }
        const done = await this.finish(id, "failed", { ...(pr.reply ? { debug: debugSnapshot(pr.reply, (x) => redact(x, used)) } : {}), error: ann(pr.error, pr.reply) }, ["running"]);
        return resultOf(done);
      }
      const res = pr.reply;
      const s = res.status;
      const debug = debugSnapshot(res, (x) => redact(x, used));
      if (res.json === undefined) {
        await this.pollFailure(rec, pol, mkErr("RESULT_INVALID", "Poll response is not JSON", true), undefined, debug);
        return resultOf();
      }

      const st = def.completion.status!;
      const rawStatus = extract(res.json, st.path);
      if (rawStatus === undefined || rawStatus === null) {
        await this.pollFailure(rec, pol, mkErr("RESULT_INVALID", `No status found at ${st.path}`, true), undefined, debug);
        return resultOf();
      }
      const mapped = st.map[String(rawStatus)] ?? st.default;
      if (!mapped) {
        const done = await this.finish(id, "failed", {
          debug,
          error: mkErr("RESULT_INVALID", `Unmapped remote status "${String(rawStatus)}" (add it to completion.status.map or set a default)`, true),
        }, ["running"]);
        return resultOf(done);
      }

      if (mapped === "running") {
        let progress = rec.progress;
        if (def.completion.progress) {
          const p = Number(extract(res.json, def.completion.progress));
          if (Number.isFinite(p)) progress = Math.min(1, Math.max(0, p));
        }
        const count = rec.pollCount + 1;
        const delay = this.pollDelay(def, count);
        const updated = await this.save(id, { pollCount: count, pollFailures: 0, progress, debug, nextPollAt: this.now() + delay }, ["running"]);
        if (this.mode === "worker") this.schedulePoll(id, delay);
        return resultOf(updated);
      } else if (mapped === "succeeded") {
        await this.completeWithBody(rec, def, res.json, debug, used);
        return resultOf();
      } else if (mapped === "unknown") {
        const msg = def.completion.error ? extract(res.json, def.completion.error) : undefined;
        const done = await this.finish(id, "unknown", {
          debug,
          error: annotate(
            mkErr("OUTCOME_UNKNOWN", msg !== undefined ? String(msg) : `Remote task reported unknown status "${String(rawStatus)}"`, "unknown"),
            def.errors,
            { scenario: rec.scenario, status: s, text: redact(res.text, used), json: res.json },
          ),
        }, ["running"]);
        return resultOf(done);
      } else {
        const msg = def.completion.error ? extract(res.json, def.completion.error) : undefined;
        const done = await this.finish(id, "failed", {
          debug,
          error: annotate(mkErr("REMOTE_TASK_FAILED", msg !== undefined ? String(msg) : "Remote task reported failure", true), def.errors, {
            scenario: rec.scenario, status: s, text: redact(res.text, used), json: res.json,
          }),
        }, ["running"]);
        return resultOf(done);
      }
    } finally {
      if (!opts.fromWorker) this.controllers.delete(id);
    }
  }

  private async pollFailure(rec: TaskRecord, pol: ResolvedPolicy, error: TaskError, retryAfterMs?: number, debug?: unknown): Promise<void> {
    const failures = rec.pollFailures + 1;
    if (failures >= pol.maxPollFailures) {
      await this.finish(rec.id, "failed", {
        debug,
        error: { ...error, message: `Polling failed ${failures} times in a row: ${error.message}` },
      }, ["running"]);
      return;
    }
    const delay = Math.max(retryAfterMs ?? 0, this.pollDelay(rec.capabilitySnapshot, rec.pollCount + failures));
    await this.save(rec.id, { pollFailures: failures, nextPollAt: this.now() + delay, ...(debug !== undefined ? { debug } : {}) }, ["running"]);
    if (this.mode === "worker") this.schedulePoll(rec.id, delay);
  }

  // ───────────────────────── 结果 / 取消 / 状态写入 ─────────────────────────

  private async completeWithBody(rec: TaskRecord, def: CapabilityDef, body: unknown, debug: unknown, used: Set<string>): Promise<void> {
    const from: TaskStatus[] = ["pending", "running"];
    const spec = def.completion.result;
    let result: unknown;
    if (typeof spec === "string") result = extract(body, spec);
    else if (isPlainObject(spec)) {
      // 声明式整形：开发者自己决定结果里要哪些字段
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(spec)) {
        if (typeof v === "string") {
          const x = extract(body, v);
          if (x !== undefined) out[k] = x;
        } else out[k] = clone(v.const);
      }
      result = Object.keys(out).length ? out : undefined;
    } else result = body;
    if (result === undefined) {
      await this.finish(rec.id, "failed", {
        debug,
        error: mkErr("RESULT_INVALID", `No result found at ${typeof spec === "string" ? spec : "any of the completion.result mapped paths"}`, true),
      }, from);
      return;
    }
    const rh = this.hooks.get(def.id)?.result;
    if (rh) {
      try {
        result = await rh.run(result, { body, input: rec.input, scenario: rec.scenario, taskId: rec.id });
      } catch (e) {
        await this.finish(rec.id, "failed", { debug, error: mkErr("RESULT_INVALID", `result hook threw: ${(e as Error).message}`, true) }, from);
        return;
      }
      if (result === undefined) {
        await this.finish(rec.id, "failed", { debug, error: mkErr("RESULT_INVALID", "result hook returned undefined", true) }, from);
        return;
      }
    }
    result = redactDeep(result, used); // 上游若把密钥回显进结果，落库前打码
    if (this.artifacts.materializeOutput) {
      try {
        result = await this.artifacts.materializeOutput(result, await this.artifactCtx(rec, def, this.controllers.get(rec.id)?.signal));
      } catch (e) {
        await this.finish(rec.id, "failed", {
          debug,
          error: mkErr("ARTIFACT_ERROR", `materializeOutput failed: ${(e as Error).message}`, true),
        }, from);
        return;
      }
    }
    const { validateOutput } = compile(def, rec.scenario);
    if (validateOutput && !validateOutput(result)) {
      await this.finish(rec.id, "failed", {
        debug,
        error: mkErr("RESULT_INVALID", `Result does not match output schema: ${formatAjvErrors(validateOutput.errors)}`, true, { details: validateOutput.errors }),
      }, from);
      return;
    }
    await this.finish(rec.id, "succeeded", { result, progress: 1, debug }, from);
  }

  /** 尽力而为的远端取消；返回远端是否确认接受 */
  private async sendRemoteCancel(rec: TaskRecord): Promise<boolean> {
    const def = rec.capabilitySnapshot;
    const exec = execOf(def) as Record<string, unknown>;
    const driver = this.drivers.get(execOf(def).driver);
    if (!driver?.cancel || !driver.supportsCancel(exec) || !rec.remoteId) return false;
    try {
      const pol = resolvePolicy(def);
      const rctx = this.makeResolveCtx(rec, "cancel");
      const { ctx, used } = this.makeCtx({ input: rec.input, taskId: rec.id, remoteId: rec.remoteId }, def, rctx);
      return await driver.cancel(exec, this.driverCtx(rec, pol, ctx, used, new AbortController().signal, pol.cancelTimeoutMs));
    } catch (e) {
      this.log({ level: "warn", msg: "remote cancel failed", taskId: rec.id, error: String(e) });
      return false;
    }
  }

  private async save(
    id: string,
    patch: Partial<Omit<TaskRecord, "id">>,
    cond?: TaskStatus[] | StoreUpdateOptions,
  ): Promise<TaskRecord | undefined> {
    const opts: StoreUpdateOptions | undefined = Array.isArray(cond) ? { onlyIfStatusIn: cond } : cond;
    const rec = await this.store.update(id, { ...patch, updatedAt: this.now() }, opts);
    if (rec) this.emitUpdate(rec);
    return rec;
  }

  private async finish(
    id: string,
    status: Extract<TaskStatus, "succeeded" | "failed" | "unknown" | "cancelled">,
    patch: Partial<Omit<TaskRecord, "id" | "status">> = {},
    from: TaskStatus[] = ["pending", "running"],
  ): Promise<TaskRecord | undefined> {
    const rec = await this.save(id, { ...patch, status, submitting: false, nextPollAt: undefined, finishedAt: this.now() }, from);
    if (rec) {
      this.cleanup(id);
      await this.notifyTerminal(rec, status === "cancelled" ? "cancel" : "finish");
    }
    return rec;
  }

  private async notifyAttempt(ctx: AttemptResultContext): Promise<void> {
    if (!this.lifecycleHooks.onAttemptResult) return;
    try {
      await this.lifecycleHooks.onAttemptResult(ctx);
    } catch (e) {
      this.log({ level: "warn", msg: "onAttemptResult hook threw", taskId: ctx.taskId, error: String(e) });
    }
  }

  private async notifyTerminal(rec: TaskRecord, reason: AfterTerminalContext["reason"]): Promise<void> {
    if (!this.lifecycleHooks.afterTerminal) return;
    try {
      await this.lifecycleHooks.afterTerminal({ task: this.view(rec), reason });
    } catch (e) {
      this.log({ level: "warn", msg: "afterTerminal hook threw", taskId: rec.id, error: String(e) });
    }
  }

  private cleanup(id: string): void {
    this.waiting.delete(id);
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    this.controllers.delete(id);
    this.releaseSlot(id);
    this.dispatch();
  }

  private emitUpdate(rec: TaskRecord): void {
    try {
      this.emit("update", this.view(rec));
    } catch (e) {
      this.log({ level: "error", msg: "update listener threw", taskId: rec.id, error: String(e) });
    }
  }
}

export async function createExecutor(opts: ExecutorOptions, capabilities: CapabilityDef[] = []): Promise<Executor> {
  const ex = new Executor(opts);
  for (const c of capabilities) ex.register(c);
  await ex.start();
  return ex;
}
