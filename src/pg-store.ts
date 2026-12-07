import { ClientRequestConflictError, StoreInUseError } from "./errors.js";
import type { ListFilter, Store, StoreUpdateOptions, TaskRecord, TaskStatus } from "./types.js";

/** 能执行参数化查询的对象（pg.Pool / pg.Client 都满足） */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

/** 连接池：默认 `exclusive: true` 时 PgStore 需要一个专用连接持有 advisory lock。`pg.Pool` 直接满足。 */
export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgQueryable & { release(err?: Error | boolean): void }>;
}

export interface PgStoreOptions {
  /** 连接池，由调用方创建和关闭（PgStore.close() 不会关闭它） */
  pool: PgPoolLike;
  /** 表名，缺省 async_exec_tasks */
  table?: string;
  /** schema，缺省 public */
  schema?: string;
  /** 是否持有 PG advisory lock 独占该表（默认 true，供 worker 模式防双开；无状态多实例模式设为 false） */
  exclusive?: boolean;
}

type Kind = "text" | "json" | "bool" | "int" | "bigint" | "float";
// [record 字段, 列名, 类型, 列定义]
const FIELDS: Array<[keyof TaskRecord, string, Kind, string]> = [
  ["capabilityId", "capability_id", "text", "text NOT NULL"],
  ["scenario", "scenario", "text", "text"],
  ["capabilityVersion", "capability_version", "text", "text NOT NULL"],
  ["capabilitySnapshot", "capability_snapshot", "json", "json NOT NULL"],
  ["status", "status", "text", "text NOT NULL"],
  ["submitting", "submitting", "bool", "boolean NOT NULL DEFAULT false"],
  ["scope", "scope", "json", "json"],
  ["input", "input", "json", "json"],
  ["clientRequestId", "client_request_id", "text", "text"],
  ["remoteId", "remote_id", "text", "text"],
  ["progress", "progress", "float", "double precision"],
  ["result", "result", "json", "json"],
  ["error", "error", "json", "json"],
  ["remoteCancelled", "remote_cancelled", "bool", "boolean"],
  ["resolution", "resolution", "json", "json"],
  ["debug", "debug", "json", "json"],
  ["submitAttempts", "submit_attempts", "int", "integer NOT NULL DEFAULT 0"],
  ["pollCount", "poll_count", "int", "integer NOT NULL DEFAULT 0"],
  ["pollFailures", "poll_failures", "int", "integer NOT NULL DEFAULT 0"],
  ["nextPollAt", "next_poll_at", "bigint", "bigint"],
  ["deadlineAt", "deadline_at", "bigint", "bigint"],
  ["createdAt", "created_at", "bigint", "bigint NOT NULL"],
  ["startedAt", "started_at", "bigint", "bigint"],
  ["updatedAt", "updated_at", "bigint", "bigint NOT NULL"],
  ["finishedAt", "finished_at", "bigint", "bigint"],
];

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** JSON 列以文本读出再自己解析：不依赖驱动的类型解析，JSON 标量（如字符串）也不会被解析两次 */
const SELECT_COLS = ["id", ...FIELDS.map(([, col, kind]) => (kind === "json" ? `${col}::text AS ${col}` : col))].join(", ");

function enc(v: unknown, kind: Kind): unknown {
  if (v === undefined) return null; // SQL NULL = 没有这个字段
  if (kind === "json") return JSON.stringify(v); // JSON 的 null 存成 json 'null'，读回来仍是 null
  if ((kind === "bigint" || kind === "int") && typeof v === "number") return Math.round(v);
  return v;
}

function dec(v: unknown, kind: Kind): unknown {
  if (v === null || v === undefined) return undefined;
  switch (kind) {
    case "json":
      return JSON.parse(v as string);
    case "bigint":
    case "int":
    case "float":
      return Number(v); // pg 把 bigint 以字符串返回；毫秒时间戳在 2^53 内，转 number 无损
    case "bool":
      return v === true || v === "t" || v === "true";
    default:
      return v;
  }
}

function fromRow(row: Record<string, unknown>): TaskRecord {
  const rec: Record<string, unknown> = { id: row.id };
  for (const [field, col, kind] of FIELDS) {
    const v = dec(row[col], kind);
    if (v !== undefined) rec[field as string] = v;
  }
  rec.submitting = rec.submitting === true;
  return rec as unknown as TaskRecord;
}

/**
 * PostgreSQL 存储。用法：
 *
 *   import pg from "pg";
 *   const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
 *   const store = await PgStore.open({ pool });
 *   const ex = await createExecutor({ store, ... }, caps);
 *   // 退出时：ex.stop(); await store.close(); await pool.end();
 *
 * **单实例**：打开时在一个专用连接上对（schema, 表）加 advisory lock，另一个执行器（任何进程、任何机器）再打开同一张表
 * 会得到 StoreInUseError。锁随这个连接存在：连接断开锁即释放，所以不要让连接池回收它（PgStore 自己持有，close() 时归还）。
 * 不依赖 `pg` 包本身：任何满足 PgPoolLike 的连接池都可以。
 */
export class PgStore implements Store {
  private closed = false;

  private constructor(
    private readonly pool: PgPoolLike,
    private readonly lockConn: (PgQueryable & { release(err?: Error | boolean): void }) | undefined,
    private readonly lockKey: string,
    private readonly t: string,
    private readonly uqIndex: string,
  ) {}

  /** 打开（必要时建表/迁表），默认独占这张表（exclusive: false 时不加 advisory lock，供无状态多实例共享） */
  static async open(opts: PgStoreOptions): Promise<PgStore> {
    const table = opts.table ?? "async_exec_tasks";
    const schema = opts.schema ?? "public";
    const exclusive = opts.exclusive ?? true;
    for (const [what, v] of [["table", table], ["schema", schema]] as const) {
      if (!IDENT.test(v)) throw new Error(`PgStore: invalid ${what} name "${v}" (lowercase letters, digits and _, max 63 chars)`);
    }
    const t = `"${schema}"."${table}"`;
    const uqIndex = `${table}_client_req_uq`;
    const lockKey = `async-exec:${schema}.${table}`;

    const conn = await opts.pool.connect();
    let locked = false;
    try {
      if (exclusive) {
        const { rows } = await conn.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [lockKey]);
        if (rows[0]?.ok !== true) {
          throw new StoreInUseError(`PgStore: ${schema}.${table} is already used by another executor. async-exec supports a single executor per store.`);
        }
        locked = true;
      }
      await conn.query(`CREATE TABLE IF NOT EXISTS ${t} (
        id text COLLATE "C" PRIMARY KEY,
        ${FIELDS.map(([, col, , def]) => `${col} ${def}`).join(",\n        ")}
      )`);
      await conn.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS scope json`);
      await conn.query(`CREATE INDEX IF NOT EXISTS "${table}_status_idx" ON ${t} (status)`);
      await conn.query(`CREATE INDEX IF NOT EXISTS "${table}_created_idx" ON ${t} (created_at DESC, id DESC)`);
      await conn.query(`CREATE INDEX IF NOT EXISTS "${table}_finished_idx" ON ${t} (finished_at) WHERE finished_at IS NOT NULL`);
      await conn.query(`CREATE INDEX IF NOT EXISTS "${table}_due_idx" ON ${t} (next_poll_at) WHERE status = 'running'`);
      // 去重键含场景：同一个 clientRequestId 在不同场景下是不同请求
      await conn.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "${uqIndex}" ON ${t} (capability_id, coalesce(scenario, ''), client_request_id) WHERE client_request_id IS NOT NULL`,
      );
    } catch (e) {
      if (locked) await conn.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => undefined);
      conn.release();
      throw e;
    }
    if (!exclusive) {
      conn.release();
      return new PgStore(opts.pool, undefined, lockKey, t, uqIndex);
    }
    return new PgStore(opts.pool, conn, lockKey, t, uqIndex);
  }

  private q(text: string, values?: unknown[]) {
    if (this.closed) return Promise.reject(new Error("PgStore is closed"));
    return this.pool.query(text, values);
  }

  async insert(rec: TaskRecord): Promise<void> {
    const cols = ["id", ...FIELDS.map((f) => f[1])];
    const kinds: Kind[] = ["text", ...FIELDS.map((f) => f[2])];
    const vals = [rec.id, ...FIELDS.map(([f, , k]) => enc((rec as unknown as Record<string, unknown>)[f as string], k))];
    const ph = kinds.map((k, i) => (k === "json" ? `$${i + 1}::json` : `$${i + 1}`));
    try {
      await this.q(`INSERT INTO ${this.t} (${cols.join(", ")}) VALUES (${ph.join(", ")})`, vals);
    } catch (e) {
      const err = e as { code?: string; constraint?: string };
      if (err.code === "23505" && err.constraint === this.uqIndex && rec.clientRequestId !== undefined) {
        throw new ClientRequestConflictError(rec.capabilityId, rec.clientRequestId, rec.scenario);
      }
      throw e;
    }
  }

  async get(id: string): Promise<TaskRecord | undefined> {
    const { rows } = await this.q(`SELECT ${SELECT_COLS} FROM ${this.t} WHERE id = $1`, [id]);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async update(id: string, patch: Partial<Omit<TaskRecord, "id">>, opts?: StoreUpdateOptions): Promise<TaskRecord | undefined> {
    const sets: string[] = [];
    const vals: unknown[] = [id];
    for (const [field, col, kind] of FIELDS) {
      if (field in patch) {
        vals.push(enc((patch as Record<string, unknown>)[field as string], kind));
        sets.push(`${col} = $${vals.length}${kind === "json" ? "::json" : ""}`);
      }
    }
    let where = "id = $1";
    const only = opts?.onlyIfStatusIn;
    if (only?.length) {
      vals.push(only);
      where += ` AND status = ANY($${vals.length}::text[])`;
    }
    if (opts?.onlyIfSubmitting !== undefined) {
      vals.push(opts.onlyIfSubmitting);
      where += ` AND submitting = $${vals.length}`;
    }
    if (opts?.onlyIfNextPollAtLte !== undefined) {
      vals.push(opts.onlyIfNextPollAtLte);
      where += ` AND (next_poll_at IS NULL OR next_poll_at <= $${vals.length})`;
    }
    // 单条 UPDATE：比较状态与写入在同一语句里，并发时后到者会在新版本上重新判断条件
    const sql = sets.length
      ? `UPDATE ${this.t} SET ${sets.join(", ")} WHERE ${where} RETURNING ${SELECT_COLS}`
      : `SELECT ${SELECT_COLS} FROM ${this.t} WHERE ${where}`;
    const { rows } = await this.q(sql, vals);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async findByClientRequestId(capabilityId: string, key: string, scenario?: string): Promise<TaskRecord | undefined> {
    const { rows } = await this.q(
      `SELECT ${SELECT_COLS} FROM ${this.t} WHERE capability_id = $1 AND coalesce(scenario, '') = $2 AND client_request_id = $3`,
      [capabilityId, scenario ?? "", key],
    );
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async list(filter: ListFilter): Promise<{ items: TaskRecord[]; nextCursor?: string }> {
    const where: string[] = [];
    const vals: unknown[] = [];
    if (filter.status) {
      vals.push(Array.isArray(filter.status) ? filter.status : [filter.status]);
      where.push(`status = ANY($${vals.length}::text[])`);
    }
    if (filter.capabilityId) {
      vals.push(filter.capabilityId);
      where.push(`capability_id = $${vals.length}`);
    }
    if (filter.scenario) {
      vals.push(filter.scenario);
      where.push(`scenario = $${vals.length}`);
    }
    if (filter.scope && Object.keys(filter.scope).length) {
      vals.push(JSON.stringify(filter.scope));
      where.push(`scope IS NOT NULL AND scope::jsonb @> $${vals.length}::jsonb`);
    }
    if (filter.cursor) {
      const i = filter.cursor.indexOf("|");
      const ts = Number(filter.cursor.slice(0, i));
      if (i < 0 || !Number.isSafeInteger(ts)) throw new Error("Invalid cursor");
      vals.push(ts, filter.cursor.slice(i + 1));
      where.push(`(created_at, id) < ($${vals.length - 1}, $${vals.length})`);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    vals.push(limit + 1);
    const { rows } = await this.q(
      `SELECT ${SELECT_COLS} FROM ${this.t} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT $${vals.length}`,
      vals,
    );
    const items = rows.slice(0, limit).map(fromRow);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? `${last.createdAt}|${last.id}` : undefined };
  }

  async listByStatuses(statuses: TaskStatus[]): Promise<TaskRecord[]> {
    if (!statuses.length) return [];
    const { rows } = await this.q(`SELECT ${SELECT_COLS} FROM ${this.t} WHERE status = ANY($1::text[]) ORDER BY created_at ASC, id ASC`, [statuses]);
    return rows.map(fromRow);
  }

  async listDue(now: number, limit = 50): Promise<TaskRecord[]> {
    const cap = Math.min(Math.max(limit, 1), 500);
    const { rows } = await this.q(
      `SELECT ${SELECT_COLS} FROM ${this.t} WHERE status = 'running' AND (next_poll_at IS NULL OR next_poll_at <= $1) ORDER BY coalesce(next_poll_at, 0) ASC, created_at ASC, id ASC LIMIT $2`,
      [now, cap],
    );
    return rows.map(fromRow);
  }

  async deleteFinishedBefore(ts: number): Promise<number> {
    const r = await this.q(`DELETE FROM ${this.t} WHERE finished_at IS NOT NULL AND finished_at < $1 AND status <> 'unknown'`, [ts]);
    return r.rowCount ?? 0;
  }

  /** 释放独占并归还专用连接；不关闭连接池。重复调用无害 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.lockConn) return;
    try {
      await this.lockConn.query("SELECT pg_advisory_unlock(hashtext($1))", [this.lockKey]);
      this.lockConn.release();
    } catch (e) {
      // 解锁失败（如连接已断）：销毁这个连接，锁随会话一起释放
      this.lockConn.release(e instanceof Error ? e : true);
    }
  }
}
