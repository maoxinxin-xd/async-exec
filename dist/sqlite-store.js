import Database from "better-sqlite3";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { ClientRequestConflictError, StoreInUseError } from "./errors.js";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  capability_id TEXT NOT NULL,
  scenario TEXT,
  capability_version TEXT NOT NULL,
  capability_snapshot TEXT NOT NULL,
  status TEXT NOT NULL,
  submitting INTEGER NOT NULL DEFAULT 0,
  scope TEXT,
  input TEXT,
  client_request_id TEXT,
  remote_id TEXT,
  progress REAL,
  result TEXT,
  error TEXT,
  remote_cancelled INTEGER,
  resolution TEXT,
  debug TEXT,
  submit_attempts INTEGER NOT NULL DEFAULT 0,
  poll_count INTEGER NOT NULL DEFAULT 0,
  poll_failures INTEGER NOT NULL DEFAULT 0,
  next_poll_at INTEGER,
  deadline_at INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(next_poll_at) WHERE status = 'running';
`;
// 去重键含场景：同一个 clientRequestId 在不同场景下是不同请求
const INDEX_CLIENT_REQ = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_client_req2
  ON tasks(capability_id, ifnull(scenario, ''), client_request_id) WHERE client_request_id IS NOT NULL;
`;
// [record 字段, 列名, 类型]
const FIELDS = [
    ["capabilityId", "capability_id", "text"],
    ["scenario", "scenario", "text"],
    ["capabilityVersion", "capability_version", "text"],
    ["capabilitySnapshot", "capability_snapshot", "json"],
    ["status", "status", "text"],
    ["submitting", "submitting", "bool"],
    ["scope", "scope", "json"],
    ["input", "input", "json"],
    ["clientRequestId", "client_request_id", "text"],
    ["remoteId", "remote_id", "text"],
    ["progress", "progress", "num"],
    ["result", "result", "json"],
    ["error", "error", "json"],
    ["remoteCancelled", "remote_cancelled", "bool"],
    ["resolution", "resolution", "json"],
    ["debug", "debug", "json"],
    ["submitAttempts", "submit_attempts", "num"],
    ["pollCount", "poll_count", "num"],
    ["pollFailures", "poll_failures", "num"],
    ["nextPollAt", "next_poll_at", "num"],
    ["deadlineAt", "deadline_at", "num"],
    ["createdAt", "created_at", "num"],
    ["startedAt", "started_at", "num"],
    ["updatedAt", "updated_at", "num"],
    ["finishedAt", "finished_at", "num"],
];
function enc(v, kind) {
    if (v === undefined)
        return null;
    // JSON 列里的 null 是值（如校验失败时原样保存的入参 null），存成文本 "null"；SQL NULL 只表示“没有这个字段”
    if (kind === "json")
        return JSON.stringify(v);
    if (v === null)
        return null;
    if (kind === "bool")
        return v ? 1 : 0;
    return v;
}
function dec(v, kind) {
    if (v === null || v === undefined)
        return undefined;
    if (kind === "json")
        return JSON.parse(v);
    if (kind === "bool")
        return v === 1;
    return v;
}
function fromRow(row) {
    const rec = { id: row.id };
    for (const [field, col, kind] of FIELDS) {
        const v = dec(row[col], kind);
        if (v !== undefined)
            rec[field] = v;
    }
    rec.submitting = row.submitting === 1;
    return rec;
}
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === "EPERM";
    }
}
function sqliteJsonPath(key) {
    return `$."${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
/**
 * 默认存储。默认单实例（`exclusive: true`）：对文件库使用 `<path>.lock` 独占，防止两个 worker 执行器同时操作同一个库（被占用时抛 StoreInUseError）。
 */
export class SqliteStore {
    db;
    lockPath;
    constructor(opts) {
        const path = typeof opts === "string" ? opts : opts.path;
        const exclusive = typeof opts === "string" ? true : (opts.exclusive ?? true);
        if (path !== ":memory:" && exclusive)
            this.acquireLock(`${path}.lock`);
        try {
            this.db = new Database(path);
            if (path !== ":memory:")
                this.db.pragma("journal_mode = WAL");
            this.db.pragma("synchronous = NORMAL");
            this.db.exec(SCHEMA);
            this.migrate();
        }
        catch (e) {
            this.releaseLock();
            throw e;
        }
    }
    /** 旧库升级：补 scenario / resolution / scope 列，并更新去重索引 */
    migrate() {
        const cols = this.db.prepare("PRAGMA table_info(tasks)").all();
        if (!cols.some((c) => c.name === "scenario"))
            this.db.exec("ALTER TABLE tasks ADD COLUMN scenario TEXT");
        if (!cols.some((c) => c.name === "resolution"))
            this.db.exec("ALTER TABLE tasks ADD COLUMN resolution TEXT");
        if (!cols.some((c) => c.name === "scope"))
            this.db.exec("ALTER TABLE tasks ADD COLUMN scope TEXT");
        this.db.exec("DROP INDEX IF EXISTS uq_tasks_client_req");
        this.db.exec(INDEX_CLIENT_REQ);
    }
    acquireLock(lockPath) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(lockPath, "wx");
                writeSync(fd, String(process.pid));
                closeSync(fd);
                this.lockPath = lockPath;
                return;
            }
            catch (e) {
                if (e.code !== "EEXIST")
                    throw e;
                let pid = NaN;
                try {
                    pid = Number(readFileSync(lockPath, "utf8").trim());
                }
                catch {
                    /* 锁文件刚被删 */
                }
                if (pid && pid !== process.pid && isProcessAlive(pid)) {
                    throw new StoreInUseError(`Store is locked by another process (pid ${pid}): ${lockPath}. async-exec supports a single executor per store.`);
                }
                if (pid === process.pid)
                    throw new StoreInUseError(`Store is already open in this process: ${lockPath}. async-exec supports a single executor per store.`);
                // 持有者已不存在 → 陈旧锁，清理后重试
                try {
                    unlinkSync(lockPath);
                }
                catch {
                    /* ignore */
                }
            }
        }
        throw new Error(`Could not acquire store lock: ${lockPath}`);
    }
    releaseLock() {
        if (this.lockPath && existsSync(this.lockPath)) {
            try {
                unlinkSync(this.lockPath);
            }
            catch {
                /* ignore */
            }
        }
        this.lockPath = undefined;
    }
    insert(rec) {
        const cols = ["id", ...FIELDS.map((f) => f[1])];
        const vals = [rec.id, ...FIELDS.map(([f, , k]) => enc(rec[f], k))];
        try {
            this.db.prepare(`INSERT INTO tasks (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...vals);
        }
        catch (e) {
            // 去重索引冲突 → 契约规定的错误类型；id 冲突等其他约束原样抛出
            if (e.code === "SQLITE_CONSTRAINT_UNIQUE" && rec.clientRequestId !== undefined && /uq_tasks_client_req/.test(String(e.message))) {
                throw new ClientRequestConflictError(rec.capabilityId, rec.clientRequestId, rec.scenario);
            }
            throw e;
        }
    }
    get(id) {
        const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
        return row ? fromRow(row) : undefined;
    }
    update(id, patch, opts) {
        const sets = [];
        const vals = [];
        for (const [field, col, kind] of FIELDS) {
            if (field in patch) {
                sets.push(`${col} = ?`);
                vals.push(enc(patch[field], kind));
            }
        }
        let where = "id = ?";
        const whereVals = [id];
        const only = opts?.onlyIfStatusIn;
        if (only?.length) {
            where += ` AND status IN (${only.map(() => "?").join(",")})`;
            whereVals.push(...only);
        }
        if (opts?.onlyIfSubmitting !== undefined) {
            where += " AND submitting = ?";
            whereVals.push(opts.onlyIfSubmitting ? 1 : 0);
        }
        if (opts?.onlyIfNextPollAtLte !== undefined) {
            where += " AND (next_poll_at IS NULL OR next_poll_at <= ?)";
            whereVals.push(opts.onlyIfNextPollAtLte);
        }
        if (!sets.length) {
            const row = this.db.prepare(`SELECT * FROM tasks WHERE ${where}`).get(...whereVals);
            return row ? fromRow(row) : undefined;
        }
        const info = this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE ${where}`).run(...vals, ...whereVals);
        return info.changes > 0 ? this.get(id) : undefined;
    }
    findByClientRequestId(capabilityId, key, scenario) {
        const row = this.db
            .prepare("SELECT * FROM tasks WHERE capability_id = ? AND ifnull(scenario, '') = ? AND client_request_id = ?")
            .get(capabilityId, scenario ?? "", key);
        return row ? fromRow(row) : undefined;
    }
    list(filter) {
        const where = [];
        const vals = [];
        if (filter.status) {
            const ss = Array.isArray(filter.status) ? filter.status : [filter.status];
            where.push(`status IN (${ss.map(() => "?").join(",")})`);
            vals.push(...ss);
        }
        if (filter.capabilityId) {
            where.push("capability_id = ?");
            vals.push(filter.capabilityId);
        }
        if (filter.scenario) {
            where.push("scenario = ?");
            vals.push(filter.scenario);
        }
        if (filter.scope) {
            const entries = Object.entries(filter.scope);
            if (entries.length) {
                where.push("scope IS NOT NULL");
                for (const [k, v] of entries) {
                    const p = sqliteJsonPath(k);
                    where.push("json_type(scope, ?) = 'text' AND json_extract(scope, ?) = ?");
                    vals.push(p, p, v);
                }
            }
        }
        if (filter.cursor) {
            const i = filter.cursor.indexOf("|");
            const ts = Number(filter.cursor.slice(0, i));
            const id = filter.cursor.slice(i + 1);
            if (i < 0 || !Number.isFinite(ts))
                throw new Error("Invalid cursor");
            where.push("(created_at < ? OR (created_at = ? AND id < ?))");
            vals.push(ts, ts, id);
        }
        const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
        const rows = this.db
            .prepare(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`)
            .all(...vals, limit + 1);
        const items = rows.slice(0, limit).map(fromRow);
        const last = items[items.length - 1];
        return { items, nextCursor: rows.length > limit && last ? `${last.createdAt}|${last.id}` : undefined };
    }
    listByStatuses(statuses) {
        if (!statuses.length)
            return [];
        const rows = this.db
            .prepare(`SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at ASC, id ASC`)
            .all(...statuses);
        return rows.map(fromRow);
    }
    listDue(now, limit = 50) {
        const cap = Math.min(Math.max(limit, 1), 500);
        const rows = this.db
            .prepare("SELECT * FROM tasks WHERE status = 'running' AND (next_poll_at IS NULL OR next_poll_at <= ?) ORDER BY coalesce(next_poll_at, 0) ASC, created_at ASC, id ASC LIMIT ?")
            .all(now, cap);
        return rows.map(fromRow);
    }
    deleteFinishedBefore(ts) {
        return this.db
            .prepare("DELETE FROM tasks WHERE finished_at IS NOT NULL AND finished_at < ? AND status <> 'unknown'")
            .run(ts).changes;
    }
    close() {
        try {
            this.db?.close();
        }
        finally {
            this.releaseLock();
        }
    }
}
