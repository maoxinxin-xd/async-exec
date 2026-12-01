import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Hit {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}

/** 本地 mock 厂商：sync / async-poll / 限流 / 挂起 / 5xx / 取消 */
export async function startVendor() {
  const hits: Hit[] = [];
  const jobs = new Map<string, { polls: number; cancelled: boolean; finishAfter: number; fail?: boolean; weird?: boolean }>();
  let jobSeq = 0;
  let flakyCount = 0;
  const hangs = new Set<ServerResponse>();

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const url = new URL(req.url!, "http://x");
      hits.push({ method: req.method!, path: url.pathname, headers: req.headers, body });
      const json = (code: number, obj: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(code, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(obj));
      };

      if (req.method === "POST" && url.pathname === "/sync") {
        return json(200, { data: { echo: body, size: body?.size ?? null } });
      }
      if (req.method === "POST" && url.pathname === "/flaky") {
        // 前两次 429，之后成功
        if (++flakyCount <= 2) return json(429, { error: "slow down" }, { "retry-after": "0" });
        return json(200, { data: { ok: true } });
      }
      if (req.method === "POST" && url.pathname === "/hang") {
        hangs.add(res); // 永不响应
        return;
      }
      if (req.method === "POST" && url.pathname === "/boom") return json(500, { error: "boom" });
      if (req.method === "POST" && url.pathname === "/forbidden") return json(403, { error: "nope" });
      if (req.method === "POST" && url.pathname === "/noid") return json(202, { nothing: true });
      if (req.method === "POST" && url.pathname === "/jobs") {
        const id = `job-${++jobSeq}`;
        jobs.set(id, {
          polls: 0,
          cancelled: false,
          finishAfter: body?.finishAfter ?? 2,
          fail: body?.fail,
          weird: body?.weird,
        });
        return json(202, { id });
      }
      const m = /^\/jobs\/([^/]+)$/.exec(url.pathname);
      if (m) {
        const job = jobs.get(decodeURIComponent(m[1]!));
        if (!job) return json(404, { error: "no such job" });
        if (req.method === "DELETE") {
          job.cancelled = true;
          return json(200, { cancelled: true });
        }
        if (req.method === "GET") {
          job.polls++;
          if (job.cancelled) return json(200, { state: "CANCELLED" });
          if (job.weird) return json(200, { state: "SOMETHING_NEW" });
          if (job.polls <= job.finishAfter) return json(200, { state: "RUNNING", pct: job.polls / (job.finishAfter + 1) });
          if (job.fail) return json(200, { state: "ERROR", message: "model exploded" });
          return json(200, { state: "DONE", output: { url: `https://cdn.example/${m[1]}.png` } });
        }
      }
      json(404, { error: "not found" });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    hits,
    jobs,
    count: (path: string, method?: string) => hits.filter((h) => h.path === path && (!method || h.method === method)).length,
    async close() {
      for (const r of hangs) r.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
