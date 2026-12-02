/**
 * 插件的工具逻辑：与宿主无关，只依赖一个 send（宿主媒体直调）。沙箱入口见 main.ts；测试直接用这里。
 *
 * - 能力定义读的是 capability.json（权威格式），不依赖 capabilities/ 下的 TS 源码；
 * - 存储用 MemoryStore：插件页面存续期间有效，插件重启后任务会丢失；
 * - 提交即返回 taskId，生成在后台进行；seedream_task 查询 / 等待结果。
 */
import capabilityJson from "@capabilities/image.seedream-5-pro.cindy-media/capability.json" with { type: "json" };
import {
  cindyMediaDriver,
  createExecutor,
  isTerminal,
  MemoryStore,
  validatorEngine,
  type CapabilityDef,
  type CindySend,
  type Executor,
  type ExecutorOptions,
  type Task,
} from "@miragari/async-exec/core";

export const capability = capabilityJson as unknown as CapabilityDef;
export const ADDRESS = `${capability.id}#generate`;
/** 一次 seedream_task 最多阻塞的秒数（宿主工具调用有超时，留足余量） */
export const MAX_WAIT_SECONDS = 25;

export class ToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type ImageResult = {
  model?: string;
  data?: Array<{ url?: string | null; b64_json?: string | null; size?: string; output_format?: string | null }>;
  usage?: unknown;
};

/** 给 Agent 的任务视图：只放判断下一步所需的字段 */
export function view(t: Task, now = Date.now()) {
  const r = t.result as ImageResult | undefined;
  return {
    taskId: t.id,
    status: t.status,
    done: isTerminal(t.status),
    ...(isTerminal(t.status)
      ? {}
      : {
          phase: t.submitting ? ("waiting_upstream" as const) : ("queued" as const),
          waitedSeconds: Math.max(0, Math.round((now - (t.startedAt ?? t.createdAt)) / 1000)),
        }),
    scenario: t.scenario,
    ...(r
      ? {
          model: r.model,
          images: (r.data ?? []).map((d) => ({ url: d.url ?? undefined, hasBase64: Boolean(d.b64_json), size: d.size, format: d.output_format ?? undefined })),
          usage: r.usage,
        }
      : {}),
    ...(t.error
      ? {
          error: {
            code: t.error.code,
            message: t.error.message,
            nextAction: t.error.nextAction,
            hint: t.error.hint,
            rule: t.error.rule,
            retryable: t.error.retryable,
            acceptedByUpstream: t.error.acceptedByUpstream,
          },
        }
      : {}),
    ...(t.resolution ? { resolution: t.resolution } : {}),
    createdAt: new Date(t.createdAt).toISOString(),
    finishedAt: t.finishedAt ? new Date(t.finishedAt).toISOString() : undefined,
  };
}

export function envReport(build: string) {
  let evalAllowed: boolean | string = false;
  try {
    evalAllowed = new Function("return 1")() === 1;
  } catch (e) {
    evalAllowed = `blocked: ${String((e as Error).message).slice(0, 120)}`;
  }
  const g = globalThis as any;
  return {
    build,
    validatorEngine: validatorEngine().name,
    evalAllowed,
    webCrypto: typeof g.crypto?.getRandomValues === "function",
    abortSignalAny: typeof g.AbortSignal?.any === "function",
    abortSignalTimeout: typeof g.AbortSignal?.timeout === "function",
    textDecoder: typeof g.TextDecoder === "function",
    atob: typeof g.atob === "function",
    fetchDirect: typeof g.fetch === "function",
    userAgent: String(g.navigator?.userAgent ?? "").slice(0, 160),
  };
}

export interface AppOptions {
  /** 宿主媒体直调：沙箱里是 (m) => cindy.send(m) */
  send: CindySend;
  /** 构建标识，env_check 里返回 */
  build?: string;
  logger?: ExecutorOptions["logger"];
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

export function createApp(opts: AppOptions) {
  let executor: Promise<Executor> | undefined;
  const getExecutor = () =>
    (executor ??= createExecutor(
      { store: new MemoryStore(), drivers: [cindyMediaDriver({ send: opts.send })], logger: opts.logger },
      [capability],
    ));

  const tools: Record<string, ToolHandler> = {
    async seedream_generate(args) {
      const ex = await getExecutor();
      const { clientRequestId, ...params } = args;
      const { taskId } = await ex.submit(ADDRESS, params, clientRequestId ? { clientRequestId: String(clientRequestId) } : {});
      const t = (await ex.get(taskId))!;
      return {
        ...view(t),
        note:
          t.status === "failed"
            ? "入参没有通过校验，没有发出任何请求；按 error 修正后重新提交。"
            : `已提交，生成在后台进行。用 seedream_task 查询结果（可等待最多 ${MAX_WAIT_SECONDS} 秒）。`,
      };
    },

    async seedream_task(args) {
      const ex = await getExecutor();
      const taskId = String(args.taskId ?? "");
      if (!taskId) throw new ToolError("INVALID_ARGUMENT", "需要 taskId（seedream_generate 返回的任务号）");
      const requested = Number(args.waitSeconds ?? 20);
      const wait = Number.isFinite(requested) ? Math.max(0, Math.min(MAX_WAIT_SECONDS, requested)) : 20;
      const t = wait > 0 ? await ex.wait(taskId, { timeoutMs: wait * 1000 }) : await ex.get(taskId);
      if (!t) throw new ToolError("TASK_NOT_FOUND", `没有任务 ${taskId}。任务保存在插件内存里，插件重启后会丢失；请重新提交。`);
      return args.raw ? { ...view(t), raw: t.result } : view(t);
    },

    async seedream_capability() {
      const ex = await getExecutor();
      return ex.describe(ADDRESS);
    },

    async env_check() {
      return envReport(opts.build ?? "dev");
    },
  };

  return {
    tools,
    async handle(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
      const fn = Object.prototype.hasOwnProperty.call(tools, tool) ? tools[tool] : undefined;
      if (!fn) throw new ToolError("UNKNOWN_TOOL", `未知工具 ${tool}`);
      return fn(args);
    },
    /** 测试用：停掉后台定时器 */
    async stop() {
      if (executor) (await executor).stop();
    },
  };
}

export type App = ReturnType<typeof createApp>;
