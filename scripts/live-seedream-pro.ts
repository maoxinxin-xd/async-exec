/**
 * 真实调用 Seedream 5.0 pro（火山方舟直连，会产生少量费用）：文生图 / 图生图 / 图生透明 RGBA / 图层拆分。
 *   ARK_API_KEY=… npm run live:seedream-pro -- [A B C D E]   不传则跑 A–D（E 是不计费的错误演示，需单独指定）
 * 密钥只经环境变量进入 SecretProvider，不写文件、不落库。SEEDREAM_BASE_URL 可覆盖 base URL。
 * DUMP_DIR=capabilities/image.seedream-5-pro/fixtures 时把脱敏后的真实响应存成测试固件。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { createExecutor, envConfig, envSecrets, loadCapability, type Task } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";

// ── 生成一张带透明通道的 PNG（透明底 + 实心红圆），作为 RGBA 场景的输入图 ──
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
function rgbaCirclePng(n = 512): string {
  const raw = Buffer.alloc(n * (n * 4 + 1));
  const r = n * 0.32, c = n / 2;
  for (let y = 0; y < n; y++) {
    raw[y * (n * 4 + 1)] = 0; // filter: none
    for (let x = 0; x < n; x++) {
      const o = y * (n * 4 + 1) + 1 + x * 4;
      const inside = (x - c) ** 2 + (y - c) ** 2 <= r * r;
      raw[o] = 220; raw[o + 1] = 30; raw[o + 2] = 40; raw[o + 3] = inside ? 255 : 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const strip = (u: unknown) => (typeof u === "string" ? u.replace(/\?.*$/, "?<sig>").replace(/^.*\//, "…/") : u);
function show(t: Task, ms: number) {
  const r = t.result as any;
  console.log(`   status=${t.status} (${ms} ms)  taskId=${t.id}`);
  if (t.error) console.log(`   error=${t.error.code} accepted=${t.error.acceptedByUpstream} http=${t.error.httpStatus ?? "-"} nextAction=${t.error.nextAction} rule=${t.error.rule ?? "-"}\n   message=${t.error.message.slice(0, 200)}${t.error.hint ? `\n   hint=${t.error.hint}` : ""}`);
  if (r) {
    console.log(`   model=${r.model}  images=${r.data?.length}  usage=${JSON.stringify(r.usage)}`);
    for (const d of r.data ?? []) {
      const extra = d.z_index !== undefined ? `  z=${d.z_index} name=${JSON.stringify(d.name)} keys=[${Object.keys(d).join(",")}] bbox=${JSON.stringify(d.bounding_box)}` : `  keys=[${Object.keys(d).join(",")}]`;
      console.log(`   - ${d.size} ${d.output_format}/${d.background}${extra}  ${strip(d.url)}`);
    }
  }
}

/** 把真实响应脱敏后存成测试固件：签名 URL 替换为 example.com 下的同名文件；DUMP_DIR 指定目录 */
const sanitize = (v: any): any =>
  typeof v === "string" && /^https?:\/\//.test(v) ? `https://cdn.example.com/${v.replace(/\?.*$/, "").split("/").pop()}` :
  Array.isArray(v) ? v.map(sanitize) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sanitize(x)])) : v;
function dump(name: string, t: Task) {
  const dir = process.env.DUMP_DIR;
  if (!dir || !t.result) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${name}.json`, JSON.stringify(sanitize(t.result), null, 2));
  console.log(`   (已存固件 ${dir}/${name}.json)`);
}

const want = new Set(process.argv.slice(2).map((s) => s.toUpperCase()));
const on = (k: string) => (want.size === 0 ? k !== "E" : want.has(k)); // E 单独选择
// 直接从权威定义 capability.json 加载（和任何其他语言/调用方拿到的是同一份）
const ex = await createExecutor({ store: new SqliteStore(":memory:"), secrets: envSecrets(), config: envConfig("SEEDREAM_") /* 不用 ARK_ 前缀：否则 ARK_API_KEY 会被当成配置读进来 */ }, [loadCapability("capabilities/image.seedream-5-pro/capability.json")]);

const sv = await ex.verifySecrets(); // 启动时先检查密钥是否齐全（只报名字，不碰值）
console.log(sv.ok ? "密钥检查：齐全 ✓" : `密钥检查：缺失 ${sv.missing.map((m) => `${m.secret}（${m.description ?? ""}）`).join(", ")}`);
if (!sv.ok) {
  ex.stop();
  process.exit(1);
}

async function go(label: string, scenario: "generate" | "layers" | "rgba", params: unknown, fixture?: string): Promise<Task> {
  const t0 = Date.now();
  const { taskId } = await ex.submit(`image.seedream-5-pro#${scenario}`, params);
  console.log(`\n⇢ ${label}\n   submit() → taskId=${taskId} (${Date.now() - t0} ms)`);
  const t = (await ex.wait(taskId, { timeoutMs: 200_000 }))!;
  show(t, Date.now() - t0);
  if (fixture) dump(fixture, t);
  return t;
}

try {
  let baseUrl: string | undefined;
  if (on("A") || on("B") || on("D")) {
    const a = await go("A 文生图：1K · png · fast · safety_identifier", "generate", {
      prompt: "一只戴着红色围巾的橘猫坐在雪地里，电影感光线，简洁构图",
      size: "1K", output_format: "png", optimize_prompt_options: { mode: "fast" }, safety_identifier: "schema-test-001",
    }, "text2image");
    baseUrl = (a.result as any)?.data?.[0]?.url;
  }
  if (on("B") && baseUrl) await go("B 图生图：以 A 的结果为参考图", "generate", { prompt: "把这张图变成水彩画风格，保持构图", image: baseUrl, size: "1K" });
  if (on("C")) await go("C 图生 RGBA：透明通道输入图（场景 rgba 自动带 background=transparent；不传 output_format）", "rgba", {
    prompt: "把这个红色圆形变成一个带高光的红色玻璃球，保持透明背景",
    image: rgbaCirclePng(), size: "1K",
  }, "rgba");
  if (on("D") && baseUrl) await go("D 图层拆分：以 A 的结果为输入，size=auto（场景 layers 自动带 layer_decomposition=true）", "layers", { prompt: "把猫、围巾和背景分成独立图层", image: baseUrl, size: "auto" }, "layers");
  if (on("E")) await go("E 错误目录演示（不计费）：参考图地址不可下载 → 上游 400，错误目录给出可执行的建议", "generate", { prompt: "x", image: "https://invalid.invalid/none.png" });
} finally {
  ex.stop();
}
