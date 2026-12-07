import type { ListFilter, Store, StoreUpdateOptions, TaskRecord, TaskScope, TaskStatus } from "./types.js";
import { ClientRequestConflictError } from "./errors.js";
import { clone } from "./util.js";

function matchesScope(recScope: TaskScope | undefined, filterScope: TaskScope | undefined): boolean {
  if (!filterScope) return true;
  const entries = Object.entries(filterScope);
  if (!entries.length) return true;
  if (!recScope) return false;
  return entries.every(([k, v]) => recScope[k] === v);
}

/**
 * 内存存储（可移植：浏览器沙箱、测试）。语义与 SqliteStore 一致：条件更新、按场景去重、游标分页、按完成时间清理。
 * **进程/页面结束即丢失**：需要跨重启恢复（崩溃恢复、unknown 对账）时用持久化的 Store。
 */
export class MemoryStore implements Store {
  private rows = new Map<string, TaskRecord>();

  insert(rec: TaskRecord): void {
    if (this.rows.has(rec.id)) throw new Error(`UNIQUE constraint failed: tasks.id (${rec.id})`);
    if (rec.clientRequestId !== undefined && this.findByClientRequestId(rec.capabilityId, rec.clientRequestId, rec.scenario)) {
      throw new ClientRequestConflictError(rec.capabilityId, rec.clientRequestId, rec.scenario);
    }
    this.rows.set(rec.id, clone(rec));
  }

  get(id: string): TaskRecord | undefined {
    const r = this.rows.get(id);
    return r ? clone(r) : undefined;
  }

  update(id: string, patch: Partial<Omit<TaskRecord, "id">>, opts?: StoreUpdateOptions): TaskRecord | undefined {
    const cur = this.rows.get(id);
    if (!cur) return undefined;
    if (opts?.onlyIfStatusIn?.length && !opts.onlyIfStatusIn.includes(cur.status)) return undefined;
    if (opts?.onlyIfSubmitting !== undefined && cur.submitting !== opts.onlyIfSubmitting) return undefined;
    if (opts?.onlyIfNextPollAtLte !== undefined && cur.nextPollAt !== undefined && cur.nextPollAt > opts.onlyIfNextPollAtLte) return undefined;
    const next = { ...cur } as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k]; // 与 SQLite 写 NULL 一致：读回来就是“没有”
      else next[k] = clone(v);
    }
    this.rows.set(id, next as unknown as TaskRecord);
    return clone(next as unknown as TaskRecord);
  }

  findByClientRequestId(capabilityId: string, key: string, scenario?: string): TaskRecord | undefined {
    for (const r of this.rows.values()) {
      if (r.capabilityId === capabilityId && r.clientRequestId === key && (r.scenario ?? "") === (scenario ?? "")) return clone(r);
    }
    return undefined;
  }

  list(filter: ListFilter): { items: TaskRecord[]; nextCursor?: string } {
    const ss = filter.status ? (Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined;
    let cur: { ts: number; id: string } | undefined;
    if (filter.cursor) {
      const i = filter.cursor.indexOf("|");
      const ts = Number(filter.cursor.slice(0, i));
      if (i < 0 || !Number.isFinite(ts)) throw new Error("Invalid cursor");
      cur = { ts, id: filter.cursor.slice(i + 1) };
    }
    const all = [...this.rows.values()]
      .filter(
        (r) =>
          (!ss || ss.includes(r.status)) &&
          (!filter.capabilityId || r.capabilityId === filter.capabilityId) &&
          (!filter.scenario || r.scenario === filter.scenario) &&
          matchesScope(r.scope, filter.scope),
      )
      .filter((r) => !cur || r.createdAt < cur.ts || (r.createdAt === cur.ts && r.id < cur.id))
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const items = all.slice(0, limit).map(clone);
    const last = items[items.length - 1];
    return { items, nextCursor: all.length > limit && last ? `${last.createdAt}|${last.id}` : undefined };
  }

  listByStatuses(statuses: TaskStatus[]): TaskRecord[] {
    return [...this.rows.values()]
      .filter((r) => statuses.includes(r.status))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map(clone);
  }

  listDue(now: number, limit = 50): TaskRecord[] {
    const cap = Math.min(Math.max(limit, 1), 500);
    return [...this.rows.values()]
      .filter((r) => r.status === "running" && (r.nextPollAt === undefined || r.nextPollAt <= now))
      .sort((a, b) => (a.nextPollAt ?? 0) - (b.nextPollAt ?? 0) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, cap)
      .map(clone);
  }

  deleteFinishedBefore(ts: number): number {
    let n = 0;
    for (const [id, r] of this.rows) {
      if (r.finishedAt !== undefined && r.finishedAt < ts && r.status !== "unknown") {
        this.rows.delete(id);
        n++;
      }
    }
    return n;
  }

  close(): void {
    /* 无资源；单实例约束由执行器保证（同一个 Store 对象不能被两个执行器同时使用） */
  }
}
