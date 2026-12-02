import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createExecutor, SqliteStore, type Executor } from "../src/index.js";
import { route } from "./route.js";
import { GATEWAY_URL, SEEDREAM_5_5_MODEL, seedream55 } from "../capabilities/seedream-5-5.js";

const KEY = "fake-key-for-tests-0001";
const sent: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];
let reply: () => Response = () => json(200, ok());

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const ok = () => ({
  created: 1796000000,
  model: "doubao-seedream-5-5-261028",
  data: [{ url: "https://cdn.example/a.png", size: "2048x2048", output_format: "png", background: "opaque" }],
  usage: { generated_images: 1, input_images: 0, output_tokens: 16384, total_tokens: 16384 },
});
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), method: String(init?.method), headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return reply();
};

const live: Executor[] = [];
async function mk(): Promise<Executor> {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, secrets: (n) => (n === "CINDY_LLM_API_KEY" ? KEY : undefined) }, [seedream55]);
  live.push(ex);
  return ex;
}
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
  reply = () => json(200, ok());
});

/** 提交并等待终态 */
async function run(ex: Executor, params: unknown) {
  const [address, p] = route("image.seedream-5-5", params);
  const { taskId } = await ex.submit(address, p);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}
async function rejected(params: unknown, re: RegExp) {
  const ex = await mk();
  const before = sent.length;
  const t = await run(ex, params);
  assert.equal(t.status, "failed", `expected VALIDATION failure for ${JSON.stringify(params)}`);
  assert.equal(t.error!.code, "VALIDATION");
  assert.match(t.error!.message, re);
  assert.equal(sent.length, before, "校验失败不能发请求");
}
async function accepted(params: unknown) {
  const ex = await mk();
  const t = await run(ex, params);
  assert.equal(t.status, "succeeded", `expected success for ${JSON.stringify(params)}: ${JSON.stringify(t.error)}`);
  return t;
}

describe("seedream-5-5：注册与请求拼装", () => {
  it("注册无警告；只依赖一个密钥", async () => {
    const { Executor } = await import("../src/index.js");
    const r = new Executor({ store: new SqliteStore(":memory:") }).register(seedream55);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.secrets, ["CINDY_LLM_API_KEY"]);
  });

  it("最小入参：补全 model/默认值，发往网关原生路径，带 Bearer 密钥", async () => {
    const t = await accepted({ prompt: "一只橘猫" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, GATEWAY_URL);
    assert.equal(sent[0]!.method, "POST");
    assert.equal(sent[0]!.headers.Authorization, `Bearer ${KEY}`);
    assert.deepEqual(sent[0]!.body, {
      model: SEEDREAM_5_5_MODEL,
      prompt: "一只橘猫",
      response_format: "url",
      watermark: false,
    });
    assert.equal((t.result as any).data[0].url, "https://cdn.example/a.png"); // 结果是完整响应体
    assert.equal((t.result as any).usage.generated_images, 1);
  });

  it("调用方显式值胜过默认值，原样透传", async () => {
    await accepted({ prompt: "x", size: "2880x1440", output_format: "png", background: "transparent", watermark: true, response_format: "b64_json", safety_identifier: "u_8f14e45f", optimize_prompt_options: { mode: "standard" } });
    assert.deepEqual(sent[0]!.body, {
      model: SEEDREAM_5_5_MODEL, prompt: "x", size: "2880x1440", output_format: "png", background: "transparent", watermark: true,
      response_format: "b64_json", safety_identifier: "u_8f14e45f", optimize_prompt_options: { mode: "standard" },
    });
  });

  it("图层拆分：补全 max_images / text_recognition 默认值", async () => {
    await accepted({ layer_decomposition: true, image: "https://x.example/a.png", layer_decomposition_options: {} });
    assert.deepEqual(sent[0]!.body.layer_decomposition_options, { max_images: 30, text_recognition: false });
  });
});

describe("seedream-5-5：入参校验矩阵（失败不发请求、不计费）", () => {
  it("缺 prompt（生图场景）", () => rejected({}, /prompt/));
  it("空 prompt", () => rejected({ prompt: "" }, /prompt/));
  it("5.5 不支持的字段一律拒绝：组图 / 流式 / tools / 其他", async () => {
    await rejected({ prompt: "x", stream: true }, /stream/);
    await rejected({ prompt: "x", sequential_image_generation: "auto" }, /sequential_image_generation/);
    await rejected({ prompt: "x", sequential_image_generation_options: { max_images: 3 } }, /sequential_image_generation_options/);
    await rejected({ prompt: "x", tools: [{ type: "web_search" }] }, /tools/);
    await rejected({ prompt: "x", seed: 1 }, /seed/);
  });
  it("嵌套对象里的未知字段也拒绝", () => rejected({ prompt: "x", optimize_prompt_options: { mode: "standard", turbo: true } }, /turbo/));
  it("model 只能是 5.5", () => rejected({ prompt: "x", model: "bytedance-seed/seedream-5-pro" }, /model/));

  it("size：档位与 宽x高 合法值", async () => {
    for (const size of ["1K", "1.5K", "2K", "2880x1440", "1280x720"]) {
      await accepted({ prompt: "x", size });
      sent.length = 0;
    }
  });
  it("size：非法值", async () => {
    for (const size of ["4K", "auto", "big", "2048*2048", "2048X2048", "0x0", "1K2K", ""]) {
      await rejected({ prompt: "x", size }, /size/);
    }
  });
  it("size 是数字也拒绝（不做类型转换）", () => rejected({ prompt: "x", size: 2048 }, /size/));

  it("image：1–10 张合法，11 张/空数组拒绝", async () => {
    await accepted({ prompt: "x", image: "https://x.example/1.png" });
    sent.length = 0;
    await accepted({ prompt: "x", image: Array.from({ length: 10 }, (_, i) => `https://x.example/${i}.png`) });
    await rejected({ prompt: "x", image: Array.from({ length: 11 }, (_, i) => `https://x.example/${i}.png`) }, /image/);
    await rejected({ prompt: "x", image: [] }, /image/);
    await rejected({ prompt: "x", image: 5 }, /image/);
  });

  it("output_format × background：jpeg 不能透明", async () => {
    await rejected({ prompt: "x", output_format: "jpeg", background: "transparent" }, /not|must/i);
    await accepted({ prompt: "x", output_format: "png", background: "transparent" });
    sent.length = 0;
    await accepted({ prompt: "x", output_format: "jpeg", background: "opaque" });
    sent.length = 0;
    await accepted({ prompt: "x", output_format: "jpeg" }); // 单独 jpeg 合法（auto 时自动无透明）
  });

  it("枚举与范围", async () => {
    await rejected({ prompt: "x", output_format: "webp" }, /output_format/);
    await rejected({ prompt: "x", background: "none" }, /background/);
    await rejected({ prompt: "x", response_format: "base64" }, /response_format/);
    await rejected({ prompt: "x", optimize_prompt_options: { mode: "fast" } }, /mode/); // 5.5 仅 standard
    await rejected({ prompt: "x", watermark: "false" }, /watermark/);
  });

  it("safety_identifier：≤64 位可见 ASCII", async () => {
    await accepted({ prompt: "x", safety_identifier: "a".repeat(64) });
    await rejected({ prompt: "x", safety_identifier: "a".repeat(65) }, /safety_identifier/);
    await rejected({ prompt: "x", safety_identifier: "has space" }, /safety_identifier/);
    await rejected({ prompt: "x", safety_identifier: "用户" }, /safety_identifier/);
    await rejected({ prompt: "x", safety_identifier: "" }, /safety_identifier/);
  });
});

describe("seedream-5-5：图层拆分场景的条件约束", () => {
  const img = "https://x.example/in.png";
  it("必须带 image", () => rejected({ layer_decomposition: true }, /image/));
  it("image 只能 1 张（数组 2 张拒绝，单元素数组 / 字符串可以）", async () => {
    await rejected({ layer_decomposition: true, image: [img, img] }, /image|oneOf/);
    await accepted({ layer_decomposition: true, image: [img] });
    sent.length = 0;
    await accepted({ layer_decomposition: true, image: img });
  });
  it("prompt 可省略（自动识别所有主要元素）", async () => {
    await accepted({ layer_decomposition: true, image: img });
  });
  it("不可传 background", () => rejected({ layer_decomposition: true, image: img, background: "opaque" }, /background/));
  it("size 仅档位或 auto，不可用 宽x高", async () => {
    for (const size of ["1K", "1.5K", "2K", "auto"]) {
      await accepted({ layer_decomposition: true, image: img, size });
      sent.length = 0;
    }
    await rejected({ layer_decomposition: true, image: img, size: "2048x2048" }, /size/);
  });
  it("max_images：[2,100]", async () => {
    await accepted({ layer_decomposition: true, image: img, layer_decomposition_options: { max_images: 2 } });
    sent.length = 0;
    await accepted({ layer_decomposition: true, image: img, layer_decomposition_options: { max_images: 100 } });
    sent.length = 0;
    await rejected({ layer_decomposition: true, image: img, layer_decomposition_options: { max_images: 1 } }, /max_images/);
    await rejected({ layer_decomposition: true, image: img, layer_decomposition_options: { max_images: 101 } }, /max_images/);
    await rejected({ layer_decomposition: true, image: img, layer_decomposition_options: { max_images: 2.5 } }, /max_images/);
  });
  it("layer_decomposition_options 只能配合 layer_decomposition=true", async () => {
    await rejected({ prompt: "x", layer_decomposition_options: { max_images: 5 } }, /layer_decomposition_options/);
    await rejected({ prompt: "x", layer_decomposition: false, layer_decomposition_options: { text_recognition: true } }, /layer_decomposition_options/);
  });
  it("图层拆分允许 output_format（仅作用于底图）", async () => {
    await accepted({ layer_decomposition: true, image: img, output_format: "jpeg" });
  });
});

describe("seedream-5-5：响应解析", () => {
  const layered = {
    created: 1796000000,
    model: "doubao-seedream-5-5-261028",
    data: [
      { url: "https://cdn.example/base.jpeg", size: "1424x800", output_format: "jpeg", background: "opaque", z_index: 0, name: "底图", description: "背景" },
      {
        url: "https://cdn.example/l1.png", size: "800x300", output_format: "png", background: "transparent", z_index: 1, name: "标题", description: "红色粗体标题",
        bounding_box: { absolute: [225, 442, 796, 1414], normalized: [220, 432, 777, 1000] },
        text_recognition: {
          text: "新品上市\n限时 5 折",
          lines: [
            {
              bounding_box: { absolute: [225, 442, 796, 560], normalized: [220, 432, 777, 540] },
              runs: [{ text: "新品上市", style: { similar_font_family: "unknown", foreground_color: "#FF0000", bold: true, italic: false, underline: false, strikethrough: false, shadow: true, translucent: false } }],
            },
          ],
        },
      },
    ],
    usage: { generated_images: 2, input_images: 1, output_tokens: 9000, total_tokens: 9000 },
  };

  it("图层拆分的完整响应通过输出校验，字段原样保留", async () => {
    reply = () => json(200, layered);
    const t = await accepted({ layer_decomposition: true, image: "https://x.example/in.png", layer_decomposition_options: { text_recognition: true } });
    const d = (t.result as any).data;
    assert.equal(d[0].z_index, 0);
    assert.equal(d[0].bounding_box, undefined);
    assert.deepEqual(d[1].bounding_box.absolute, [225, 442, 796, 1414]);
    assert.equal(d[1].text_recognition.lines[0].runs[0].style.foreground_color, "#FF0000");
  });

  it("响应结构不对 → failed(RESULT_INVALID)，且保留 debug", async () => {
    for (const bad of [{ data: [] }, { nothing: 1 }, { data: [{ url: "x", z_index: "0" }] }, { data: [{ url: "x", bounding_box: { absolute: [1, 2, 3] } }] }]) {
      reply = () => json(200, bad);
      const ex = await mk();
      const t = await run(ex, { prompt: "x" });
      assert.equal(t.status, "failed", JSON.stringify(bad));
      assert.equal(t.error!.code, "RESULT_INVALID");
      sent.length = 0;
    }
  });

  it("上游把 null 填进可空字段仍然通过（网关兼容层会这样）", async () => {
    reply = () => json(200, { data: [{ url: "https://cdn.example/a.png", b64_json: null, size: "1K", output_format: null, background: null }] });
    await accepted({ prompt: "x" });
  });
});

describe("seedream-5-5：错误与重试策略", () => {
  it("400（含网关 {detail}）→ failed(UPSTREAM_REJECTED)，不重试，保留原文", async () => {
    reply = () => json(400, { detail: "This key requires a model or a model-bound resource before inference" });
    const ex = await mk();
    const t = await run(ex, { prompt: "x" });
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "UPSTREAM_REJECTED");
    assert.equal(t.error!.acceptedByUpstream, false);
    assert.match(t.error!.message, /model-bound resource/);
    assert.equal(sent.length, 1);
  });
  it("401 → failed(AUTH)", async () => {
    reply = () => json(401, { error: { message: "Authentication Error" } });
    const ex = await mk();
    assert.equal((await run(ex, { prompt: "x" })).error!.code, "AUTH");
  });
  it("429 → 按 Retry-After 重试后成功", async () => {
    let n = 0;
    reply = () => (++n === 1 ? json(429, { error: "slow" }, { "retry-after": "0" }) : json(200, ok()));
    const ex = await mk();
    assert.equal((await run(ex, { prompt: "x" })).status, "succeeded");
    assert.equal(sent.length, 2);
  });
  it("500 → unknown，绝不重发（收费接口）", async () => {
    reply = () => json(500, { error: "boom" });
    const ex = await mk();
    const t = await run(ex, { prompt: "x" });
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.acceptedByUpstream, "unknown");
    assert.equal(sent.length, 1);
  });
  it("响应里回显密钥时落库前打码", async () => {
    reply = () => json(200, { data: [{ url: `https://cdn.example/a.png?k=${KEY}` }] });
    const ex = await mk();
    const t = await run(ex, { prompt: "x" });
    assert.ok(!JSON.stringify(t).includes(KEY));
  });
});
