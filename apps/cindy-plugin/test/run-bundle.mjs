/**
 * 沙箱等价测试：在禁止动态代码的 Node 里加载打包好的 plugin/main.js，伪造宿主 cindy，走完整工具流程。
 * 由 test/bundle.test.ts 以 `node --disallow-code-generation-from-strings` 启动；也可单独运行（先 npm run build）。
 * 输出一行 JSON 报告；任何断言失败以非 0 退出。
 */
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sent = []; // 发给“上游”的 media_request
const results = new Map();
let handler;
let scenario = "ok";

globalThis.cindy = {
  onHostMessage(fn) { handler = fn; },
  async send(m) {
    if (m.type === "tool-result") { results.get(m.callId)?.(m); return { ok: true }; }
    if (m.type === "cindy-request" && m.kind === "media_request") {
      sent.push(m);
      await new Promise((r) => setTimeout(r, 30)); // 模拟生成耗时
      if (scenario === "host-error") return { ok: false, errorCode: "PERMISSION_DENIED", message: "media_request not approved" };
      if (scenario === "upstream-400") return { ok: true, status: 400, contentType: "application/json", encoding: "utf8", body: JSON.stringify({ error: { code: "InvalidParameter", message: "Error while downloading: https://x" } }) };
      const body = JSON.stringify({ model: "doubao-seedream-5-0-pro-260628", created: 1, data: [{ url: "https://cdn.example/a.png", size: "1248x832", output_format: "jpeg", background: "opaque" }], usage: { generated_images: 1, output_tokens: 4056, total_tokens: 4056 } });
      return { ok: true, status: 200, contentType: "application/json", encoding: "base64", body: Buffer.from(body).toString("base64") };
    }
    throw new Error("unexpected host message " + JSON.stringify(m));
  },
};

await import(pathToFileURL(join(here, "../plugin/main.js")).href);
let n = 0;
const call = (tool, args = {}) => new Promise((resolve) => { const callId = `c${++n}`; results.set(callId, resolve); handler({ type: "tool-call", tool, args, callId }); });
const fail = (msg, extra) => { console.error("SMOKE FAIL:", msg, JSON.stringify(extra ?? {}).slice(0, 600)); process.exit(1); };

// 1) 环境：动态代码确实被禁止，校验引擎是预编译的
const env = (await call("env_check")).result;
if (env.validatorEngine !== "precompiled") fail("validator engine should be precompiled", env);
if (env.evalAllowed === true) fail("this smoke test must run with --disallow-code-generation-from-strings", env);

// 2) 正常提交：立即返回 taskId（pending），后台完成
const sub = await call("seedream_generate", { prompt: "一只橘猫", size: "1K" });
if (!sub.ok || sub.result.status !== "pending" || !/^[0-9a-f-]{36}$/.test(sub.result.taskId)) fail("submit should return a pending task", sub);
const done = (await call("seedream_task", { taskId: sub.result.taskId, waitSeconds: 5 })).result;
if (done.status !== "succeeded" || done.images[0].url !== "https://cdn.example/a.png") fail("task should succeed", done);
const req = sent[0];
if (req.model !== "bytedance-seed/seedream-5-pro" || req.operation !== "image.generate" || "model" in req.body) fail("request shape", req);
if (JSON.stringify(req.body) !== JSON.stringify({ prompt: "一只橘猫", size: "1K", response_format: "url", watermark: false })) fail("body should be validated input with defaults", req.body);

// 3) 校验失败：不发请求，给出自救提示
const before = sent.length;
const bad = (await call("seedream_generate", { prompt: "x", layer_decomposition: true })).result;
if (bad.status !== "failed" || bad.error.code !== "VALIDATION" || !/layer_decomposition/.test(bad.error.message) || sent.length !== before) fail("validation", bad);
const px = (await call("seedream_generate", { prompt: "x", size: "512x512" })).result;
if (px.status !== "failed" || !/262144 pixels/.test(px.error.message)) fail("pixelArea check", px);

// 4) 宿主拒绝 / 上游 400：归类正确、不重试
scenario = "host-error";
const he = (await call("seedream_task", { taskId: (await call("seedream_generate", { prompt: "x" })).result.taskId, waitSeconds: 5 })).result;
if (he.status !== "failed" || he.error.code !== "CONFIG" || he.error.nextAction !== "ask_user") fail("host error", he);
scenario = "upstream-400";
const u4 = (await call("seedream_task", { taskId: (await call("seedream_generate", { prompt: "x", image: "https://x" })).result.taskId, waitSeconds: 5 })).result;
if (u4.status !== "failed" || u4.error.code !== "UPSTREAM_REJECTED" || u4.error.acceptedByUpstream !== false) fail("upstream 400", u4);

// 5) 说明卡 / 未知任务
const card = (await call("seedream_capability")).result;
if (card.address !== "image.seedream-5-pro.cindy-media#generate" || card.inputSchema.additionalProperties !== false) fail("card", card);
const nf = await call("seedream_task", { taskId: "nope", waitSeconds: 0 });
if (nf.ok !== false || nf.errorCode !== "TASK_NOT_FOUND") fail("not found", nf);
const gone = await call("debug_media_request", { body: {} });
if (gone.ok !== false || gone.errorCode !== "UNKNOWN_TOOL") fail("debug tool should be gone", gone);
if (typeof env.build !== "string" || !env.build) fail("build id", env);

console.log(JSON.stringify({ ok: true, env: { evalAllowed: env.evalAllowed, validatorEngine: env.validatorEngine, build: env.build }, requests: sent.length }));
process.exit(0);
