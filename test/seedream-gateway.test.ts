import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createExecutor, type Executor, type ExecutorOptions } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { route } from "./route.js";
import { DEFAULT_BASE_URL, GATEWAY_URL, IMAGES_PATH, SEEDREAM_5_PRO_MODEL, seedream5Pro } from "../archive/image.seedream-5-pro.cindy-gateway/capability.js";

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../archive/image.seedream-5-pro.cindy-gateway/fixtures/${n}.json`, import.meta.url), "utf8"));
const KEY = "fake-key-for-tests-0001";
const ID = "image.seedream-5-pro.cindy-gateway";
const sent: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
let reply: () => Response = () => json(200, fx("text2image"));
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return reply();
};
const live: Executor[] = [];
async function mk(opts: Partial<ExecutorOptions> = {}) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, secrets: (n) => (n === "CINDY_LLM_API_KEY" ? KEY : undefined), ...opts }, [seedream5Pro]);
  live.push(ex);
  return ex;
}
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
  reply = () => json(200, fx("text2image"));
});
async function run(params: unknown, opts: Partial<ExecutorOptions> = {}) {
  const ex = await mk(opts);
  const [address, p] = route(ID, params);
  const { taskId } = await ex.submit(address, p);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}
async function rejected(params: unknown, re: RegExp) {
  const before = sent.length;
  const t = await run(params);
  assert.equal(t.status, "failed", `expected VALIDATION failure for ${JSON.stringify(params).slice(0, 160)}`);
  assert.equal(t.error!.code, "VALIDATION");
  assert.match(t.error!.message, re);
  assert.equal(sent.length, before, "校验失败不能发请求");
}
async function accepted(params: unknown) {
  const t = await run(params);
  assert.equal(t.status, "succeeded", `expected success for ${JSON.stringify(params).slice(0, 160)}: ${JSON.stringify(t.error)}`);
  return t;
}
const img = "https://x.example/in.png";
const imgs = (n: number) => Array.from({ length: n }, (_, i) => `https://x.example/${i}.png`);

describe("seedream-5-pro（已归档的网关版）：注册与请求拼装", () => {
  it("注册无警告；一个密钥、一个配置", async () => {
    const { Executor } = await import("../src/index.js");
    const r = new Executor({ store: new SqliteStore(":memory:") }).register(seedream5Pro);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.secrets, ["CINDY_LLM_API_KEY"]);
    assert.deepEqual(r.config, ["BASE_URL"]);
    assert.deepEqual(r.scenarios, ["generate", "layers", "rgba"]);
    assert.equal(r.portable, true);
  });

  it("最小入参：只补 model / response_format / watermark，不擅自加 layer_decomposition", async () => {
    await accepted({ prompt: "一只橘猫" });
    assert.equal(sent[0]!.url, GATEWAY_URL);
    assert.equal(sent[0]!.headers.Authorization, `Bearer ${KEY}`);
    assert.deepEqual(sent[0]!.body, { model: SEEDREAM_5_PRO_MODEL, prompt: "一只橘猫", response_format: "url", watermark: false });
  });

  it("显式值原样透传（与真实调用 A 一致）", async () => {
    await accepted({ prompt: "猫", size: "1K", output_format: "png", optimize_prompt_options: { mode: "fast" }, safety_identifier: "schema-test-001" });
    assert.deepEqual(sent[0]!.body, {
      model: SEEDREAM_5_PRO_MODEL, prompt: "猫", size: "1K", output_format: "png", optimize_prompt_options: { mode: "fast" },
      safety_identifier: "schema-test-001", response_format: "url", watermark: false,
    });
  });

  it("base URL 可配置，路径固定", async () => {
    await accepted({ prompt: "x" });
    sent.length = 0;
    await run({ prompt: "x" }, { config: { BASE_URL: "https://llm-test.example.com/gw" } });
    assert.equal(sent[0]!.url, `https://llm-test.example.com/gw${IMAGES_PATH}`);
    assert.equal(DEFAULT_BASE_URL + IMAGES_PATH, GATEWAY_URL);
  });
});

describe("seedream-5-pro（已归档的网关版）：不在入参里的字段（网关/上游不支持或会被静默忽略）", () => {
  for (const [name, extra, re] of [
    ["stream（网关：stream must be false）", { stream: true }, /stream/],
    ["stream=false 也不收（不传即可）", { stream: false }, /stream/],
    ["组图（网关：not supported）", { sequential_image_generation: "auto" }, /sequential_image_generation/],
    ["组图选项", { sequential_image_generation_options: { max_images: 3 } }, /sequential_image_generation_options/],
    ["tools（网关：web search billing not configured）", { tools: [{ type: "web_search" }] }, /tools/],
    ["guidance_scale（上游：not supported by the current model）", { guidance_scale: 5 }, /guidance_scale/],
    ["layer_decomposition_options（上游：仅 5.5）", { layer_decomposition: true, image: "https://x.example/a.png", layer_decomposition_options: { max_images: 3 } }, /layer_decomposition_options/],
    ["seed（官方未列，上游静默忽略）", { seed: 1 }, /seed/],
    ["任意未知字段（上游静默忽略）", { bogus_field: 1 }, /bogus_field/],
  ] as Array<[string, object, RegExp]>) {
    it(`拒绝 ${name}`, () => rejected({ prompt: "x", ...extra }, re));
  }
  it("model 只能是 pro", async () => {
    await rejected({ prompt: "x", model: "bytedance-seed/seedream-5-5" }, /model/);
    await rejected({ prompt: "x", model: "bytedance-seed/seedream-5-lite" }, /model/);
  });
});

describe("seedream-5-pro（已归档的网关版）：生图场景校验", () => {
  it("缺/空 prompt", async () => {
    await rejected({}, /prompt/);
    await rejected({ prompt: "" }, /prompt/);
  });
  it("size：档位与 宽x高", async () => {
    for (const size of ["1K", "1.5K", "2K", "2048x1024", "1280x720"]) {
      await accepted({ prompt: "x", size });
      sent.length = 0;
    }
  });
  it("size：4K / auto / 乱写都拒绝（网关实测：4K、auto 被拦）", async () => {
    for (const size of ["4K", "auto", "big", "2048*2048", "2048X2048", "0x0", "", 2048]) await rejected({ prompt: "x", size }, /size/);
  });
  it("image：1–10 张，11 张拒绝（网关实测：at most 10）", async () => {
    await accepted({ prompt: "x", image: img });
    sent.length = 0;
    await accepted({ prompt: "x", image: imgs(10) });
    await rejected({ prompt: "x", image: imgs(11) }, /image/);
    await rejected({ prompt: "x", image: [] }, /image/);
    await rejected({ prompt: "x", image: 5 }, /image/);
  });
  it("枚举与类型", async () => {
    await rejected({ prompt: "x", output_format: "webp" }, /output_format/);
    await rejected({ prompt: "x", background: "auto" }, /background/); // pro 官方仅 transparent / opaque
    await rejected({ prompt: "x", response_format: "base64" }, /response_format/);
    await rejected({ prompt: "x", optimize_prompt_options: { mode: "turbo" } }, /mode/);
    await rejected({ prompt: "x", optimize_prompt_options: { mode: "standard", extra: 1 } }, /extra/);
    await rejected({ prompt: "x", watermark: "false" }, /watermark/);
    await rejected({ prompt: "x", layer_decomposition: "true" }, /layer_decomposition/);
  });
  it("optimize_prompt_options.mode：standard 与 fast 都可以", async () => {
    await accepted({ prompt: "x", optimize_prompt_options: { mode: "standard" } });
    sent.length = 0;
    await accepted({ prompt: "x", optimize_prompt_options: { mode: "fast" } });
  });
  it("safety_identifier：≤64 位可见 ASCII", async () => {
    await accepted({ prompt: "x", safety_identifier: "a".repeat(64) });
    for (const bad of ["a".repeat(65), "has space", "用户", ""]) await rejected({ prompt: "x", safety_identifier: bad }, /safety_identifier/);
  });
  it("layer_decomposition=false 等同不传：prompt 仍必填、不限制 size", async () => {
    await rejected({ layer_decomposition: false }, /prompt/);
    await accepted({ prompt: "x", layer_decomposition: false, size: "2048x1024" });
  });
});

describe("seedream-5-pro（已归档的网关版）：图层拆分（网关/上游实测规则）", () => {
  it("必须带 image（上游：requires exactly one input image）", () => rejected({ layer_decomposition: true }, /image/));
  it("image 必须恰好 1 张：2 张拒绝，字符串/单元素数组可以", async () => {
    await rejected({ layer_decomposition: true, image: [img, img] }, /image|oneOf/);
    await accepted({ layer_decomposition: true, image: [img] });
    sent.length = 0;
    await accepted({ layer_decomposition: true, image: img });
  });
  it("prompt 可省略（真实调用确认）", async () => {
    await accepted({ layer_decomposition: true, image: img });
  });
  it("size 只能是档位：宽x高、auto 都拒绝（上游/网关实测）", async () => {
    for (const size of ["1K", "1.5K", "2K"]) {
      await accepted({ layer_decomposition: true, image: img, size });
      sent.length = 0;
    }
    await rejected({ layer_decomposition: true, image: img, size: "2048x2048" }, /size/);
    await rejected({ layer_decomposition: true, image: img, size: "auto" }, /size/);
  });
  it("不可传 background", async () => {
    await rejected({ layer_decomposition: true, image: img, background: "opaque" }, /background/);
    await rejected({ layer_decomposition: true, image: img, background: "transparent" }, /background/);
  });
  it("允许 output_format / optimize_prompt_options / watermark（作用于底图或提示词）", async () => {
    await accepted({ layer_decomposition: true, image: img, output_format: "jpeg", optimize_prompt_options: { mode: "fast" }, watermark: false });
  });
  it("真实调用的请求形态：prompt + image + layer_decomposition + size=1K", async () => {
    await accepted({ prompt: "把猫、围巾和背景分成独立图层", image: img, layer_decomposition: true, size: "1K" });
    assert.deepEqual(sent[0]!.body, {
      model: SEEDREAM_5_PRO_MODEL, prompt: "把猫、围巾和背景分成独立图层", image: img, layer_decomposition: true, size: "1K", response_format: "url", watermark: false,
    });
  });
});

describe("seedream-5-pro（已归档的网关版）：图生透明 RGBA（网关/上游实测规则）", () => {
  const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
  it("不支持纯文生 RGBA（上游：requires exactly one input image）", () => rejected({ prompt: "x", background: "transparent" }, /image/));
  it("恰好 1 张输入图：2 张拒绝，字符串/单元素数组/data URL 可以", async () => {
    await rejected({ prompt: "x", background: "transparent", image: [img, img] }, /image|oneOf/);
    await accepted({ prompt: "x", background: "transparent", image: dataUrl });
    sent.length = 0;
    await accepted({ prompt: "x", background: "transparent", image: [img] });
  });
  it("jpeg 配透明拒绝（上游：must be png when background is transparent）；png 或不传都可以（真实调用 C：自动 png）", async () => {
    await rejected({ prompt: "x", background: "transparent", image: img, output_format: "jpeg" }, /output_format/);
    await accepted({ prompt: "x", background: "transparent", image: img, output_format: "png" });
    sent.length = 0;
    await accepted({ prompt: "x", background: "transparent", image: img });
  });
  it("opaque 不受这些限制", async () => {
    await accepted({ prompt: "x", background: "opaque", output_format: "jpeg" });
    sent.length = 0;
    await accepted({ prompt: "x", background: "opaque", image: imgs(3) });
  });
});

describe("seedream-5-pro（已归档的网关版）：真实响应固件（2026-12-01 实测，已脱敏）", () => {
  it("文生图：字段原样保留，usage 可对账", async () => {
    reply = () => json(200, fx("text2image"));
    const t = await accepted({ prompt: "x" });
    const r = t.result as any;
    assert.equal(r.model, "doubao-seedream-5-0-pro-260628");
    assert.equal(r.data.length, 1);
    assert.match(r.data[0].url, /^https:\/\/cdn\.example\.com\//);
    assert.equal(r.usage.generated_images, 1);
    // 官方计费：output_tokens = Σ(宽×高)/256，total 与之相等（当前不计输入 token）
    const [w, h] = (r.data[0].size as string).split("x").map(Number) as [number, number];
    assert.equal(r.usage.output_tokens, Math.floor((w * h) / 256));
    assert.equal(r.usage.total_tokens, r.usage.output_tokens);
  });
  it("图生透明：background=transparent / png", async () => {
    reply = () => json(200, fx("rgba"));
    const t = await accepted({ prompt: "x", image: img, background: "transparent" });
    const d = (t.result as any).data[0];
    assert.equal(d.background, "transparent");
    assert.equal(d.output_format, "png");
    assert.equal((t.result as any).usage.input_images, 1);
  });
  it("图层拆分：底图 z=0 无 bbox；图层 z 递增、PNG 透明、带 name/description/bounding_box", async () => {
    reply = () => json(200, fx("layers"));
    const t = await accepted({ image: img, layer_decomposition: true, size: "1K" });
    const d = (t.result as any).data as any[];
    assert.equal(d.length, 4);
    assert.equal(d[0].z_index, 0);
    assert.equal(d[0].bounding_box, undefined);
    assert.equal(d[0].output_format, "jpeg");
    d.slice(1).forEach((l, i) => {
      assert.equal(l.z_index, i + 1);
      assert.equal(l.output_format, "png");
      assert.equal(l.background, "transparent");
      assert.equal(l.bounding_box.absolute.length, 4);
      assert.equal(l.bounding_box.normalized.length, 4);
      assert.ok(l.name && l.description);
    });
    const u = (t.result as any).usage;
    assert.equal(u.generated_images, 4); // 按张计：底图 + 3 层
    assert.equal(u.input_images, 1);
    assert.equal(u.total_tokens, u.output_tokens);
    // 注意：图层拆分的 output_tokens 不等于 Σ(各图宽×高)/256——实测（两次）约等于“每张按整张画布计”，
    // 所以对账只能以 usage 为准，不要用输出尺寸推算。
    const est = d.reduce((a, x) => a + Math.floor(((x.size as string).split("x").map(Number).reduce((p: number, q: number) => p * q, 1)) / 256), 0);
    assert.ok(u.output_tokens > est, `layered usage ${u.output_tokens} should exceed per-image estimate ${est}`);
  });
  it("图层的 normalized 坐标在 [0,1000]，且 absolute 落在底图范围内", () => {
    const d = fx("layers").data as any[];
    const [w, h] = (d[0].size as string).split("x").map(Number) as [number, number];
    for (const l of d.slice(1)) {
      const [x1, y1, x2, y2] = l.bounding_box.absolute as number[];
      assert.ok(x1! >= 0 && y1! >= 0 && x2! <= w! && y2! <= h!, JSON.stringify(l.bounding_box));
      for (const v of l.bounding_box.normalized as number[]) assert.ok(v >= 0 && v <= 1000);
    }
  });
  it("响应结构不对 → failed(RESULT_INVALID)", async () => {
    for (const bad of [{ data: [] }, { nothing: 1 }, { data: [{ url: "x", z_index: "1" }] }, { data: [{ url: "x", bounding_box: { absolute: [1, 2, 3] } }] }, { data: [{ url: "x", background: "semi" }] }]) {
      reply = () => json(200, bad);
      const t = await run({ prompt: "x" });
      assert.equal(t.status, "failed", JSON.stringify(bad));
      assert.equal(t.error!.code, "RESULT_INVALID");
    }
  });
});

describe("seedream-5-pro（已归档的网关版）：网关与上游的错误形态（实测原文）", () => {
  const cases: Array<[string, number, unknown, string, RegExp]> = [
    ["网关拦截（4000001）", 400, { code: 4000001, msg: "size is not supported for configured Seedream model" }, "UPSTREAM_REJECTED", /size is not supported/],
    ["网关：图数量", 400, { code: 4000001, msg: "image supports at most 10 input images" }, "UPSTREAM_REJECTED", /at most 10/],
    ["上游原生错误", 400, { error: { code: "InvalidParameter", message: "The parameter `image` specified in the request are not valid: layer_decomposition requires exactly one input image.", param: "image", type: "BadRequest" } }, "UPSTREAM_REJECTED", /exactly one input image/],
    ["上游：图层拆分处理失败（真实遇到过，偶发）", 400, { error: { code: "InvalidParameter", message: "The parameter `image` specified in the request are not valid: the image content could not be processed for layer decomposition.", param: "image", type: "BadRequest" } }, "UPSTREAM_REJECTED", /could not be processed/],
    ["原生路径未登记模型", 400, { detail: "This key requires a model or a model-bound resource before inference" }, "UPSTREAM_REJECTED", /model-bound resource/],
    ["密钥错误", 401, { error: { message: "Authentication Error, Invalid proxy server token passed.", type: "token_not_found_in_db", code: "401" } }, "AUTH", /Authentication Error/],
  ];
  for (const [name, status, body, code, re] of cases) {
    it(`${name} → failed(${code})，不重试，保留原文`, async () => {
      reply = () => json(status, body);
      const t = await run({ prompt: "x" });
      assert.equal(t.status, "failed");
      assert.equal(t.error!.code, code);
      assert.match(t.error!.message, re);
      assert.equal(t.error!.acceptedByUpstream, false);
      assert.equal(sent.length, 1);
    });
  }
  it("429 → 按 Retry-After 重试后成功", async () => {
    let n = 0;
    reply = () => (++n === 1 ? json(429, { error: "slow" }, { "retry-after": "0" }) : json(200, fx("text2image")));
    assert.equal((await run({ prompt: "x" })).status, "succeeded");
    assert.equal(sent.length, 2);
  });
  it("500 → unknown，绝不重发（收费接口，结果不明）", async () => {
    reply = () => json(500, { error: "boom" });
    const t = await run({ prompt: "x" });
    assert.equal(t.status, "unknown");
    assert.equal(sent.length, 1);
  });
});
