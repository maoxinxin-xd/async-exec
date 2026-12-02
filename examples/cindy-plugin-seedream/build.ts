/**
 * 构建临时验证插件：
 *   1) 为能力生成预编译校验器（沙箱禁止动态代码）
 *   2) esbuild 打包 src/main.ts → plugin/main.js（浏览器、IIFE）
 *   3) 由能力说明卡生成工具参数，写出 plugin/ghost.json
 *   npx tsx examples/cindy-plugin-seedream/build.ts
 */
import { build } from "esbuild";
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedream5ProCindyMedia, CAPABILITY_ID } from "../../capabilities/image.seedream-5-pro.cindy-media/capability.js";
import { Executor, MemoryStore, generateStandaloneValidators } from "../../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const sdkBuild = (() => {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: here }).toString().trim() + (execSync("git status --porcelain", { cwd: here }).toString().trim() ? "+dirty" : "");
  } catch {
    return "unknown";
  }
})();

// 1) 预编译校验器
const { code, keys } = generateStandaloneValidators([seedream5ProCindyMedia]);
writeFileSync(join(here, "src/validators.generated.cjs"), code);
console.log(`validators: ${keys.length} schemas`);

// 2) 打包
const r = await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome120",
  outfile: join(here, "plugin/main.js"),
  define: { __SDK_BUILD__: JSON.stringify(sdkBuild) },
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
});
const out = Object.values(r.metafile.outputs)[0]!;
const leaked = Object.keys(r.metafile.inputs).filter((f) => /^node:|better-sqlite3|sqlite-store|src\/loader\.ts|src\/standalone\.ts/.test(f));
if (leaked.length) throw new Error(`Node-only modules in the plugin bundle: ${leaked.join(", ")}`);
console.log(`main.js: ${(out.bytes / 1024).toFixed(0)} KB (sdk ${sdkBuild})`);

// 3) 工具参数 = 能力说明卡里的扁平 Schema（去掉固定的 model，加上可选的 clientRequestId）
const ex = new Executor({ store: new MemoryStore() });
ex.register(seedream5ProCindyMedia);
const card = ex.describe(`${CAPABILITY_ID}#generate`)!;
const params = JSON.parse(JSON.stringify(card.inputSchema)) as { properties: Record<string, unknown>; description?: string };
delete params.description;
params.properties.clientRequestId = { type: "string", maxLength: 128, description: "可选：同一个值重复提交返回同一个任务（防止重复生成扣费）。" };

const manifest = {
  schemaVersion: 3,
  minCindyVersion: "0.1.155",
  id: "async-exec-seedream",
  name: "Seedream 异步生成（async-exec 验证）",
  description: "临时验证插件：用 async-exec SDK 的 cindy-media driver，经宿主媒体直调用 Seedream 5 Pro 生成图片；提交即返回任务号，后台执行，可查询状态。",
  whenToUse: "仅在用户要求用 async-exec / cindy-media driver 验证插件生成 Seedream 图片、查询该插件的任务或检查其运行环境时使用；普通画图需求不要用它。",
  version: "0.1.0",
  entry: "main.js",
  command: "seedream-sdk",
  cindy: { models: ["media_request"] },
  tools: [
    {
      name: "seedream_generate",
      description: `${card.summary} 经 Cindy 媒体直调（当前账号额度，会计费）。提交后立即返回 taskId，生成在后台进行；用 seedream_task 查询结果。参数不合法时任务直接是 failed（error.nextAction=fix_input），不会发请求。${card.when ?? ""}`,
      parameters: params,
    },
    {
      name: "seedream_task",
      description: "查询 seedream_generate 的任务。未完成时最多等待 waitSeconds 秒（默认 20，上限 25），返回状态、图片链接（24 小时有效）、用量，或错误（含 nextAction 与 hint）。status 为 unknown 时表示结果不明：不要重新提交，先确认是否已扣费。",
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
      description: "检查插件沙箱运行环境（是否允许动态代码、Web Crypto、AbortSignal 等）以及 SDK 构建版本与校验引擎。不发任何请求。",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "debug_media_request",
      description: "临时诊断工具：绕过 SDK，把 body 原样发给宿主媒体直调（image.generate / bytedance-seed/seedream-5-pro），返回宿主原始回复。只用于验证通道行为；合法请求会真实生成并计费。仅在用户明确要求诊断时使用。",
      approval: "each-call",
      parameters: {
        type: "object",
        properties: { body: { type: "object", description: "原样发送的请求体（不含 model）" } },
        required: ["body"],
      },
    },
  ],
};
writeFileSync(join(here, "plugin/ghost.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`ghost.json: ${manifest.tools.length} tools; seedream_generate params ${JSON.stringify(params).length} bytes`);
