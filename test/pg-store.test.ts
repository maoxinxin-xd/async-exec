/**
 * PgStore：一致性测试 + 单实例独占 + 与执行器的端到端。需要 ASYNC_EXEC_PG_URL；没有时整体跳过。
 * 本地：npm run test:pg（自动起一个临时实例）。
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import pg from "pg";
import { createExecutor, defineCapability, StoreInUseError } from "../src/index.js";
import { PgStore } from "../src/pg.js";
import { runStoreConformance } from "../src/testing.js";

const url = process.env.ASYNC_EXEC_PG_URL;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
let n = 0;
const nextTable = () => `ae_test_${suffix}_${++n}`;

if (!url) {
  describe("PgStore", () => {
    it("需要 ASYNC_EXEC_PG_URL（或运行 npm run test:pg）", { skip: "ASYNC_EXEC_PG_URL not set" }, () => {});
  });
} else {
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  const tables = new Map<PgStore, string>();
  after(async () => {
    await pool.end();
  });

  runStoreConformance("PgStore", {
    create: async () => {
      const table = nextTable();
      const s = await PgStore.open({ pool, table });
      tables.set(s, table);
      return s;
    },
    destroy: async (s) => {
      await s.close();
      await pool.query(`DROP TABLE IF EXISTS "${tables.get(s as PgStore)}"`);
    },
  });

  /**
   * 用一张新表跑 fn，无论断言是否失败都关闭打开过的 Store 并删表——
   * 否则 PgStore 持有的专用连接不归还，pool.end() 会一直等，整个测试挂住。
   */
  async function withTable(fn: (table: string, track: (s: PgStore) => PgStore) => Promise<void>) {
    const table = nextTable();
    const opened: PgStore[] = [];
    try {
      await fn(table, (st) => (opened.push(st), st));
    } finally {
      for (const st of opened) await st.close();
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
  const row = (id: string, over: Record<string, unknown> = {}) =>
    ({ id, capabilityId: "c", capabilityVersion: "1", capabilitySnapshot: {} as any, status: "pending", submitting: false, input: {}, submitAttempts: 0, pollCount: 0, pollFailures: 0, createdAt: 1, updatedAt: 1, ...over }) as any;

  describe("PgStore：单实例与表结构", () => {
    it("同一张表只能被一个实例打开；close 之后可以再开；不同的表互不影响", () =>
      withTable(async (table, track) => {
        const a = track(await PgStore.open({ pool, table }));
        await assert.rejects(PgStore.open({ pool, table }), StoreInUseError);
        await withTable(async (other, t2) => void t2(await PgStore.open({ pool, table: other })));
        await a.close();
        track(await PgStore.open({ pool, table }));
      }));

    it("独占跨连接池（模拟另一个进程）也生效", async () => {
      const otherPool = new pg.Pool({ connectionString: url, max: 2 });
      try {
        await withTable(async (table, track) => {
          const a = track(await PgStore.open({ pool, table }));
          await assert.rejects(PgStore.open({ pool: otherPool, table }), StoreInUseError);
          await a.close();
          track(await PgStore.open({ pool: otherPool, table }));
        });
      } finally {
        await otherPool.end();
      }
    });

    it("重复打开同一张表（迁移幂等），数据保留", () =>
      withTable(async (table, track) => {
        const a = track(await PgStore.open({ pool, table }));
        await a.insert(row("x", { input: null }));
        await a.close();
        const b = track(await PgStore.open({ pool, table }));
        assert.equal((await b.get("x"))!.input, null);
      }));

    it("exclusive: false 允许多个无状态实例共享同一张表，并发 pollOnce 仅查上游一次", () =>
      withTable(async (table, track) => {
        const s1 = track(await PgStore.open({ pool, table, exclusive: false }));
        const s2 = track(await PgStore.open({ pool, table, exclusive: false }));
        let clock = 1_796_192_000_000;
        let polls = 0;
        const cap = defineCapability({
          id: "pg.stateless",
          version: "1",
          input: { type: "object", properties: { p: { type: "string" } }, required: ["p"] },
          http: {
            submit: { method: "POST", url: "https://pg.example.com/jobs", body: { p: "{{input.p}}" } },
            poll: { method: "GET", url: "https://pg.example.com/jobs/{{remoteId}}", intervalMs: 500, backoff: 1, maxIntervalMs: 500 },
          },
          completion: {
            mode: "poll",
            remoteId: "$.id",
            status: { path: "$.s", map: { run: "running", done: "succeeded" } },
            result: "$.out",
          },
        });
        const mockFetch: typeof fetch = async (u) => {
          if (String(u).endsWith("/jobs")) return new Response(JSON.stringify({ id: "pg-1" }), { status: 200, headers: { "content-type": "application/json" } });
          polls++;
          await new Promise((r) => setTimeout(r, 20));
          return new Response(JSON.stringify({ s: "done", out: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
        };
        const ex1 = await createExecutor({ store: s1, mode: "stateless", now: () => clock, random: () => 0.5, fetch: mockFetch }, [cap]);
        const ex2 = await createExecutor({ store: s2, mode: "stateless", now: () => clock, random: () => 0.5, fetch: mockFetch }, [cap]);
        const submitted = await ex1.submitNow("pg.stateless", { p: "hi" }, { scope: { tenantId: "t_pg" } });
        assert.equal(submitted.status, "running");
        assert.deepEqual(submitted.scope, { tenantId: "t_pg" });
        clock += 600;
        await Promise.all([ex1.pollOnce(submitted.id), ex2.pollOnce(submitted.id)]);
        assert.equal(polls, 1);
        assert.equal((await ex2.get(submitted.id))?.status, "succeeded");
        ex1.stop();
        ex2.stop();
      }));

    it("非法的表名 / schema 名在打开前拒绝", async () => {
      await assert.rejects(PgStore.open({ pool, table: 'x"; DROP TABLE y; --' }), /invalid table name/);
      await assert.rejects(PgStore.open({ pool, schema: "Public" }), /invalid schema name/);
    });

    it("id 排序与 JS 字符串比较一致（列使用 C collation，不受数据库区域设置影响）", () =>
      withTable(async (table, track) => {
        const s = track(await PgStore.open({ pool, table }));
        const idsIn = ["a-b", "a_c", "ab", "a-a", "A-z", "0-1", "01"];
        for (const id of idsIn) await s.insert(row(id));
        const got = (await s.list({ limit: 100 })).items.map((r) => r.id);
        assert.deepEqual(got, [...idsIn].sort().reverse());
      }));
  });

  describe("PgStore：与执行器端到端", () => {
    const cap = defineCapability({
      id: "t.pg",
      input: { type: "object", properties: { p: { type: "string" } } },
      output: { type: "object" },
      http: { submit: { method: "POST", url: "https://x.example/run", body: "{{input}}" } },
      completion: { mode: "sync", result: "$" },
      policy: { idempotent: false },
    });

    it("提交、完成、重启后可查；并发重复提交收敛到同一个任务", () =>
      withTable(async (table, track) => {
      let calls = 0;
      const fetch: typeof globalThis.fetch = async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
      };
      const s1 = track(await PgStore.open({ pool, table }));
      const ex1 = await createExecutor({ store: s1, fetch }, [cap]);
      const rs = await Promise.all(Array.from({ length: 10 }, () => ex1.submit("t.pg", { p: "x" }, { clientRequestId: "k" })));
      assert.equal(new Set(rs.map((r) => r.taskId)).size, 1);
      const t = (await ex1.wait(rs[0]!.taskId, { timeoutMs: 3000 }))!;
      assert.equal(t.status, "succeeded");
      assert.deepEqual(t.result, { ok: true });
      assert.equal(calls, 1);
      ex1.stop();
      await s1.close();

      const s2 = track(await PgStore.open({ pool, table }));
      const ex2 = await createExecutor({ store: s2, fetch }, [cap]);
      try {
        assert.equal((await ex2.get(rs[0]!.taskId))!.status, "succeeded");
      } finally {
        ex2.stop();
      }
      }));

    it("崩溃恢复：提交在途时进程退出，重启后非幂等任务判为 unknown，不重发", () =>
      withTable(async (table, track) => {
      let calls = 0;
      const hang: typeof globalThis.fetch = (_u, init) => {
        calls++;
        return new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
      };
      const s1 = track(await PgStore.open({ pool, table }));
      const ex1 = await createExecutor({ store: s1, fetch: hang }, [cap]);
      const { taskId } = await ex1.submit("t.pg", { p: "x" });
      for (let i = 0; i < 100 && !(await ex1.get(taskId))!.submitting; i++) await new Promise((r) => setTimeout(r, 10));
      ex1.stop(); // 模拟进程退出：不改任务状态
      await s1.close();

      const s2 = track(await PgStore.open({ pool, table }));
      const ex2 = await createExecutor({ store: s2, fetch: hang }, [cap]);
      try {
        const t = (await ex2.get(taskId))!;
        assert.equal(t.status, "unknown");
        assert.equal(t.error!.code, "OUTCOME_UNKNOWN");
        assert.equal(calls, 1);
      } finally {
        ex2.stop();
      }
      }));

    it("stateless 多轮 poll（含小数 jitter/backoff）正确写入 BIGINT next_poll_at 并完成", () =>
      withTable(async (table, track) => {
      const pollCap = defineCapability({
        id: "t.pg-poll",
        version: "1",
        input: { type: "object", properties: { p: { type: "string" } } },
        http: {
          submit: { method: "POST", url: "https://x.test/jobs", body: { p: "{{input.p}}" } },
          poll: { method: "GET", url: "https://x.test/jobs/{{remoteId}}", intervalMs: 15, backoff: 1.25, maxIntervalMs: 100 },
        },
        completion: {
          mode: "poll",
          remoteId: "$.id",
          status: { path: "$.status", map: { running: "running", done: "succeeded" } },
          result: "$.out",
        },
      });
      let polls = 0;
      const fetch: typeof globalThis.fetch = async (u) => {
        if (String(u).endsWith("/jobs")) {
          return new Response(JSON.stringify({ id: "rm-1" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        polls++;
        return new Response(JSON.stringify(polls < 3 ? { status: "running" } : { status: "done", out: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const s = track(await PgStore.open({ pool, table, exclusive: false }));
      const ex = await createExecutor({ store: s, mode: "stateless", fetch }, [pollCap]);
      const submitted = await ex.submitNow("t.pg-poll", { p: "hi" });
      assert.equal(submitted.status, "running");
      const p1 = await ex.pollOnce(submitted.id, { force: true });
      assert.equal(p1?.status, "running");
      const p2 = await ex.pollOnce(submitted.id, { force: true });
      assert.equal(p2?.status, "running");
      const p3 = await ex.pollOnce(submitted.id, { force: true });
      assert.equal(p3?.status, "succeeded");
      assert.equal(p3?.result, "ok");
      }));
  });
}
