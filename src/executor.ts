import { annotate, defaultNextAction, normalizeRules, type MatchCtx } from "./catalog.js";
import { execOf } from "./execution.js";
import { Emitter } from "./emitter.js";
import type { CapabilityReport } from "./analyze.js";
import { CapabilityError, CapabilityNotFoundError, ClientRequestConflictError, ResolveError, ScenarioError, SecretNotFoundError, StoreInUseError, TemplateError } from "./errors.js";
import { DEFAULT_POLL_TIMING, taskError, type Driver, type DriverContext, type DriverRegistry, type DriverReply, type PollResult, type SubmitResult } from "./driver.js";
import { builtinDrivers } from "./drivers/index.js";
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
import {
  isTerminal,
  type ArtifactHookContext,
  type ArtifactHooks,
  type CapabilityCard,
  type CapabilityDef,
  type ConfigValue,
  type ErrorCode,
  type ListFilter,
  type Logger,
  type SecretProvider,
  type Store,
  type SubmitOptions,
  type Task,
  type TaskError,
  type TaskRecord,
  type TaskStatus,
  type Resolution,
  type ResolveInput,
  type ResultHook,
  type ValidationHook,
} from "./types.js";
import { clone, extract, fillMissing, isPlainObject, redact, redactDeep, sleep, uuidv7 } from "./util.js";

export interface ExecutorOptions {
  store: Store;
  /** 密钥提供者；密钥只在发请求时取用，不落库 */
  secrets?: SecretProvider;
  fetch?: typeof fetch;
  /**
   * 部署层默认值（键为能力 id，或 `id#场景` 仅对该场景生效，后者优先）：优先级低于调用方、高于 intentMap 与 Schema default。
   * 只补该场景可见的字段，其余静默忽略（不会因此破坏其他场景）。
   */
  defaults?: Record<string, Record<string, unknown>>;
  /**
   * 部署期配置（非密钥），供 `{{config.NAME}}` 引用，如 base URL。值可以是字符串（例如来自环境变量），
   * 会按能力里的声明转成 number/boolean。优先级：capabilityConfig > config > 能力声明的 default。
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
  /** 全局最大在途任务数，默认 32 */
  maxConcurrency?: number;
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

const mkErr = taskError;

const extensionsOf = (o: object): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => k.startsWith("x-")));

export function toPublic(r: TaskRecord): Task {
  return {
    id: r.id,
    capabilityId: r.capabilityId,
    scenario: r.scenario,
    capabilityVersion: r.capabilityVersion,
    status: r.status,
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

/** 每个 Store 对象当前归哪个执行器（单实例：同一个存储不能被两个执行器同时使用） */
const storeOwners = new WeakMap<object, object>();

export class Executor extends Emitter {
  private readonly store: Store;
  private readonly secrets: SecretProvider;
  private readonly drivers: DriverRegistry;
  private readonly defaults: Record<string, Record<string, unknown>>;
  private readonly artifacts: ArtifactHooks;
  private readonly config: Record<string, ConfigValue>;
  private readonly capabilityConfig: Record<string, Record<string, ConfigValue>>;
  private readonly maxConcurrency: number;
  private readonly retentionMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly random: () => number;

  private caps = new Map<string, CapabilityDef>();
  private hooks = new Map<string, { validate?: ValidationHook; result?: ResultHook }>(); // 函数不能进 JSON 快照，单独存
  private queue: Array<{ id: string; capabilityId: string; limit: number }> = [];
  private slotOf = new Map<string, string>(); // taskId → capabilityId
  private activeBy = new Map<string, number>(); // capabilityId → 在途数
  private timers = new Map<string, NodeJS.Timeout>();
  private controllers = new Map<string, AbortController>();
  private housekeeping?: NodeJS.Timeout;
  private started = false;
  private stopped = false;

  constructor(opts: ExecutorOptions) {
    super();
    this.setMaxListeners(0);
    this.store = opts.store;
    this.secrets = opts.secrets ?? (() => undefined);
    const reg = new Map<string, Driver>();
    for (const d of builtinDrivers(opts)) reg.set(d.name, d);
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
    this.config = opts.config ?? {};
    this.capabilityConfig = opts.capabilityConfig ?? {};
    this.maxConcurrency = opts.maxConcurrency ?? 32;
    this.retentionMs = opts.retentionMs ?? 30 * DAY;
    this.log = opts.logger ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  // ───────────────────────── 注册 ─────────────────────────

  /** 注册能力。定义有问题（语法、引用不存在等）会抛 CapabilityError；可疑之处通过返回值与 logger 报告。 */
  register(def: CapabilityDef): CapabilityReport {
    const report = validateCapability(def, { drivers: this.drivers });
    const { problems } = this.resolveConfig(def);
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
    const cache = new Map<string, boolean>();
    for (const def of this.caps.values()) {
      for (const [name, decl] of Object.entries(def.secrets ?? {})) {
        if (decl.required === false) continue;
        let has = cache.get(name);
        if (has === undefined) {
          const v = await this.secrets(name);
          cache.set(name, (has = v !== undefined && v !== ""));
        }
        if (!has) missing.push({ capabilityId: def.id, secret: name, ...(decl.description ? { description: decl.description } : {}) });
      }
    }
    return { ok: missing.length === 0, missing };
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  /** 崩溃恢复并开始工作。createExecutor() 会自动调用。 */
  async start(): Promise<void> {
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
      this.acquireSlot(rec.id, rec.capabilityId);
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
  }

  // ───────────────────────── 对外 API ─────────────────────────

  /**
   * 立即返回 taskId。入参不合法时任务直接是 failed(VALIDATION)，调用方只需一条处理路径。
   * `address` 是能力 id；能力定义了场景时写成 `id#场景`（地址写错属于调用方式错误，直接抛 ScenarioError）。
   */
  async submit(address: string, params: unknown, opts: SubmitOptions = {}): Promise<{ taskId: string }> {
    if (this.stopped || !this.started) throw new Error("Executor is not running");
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

    if (opts.clientRequestId) {
      const dup = await this.store.findByClientRequestId(id, opts.clientRequestId, scenario);
      if (dup) return { taskId: dup.id };
    }

    const prepared = await this.prepareInput(def, scenario, params);
    const now = this.now();
    const rec: TaskRecord = {
      id: uuidv7(now),
      capabilityId: def.id,
      scenario,
      capabilityVersion: capabilityVersion(def),
      capabilitySnapshot: def,
      status: prepared.ok ? "pending" : "failed",
      submitting: false,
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
        if (dup) return { taskId: dup.id };
      }
      throw e;
    }
    this.emitUpdate(rec);
    if (prepared.ok) {
      this.enqueue(rec);
      this.dispatch();
    }
    return { taskId: rec.id };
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
    if (input.outcome === "track") {
      this.acquireSlot(taskId, rec.capabilityId);
      this.schedulePoll(taskId, 0);
    }
    return toPublic(done);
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
    return rec ? toPublic(rec) : undefined;
  }

  async list(filter: ListFilter = {}): Promise<{ items: Task[]; nextCursor?: string }> {
    const r = await this.store.list(filter);
    return { items: r.items.map(toPublic), nextCursor: r.nextCursor };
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

  async cancel(taskId: string): Promise<Task | undefined> {
    let rec = await this.store.get(taskId);
    if (!rec) return undefined;
    if (isTerminal(rec.status)) return toPublic(rec);

    if (rec.status === "pending") {
      this.queue = this.queue.filter((q) => q.id !== taskId);
      this.controllers.get(taskId)?.abort(); // 正在发送提交请求的话，不再等待
      const done = await this.finish(taskId, "cancelled", { remoteCancelled: false }, ["pending"]);
      if (done) return toPublic(done);
      rec = await this.store.get(taskId); // 刚好转成了 running
      if (!rec || isTerminal(rec.status)) return rec ? toPublic(rec) : undefined;
    }

    // running
    this.controllers.get(taskId)?.abort();
    const t = this.timers.get(taskId);
    if (t) clearTimeout(t);
    this.timers.delete(taskId);
    const remoteCancelled = await this.sendRemoteCancel(rec);
    const done = await this.finish(taskId, "cancelled", { remoteCancelled }, ["running"]);
    return done ? toPublic(done) : this.get(taskId);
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

  private enqueue(rec: TaskRecord): void {
    this.queue.push({
      id: rec.id,
      capabilityId: rec.capabilityId,
      limit: resolvePolicy(rec.capabilitySnapshot).concurrency ?? Infinity,
    });
  }

  private acquireSlot(id: string, capabilityId: string): void {
    this.slotOf.set(id, capabilityId);
    this.activeBy.set(capabilityId, (this.activeBy.get(capabilityId) ?? 0) + 1);
  }

  private releaseSlot(id: string): void {
    const cap = this.slotOf.get(id);
    if (cap === undefined) return;
    this.slotOf.delete(id);
    this.activeBy.set(cap, Math.max(0, (this.activeBy.get(cap) ?? 1) - 1));
  }

  private dispatch(): void {
    if (this.stopped) return;
    for (let i = 0; i < this.queue.length; ) {
      if (this.slotOf.size >= this.maxConcurrency) break;
      const q = this.queue[i]!;
      if ((this.activeBy.get(q.capabilityId) ?? 0) >= q.limit) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.acquireSlot(q.id, q.capabilityId);
      void this.runTask(q.id).catch((e) => {
        this.log({ level: "error", msg: "runTask crashed", taskId: q.id, error: String(e) });
        void this.finish(q.id, "failed", { error: mkErr("CONFIG", `Internal error: ${String(e)}`, "unknown") });
      });
    }
  }

  private backoffMs(pol: ResolvedPolicy, attempt: number): number {
    return Math.min(pol.retryMaxMs, pol.retryBaseMs * 2 ** (attempt - 1)) * (0.5 + this.random() * 0.5);
  }

  // ───────────────────────── 提交阶段 ─────────────────────────

  private async runTask(id: string): Promise<void> {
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
      const rec = await this.save(
        id,
        { submitting: true, submitAttempts: first.submitAttempts + attempt, startedAt, deadlineAt },
        ["pending"],
      );
      if (!rec) return; // 已被取消

      const out = await this.attemptSubmit(rec, def, pol, deadlineAt, ctrl.signal);
      if (this.stopped || ctrl.signal.aborted || out.kind === "aborted") return;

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

  /** 按声明解析某能力的部署配置：capabilityConfig > config > default；缺失/类型/格式问题收集到 problems */
  private resolveConfig(def: CapabilityDef): { values: Record<string, ConfigValue>; problems: string[] } {
    const values: Record<string, ConfigValue> = {};
    const problems: string[] = [];
    for (const [name, decl] of Object.entries(def.config ?? {})) {
      const raw = this.capabilityConfig[def.id]?.[name] ?? this.config[name] ?? decl.default;
      if (raw === undefined) {
        if (decl.required ?? decl.default === undefined) {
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

  private makeCtx(vars: Record<string, unknown>, def: CapabilityDef): { ctx: TemplateContext; used: Set<string> } {
    const used = new Set<string>();
    const { values: cfg } = this.resolveConfig(def);
    return {
      used,
      ctx: {
        vars,
        config: (name) => cfg[name],
        secret: async (name) => {
          const v = await this.secrets(name);
          if (v === undefined) throw new SecretNotFoundError(name, def.secrets?.[name]?.description);
          used.add(v);
          return v;
        },
      },
    };
  }

  private artifactCtx(rec: TaskRecord, def: CapabilityDef, signal?: AbortSignal): ArtifactHookContext {
    const { values } = this.resolveConfig(def);
    return {
      taskId: rec.id,
      capabilityId: rec.capabilityId,
      ...(rec.scenario !== undefined ? { scenario: rec.scenario } : {}),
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
        input = await this.artifacts.resolveInput(clone(rec.input), this.artifactCtx(rec, def, signal));
      } catch (e) {
        return { kind: "fatal", error: mkErr("ARTIFACT_ERROR", `resolveInput failed: ${(e as Error).message}`, false) };
      }
    }
    const { ctx, used } = this.makeCtx({ input, taskId: rec.id }, def);
    const driver = this.driverOf(def);
    const timeoutMs = Math.max(1, Math.min(pol.submitTimeoutMs, deadlineAt - this.now()));
    let r: SubmitResult;
    try {
      r = await driver.submit(execOf(def) as Record<string, unknown>, this.driverCtx(rec, pol, ctx, used, signal, timeoutMs));
    } catch (e) {
      if (e instanceof TemplateError || e instanceof SecretNotFoundError) return { kind: "fatal", error: mkErr("CONFIG", e.message, false) };
      throw e;
    }
    if (signal.aborted || r.kind === "aborted") return { kind: "aborted" };
    if (r.kind === "accepted") return { kind: "accepted", reply: r.reply, used };
    if (r.kind === "fatal") return r;
    // 错误目录只做注释（hint / nextAction），不改错误码与重试逻辑。注释在最终失败时、默认值算完之后才应用（见 runTask）
    const debug = r.reply ? debugSnapshot(r.reply, (x) => redact(x, used)) : undefined;
    const match: MatchCtx | undefined = r.reply ? { scenario: rec.scenario, status: r.reply.status, text: redact(r.reply.text, used), json: r.reply.json } : undefined;
    if (r.kind === "rejected") return { kind: "rejected", retry: r.retry, retryAfterMs: r.retryAfterMs, error: r.error, debug, match };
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
    return { taskId: rec.id, scenario: rec.scenario, policy: pol, template, signal, timeoutMs, now: this.now, redact: (x) => redact(x, used) };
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
    this.schedulePoll(rec.id, poll.intervalMs);
  }

  // ───────────────────────── 轮询阶段 ─────────────────────────

  private schedulePoll(id: string, delayMs: number): void {
    if (this.stopped) return;
    const old = this.timers.get(id);
    if (old) clearTimeout(old);
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        void this.pollOnce(id).catch((e) => {
          this.log({ level: "error", msg: "pollOnce crashed", taskId: id, error: String(e) });
          void this.finish(id, "failed", { error: mkErr("CONFIG", `Internal error: ${String(e)}`, true) }, ["running"]);
        });
      }, Math.max(0, delayMs)),
    );
  }

  private pollDelay(def: CapabilityDef, pollCount: number): number {
    const p = this.pollTiming(def);
    const base = Math.min(p.maxIntervalMs, p.intervalMs * p.backoff ** pollCount);
    return Math.max(1, base * (0.9 + this.random() * 0.2));
  }

  private async pollOnce(id: string): Promise<void> {
    if (this.stopped) return;
    const rec = await this.store.get(id);
    if (!rec || rec.status !== "running") {
      this.cleanup(id);
      return;
    }
    const def = rec.capabilitySnapshot;
    const pol = resolvePolicy(def);
    let ctrl = this.controllers.get(id);
    if (!ctrl) this.controllers.set(id, (ctrl = new AbortController()));
    const signal = ctrl.signal;

    if (rec.deadlineAt !== undefined && this.now() >= rec.deadlineAt) {
      const remoteCancelled = await this.sendRemoteCancel(rec);
      await this.finish(id, "failed", {
        remoteCancelled,
        error: mkErr("TIMEOUT", `Deadline of ${pol.deadlineMs}ms exceeded while the remote task was still running`, true, { retryable: true }),
      }, ["running"]);
      return;
    }

    const { ctx, used } = this.makeCtx({ input: rec.input, taskId: rec.id, remoteId: rec.remoteId }, def);
    const driver = this.driverOf(def);
    if (!driver.poll) {
      await this.finish(id, "failed", { error: mkErr("CONFIG", `Execution driver "${driver.name}" cannot poll`, true) }, ["running"]);
      return;
    }
    let pr: PollResult;
    try {
      pr = await driver.poll(execOf(def) as Record<string, unknown>, this.driverCtx(rec, pol, ctx, used, signal, pol.pollTimeoutMs));
    } catch (e) {
      await this.finish(id, "failed", { error: mkErr("CONFIG", (e as Error).message, true) }, ["running"]);
      return;
    }
    if (signal.aborted || pr.kind === "aborted") return;

    const ann = (e: TaskError, reply?: DriverReply) =>
      reply ? annotate(e, def.errors, { scenario: rec.scenario, status: reply.status, text: redact(reply.text, used), json: reply.json }) : e;
    if (pr.kind === "transient") {
      await this.pollFailure(rec, pol, ann(pr.error, pr.reply), pr.retryAfterMs, pr.reply ? debugSnapshot(pr.reply, (x) => redact(x, used)) : undefined);
      return;
    }
    if (pr.kind === "fatal") {
      await this.finish(id, "failed", { ...(pr.reply ? { debug: debugSnapshot(pr.reply, (x) => redact(x, used)) } : {}), error: ann(pr.error, pr.reply) }, ["running"]);
      return;
    }
    const res = pr.reply;
    const s = res.status;
    const debug = debugSnapshot(res, (x) => redact(x, used));
    if (res.json === undefined) {
      await this.pollFailure(rec, pol, mkErr("RESULT_INVALID", "Poll response is not JSON", true), undefined, debug);
      return;
    }

    const st = def.completion.status!;
    const rawStatus = extract(res.json, st.path);
    if (rawStatus === undefined || rawStatus === null) {
      await this.pollFailure(rec, pol, mkErr("RESULT_INVALID", `No status found at ${st.path}`, true), undefined, debug);
      return;
    }
    const mapped = st.map[String(rawStatus)] ?? st.default;
    if (!mapped) {
      await this.finish(id, "failed", {
        debug,
        error: mkErr("RESULT_INVALID", `Unmapped remote status "${String(rawStatus)}" (add it to completion.status.map or set a default)`, true),
      }, ["running"]);
      return;
    }

    if (mapped === "running") {
      let progress = rec.progress;
      if (def.completion.progress) {
        const p = Number(extract(res.json, def.completion.progress));
        if (Number.isFinite(p)) progress = Math.min(1, Math.max(0, p));
      }
      const count = rec.pollCount + 1;
      await this.save(id, { pollCount: count, pollFailures: 0, progress, debug, nextPollAt: this.now() + this.pollDelay(def, count) }, ["running"]);
      this.schedulePoll(id, this.pollDelay(def, count));
    } else if (mapped === "succeeded") {
      await this.completeWithBody(rec, def, res.json, debug, used);
    } else if (mapped === "unknown") {
      const msg = def.completion.error ? extract(res.json, def.completion.error) : undefined;
      await this.finish(id, "unknown", {
        debug,
        error: annotate(
          mkErr("OUTCOME_UNKNOWN", msg !== undefined ? String(msg) : `Remote task reported unknown status "${String(rawStatus)}"`, "unknown"),
          def.errors,
          { scenario: rec.scenario, status: s, text: redact(res.text, used), json: res.json },
        ),
      }, ["running"]);
    } else {
      const msg = def.completion.error ? extract(res.json, def.completion.error) : undefined;
      await this.finish(id, "failed", {
        debug,
        error: annotate(mkErr("REMOTE_TASK_FAILED", msg !== undefined ? String(msg) : "Remote task reported failure", true), def.errors, {
          scenario: rec.scenario, status: s, text: redact(res.text, used), json: res.json,
        }),
      }, ["running"]);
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
    this.schedulePoll(rec.id, delay);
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
        result = await this.artifacts.materializeOutput(result, this.artifactCtx(rec, def, this.controllers.get(rec.id)?.signal));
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
      const { ctx, used } = this.makeCtx({ input: rec.input, taskId: rec.id, remoteId: rec.remoteId }, def);
      return await driver.cancel(exec, this.driverCtx(rec, pol, ctx, used, new AbortController().signal, pol.cancelTimeoutMs));
    } catch (e) {
      this.log({ level: "warn", msg: "remote cancel failed", taskId: rec.id, error: String(e) });
      return false;
    }
  }

  private async save(id: string, patch: Partial<Omit<TaskRecord, "id">>, onlyIfStatusIn?: TaskStatus[]): Promise<TaskRecord | undefined> {
    const rec = await this.store.update(id, { ...patch, updatedAt: this.now() }, onlyIfStatusIn ? { onlyIfStatusIn } : undefined);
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
    if (rec) this.cleanup(id);
    return rec;
  }

  private cleanup(id: string): void {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    this.controllers.delete(id);
    this.releaseSlot(id);
    this.dispatch();
  }

  private emitUpdate(rec: TaskRecord): void {
    try {
      this.emit("update", toPublic(rec));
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
