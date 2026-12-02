import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createExecutor, defineCapability, MemoryStore, StoreInUseError, type Store } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { runStoreConformance } from "../src/testing.js";

runStoreConformance("MemoryStore", { create: () => new MemoryStore() });
runStoreConformance("SqliteStore(:memory:)", { create: () => new SqliteStore(":memory:") });

const dirs: string[] = [];
runStoreConformance("SqliteStore(文件)", {
  create: () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-conf-"));
    dirs.push(dir);
    return new SqliteStore(join(dir, "tasks.db"));
  },
  teardown: () => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  },
});

const cap = defineCapability({
  id: "t.dedupe",
  input: { type: "object", properties: { p: { type: "string" } } },
  output: { type: "object" },
  http: { submit: { method: "POST", url: "https://x.example/run", body: "{{input}}" } },
  completion: { mode: "sync", result: "$" },
});
const fakeFetch: typeof fetch = async () => {
  await new Promise((r) => setTimeout(r, 5));
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
};

describe("执行器：单实例与去重", () => {
  for (const [name, mk] of [["MemoryStore", () => new MemoryStore()], ["SqliteStore", () => new SqliteStore(":memory:")]] as Array<[string, () => Store]>) {
    it(`${name}：并发提交同一个 clientRequestId 收敛到同一个任务，只发一次请求`, async () => {
      let calls = 0;
      const ex = await createExecutor({ store: mk(), fetch: async (...a) => (calls++, fakeFetch(...a)) }, [cap]);
      try {
        const rs = await Promise.all(Array.from({ length: 12 }, () => ex.submit("t.dedupe", { p: "x" }, { clientRequestId: "same" })));
        assert.equal(new Set(rs.map((r) => r.taskId)).size, 1);
        await ex.wait(rs[0]!.taskId, { timeoutMs: 2000 });
        assert.equal(calls, 1);
        assert.equal((await ex.list({})).items.length, 1);
      } finally {
        ex.stop();
      }
    });
  }

  it("同一个 Store 不能被两个运行中的执行器使用；前一个 stop 之后可以", async () => {
    const store = new MemoryStore();
    const a = await createExecutor({ store }, [cap]);
    await assert.rejects(createExecutor({ store }, [cap]), StoreInUseError);
    a.stop();
    const b = await createExecutor({ store }, [cap]);
    b.stop();
  });

  it("SqliteStore：同一个库文件不能被打开两次（StoreInUseError）", () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-lock-"));
    try {
      const s1 = new SqliteStore(join(dir, "tasks.db"));
      assert.throws(() => new SqliteStore(join(dir, "tasks.db")), StoreInUseError);
      s1.close();
      new SqliteStore(join(dir, "tasks.db")).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
