import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutor, type CapabilityDef, type Executor, type ExecutorOptions } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";

export async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function tmpDb() {
  const dir = mkdtempSync(join(tmpdir(), "async-exec-"));
  return { path: join(dir, "tasks.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function makeExec(caps: CapabilityDef[], opts: Partial<ExecutorOptions> = {}): Promise<{ ex: Executor; store: SqliteStore }> {
  const store = (opts.store as SqliteStore) ?? new SqliteStore(":memory:");
  const ex = await createExecutor({ store, ...opts }, caps);
  return { ex, store };
}
