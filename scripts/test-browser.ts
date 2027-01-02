/**
 * 在真实 Chromium 的 Worker 里验证 IndexedDBStore：一致性用例、跨上下文独占，以及强杀浏览器后重开恢复。
 *   npm run test:browser                     # 使用本机的 Chrome
 *   CHROME=<可执行文件> npm run test:browser
 * 使用一次性的用户目录，测完删除；只访问本机临时服务。
 */
import { build, type Plugin } from "esbuild";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chrome = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
if (!chrome) {
  console.error("找不到 Chrome，请用 CHROME=<可执行文件> 指定");
  process.exit(1);
}

// 一致性用例用到的 node:assert 最小替身；node:test 只在 runStoreConformance 里用，这里不执行
const shims: Record<string, string> = {
  "node:test": "export const after = () => {}, describe = after, it = after;",
  "node:assert/strict": `
    const same = (a, b) => Object.is(a, b) || (!!a && !!b && typeof a === "object" && typeof b === "object" &&
      Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((k) => k in b && same(a[k], b[k])));
    const fail = (m) => { throw new Error(m); };
    export default {
      fail,
      ok: (v, m) => v || fail(m ?? "expected truthy"),
      equal: (a, b, m) => Object.is(a, b) || fail(m ?? JSON.stringify([a, b])),
      deepEqual: (a, b, m) => same(a, b) || fail(m ?? JSON.stringify([a, b])),
      async rejects(p, check) {
        try { await (typeof p === "function" ? p() : p); } catch (e) { if (check && !check(e)) throw e; return; }
        fail("expected rejection");
      },
    };`,
};
const shimPlugin: Plugin = {
  name: "node-shims",
  setup(b) {
    b.onResolve({ filter: /^node:/ }, ({ path }) => ({ path, namespace: "shim" }));
    b.onLoad({ filter: /.*/, namespace: "shim" }, ({ path }) => ({ contents: shims[path] ?? "", loader: "js" }));
  },
};
const bundle = async (contents: string) =>
  (await build({ stdin: { contents, resolveDir: process.cwd(), loader: "ts" }, bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, plugins: [shimPlugin] }))
    .outputFiles[0]!.text;

const worker = await bundle(`
  import { createExecutor, defineCapability } from "./src/core.ts";
  import { IndexedDBStore } from "./src/indexeddb.ts";
  import { storeConformanceCases } from "./src/testing/store-conformance.ts";
  const cap = defineCapability({
    id: "t.job", input: { type: "object", properties: {} },
    secrets: { KEY: {} },
    http: {
      submit: { method: "POST", url: location.origin + "/jobs", body: {} },
      poll: { method: "GET", url: location.origin + "/jobs/{{remoteId}}", headers: { "x-key": "{{secret.KEY}}" }, intervalMs: 50 },
    },
    completion: { mode: "poll", remoteId: "$.id", status: { path: "$.state", map: { RUN: "running", DONE: "succeeded" } } },
  });
  const until = async (fn) => { for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error("timed out"); };
  onmessage = async ({ data: phase }) => {
    try {
      let cases = 0;
      if (phase === "before") for (const c of storeConformanceCases()) {
        const s = await IndexedDBStore.open("conformance-" + cases++);
        try { await c.run(s, { parallelism: 16 }); } catch (e) { throw new Error(c.name + ": " + e.message); } finally { await s.close(); }
      }
      const store = await IndexedDBStore.open("jobs");
      let key = phase === "before" ? "k" : undefined;
      const ex = await createExecutor({ store, secrets: () => key, onCredentialFailure: "wait" }, [cap]);
      const { taskId } = await ex.submit("t.job", {}, { clientRequestId: "only" });
      if (phase === "before") await until(async () => (await ex.get(taskId)).status === "running");
      else {
        if ((await ex.get(taskId)).waitingForCredentials?.secret !== "KEY") throw new Error("应等待密钥: " + JSON.stringify(await ex.get(taskId)));
        key = "k";
        await ex.resumeWaiting();
        const t = await ex.wait(taskId, { timeoutMs: 5000 });
        if (t.status !== "succeeded") throw new Error(JSON.stringify(t));
      }
      postMessage({ ok: true, cases, taskId });
    } catch (e) { postMessage({ ok: false, error: String(e?.stack ?? e) }); }
  };`);
const page = await bundle(`
  import { IndexedDBStore } from "./src/indexeddb.ts";
  const phase = new URLSearchParams(location.search).get("phase");
  const report = (body) => fetch("/report", { method: "POST", body: JSON.stringify(body) });
  const worker = new Worker("/worker.js", { type: "module" });
  worker.onerror = (e) => report({ ok: false, error: e.message });
  worker.onmessage = async ({ data }) => {
    if (data.ok && phase === "before") {
      const name = await IndexedDBStore.open("jobs").then(() => "opened", (e) => e.name);
      if (name !== "StoreInUseError") data = { ok: false, error: "页面与 Worker 同时打开了同一个库: " + name };
    }
    await report(data);
  };
  worker.postMessage(phase);`);

type Report = { ok: boolean; cases?: number; taskId?: string; error?: string };
let onReport: (r: Report) => void = () => {};
let submits = 0;
let finished = false;
const server = createServer((req, res) => {
  const send = (type: string, body: string) => res.writeHead(200, { "content-type": type }).end(body);
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const path = new URL(req.url!, "http://x").pathname;
    if (path === "/") return send("text/html", '<!doctype html><script type="module" src="/page.js"></script>');
    if (path === "/page.js") return send("text/javascript", page);
    if (path === "/worker.js") return send("text/javascript", worker);
    if (path === "/report") return send("text/plain", "ok"), onReport(JSON.parse(body) as Report);
    if (path === "/jobs") return send("application/json", JSON.stringify({ id: `r-${++submits}` }));
    if (path.startsWith("/jobs/")) return send("application/json", JSON.stringify({ state: finished ? "DONE" : "RUN" }));
    res.writeHead(404).end();
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const profile = mkdtempSync(join(tmpdir(), "async-exec-browser-"));

async function run(phase: "before" | "after"): Promise<Report> {
  const child = spawn(chrome!, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", `--user-data-dir=${profile}`, `${origin}/?phase=${phase}`], { stdio: "ignore" });
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Report>((resolve, reject) => {
      onReport = resolve;
      child.once("error", reject);
      timer = setTimeout(() => reject(new Error(`${phase}: 浏览器 60 秒内没有返回结果`)), 60_000);
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL"); // 不给页面任何收尾机会
    await exited;
  }
}

try {
  const before = await run("before");
  if (!before.ok) throw new Error(before.error);
  finished = true;
  const after = await run("after");
  if (!after.ok) throw new Error(after.error);
  if (after.taskId !== before.taskId || submits !== 1) throw new Error(`应沿用原任务且只提交一次：${before.taskId} → ${after.taskId}，提交 ${submits} 次`);
  console.log(`browser ✓ Worker 内 ${before.cases} 条一致性用例通过；跨上下文独占有效；强杀后重开，补密钥后原任务完成，提交 ${submits} 次`);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
