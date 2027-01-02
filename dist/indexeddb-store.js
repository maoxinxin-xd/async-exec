import { ClientRequestConflictError, StoreInUseError } from "./errors.js";
import { clone, matchesScope } from "./util.js";
const VERSION = 1;
const TASKS = "tasks";
const BY_REQUEST = "request";
const BY_CREATED = "created";
const BY_STATUS = "status";
const BY_FINISHED = "finished";
const requestKey = (capabilityId, scenario, key) => [capabilityId, scenario ?? "", key];
const done = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});
/** 持有锁直到返回的函数被调用 */
function acquireLock(name) {
    const locks = globalThis.navigator?.locks;
    if (!locks) {
        return Promise.reject(new Error("IndexedDBStore needs the Web Locks API (HTTPS or localhost) to guarantee a single executor. Pass { exclusive: false } only if the host already guarantees it."));
    }
    return new Promise((resolve, reject) => {
        let release;
        const held = new Promise((r) => (release = r));
        const finished = locks.request(`async-exec:${name}`, { ifAvailable: true }, async (lock) => {
            if (!lock)
                throw new StoreInUseError(`IndexedDB store "${name}" is already open in this browser profile. async-exec supports a single executor per store.`);
            resolve(async () => {
                release();
                await finished;
            });
            await held;
        });
        finished.catch(reject);
    });
}
function openDatabase(name) {
    return new Promise((resolve, reject) => {
        if (!globalThis.indexedDB)
            throw new Error("IndexedDB is not available in this environment");
        const request = globalThis.indexedDB.open(name, VERSION);
        let blocked = false;
        request.onupgradeneeded = () => {
            const tasks = request.result.createObjectStore(TASKS, { keyPath: "id" });
            tasks.createIndex(BY_REQUEST, "request", { unique: true });
            tasks.createIndex(BY_CREATED, ["record.createdAt", "id"]);
            tasks.createIndex(BY_STATUS, ["record.status", "record.createdAt", "id"]);
            tasks.createIndex(BY_FINISHED, "record.finishedAt");
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
            blocked = true;
            reject(new StoreInUseError(`IndexedDB "${name}" is held open by an older version in another tab; close it and retry.`));
        };
        request.onsuccess = () => {
            const db = request.result;
            if (blocked)
                return db.close();
            if (!db.objectStoreNames.contains(TASKS)) {
                db.close();
                return reject(new Error(`IndexedDB "${name}" exists but is not an async-exec store; use a dedicated database name`));
            }
            resolve(db);
        };
    });
}
/**
 * 浏览器持久化存储（IndexedDB），页面与 Worker 通用。一个库名就是一个独立的存储，需专供本类使用。
 * 条件更新和去重在同一个读写事务里完成；写入以事务提交为准，配额不足等提交失败会如实抛出。
 */
export class IndexedDBStore {
    db;
    omitDebug;
    release;
    pending = new Set();
    closing;
    constructor(db, omitDebug, release) {
        this.db = db;
        this.omitDebug = omitDebug;
        this.release = release;
        // 其他标签页要删库或升级时让路；之后的读写会抛错，不会静默丢数据
        db.onversionchange = () => db.close();
    }
    static async open(name, options = {}) {
        if (typeof name !== "string" || !name)
            throw new Error("IndexedDBStore.open() needs a database name");
        const release = (options.exclusive ?? true) ? await acquireLock(name) : async () => { };
        try {
            return new IndexedDBStore(await openDatabase(name), options.omitDebug ?? false, release);
        }
        catch (e) {
            await release();
            throw e;
        }
    }
    transact(mode, work) {
        const run = async () => {
            if (this.closing)
                throw new Error("IndexedDBStore is closed");
            // strict：提交前刷到磁盘。unknown 与 remoteId 是对账依据，不能只停在系统缓存里
            const tx = this.db.transaction(TASKS, mode, { durability: "strict" });
            const committed = new Promise((resolve, reject) => {
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction was aborted"));
            });
            let value;
            try {
                value = await work(tx.objectStore(TASKS));
            }
            catch (e) {
                try {
                    tx.abort();
                }
                catch {
                    /* 已经中止 */
                }
                await committed.catch(() => { });
                throw e;
            }
            await committed;
            return value;
        };
        const job = run();
        const settled = job.then(() => { }, () => { }).then(() => void this.pending.delete(settled));
        this.pending.add(settled);
        return job;
    }
    row(rec) {
        const record = clone(rec); // 与其他存储一致的 JSON 语义：去掉 undefined 和定义里的函数钩子
        if (this.omitDebug)
            delete record.debug;
        return {
            id: record.id,
            record,
            ...(record.clientRequestId !== undefined ? { request: requestKey(record.capabilityId, record.scenario, record.clientRequestId) } : {}),
        };
    }
    insert(rec) {
        const row = this.row(rec);
        return this.transact("readwrite", async (tasks) => {
            if ((await done(tasks.getKey(row.id))) !== undefined)
                throw new Error(`UNIQUE constraint failed: tasks.id (${row.id})`);
            if (row.request && (await done(tasks.index(BY_REQUEST).getKey(row.request))) !== undefined) {
                throw new ClientRequestConflictError(rec.capabilityId, rec.clientRequestId, rec.scenario);
            }
            await done(tasks.add(row));
        });
    }
    get(id) {
        return this.transact("readonly", async (tasks) => (await done(tasks.get(id)))?.record);
    }
    update(id, patch, opts) {
        const changes = { ...patch };
        return this.transact("readwrite", async (tasks) => {
            const cur = (await done(tasks.get(id)))?.record;
            if (!cur)
                return undefined;
            if (opts?.onlyIfStatusIn?.length && !opts.onlyIfStatusIn.includes(cur.status))
                return undefined;
            if (opts?.onlyIfSubmitting !== undefined && cur.submitting !== opts.onlyIfSubmitting)
                return undefined;
            if (opts?.onlyIfNextPollAtLte !== undefined && cur.nextPollAt !== undefined && cur.nextPollAt > opts.onlyIfNextPollAtLte)
                return undefined;
            const row = this.row({ ...cur, ...changes, id });
            await done(tasks.put(row));
            return row.record;
        });
    }
    findByClientRequestId(capabilityId, key, scenario) {
        return this.transact("readonly", async (tasks) => (await done(tasks.index(BY_REQUEST).get(requestKey(capabilityId, scenario, key))))?.record);
    }
    async list(filter) {
        let before;
        if (filter.cursor) {
            const i = filter.cursor.indexOf("|");
            const ts = Number(filter.cursor.slice(0, i));
            if (i < 0 || !Number.isFinite(ts))
                throw new Error("Invalid cursor");
            before = IDBKeyRange.upperBound([ts, filter.cursor.slice(i + 1)], true);
        }
        const statuses = filter.status ? [filter.status].flat() : undefined;
        const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
        return this.transact("readonly", async (tasks) => {
            const items = [];
            const request = tasks.index(BY_CREATED).openCursor(before, "prev");
            for (let cursor = await done(request); cursor; cursor = await done(request)) {
                const r = cursor.value.record;
                if ((!statuses || statuses.includes(r.status)) &&
                    (!filter.capabilityId || r.capabilityId === filter.capabilityId) &&
                    (!filter.scenario || r.scenario === filter.scenario) &&
                    matchesScope(r.scope, filter.scope)) {
                    if (items.length === limit) {
                        const last = items[limit - 1];
                        return { items, nextCursor: `${last.createdAt}|${last.id}` };
                    }
                    items.push(r);
                }
                cursor.continue();
            }
            return { items };
        });
    }
    withStatus(tasks, status) {
        // 数组排在所有数字之后，因此上界 [status, []] 覆盖该状态的全部时间
        return done(tasks.index(BY_STATUS).getAll(IDBKeyRange.bound([status], [status, []]))).then((rows) => rows.map((r) => r.record));
    }
    listByStatuses(statuses) {
        return this.transact("readonly", async (tasks) => {
            const found = await Promise.all([...new Set(statuses)].map((s) => this.withStatus(tasks, s)));
            return found.flat().sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
        });
    }
    listDue(now, limit = 50) {
        return this.transact("readonly", async (tasks) => (await this.withStatus(tasks, "running")) // 已按 createdAt、id 升序；下面的排序是稳定的
            .filter((r) => r.nextPollAt === undefined || r.nextPollAt <= now)
            .sort((a, b) => (a.nextPollAt ?? 0) - (b.nextPollAt ?? 0))
            .slice(0, Math.min(Math.max(limit, 1), 500)));
    }
    deleteFinishedBefore(ts) {
        return this.transact("readwrite", async (tasks) => {
            let n = 0;
            const request = tasks.index(BY_FINISHED).openCursor(IDBKeyRange.upperBound(ts, true));
            for (let cursor = await done(request); cursor; cursor = await done(request)) {
                if (cursor.value.record.status !== "unknown") {
                    await done(cursor.delete());
                    n++;
                }
                cursor.continue();
            }
            return n;
        });
    }
    /** 等已开始的事务结束，再关闭连接、释放独占。重复调用无害 */
    close() {
        return (this.closing ??= (async () => {
            await Promise.all(this.pending);
            this.db.close();
            await this.release();
        })());
    }
}
