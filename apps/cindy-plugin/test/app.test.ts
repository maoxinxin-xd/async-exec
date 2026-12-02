import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { Executor, MemoryStore } from "@miragari/async-exec/core";
import { ADDRESS, capability, createApp, MAX_WAIT_SECONDS, ToolError, view, type App } from "../src/app.js";
import { buildManifest, PLUGIN_ID, PLUGIN_VERSION, toolDecls } from "../src/manifest.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../capabilities/image.seedream-5-pro.cindy-media/fixtures/text2image.json", import.meta.url), "utf8"),
);

type Msg = { type: string; kind: string; operation: string; model: string; body: any };
const sent: Msg[] = [];
let reply: (m: Msg) => unknown = () => ok(200, fixture);
function ok(status: number, body: unknown) {
  return { ok: true, status, contentType: "application/json; charset=utf-8", encoding: "utf8", body: JSON.stringify(body) };
}
const apps: App[] = [];
function mk() {
  const app = createApp({ send: async (m) => (sent.push(m as Msg), reply(m as Msg)), build: "test" });
  apps.push(app);
  return app;
}
afterEach(async () => {
  while (apps.length) await apps.pop()!.stop();
  sent.length = 0;
  reply = () => ok(200, fixture);
});
const card = () => {
  const ex = new Executor({ store: new MemoryStore() });
  ex.register(capability);
  return ex.describe(ADDRESS)!;
};

describe("清单与实现一致", () => {
  it("清单声明的工具 = app 实现的工具", () => {
    const declared = toolDecls(card()).map((t) => t.name).sort();
    assert.deepEqual(declared, Object.keys(mk().tools).sort());
  });
  it("清单：身份、版本、media_request 声明；不再包含临时诊断工具", () => {
    const m = buildManifest(card());
    assert.equal(m.id, PLUGIN_ID);
    assert.equal(m.version, PLUGIN_VERSION);
    assert.deepEqual(m.cindy, { models: ["media_request"] });
    assert.ok(!m.tools.some((t) => t.name === "debug_media_request"));
    assert.ok(m.releaseNotes.length > 0);
  });
  it("提交工具的参数来自能力说明卡：严格拒绝未知字段，带可选 clientRequestId，不含 model", () => {
    const p = toolDecls(card())[0]!.parameters as any;
    assert.equal(p.additionalProperties, false);
    assert.deepEqual(p.required, ["prompt"]);
    assert.ok(p.properties.clientRequestId);
    assert.ok(!("model" in p.properties));
  });
  it("仓库里的 plugin/ghost.json 与当前源码生成的一致（改了清单或能力要重新 build）", () => {
    const onDisk = JSON.parse(readFileSync(new URL("../plugin/ghost.json", import.meta.url), "utf8"));
    assert.deepEqual(onDisk, JSON.parse(JSON.stringify(buildManifest(card()))));
  });
});

describe("工具", () => {
  it("seedream_generate：立即返回 pending 的 taskId；seedream_task 等到结果", async () => {
    const app = mk();
    const sub = (await app.handle("seedream_generate", { prompt: "一只橘猫", size: "1K" })) as any;
    assert.match(sub.taskId, /^[0-9a-f-]{36}$/);
    assert.equal(sub.status, "pending");
    assert.match(sub.note, /seedream_task/);
    const done = (await app.handle("seedream_task", { taskId: sub.taskId, waitSeconds: 5 })) as any;
    assert.equal(done.status, "succeeded");
    assert.equal(done.images[0].size, "1248x832");
    assert.equal(done.phase, undefined);
    assert.equal(done.raw, undefined);
    assert.deepEqual(sent[0]!.body, { prompt: "一只橘猫", size: "1K", response_format: "url", watermark: false });
  });

  it("raw：附带完整上游响应体", async () => {
    const app = mk();
    const { taskId } = (await app.handle("seedream_generate", { prompt: "x" })) as any;
    const t = (await app.handle("seedream_task", { taskId, waitSeconds: 5, raw: true })) as any;
    assert.deepEqual(t.raw, fixture);
  });

  it("校验失败：任务直接 failed，不调用宿主，提示怎么改", async () => {
    const app = mk();
    const t = (await app.handle("seedream_generate", { prompt: "x", layer_decomposition: true })) as any;
    assert.equal(t.status, "failed");
    assert.equal(t.error.code, "VALIDATION");
    assert.equal(t.error.nextAction, "fix_input");
    assert.match(t.note, /没有发出任何请求/);
    assert.equal(sent.length, 0);
  });

  it("clientRequestId：同一个值重复提交返回同一个任务，只调用一次宿主", async () => {
    const app = mk();
    const a = (await app.handle("seedream_generate", { prompt: "x", clientRequestId: "req-1" })) as any;
    const b = (await app.handle("seedream_generate", { prompt: "x", clientRequestId: "req-1" })) as any;
    assert.equal(a.taskId, b.taskId);
    await app.handle("seedream_task", { taskId: a.taskId, waitSeconds: 5 });
    assert.equal(sent.length, 1);
  });

  it("在途任务显示 phase / waitedSeconds；waitSeconds 被限制在上限内", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    reply = async () => (await gate, ok(200, fixture));
    const app = mk();
    const { taskId } = (await app.handle("seedream_generate", { prompt: "x" })) as any;
    for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const mid = (await app.handle("seedream_task", { taskId, waitSeconds: 0 })) as any;
    assert.equal(mid.phase, "waiting_upstream");
    assert.equal(typeof mid.waitedSeconds, "number");
    release();
    const done = (await app.handle("seedream_task", { taskId, waitSeconds: 9999 })) as any;
    assert.equal(done.status, "succeeded");
    assert.equal(MAX_WAIT_SECONDS, 25);
  });

  it("宿主拒绝 → CONFIG / ask_user；上游 400 → 错误目录提示", async () => {
    const app = mk();
    reply = () => ({ ok: false, errorCode: "PERMISSION_DENIED", message: "media_request not approved" });
    let { taskId } = (await app.handle("seedream_generate", { prompt: "x" })) as any;
    let t = (await app.handle("seedream_task", { taskId, waitSeconds: 5 })) as any;
    assert.equal(t.error.code, "CONFIG");
    assert.equal(t.error.nextAction, "ask_user");

    reply = () => ok(400, { error: { code: "InvalidParameter", message: "Error while downloading the image" } });
    ({ taskId } = (await app.handle("seedream_generate", { prompt: "x", image: "https://x.example/a.png" })) as any);
    t = (await app.handle("seedream_task", { taskId, waitSeconds: 5 })) as any;
    assert.equal(t.error.code, "UPSTREAM_REJECTED");
    assert.equal(t.error.rule, "image-download-failed");
    assert.equal(t.error.acceptedByUpstream, false);
  });

  it("参数错误与未知任务 / 工具给出明确错误码", async () => {
    const app = mk();
    await assert.rejects(app.handle("seedream_task", {}), (e: ToolError) => e.code === "INVALID_ARGUMENT");
    await assert.rejects(app.handle("seedream_task", { taskId: "nope", waitSeconds: 0 }), (e: ToolError) => e.code === "TASK_NOT_FOUND");
    await assert.rejects(app.handle("debug_media_request", { body: {} }), (e: ToolError) => e.code === "UNKNOWN_TOOL");
    await assert.rejects(app.handle("toString"), (e: ToolError) => e.code === "UNKNOWN_TOOL");
  });

  it("seedream_capability / env_check", async () => {
    const app = mk();
    const c = (await app.handle("seedream_capability")) as any;
    assert.equal(c.address, ADDRESS);
    const env = (await app.handle("env_check")) as any;
    assert.equal(env.build, "test");
    assert.equal(env.validatorEngine, "ajv");
  });
});

describe("view", () => {
  it("排队中的任务：phase=queued，等待时间从创建时算起", () => {
    const v = view({ id: "t", capabilityId: "c", capabilityVersion: "1", status: "pending", input: {}, submitting: false, createdAt: 1_000, updatedAt: 1_000 }, 4_000);
    assert.equal(v.phase, "queued");
    assert.equal(v.waitedSeconds, 3);
  });
});
