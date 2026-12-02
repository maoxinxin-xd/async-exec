/**
 * Seedream 5.0 pro（火山方舟直连）：请求形状、场景边界、结果、错误目录。
 * 上游用本地模拟；响应体按官方文档「图片生成 API」的示例（2026-12-02 查阅），尚未做真实调用。
 * 经 Cindy LLM 网关的旧版（带真实调用固件）在 test/seedream-gateway.test.ts。
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createExecutor, Executor, MemoryStore, type ExecutorOptions, type Task } from "../src/index.js";
import { ARK_BASE_URL, IMAGES_PATH, SEEDREAM_5_PRO_MODEL, seedream5Pro } from "../capabilities/image.seedream-5-pro/capability.js";

const KEY = "fake-ark-key-for-tests";
const ID = "image.seedream-5-pro";

// 官方文档「文生图」响应示例（模型名换成 5.0 pro，token 数按 Σ(宽×高)/256 计算）
const DOC_TEXT2IMAGE = {
  model: SEEDREAM_5_PRO_MODEL,
  created: 1757321139,
  data: [{ url: "https://ark.example.com/a.jpeg", size: "2048x2048" }],
  usage: { generated_images: 1, output_tokens: 16384, total_tokens: 16384 },
};
// 官方文档「图层拆分」响应示例
const DOC_LAYERS = {
  model: SEEDREAM_5_PRO_MODEL,
  created: 1784696685,
  data: [
    { url: "https://ark.example.com/base.jpeg", size: "2048x2048", output_format: "jpeg", z_index: 0 },
    {
      url: "https://ark.example.com/layer1.png",
      size: "1273x265",
      output_format: "png",
      z_index: 1,
      bounding_box: { absolute: [383, 120, 1655, 384], normalized: [187, 59, 808, 188] },
      name: "Seedream标题文字",
      description: "黄色大号衬线字体的Seedream标题文字",
    },
  ],
  usage: { input_images: 1, generated_images: 8, output_tokens: 23107, total_tokens: 23107 },
};
const arkError = (code: string, message: string) => ({ error: { code, message, param: "", type: "BadRequest" } });

type Call = { url: string; headers: Record<string, string>; body: any };
const calls: Call[] = [];
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
let reply: () => Response = () => json(200, DOC_TEXT2IMAGE);
const fakeFetch: typeof fetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
  return reply();
};

const live: Executor[] = [];
async function run(scenario: string, input: unknown, opts: Partial<ExecutorOptions> = {}): Promise<Task> {
  const ex = await createExecutor({ store: new MemoryStore(), fetch: fakeFetch, secrets: (n) => (n === "ARK_API_KEY" ? KEY : undefined), ...opts }, [seedream5Pro]);
  live.push(ex);
  const { taskId } = await ex.submit(`${ID}#${scenario}`, input);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}
async function rejected(scenario: string, input: unknown, re: RegExp) {
  const t = await run(scenario, input);
  assert.equal(t.status, "failed", JSON.stringify(input).slice(0, 200));
  assert.equal(t.error!.code, "VALIDATION");
  assert.match(t.error!.message, re);
  assert.equal(calls.length, 0, "校验失败不能发请求");
}
afterEach(() => {
  while (live.length) live.pop()!.stop();
  calls.length = 0;
  reply = () => json(200, DOC_TEXT2IMAGE);
});

const url = (n = 1) => `https://x.example/in-${n}.png`;
const many = (n: number) => Array.from({ length: n }, (_, i) => url(i + 1));

describe("Seedream 5.0 pro（直连）：定义", () => {
  it("注册零警告；直连方舟官方地址；只需要 ARK_API_KEY；三个场景", () => {
    const r = new Executor({ store: new MemoryStore() }).register(seedream5Pro);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.secrets, ["ARK_API_KEY"]);
    assert.deepEqual(r.config, ["BASE_URL"]);
    assert.deepEqual(r.scenarios, ["generate", "layers", "rgba"]);
    assert.equal(seedream5Pro.config!.BASE_URL!.default, ARK_BASE_URL);
    assert.equal(seedream5Pro.status, "experimental");
    assert.equal(seedream5Pro.verified, undefined, "还没有真实调用，不能标 verified");
  });
});

describe("Seedream 5.0 pro（直连）：请求形状", () => {
  it("generate：模型由定义给出，未传的可选字段不出现，watermark 缺省 false，带鉴权", async () => {
    const t = await run("generate", { prompt: "一只橘猫" });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `${ARK_BASE_URL}${IMAGES_PATH}`);
    assert.equal(calls[0]!.url, "https://ark.cn-beijing.volces.com/api/v3/images/generations");
    assert.equal(calls[0]!.headers.Authorization, `Bearer ${KEY}`);
    assert.deepEqual(calls[0]!.body, { model: "doubao-seedream-5-0-pro-260628", prompt: "一只橘猫", watermark: false });
  });

  it("generate：可选字段原样透传（类型不变）", async () => {
    const input = {
      prompt: "融合两张图",
      image: [url(1), url(2)],
      size: "2048x1024",
      output_format: "png",
      optimize_prompt_options: { mode: "fast" },
      response_format: "b64_json",
      watermark: true,
      safety_identifier: "u_9f86d081",
    };
    await run("generate", input);
    assert.deepEqual(calls[0]!.body, { model: SEEDREAM_5_PRO_MODEL, ...input });
  });

  it("layers：layer_decomposition=true 由 SDK 固定传入；prompt 可省；size 可以是 auto", async () => {
    reply = () => json(200, DOC_LAYERS);
    const t = await run("layers", { image: url(), size: "auto" });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.deepEqual(calls[0]!.body, { model: SEEDREAM_5_PRO_MODEL, image: url(), size: "auto", layer_decomposition: true, watermark: false });
  });

  it("rgba：background=transparent 由 SDK 固定传入", async () => {
    await run("rgba", { prompt: "玻璃质感", image: url(), output_format: "png" });
    assert.deepEqual(calls[0]!.body, { model: SEEDREAM_5_PRO_MODEL, prompt: "玻璃质感", image: url(), output_format: "png", background: "transparent", watermark: false });
  });

  it("BASE_URL 可覆盖（走网关或其他地域），路径不变", async () => {
    await run("generate", { prompt: "x" }, { config: { BASE_URL: "https://gw.example.com/ark/api/v3" } });
    assert.equal(calls[0]!.url, `https://gw.example.com/ark/api/v3${IMAGES_PATH}`);
  });
});

describe("Seedream 5.0 pro（直连）：场景边界", () => {
  it("场景的固定开关不能由调用方自己传", async () => {
    await rejected("generate", { prompt: "x", layer_decomposition: true }, /layer_decomposition/);
    await rejected("generate", { prompt: "x", background: "transparent" }, /background/);
    await rejected("layers", { image: url(), layer_decomposition: false }, /layer_decomposition/);
    await rejected("rgba", { prompt: "x", image: url(), background: "opaque" }, /background/);
  });

  it("仅其他版本支持的字段一律拒绝：组图、流式（4.0）、layer_decomposition_options（5.5）、model", async () => {
    await rejected("generate", { prompt: "x", sequential_image_generation: "auto" }, /sequential_image_generation/);
    await rejected("generate", { prompt: "x", sequential_image_generation_options: { max_images: 3 } }, /sequential_image_generation_options/);
    await rejected("generate", { prompt: "x", stream: true }, /stream/);
    await rejected("layers", { image: url(), layer_decomposition_options: { max_images: 5 } }, /layer_decomposition_options/);
    await rejected("generate", { prompt: "x", model: "doubao-seedream-5-5-261028" }, /model/);
    await rejected("generate", { prompt: "x", seed: 42 }, /seed/);
  });

  it("generate：prompt 必填；参考图最多 10 张", async () => {
    await rejected("generate", { image: url() }, /prompt/);
    await rejected("generate", { prompt: "x", image: many(11) }, /image/);
    await run("generate", { prompt: "x", image: many(10) });
    assert.equal(calls[0]!.body.image.length, 10);
  });

  it("generate / rgba：size 只接受档位或合法的 宽x高；没有 4K、没有 auto", async () => {
    for (const scenario of ["generate", "rgba"]) {
      const base = scenario === "rgba" ? { prompt: "x", image: url() } : { prompt: "x" };
      await rejected(scenario, { ...base, size: "4K" }, /size/);
      await rejected(scenario, { ...base, size: "auto" }, /size/);
      await rejected(scenario, { ...base, size: "512x512" }, /size/); // 总像素 262144 < 921600
      await rejected(scenario, { ...base, size: "2048x2304" }, /size/); // 4718592 > 4624220
      await rejected(scenario, { ...base, size: "4800x200" }, /size/); // 宽高比 24 > 16
    }
    await run("generate", { prompt: "x", size: "1280x720" });
    await run("generate", { prompt: "x", size: "1.5K" });
    assert.deepEqual(calls.map((c) => c.body.size), ["1280x720", "1.5K"]);
  });

  it("layers：恰好 1 张图；size 只能是档位或 auto；不能传 background", async () => {
    await rejected("layers", { prompt: "拆分" }, /image/);
    await rejected("layers", { image: [url(1), url(2)] }, /image/);
    await rejected("layers", { image: url(), size: "2048x2048" }, /size/);
    await rejected("layers", { image: url(), background: "opaque" }, /background/);
    reply = () => json(200, DOC_LAYERS);
    await run("layers", { image: [url()], size: "1.5K", output_format: "png" });
    assert.deepEqual(calls[0]!.body.image, [url()]);
  });

  it("rgba：prompt 与恰好 1 张图都必填；只能输出 png", async () => {
    await rejected("rgba", { image: url() }, /prompt/);
    await rejected("rgba", { prompt: "x" }, /image/);
    await rejected("rgba", { prompt: "x", image: [url(1), url(2)] }, /image/);
    await rejected("rgba", { prompt: "x", image: url(), output_format: "jpeg" }, /output_format/);
  });

  it("共有字段的取值：optimize_prompt_options.mode、response_format、safety_identifier", async () => {
    await rejected("generate", { prompt: "x", optimize_prompt_options: { mode: "turbo" } }, /mode/);
    await rejected("generate", { prompt: "x", optimize_prompt_options: { level: 1 } }, /level/);
    await rejected("generate", { prompt: "x", response_format: "file" }, /response_format/);
    await rejected("generate", { prompt: "x", safety_identifier: "a".repeat(65) }, /safety_identifier/);
    await rejected("generate", { prompt: "x", safety_identifier: "带中文" }, /safety_identifier/);
  });
});

describe("Seedream 5.0 pro（直连）：结果", () => {
  it("图层拆分：结果是完整响应体，底图在前，图层带 z_index / bounding_box / name", async () => {
    reply = () => json(200, DOC_LAYERS);
    const t = await run("layers", { image: url() });
    assert.equal(t.status, "succeeded");
    const r = t.result as typeof DOC_LAYERS;
    assert.deepEqual(r, DOC_LAYERS);
    assert.equal(r.data[0]!.z_index, 0);
    assert.deepEqual(r.data[1]!.bounding_box!.absolute, [383, 120, 1655, 384]);
  });

  it("响应里没有 data → failed(RESULT_INVALID)", async () => {
    reply = () => json(200, { model: SEEDREAM_5_PRO_MODEL, created: 1 });
    const t = await run("generate", { prompt: "x" });
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "RESULT_INVALID");
  });
});

describe("Seedream 5.0 pro（直连）：官方错误码 → 错误目录", () => {
  const cases: Array<[string, number, unknown, string]> = [
    ["真人", 400, arkError("InputImageSensitiveContentDetected.PrivacyInformation", "The request failed because the input image may contain real person."), "real-person"],
    ["内容安全（输入）", 400, arkError("InputTextSensitiveContentDetected", "The request failed because the input text may contain sensitive information."), "sensitive-content"],
    ["内容安全（输出）", 400, arkError("OutputImageRiskDetection", "The request could not be processed because the output image includes sensitive content."), "sensitive-content"],
    ["图片无法解析", 400, arkError("InvalidImageURL.InvalidFormat", "Invalid base64 image url"), "invalid-image"],
    ["未开通", 404, arkError("ModelNotOpen", "Your account has not activated the model."), "model-not-open"],
    ["欠费", 403, arkError("AccountOverdueError", "The request failed because your account has an overdue balance."), "account-overdue"],
    ["鉴权", 401, arkError("AuthenticationError", "The API key or AK/SK in the request is missing or invalid."), "auth"],
  ];
  for (const [label, status, body, rule] of cases) {
    it(`${label}：${status} → ${rule}，不重发`, async () => {
      reply = () => json(status, body);
      const t = await run("generate", { prompt: "x" });
      assert.equal(t.status, "failed");
      assert.equal(t.error!.rule, rule, JSON.stringify(t.error));
      assert.ok(t.error!.hint);
      assert.equal(calls.length, 1);
    });
  }

  it("429 限流：按 Retry-After 重试，成功即止", async () => {
    let n = 0;
    reply = () => (n++ === 0 ? json(429, arkError("ModelAccountIpmRateLimitExceeded", "IPM (Images Per Minute) limit of the model is exceeded."), { "retry-after": "0" }) : json(200, DOC_TEXT2IMAGE));
    const t = await run("generate", { prompt: "x" });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.equal(calls.length, 2);
  });

  it("500：结果不明 → unknown，不重发（按张计费，没有幂等键）", async () => {
    reply = () => json(500, arkError("InternalServiceError", "The service encountered an unexpected internal error."));
    const t = await run("generate", { prompt: "x" });
    assert.equal(t.status, "unknown");
    assert.equal(calls.length, 1);
  });
});
