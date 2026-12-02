/**
 * 插件清单（ghost.json）的唯一来源。构建脚本据此写出 plugin/ghost.json；
 * 测试会核对这里声明的工具与 app.ts 实现的工具一一对应。
 */
import type { CapabilityCard } from "@miragari/async-exec/core";

export const PLUGIN_ID = "async-exec-seedream";
export const PLUGIN_VERSION = "0.2.0";
/** 宿主媒体直调（cindy-request / media_request）从这个版本起可用 */
export const MIN_CINDY_VERSION = "0.1.155";

export const RELEASE_NOTES =
  "从验证示例升级为仓库内维护的应用：去掉临时诊断工具 debug_media_request；任务查询会显示排队中 / 等待上游与已等待秒数。";

export interface ToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  approval?: "each-call";
}

/** 工具参数 = 能力说明卡里的扁平 Schema（model 由宿主注入，不在其中），再加可选的 clientRequestId */
export function generateParameters(card: CapabilityCard): Record<string, unknown> {
  const params = JSON.parse(JSON.stringify(card.inputSchema)) as { properties: Record<string, unknown>; description?: string };
  delete params.description;
  params.properties.clientRequestId = {
    type: "string",
    maxLength: 128,
    description: "可选：同一个值重复提交返回同一个任务（防止重复生成扣费）。",
  };
  return params;
}

export function toolDecls(card: CapabilityCard): ToolDecl[] {
  return [
    {
      name: "seedream_generate",
      description:
        `${card.summary} 经 Cindy 媒体直调（当前账号额度，会计费）。提交后立即返回 taskId，生成在后台进行；用 seedream_task 查询结果。` +
        `参数不合法时任务直接是 failed（error.nextAction=fix_input），不会发请求。${card.when ?? ""}`,
      parameters: generateParameters(card),
    },
    {
      name: "seedream_task",
      description:
        "查询 seedream_generate 的任务。未完成时最多等待 waitSeconds 秒（默认 20，上限 25），返回状态、图片链接（24 小时有效）、用量，或错误（含 nextAction 与 hint）。" +
        "未完成时 phase 为 queued（排队中）或 waiting_upstream（请求已发出、在等上游），waitedSeconds 为已等待秒数。" +
        "status 为 unknown 时表示结果不明：不要重新提交，先确认是否已扣费。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "seedream_generate 返回的任务号" },
          waitSeconds: { type: "integer", minimum: 0, maximum: 25, description: "最多等待秒数，缺省 20；0 表示只读当前状态" },
          raw: { type: "boolean", description: "可选：同时返回完整的上游响应体（排查或存档用，通常不需要）" },
        },
        required: ["taskId"],
      },
    },
    {
      name: "seedream_capability",
      description: "返回这个能力的说明卡：扁平入参 Schema、示例、规则（谁保证）、错误目录与验证状态。",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "env_check",
      description: "检查插件沙箱运行环境（是否允许动态代码、Web Crypto、AbortSignal 等）以及构建版本与校验引擎。不发任何请求。",
      parameters: { type: "object", properties: {} },
    },
  ];
}

export function buildManifest(card: CapabilityCard) {
  return {
    schemaVersion: 3,
    minCindyVersion: MIN_CINDY_VERSION,
    id: PLUGIN_ID,
    name: "Seedream 5 Pro（async-exec）",
    description:
      "用 async-exec SDK 的 cindy-media driver，经 Cindy 宿主的媒体直调调用 Seedream 5 Pro：文生图、图生图、多图融合。提交即返回任务号，生成在后台进行，可随时查询状态。",
    whenToUse:
      "用户明确要求用这个插件、async-exec 或 Seedream 5 Pro（经 Cindy 额度）生成图片，或查询它的任务时使用；没有指定时，普通画图需求优先用 Cindy 自带的图片生成。",
    version: PLUGIN_VERSION,
    releaseNotes: RELEASE_NOTES,
    entry: "main.js",
    command: "seedream-sdk",
    cindy: { models: ["media_request"] },
    tools: toolDecls(card),
  };
}
