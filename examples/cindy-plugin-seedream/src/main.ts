/**
 * Cindy 插件 main.js（浏览器沙箱）：用 async-exec SDK 的可移植核心 + cindy-media driver 调用宿主的媒体直调。
 *
 * - 沙箱禁止动态代码（CSP 无 'unsafe-eval'），所以校验器在构建期预编译（validators.generated.cjs），运行时只查表；
 * - 存储用 MemoryStore：main.js 页面存续期间有效（临时验证插件，够用；要跨重启需换持久化 Store）；
 * - 提交即返回 taskId，生成在后台进行；seedream_task 查询/等待结果。
 */
import { CAPABILITY_ID, seedream5ProCindyMedia } from "../../../capabilities/image.seedream-5-pro.cindy-media/capability.js";
import { cindyMediaDriver, createExecutor, MemoryStore, precompiledEngine, setValidatorEngine, validatorEngine, isTerminal, type Executor, type Task } from "../../../src/core.js";
// @ts-ignore 构建期生成的 CommonJS 模块
import { validators } from "./validators.generated.cjs";

declare const cindy: {
  send(message: Record<string, unknown>): Promise<any>;
  onHostMessage(fn: (msg: any) => void): void;
};

const ADDRESS = `${CAPABILITY_ID}#generate`;
declare const __SDK_BUILD__: string;
const SDK_BUILD = typeof __SDK_BUILD__ === "string" ? __SDK_BUILD__ : "dev";

setValidatorEngine(precompiledEngine(validators));

let executor: Promise<Executor> | undefined;
const getExecutor = () =>
  (executor ??= createExecutor(
    {
      store: new MemoryStore(),
      drivers: [cindyMediaDriver({ send: (m) => cindy.send(m) })],
      logger: (e) => console.log(`[async-exec] ${e.level} ${e.msg}`, e.taskId ?? "", e.warning ?? e.error ?? ""),
    },
    [seedream5ProCindyMedia],
  ));

class ToolError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** 给 Agent 的任务视图：只放判断下一步所需的字段 */
function view(t: Task) {
  const r = t.result as { model?: string; data?: Array<{ url?: string | null; b64_json?: string | null; size?: string; output_format?: string | null }>; usage?: unknown } | undefined;
  return {
    taskId: t.id,
    status: t.status,
    done: isTerminal(t.status),
    ...(isTerminal(t.status)
      ? {}
      : {
          phase: t.submitting ? "waiting_upstream" : "queued",
          waitedSeconds: Math.round((Date.now() - (t.startedAt ?? t.createdAt)) / 1000),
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
      ? { error: { code: t.error.code, message: t.error.message, nextAction: t.error.nextAction, hint: t.error.hint, rule: t.error.rule, retryable: t.error.retryable, acceptedByUpstream: t.error.acceptedByUpstream } }
      : {}),
    ...(t.resolution ? { resolution: t.resolution } : {}),
    createdAt: new Date(t.createdAt).toISOString(),
    finishedAt: t.finishedAt ? new Date(t.finishedAt).toISOString() : undefined,
  };
}

function envReport() {
  let evalAllowed: boolean | string = false;
  try {
    evalAllowed = new Function("return 1")() === 1;
  } catch (e) {
    evalAllowed = `blocked: ${String((e as Error).message).slice(0, 120)}`;
  }
  const g = globalThis as any;
  return {
    sdkBuild: SDK_BUILD,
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

async function handle(tool: string, args: Record<string, any>): Promise<unknown> {
  switch (tool) {
    case "seedream_generate": {
      const ex = await getExecutor();
      const { clientRequestId, ...params } = args;
      const { taskId } = await ex.submit(ADDRESS, params, clientRequestId ? { clientRequestId: String(clientRequestId) } : {});
      const t = (await ex.get(taskId))!;
      return {
        ...view(t),
        note: t.status === "failed" ? "入参没有通过校验，没有发出任何请求；按 error 修正后重新提交。" : "已提交，生成在后台进行。用 seedream_task 查询结果（可等待最多 25 秒）。",
      };
    }
    case "seedream_task": {
      const ex = await getExecutor();
      const taskId = String(args.taskId ?? "");
      if (!taskId) throw new ToolError("INVALID_ARGUMENT", "需要 taskId（seedream_generate 返回的任务号）");
      const wait = Math.max(0, Math.min(25, Number(args.waitSeconds ?? 20)));
      const t = wait > 0 ? await ex.wait(taskId, { timeoutMs: wait * 1000 }) : await ex.get(taskId);
      if (!t) throw new ToolError("TASK_NOT_FOUND", `没有任务 ${taskId}。任务保存在插件进程内存里，插件重启后会丢失；请重新提交。`);
      return args.raw ? { ...view(t), raw: t.result } : view(t);
    }
    case "seedream_capability": {
      const ex = await getExecutor();
      return ex.describe(ADDRESS);
    }
    case "env_check":
      return envReport();
    case "debug_media_request": {
      // 临时诊断：绕过 SDK，原样发出，用来实测这条通道对各字段的真实反应
      if (!args.body || typeof args.body !== "object" || Array.isArray(args.body)) throw new ToolError("INVALID_ARGUMENT", "body 必须是对象");
      const res = await cindy.send({ type: "cindy-request", kind: "media_request", operation: "image.generate", model: "bytedance-seed/seedream-5-pro", body: args.body });
      const body = res && typeof res.body === "string" ? res.body.slice(0, 2000) : res?.body;
      return { ...res, body };
    }
    default:
      throw new ToolError("UNKNOWN_TOOL", `未知工具 ${tool}`);
  }
}

cindy.onHostMessage(async (msg) => {
  if (msg?.type !== "tool-call") return;
  try {
    const result = await handle(String(msg.tool), (msg.args ?? {}) as Record<string, any>);
    await cindy.send({ type: "tool-result", callId: msg.callId, ok: true, result });
  } catch (e) {
    const err = e as { code?: string; message?: string; name?: string };
    await cindy.send({
      type: "tool-result",
      callId: msg.callId,
      ok: false,
      errorCode: err instanceof ToolError ? err.code : "PLUGIN_ERROR",
      message: `${err.name && !(err instanceof ToolError) ? `${err.name}: ` : ""}${err.message ?? String(e)}`,
    });
  }
});
