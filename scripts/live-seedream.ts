/**
 * Seedream 5.5 真实调用（搁置：网关原生通道尚未登记该模型，预期 failed/UPSTREAM_REJECTED）。
 * 5-pro 见 scripts/live-seedream-pro.ts。用法：
 *   CINDY_LLM_API_KEY=sk-... npx tsx scripts/live-seedream.ts
 * 密钥只经环境变量进入 SecretProvider，不写文件、不落库。
 */
import { createExecutor, envConfig, envSecrets, SqliteStore, type Task } from "../src/index.js";
import { seedream55 } from "../capabilities/seedream-5-5.js";

const strip = (u: unknown) => (typeof u === "string" ? u.replace(/\?.*$/, "?<sig>") : u);
function show(label: string, t: Task, ms: number) {
  const r = t.result as any;
  console.log(`\n── ${label}`);
  console.log(`   taskId=${t.id}`);
  console.log(`   status=${t.status}  (${ms} ms)`);
  if (t.error) console.log(`   error=${t.error.code} accepted=${t.error.acceptedByUpstream} http=${t.error.httpStatus ?? "-"}\n   message=${t.error.message.slice(0, 220)}`);
  if (r) {
    console.log(`   model=${r.model}  images=${r.data?.length}  usage=${JSON.stringify(r.usage)}`);
    for (const d of r.data ?? []) console.log(`   - ${d.size} ${d.output_format}/${d.background} ${strip(d.url)}`);
  }
}

const ex = await createExecutor(
  { store: new SqliteStore(":memory:"), secrets: envSecrets(), config: envConfig("SEEDREAM_") }, // SEEDREAM_BASE_URL 可覆盖 base URL
  [seedream55],
);

async function go(label: string, id: string, params: unknown) {
  const t0 = Date.now();
  const { taskId } = await ex.submit(id, params);
  console.log(`\n⇢ ${label}: submit() 立即返回 taskId=${taskId} (${Date.now() - t0} ms)`);
  const t = (await ex.wait(taskId, { timeoutMs: 300_000 }))!;
  show(label, t, Date.now() - t0);
  return t;
}

try {
  await go("① 5.5 原生（预期：网关尚未登记该模型的原生通道）", "image.seedream-5-5#generate", { prompt: "a red apple on a white table", size: "1K" });
} finally {
  ex.stop();
}
